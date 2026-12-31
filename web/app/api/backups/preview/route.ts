/**
 * POST /api/backups/preview — Owner-only dry-run walk returning exact file count,
 * total bytes, missing include paths, and unmounted-media status before saving/running
 * a backup policy. Metadata only (never reads file contents, gentle on external SSD).
 */
import fs from "fs/promises";
import path from "path";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, notFound, toJson } from "@/lib/http";
import { MEDIA_ROOT } from "@/lib/path-security";
import { matchesExclude } from "@/lib/backup/policy";
import { getStorageMountStatus } from "@/lib/storage-health";
import { ensureMediaAwake } from "@/lib/ssd-autopark";

export const dynamic = "force-dynamic";

/** Zero-SSD-I/O Postgres estimate for an existing policy (instant dry-run summary). */
export const GET = route(async (req) => {
  await requireOwner();
  const policyId = req.nextUrl.searchParams.get("policyId") ?? "";
  if (!policyId) throw badRequest("policyId is required");
  const policy = await prisma.backupPolicy.findUnique({ where: { id: policyId } });
  if (!policy) throw notFound("Backup policy not found");
  const includePaths = Array.isArray(policy.includePaths)
    ? policy.includePaths.filter((x): x is string => typeof x === "string").map((s) => s.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean)
    : [];
  const excludePatterns = Array.isArray(policy.excludePatterns)
    ? policy.excludePatterns.filter((x): x is string => typeof x === "string")
    : [];
  let fileCount = 0;
  let estimatedRawBytes = BigInt(0);
  if (policy.scopeMode === "SELECTED_FOLDERS" && includePaths.length === 0) {
    fileCount = 0;
    estimatedRawBytes = BigInt(0);
  } else if (excludePatterns.length === 0) {
    const fileWhere =
      policy.scopeMode === "SELECTED_FOLDERS"
        ? {
            inTrash: false,
            type: "FILE" as const,
            OR: includePaths.flatMap((p) => [{ relativePath: p }, { relativePath: { startsWith: p + "/" } }]),
          }
        : { inTrash: false, type: "FILE" as const };
    const agg = await prisma.fileNode.aggregate({ where: fileWhere, _count: { _all: true }, _sum: { size: true } });
    fileCount = agg._count._all;
    estimatedRawBytes = agg._sum.size ?? BigInt(0);
  } else {
    const fileWhere =
      policy.scopeMode === "SELECTED_FOLDERS"
        ? {
            inTrash: false,
            type: "FILE" as const,
            OR: includePaths.flatMap((p) => [{ relativePath: p }, { relativePath: { startsWith: p + "/" } }]),
          }
        : { inTrash: false, type: "FILE" as const };
    let cursor: string | undefined;
    while (true) {
      const batch = await prisma.fileNode.findMany({
        where: fileWhere,
        select: { id: true, relativePath: true, size: true },
        orderBy: { id: "asc" },
        take: 1000,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (batch.length === 0) break;
      for (const f of batch) {
        if (matchesExclude(f.relativePath, excludePatterns)) continue;
        fileCount++;
        estimatedRawBytes += f.size ?? BigInt(0);
      }
      cursor = batch[batch.length - 1].id;
    }
  }
  const prevSnap = await prisma.backupSnapshot.findFirst({
    where: { policyId: policy.id, status: { in: ["COMPLETE", "DEGRADED"] } },
    orderBy: { createdAt: "desc" },
    select: { rawBytes: true, fileCount: true },
  });
  const deltaHintBytes = prevSnap && estimatedRawBytes > prevSnap.rawBytes ? estimatedRawBytes - prevSnap.rawBytes : BigInt(0);
  return NextResponse.json(
    toJson({
      source: "postgres",
      fileCount,
      estimatedRawBytes: estimatedRawBytes.toString(),
      previousSnapshotBytes: (prevSnap?.rawBytes ?? BigInt(0)).toString(),
      estimatedDeltaBytes: deltaHintBytes.toString(),
    })
  );
});

const MAX_PREVIEW_ENTRIES = 100_000;

const IGNORED_PREVIEW_NAMES = new Set([
  "$RECYCLE.BIN",
  "System Volume Information",
  ".Trashes",
  ".Spotlight-V100",
  ".fseventsd",
  ".TemporaryItems",
  ".DS_Store",
  "RECYCLER",
  "FOUND.000",
  ".tmp-upload",
  ".LoomTrash",
  "@eaDir",
  "lost+found",
]);
const isIgnoredPreviewName = (name: string) =>
  IGNORED_PREVIEW_NAMES.has(name) ||
  name.startsWith("._") ||
  name.startsWith(".loom-tmp-") ||
  name.startsWith(".loom-rename-") ||
  name.startsWith(".loom-edit-");

async function walkCount(
  relDir: string,
  excludePatterns: string[],
  acc: { files: number; dirs: number; bytes: bigint; truncated: boolean }
) {
  if (acc.files + acc.dirs >= MAX_PREVIEW_ENTRIES) {
    acc.truncated = true;
    return;
  }
  const absDir = path.join(MEDIA_ROOT, relDir);
  let entries;
  try {
    entries = await fs.readdir(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (acc.files + acc.dirs >= MAX_PREVIEW_ENTRIES) {
      acc.truncated = true;
      return;
    }
    if (isIgnoredPreviewName(e.name)) continue;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    if (matchesExclude(rel, excludePatterns)) continue;
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      acc.dirs++;
      await walkCount(rel, excludePatterns, acc);
    } else if (e.isFile()) {
      const st = await fs.lstat(path.join(MEDIA_ROOT, rel)).catch(() => null);
      if (st && st.isFile()) {
        acc.files++;
        acc.bytes += BigInt(st.size);
      }
    }
  }
}

export const POST = route(async (req) => {
  await requireOwner();
  const body = await readJson<{
    scopeMode?: unknown;
    includePaths?: unknown;
    excludePatterns?: unknown;
  }>(req);

  const scopeMode = body.scopeMode === "SELECTED_FOLDERS" ? "SELECTED_FOLDERS" : "FULL_LIBRARY";
  const includePaths = Array.isArray(body.includePaths)
    ? body.includePaths.filter((x): x is string => typeof x === "string").map((s) => s.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean)
    : [];
  const excludePatterns = Array.isArray(body.excludePatterns)
    ? body.excludePatterns.filter((x): x is string => typeof x === "string")
    : [".LoomTrash/**", ".tmp-upload/**", "**/.loom-tmp-*"];

  await ensureMediaAwake({ reason: "backup-preview" });
  const mountStatus = await getStorageMountStatus({ includeWriters: false });
  if (mountStatus.mediaMountWarning) {
    return NextResponse.json(
      toJson({
        mediaMountWarning: true,
        warningReason: mountStatus.warningReason,
        fileCount: 0,
        dirCount: 0,
        totalRawBytes: "0",
        missingPaths: includePaths,
        truncated: false,
      })
    );
  }

  const acc = { files: 0, dirs: 0, bytes: BigInt(0), truncated: false };
  const missingPaths: string[] = [];

  if (scopeMode === "SELECTED_FOLDERS") {
    for (const clean of includePaths) {
      const resolved = path.resolve(MEDIA_ROOT, clean);
      if (!resolved.startsWith(path.resolve(MEDIA_ROOT) + path.sep)) {
        missingPaths.push(clean);
        continue;
      }
      const st = await fs.lstat(resolved).catch(() => null);
      if (!st || st.isSymbolicLink()) {
        missingPaths.push(clean);
        continue;
      }
      if (st.isDirectory()) {
        acc.dirs++;
        await walkCount(clean, excludePatterns, acc);
      } else if (st.isFile()) {
        acc.files++;
        acc.bytes += BigInt(st.size);
      }
    }
  } else {
    await walkCount("", excludePatterns, acc);
  }

  return NextResponse.json(
    toJson({
      mediaMountWarning: false,
      warningReason: null,
      fileCount: acc.files,
      dirCount: acc.dirs,
      totalRawBytes: acc.bytes.toString(),
      missingPaths,
      truncated: acc.truncated,
    })
  );
});
