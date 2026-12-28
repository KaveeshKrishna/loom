/**
 * GET /api/storage — disk usage (Owner/unscoped) or quota/workspace usage
 * (scoped accounts). Scoped accounts without a quota see only their used bytes,
 * keeping host SSD capacity hidden.
 */
import { NextResponse } from "next/server";
import fs from "fs/promises";
import { prisma } from "@/lib/prisma";
import { route, requireUser } from "@/lib/http";
import { MEDIA_ROOT } from "@/lib/path-security";
import { CACHE_ROOT } from "@/lib/cache-access";
import { UNFINISHED } from "@/lib/uploads";
import { getUserScope } from "@/lib/scope";
import { getUserQuotaUsage } from "@/lib/quota";
import { getStorageMountStatus } from "@/lib/storage-health";

async function disk(path: string) {
  try {
    const s = await fs.statfs(path);
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bavail) * Number(s.bsize);
    return { total, free, used: total - Number(s.bfree) * Number(s.bsize) };
  } catch {
    return null;
  }
}

export const GET = route(async () => {
  const user = await requireUser();
  const scope = await getUserScope(user);

  if (user.role === "OWNER") {
    const [media, cache] = await Promise.all([disk(MEDIA_ROOT), disk(CACHE_ROOT)]);
    const rows = await prisma.$queryRaw<{ cat: string; bytes: bigint; files: bigint }[]>`
      SELECT CASE
               WHEN "mimeType" LIKE 'image/%' THEN 'image'
               WHEN "mimeType" LIKE 'video/%' THEN 'video'
               WHEN "mimeType" LIKE 'audio/%' THEN 'audio'
               WHEN "mimeType" LIKE 'text/%' OR "mimeType" ~ '(pdf|msword|officedocument|opendocument|ms-excel|ms-powerpoint|rtf|epub)' THEN 'document'
               ELSE 'other'
             END AS cat,
             COALESCE(SUM("size"), 0)::bigint AS bytes, COUNT(*) AS files
      FROM "file_nodes" WHERE "type" = 'FILE' AND "inTrash" = false
      GROUP BY 1`;
    const breakdown = Object.fromEntries(rows.map((r) => [r.cat, { bytes: r.bytes.toString(), files: Number(r.files) }]));
    const t = await prisma.fileNode.aggregate({ _sum: { size: true }, where: { inTrash: true, type: "FILE" } });
    const trashBytes = (t._sum.size ?? BigInt(0)).toString();
    const u = await prisma.uploadSession.aggregate({ _sum: { received: true }, _count: { _all: true }, where: UNFINISHED });
    const unfinishedUploads = { count: u._count._all, bytes: (u._sum.received ?? BigInt(0)).toString() };
    const mountStatus = await getStorageMountStatus({ includeWriters: true });
    return NextResponse.json(
      { scoped: false, media, cache, breakdown, trashBytes, unfinishedUploads, mountStatus },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  if (scope.isScoped || user.storageQuotaBytes != null) {
    const usage = await getUserQuotaUsage(user);
    const used = Number(usage.committedBytes);
    const quota = user.storageQuotaBytes != null ? Number(user.storageQuotaBytes) : null;
    const media = quota !== null ? { total: quota, free: Math.max(0, quota - used), used } : { total: null, free: null, used };
    return NextResponse.json(
      {
        scoped: scope.isScoped,
        quotaBytes: user.storageQuotaBytes?.toString() ?? null,
        usedBytes: usage.committedBytes.toString(),
        pendingUploadBytes: usage.pendingUploadBytes.toString(),
        media,
      },
      { headers: { "Cache-Control": "private, max-age=30" } }
    );
  }

  const media = await disk(MEDIA_ROOT);
  return NextResponse.json({ scoped: false, media }, { headers: { "Cache-Control": "private, max-age=60" } });
});
