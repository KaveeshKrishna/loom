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
  await requireOwner();
  const target = req.nextUrl.searchParams.get("target") || "sessions";
  if (target === "cache") {
    const gdCache = path.join(CACHE_ROOT, "gdrive");
    await fs.rm(gdCache, { recursive: true, force: true }).catch(() => {});
    await prisma.gDriveMediaMeta.deleteMany({});
    return NextResponse.json({ clearedCache: true });
  }

  const stale = await prisma.gDriveUploadSession.findMany({
    where: { status: { in: ["ACTIVE", "FAILED", "CANCELLED"] } },
    select: { id: true, driveAccountId: true, status: true, resumableUriEnc: true, encrypted: true },
  });
  let aborted = 0;
  for (const s of stale) {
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
    await prisma.gDriveUploadSession.deleteMany({ where: { id: s.id } });
    aborted++;
  }
  return NextResponse.json({ aborted });
});
