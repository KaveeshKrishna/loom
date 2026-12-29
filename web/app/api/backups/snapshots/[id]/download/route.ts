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

type Ctx = { params: Promise<{ id: string }> };

function hasDotDot(p: string): boolean {
  return p.replace(/\\/g, "/").split("/").some((seg) => seg === "..");
}

export const POST = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;

  let relativePath = "";
  let passphrase = "";
  const ct = req.headers.get("content-type") ?? "";
  if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {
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

  const entries = await prisma.backupSnapshotEntry.findMany({
    where: {
      snapshotId: snap.id,
      type: "FILE",
      ...(relativePath ? { OR: [{ relativePath }, { relativePath: { startsWith: relativePath + "/" } }] } : {}),
    },
    orderBy: { relativePath: "asc" },
  });
  if (entries.length === 0) throw notFound("No files found in snapshot at that path");

  void prisma.auditLog
    .create({
      data: {
        userId: owner.id,
        action: "BACKUP_DOWNLOAD_DEVICE",
        details: { snapshotId: snap.id, relativePath: relativePath || "/", fileCount: entries.length },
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
  if (entries.length === 1 && entries[0].relativePath === relativePath) {
    const file = entries[0];
    const refs = (file.chunkHashes as { h: string; s: number }[]) ?? [];
    const chunkRows = await prisma.backupChunk.findMany({
      where: { repositoryId: snap.repositoryId, sha256: { in: [...new Set(refs.map((r) => r.h))] } },
    });
    const chunkMap = new Map(chunkRows.map((c) => [c.sha256, c]));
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

  // Multiple files / folder: streaming ZIP64 (level 0 store, bounded memory).
  const baseName = relativePath ? relativePath.split("/").pop() || "backup" : snap.repository.name;
  const zipName = sanitizeLocalFilename(`${baseName}-snapshot.zip`);
  const archive = archiver("zip", { zlib: { level: 0 } });
  const pass = new PassThrough();
  archive.pipe(pass);
  req.signal.addEventListener("abort", () => {
    archive.abort();
    pass.destroy();
    packCache.clear();
  }, { once: true });

  const stripPrefix = relativePath ? `${relativePath}/` : "";
  void (async () => {
    try {
      for (const file of entries) {
        if (req.signal.aborted) break;
        const zipPath = stripPrefix && file.relativePath.startsWith(stripPrefix)
          ? file.relativePath.slice(stripPrefix.length)
          : file.relativePath;
        const refs = (file.chunkHashes as { h: string; s: number }[]) ?? [];
        const chunkRows = await prisma.backupChunk.findMany({
          where: { repositoryId: snap.repositoryId, sha256: { in: [...new Set(refs.map((r) => r.h))] } },
        });
        const chunkMap = new Map(chunkRows.map((c) => [c.sha256, c]));
        const entryStream = new PassThrough();
        archive.append(entryStream, { name: zipPath, date: file.modifiedAt ?? undefined });
        const hasher = crypto.createHash("sha256");
        for (const ref of refs) {
          if (req.signal.aborted) break;
          const meta = chunkMap.get(ref.h);
          if (!meta?.packId) throw new Error(`Missing chunk pack for ${ref.h}`);
          const packBuf = await getPack(meta.packId, req.signal);
          const raw = decryptAndDecompressChunk(packBuf.subarray(meta.packOffset, meta.packOffset + meta.packLength), dek, meta.nonce, meta.compression);
          const sha = crypto.createHash("sha256").update(raw).digest("hex");
          if (sha !== ref.h) throw new Error(`Chunk integrity mismatch for ${ref.h}`);
          hasher.update(raw);
          if (!entryStream.write(raw)) await new Promise<void>((r) => entryStream.once("drain", r));
        }
        entryStream.end();
        const digest = hasher.digest("hex");
        if (!req.signal.aborted && file.sha256 && digest !== file.sha256) {
          throw new Error(`File SHA-256 verification failed for ${file.relativePath}`);
        }
      }
      await archive.finalize();
    } catch (err) {
      pass.destroy(err as Error);
    } finally {
      packCache.clear();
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
