/**
 * GET    /api/gdrive/hygiene — Owner summary of /cache/gdrive size & unfinished upload sessions
 * DELETE /api/gdrive/hygiene?target=sessions|cache — abort stale Drive sessions on Google & purge cache
 */
import fs from "fs/promises";
import path from "path";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, toJson } from "@/lib/http";
import { CACHE_ROOT } from "@/lib/cache-access";
import { decryptSecret } from "@/lib/gdrive/crypto";
import { abortResumableUpload } from "@/lib/gdrive/client";
import { stopDriveHlsForAccount } from "@/lib/gdrive/hls-bridge";

export const dynamic = "force-dynamic";

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else if (e.isFile()) {
      const st = await fs.stat(p).catch(() => null);
      if (st) total += st.size;
    }
  }
  return total;
}

export const GET = route(async () => {
  await requireOwner();
  const gdCache = path.join(CACHE_ROOT, "gdrive");
  const [cacheBytes, sessions] = await Promise.all([
    dirSize(gdCache),
    prisma.gDriveUploadSession.findMany({
      where: { status: { in: ["ACTIVE", "FAILED", "CANCELLED"] } },
      select: { id: true, driveAccountId: true, name: true, size: true, received: true, status: true, updatedAt: true, expiresAt: true },
      orderBy: { updatedAt: "desc" },
      take: 100,
    }),
  ]);
  return NextResponse.json(
    toJson({
      cacheBytes: String(cacheBytes),
      sessionCount: sessions.length,
      sessions,
    })
  );
});

export const DELETE = route(async (req) => {
  const owner = await requireOwner();
  const target = req.nextUrl.searchParams.get("target") || "sessions";
  if (target === "cache") {
    const accounts = await prisma.googleDriveAccount.findMany({ select: { id: true } });
    for (const a of accounts) stopDriveHlsForAccount(a.id);
    const gdCache = path.join(CACHE_ROOT, "gdrive");
    for (const sub of ["thumbs", "videos"]) {
      await fs.rm(path.join(gdCache, sub), { recursive: true, force: true }).catch(() => {});
    }
    await prisma.gDriveMediaMeta.deleteMany({});
    await prisma.auditLog.create({ data: { userId: owner.id, action: "GDRIVE_CACHE_PURGED", details: {} } });
    return NextResponse.json({ clearedCache: true });
  }

  // Clean expired OAuth states alongside stale upload sessions.
  await prisma.gDriveOAuthState.deleteMany({ where: { expiresAt: { lt: new Date() } } }).catch(() => {});

  // Only abort FAILED/CANCELLED sessions or ACTIVE sessions idle for >= 1 hour so in-flight uploads aren't killed.
  const idleCutoff = new Date(Date.now() - 3_600_000);
  const stale = await prisma.gDriveUploadSession.findMany({
    where: {
      OR: [
        { status: { in: ["FAILED", "CANCELLED"] } },
        { status: "ACTIVE", updatedAt: { lt: idleCutoff } },
      ],
    },
    select: { id: true, driveAccountId: true, status: true, resumableUriEnc: true, encrypted: true },
  });
  let aborted = 0;
  for (const s of stale) {
    // Re-check atomically so a session that resumed concurrently is never aborted/deleted.
    const claimed = await prisma.gDriveUploadSession.deleteMany({
      where: {
        id: s.id,
        OR: [
          { status: { in: ["FAILED", "CANCELLED"] } },
          { status: "ACTIVE", updatedAt: { lt: idleCutoff } },
        ],
      },
    });
    if (claimed.count === 0) continue;
    const raw = decryptSecret(s.resumableUriEnc, "gdrive-resumable-uri");
    if (raw) {
      let uri = raw;
      if (s.encrypted) {
        try {
          uri = (JSON.parse(raw) as { uri: string }).uri;
        } catch {
          uri = "";
        }
      }
      if (uri) await abortResumableUpload(s.driveAccountId, uri);
    }
    aborted++;
  }
  await prisma.auditLog.create({ data: { userId: owner.id, action: "GDRIVE_SESSIONS_CLEANED", details: { aborted } } });
  return NextResponse.json({ aborted });
});
