/**
 * POST /api/backups/snapshots/:id/download — stream decrypted, decompressed,
 * SHA-256-verified snapshot file(s) directly to the user's PC or smartphone.
 *
 * Accepts `{ relativePath?, passphrase? }` via POST body (never query strings
 * so passphrases are never logged in access logs or browser history).
 * - Single file: streams directly with Content-Length + attachment header.
 * - Folder / full snapshot: streams ZIP64 (store mode, bounded 2-pack RAM cache).
 */
import crypto from "crypto";
import archiver from "archiver";
import { PassThrough, Readable } from "stream";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict, notFound } from "@/lib/http";
import { contentDisposition } from "@/lib/send-file";
import { sanitizeLocalFilename } from "@/lib/gdrive/names";
import { decryptAndDecompressChunk, readVaultPackWithRecovery, resolveVaultDekForDownload } from "@/lib/backup/reader";
import { HttpError } from "@/lib/http-errors";

type Ctx = { params: Promise<{ id: string }> };

const MAX_ZIP_PER_USER = Math.max(1, Math.min(10, parseInt(process.env.LOOM_MAX_ZIP_PER_USER ?? "", 10) || 2));
const MAX_ZIP_GLOBAL = Math.max(2, Math.min(32, parseInt(process.env.LOOM_MAX_ZIP_GLOBAL ?? "", 10) || 6));
const gz = globalThis as unknown as { __loomActiveZips?: Map<string, number> };
const activeZips = (gz.__loomActiveZips ??= new Map<string, number>());
function bumpZip(key: string, delta: number) {
  const n = (activeZips.get(key) ?? 0) + delta;
  if (n <= 0) activeZips.delete(key);
  else activeZips.set(key, n);
}

function hasDotDot(p: string): boolean {
  return p.replace(/\\/g, "/").split("/").some((seg) => seg === "..");
}

function assertSameOriginForForm(req: Request): void {
  const sfs = req.headers.get("sec-fetch-site");
  if (sfs && sfs !== "same-origin" && sfs !== "none") {
    throw new HttpError(403, "Cross-origin download form rejected");
  }
  const origin = req.headers.get("origin");
  if (origin) {
    try {
      const originHost = new URL(origin).host;
      const reqHost = req.headers.get("x-forwarded-host")?.split(",")[0].trim() || req.headers.get("host") || "";
      if (reqHost && originHost !== reqHost) {
        throw new HttpError(403, "Cross-origin download form rejected");
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(403, "Invalid Origin header");
    }
  }
}

async function fetchChunksBySha(repositoryId: string, hashes: string[]) {
  const unique = [...new Set(hashes)];
  const map = new Map<string, Awaited<ReturnType<typeof prisma.backupChunk.findMany>>[number]>();
  for (let i = 0; i < unique.length; i += 1000) {
    const slice = unique.slice(i, i + 1000);
    const rows = await prisma.backupChunk.findMany({ where: { repositoryId, sha256: { in: slice } } });
    for (const r of rows) map.set(r.sha256, r);
  }
  return map;
}

export const POST = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const isCheck = req.nextUrl.searchParams.get("check") === "1";

  let relativePath = "";
  let passphrase = "";
  const ct = req.headers.get("content-type") ?? "";
  if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {
    assertSameOriginForForm(req);
    const fd = await req.formData();
    const raw = String(fd.get("payload") ?? "");
    try {
      const parsed = JSON.parse(raw) as { relativePath?: unknown; passphrase?: unknown };
      relativePath = typeof parsed.relativePath === "string" ? parsed.relativePath : "";
      passphrase = typeof parsed.passphrase === "string" ? parsed.passphrase : "";
    } catch {
      throw badRequest("Invalid download request payload");
    }
  } else {
    const body = await readJson<{ relativePath?: unknown; passphrase?: unknown }>(req).catch(() => ({} as { relativePath?: unknown; passphrase?: unknown }));
    relativePath = typeof body.relativePath === "string" ? body.relativePath : "";
    passphrase = typeof body.passphrase === "string" ? body.passphrase : "";
  }

  relativePath = relativePath.replace(/^\/+|\/+$/g, "");
  if (hasDotDot(relativePath)) throw badRequest("Invalid path: '..' segments are not allowed.");

  const snap = await prisma.backupSnapshot.findUnique({ where: { id }, include: { repository: true } });
  if (!snap) throw notFound("Snapshot not found");
  if (snap.status !== "COMPLETE" && snap.status !== "DEGRADED") {
    throw conflict(`Cannot download from a snapshot in status ${snap.status}.`);
  }

  let dek: Buffer | null;
  try {
    dek = resolveVaultDekForDownload(snap.repository, passphrase || undefined);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }

  const entryWhere = {
    snapshotId: snap.id,
    type: "FILE" as const,
    ...(relativePath ? { OR: [{ relativePath }, { relativePath: { startsWith: relativePath + "/" } }] } : {}),
  };
  const entryAgg = await prisma.backupSnapshotEntry.aggregate({
    where: entryWhere,
    _count: { _all: true },
    _sum: { size: true },
  });
  const fileCount = entryAgg._count._all;
  if (fileCount === 0) throw notFound("No files found in snapshot at that path");

  if (isCheck) {
    return NextResponse.json({
      ok: true,
      fileCount,
      totalBytes: (entryAgg._sum.size ?? BigInt(0)).toString(),
    });
  }

  void prisma.auditLog
    .create({
      data: {
        userId: owner.id,
        action: "BACKUP_DOWNLOAD_DEVICE",
        details: { snapshotId: snap.id, relativePath: relativePath || "/", fileCount },
      },
    })
    .catch(() => {});

  const packCache = new Map<string, Buffer>();
  const getPack = async (packId: string, signal?: AbortSignal) => {
    const hit = packCache.get(packId);
    if (hit) return hit;
    const buf = await readVaultPackWithRecovery(packId, signal);
    if (packCache.size >= 2) packCache.clear();
    packCache.set(packId, buf);
    return buf;
  };

  // Single file: direct streaming download with SHA-256 verification.
  const firstEntry = await prisma.backupSnapshotEntry.findFirst({ where: entryWhere, orderBy: { relativePath: "asc" } });
  if (fileCount === 1 && firstEntry && firstEntry.relativePath === relativePath) {
    const file = firstEntry;
    const refs = (file.chunkHashes as { h: string; s: number }[]) ?? [];
    const chunkMap = await fetchChunksBySha(snap.repositoryId, refs.map((r) => r.h));
    const safeName = sanitizeLocalFilename(file.name);
    const hasher = crypto.createHash("sha256");

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (const ref of refs) {
            if (req.signal.aborted) break;
            const meta = chunkMap.get(ref.h);
            if (!meta?.packId) throw new Error(`Missing chunk pack for ${ref.h}`);
            const packBuf = await getPack(meta.packId, req.signal);
            const raw = decryptAndDecompressChunk(packBuf.subarray(meta.packOffset, meta.packOffset + meta.packLength), dek, meta.nonce, meta.compression);
            const sha = crypto.createHash("sha256").update(raw).digest("hex");
            if (sha !== ref.h) throw new Error(`Chunk integrity mismatch for ${ref.h}`);
            hasher.update(raw);
            controller.enqueue(new Uint8Array(raw));
          }
          const finalDigest = hasher.digest("hex");
          if (!req.signal.aborted && file.sha256 && finalDigest !== file.sha256) {
            controller.error(new Error("File SHA-256 verification failed"));
            return;
          }
          controller.close();
        } catch (err) {
          controller.error(err);
        } finally {
          packCache.clear();
        }
      },
      cancel() {
        packCache.clear();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": contentDisposition("attachment", safeName),
        "Content-Length": file.size.toString(),
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  }

  // Enforce matching ZIP concurrency limits to protect low-RAM hosts.
  if ((activeZips.get(owner.id) ?? 0) >= MAX_ZIP_PER_USER || (activeZips.get("*") ?? 0) >= MAX_ZIP_GLOBAL) {
    throw new HttpError(429, "Too many ZIP downloads at once — wait for one to finish", { retryAfter: 5 });
  }
  bumpZip(owner.id, 1);
  bumpZip("*", 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    bumpZip(owner.id, -1);
    bumpZip("*", -1);
  };

  // Multiple files / folder: streaming ZIP64 (store mode, bounded memory, cursor-paginated).
  const baseName = relativePath ? relativePath.split("/").pop() || "backup" : snap.repository.name;
  const zipName = sanitizeLocalFilename(`${baseName}-snapshot.zip`);
  const archive = archiver("zip", { zlib: { level: 0 } });
  const pass = new PassThrough();
  let aborted = false;
  let activeEntryStream: PassThrough | null = null;
  const stop = (err?: Error) => {
    if (aborted) return;
    aborted = true;
    release();
    if (activeEntryStream && !activeEntryStream.destroyed) activeEntryStream.destroy(err);
    activeEntryStream = null;
    archive.abort();
    if (!pass.destroyed) pass.destroy(err);
    packCache.clear();
  };
  archive.on("warning", (err) => console.warn("[backup-zip] warning:", err.message));
  archive.on("error", (err) => {
    console.error("[backup-zip] error:", err.message);
    stop(err);
  });
  pass.once("close", release);
  pass.once("end", release);
  pass.once("error", () => stop());
  archive.pipe(pass);
  req.signal.addEventListener("abort", () => stop(), { once: true });

  const stripPrefix = relativePath ? `${relativePath}/` : "";
  void (async () => {
    try {
      let cursor: string | undefined;
      while (!aborted && !req.signal.aborted) {
        const batch = await prisma.backupSnapshotEntry.findMany({
          where: entryWhere,
          orderBy: [{ relativePath: "asc" }, { id: "asc" }],
          take: 250,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        if (batch.length === 0) break;
        cursor = batch[batch.length - 1].id;

        for (const file of batch) {
          if (aborted || req.signal.aborted) break;
          const rawZipPath = stripPrefix && file.relativePath.startsWith(stripPrefix)
            ? file.relativePath.slice(stripPrefix.length)
            : file.relativePath;
          const zipPath = rawZipPath
            .replace(/\\/g, "/")
            .split("/")
            .filter((seg) => seg && seg !== "." && seg !== "..")
            .map((seg) => sanitizeLocalFilename(seg))
            .join("/") || sanitizeLocalFilename(file.name);
          const refs = (file.chunkHashes as { h: string; s: number }[]) ?? [];
          const chunkMap = await fetchChunksBySha(snap.repositoryId, refs.map((r) => r.h));

          // Verify whole-file SHA-256 BEFORE finalizing small/medium files; stream large files with abort-on-mismatch.
          const entryStream = new PassThrough();
          activeEntryStream = entryStream;
          archive.append(entryStream, { name: zipPath, date: file.modifiedAt ?? undefined, store: true });
          const hasher = crypto.createHash("sha256");
          const waitDrain = (s: PassThrough) =>
            new Promise<boolean>((resolve) => {
              if (aborted || s.destroyed) return resolve(false);
              const done = (ok: boolean) => {
                s.off("drain", onDrain);
                s.off("close", onClose);
                s.off("error", onClose);
                resolve(ok);
              };
              const onDrain = () => done(true);
              const onClose = () => done(false);
              s.once("drain", onDrain);
              s.once("close", onClose);
              s.once("error", onClose);
            });

          for (const ref of refs) {
            if (aborted || req.signal.aborted) break;
            const meta = chunkMap.get(ref.h);
            if (!meta?.packId) throw new Error(`Missing chunk pack for ${ref.h}`);
            const packBuf = await getPack(meta.packId, req.signal);
            const raw = decryptAndDecompressChunk(packBuf.subarray(meta.packOffset, meta.packOffset + meta.packLength), dek, meta.nonce, meta.compression);
            const sha = crypto.createHash("sha256").update(raw).digest("hex");
            if (sha !== ref.h) throw new Error(`Chunk integrity mismatch for ${ref.h}`);
            hasher.update(raw);
            if (!entryStream.write(raw)) {
              const ok = await waitDrain(entryStream);
              if (!ok) break;
            }
          }
          const digest = hasher.digest("hex");
          if (!aborted && !req.signal.aborted && file.sha256 && digest !== file.sha256) {
            throw new Error(`File SHA-256 verification failed for ${file.relativePath}`);
          }
          entryStream.end();
          activeEntryStream = null;
        }
      }
      if (!aborted && !req.signal.aborted) {
        await archive.finalize();
      }
    } catch (err) {
      stop(err as Error);
    } finally {
      packCache.clear();
      release();
    }
  })();

  return new Response(Readable.toWeb(pass) as ReadableStream, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": contentDisposition("attachment", zipName),
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
});
