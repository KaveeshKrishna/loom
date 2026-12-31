/**
 * GET    /api/gdrive/accounts/:id/upload/sessions/:sid — query committed byte offset (308 recovery)
 * PUT    /api/gdrive/accounts/:id/upload/sessions/:sid?offset=N — relay 256 KiB-aligned chunk to Drive
 *        (encrypts block-by-block on the fly when session.encrypted === true!)
 * DELETE /api/gdrive/accounts/:id/upload/sessions/:sid — abort on Google (`DELETE sessionUri`) & cancel
 */
import crypto from "crypto";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, badRequest, forbidden, notFound } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { gdriveUploadChunkBytes } from "@/lib/gdrive/config";
import { decryptSecret } from "@/lib/gdrive/crypto";
import { abortResumableUpload, deleteDriveFilePermanent, putResumableChunk, queryResumableOffset, refreshDriveQuota } from "@/lib/gdrive/client";
import { publish } from "@/lib/events";
import { serializeDriveFile } from "@/lib/gdrive/serialize";
import { deriveFileKey, encryptLmencBlock, LMENC_ALIGNED_HEADER_BYTES, LMENC_ALIGNED_PLAIN_BLOCK, LMENC_BLOCK_OVERHEAD } from "@/lib/gdrive/e2e-file";

type Ctx = { params: Promise<{ id: string; sid: string }> };

interface EncryptedSessionState {
  uri: string;
  saltHex: string;
  prefixB64: string;
  rawSize: number;
}

function decodeSessionSecret(raw: string, encrypted: boolean): { uri: string; enc?: EncryptedSessionState } {
  if (!encrypted) return { uri: raw };
  const parsed = JSON.parse(raw) as EncryptedSessionState;
  if (!parsed || typeof parsed.uri !== "string" || typeof parsed.saltHex !== "string" || typeof parsed.prefixB64 !== "string") {
    throw badRequest("Corrupted encrypted upload session state");
  }
  return { uri: parsed.uri, enc: parsed };
}

const MAX_CHUNK_BODY_BYTES = 128 * 1024 * 1024; // hard cap against OOM on malformed PUT requests

function encOffsetToPlainOffset(committedEnc: number, rawSize: number): number {
  if (committedEnc <= LMENC_ALIGNED_HEADER_BYTES) return 0;
  const dataBytes = committedEnc - LMENC_ALIGNED_HEADER_BYTES;
  const frameStride = LMENC_ALIGNED_PLAIN_BLOCK + LMENC_BLOCK_OVERHEAD;
  const fullFrames = Math.floor(dataBytes / frameStride);
  return Math.min(rawSize, fullFrames * LMENC_ALIGNED_PLAIN_BLOCK);
}

async function loadOwnedSession(userId: string, isOwner: boolean, accountId: string, sid: string) {
  const s = await prisma.gDriveUploadSession.findFirst({ where: { id: sid, driveAccountId: accountId } });
  if (!s) throw notFound("Upload session not found");
  if (!isOwner && s.userId !== userId) throw forbidden("Upload session belongs to another user");
  return s;
}

export const GET = route<Ctx>(async (_req, { params }) => {
  const user = await requireUser();
  const { id, sid } = await params;
  const access = await requireDrivePerm(user, id, "upload");
  const s = await loadOwnedSession(user.id, user.role === "OWNER", id, sid);
  await assertInsideDriveRoot(access, s.parentFolderId);
  const raw = decryptSecret(s.resumableUriEnc, "gdrive-resumable-uri");
  if (!raw) throw badRequest("Upload session URI unreadable");
  const decoded = decodeSessionSecret(raw, s.encrypted);
  const committedEnc = s.status === "COMPLETED" ? Number(s.size) : await queryResumableOffset(id, decoded.uri, Number(s.size));
  const received = decoded.enc ? encOffsetToPlainOffset(committedEnc, decoded.enc.rawSize) : committedEnc;
  const size = decoded.enc ? decoded.enc.rawSize : Number(s.size);
  return NextResponse.json({
    sessionId: s.id,
    status: s.status,
    received,
    size,
    chunkSize: s.encrypted ? LMENC_ALIGNED_PLAIN_BLOCK : gdriveUploadChunkBytes(),
    encrypted: s.encrypted,
    resultFileId: s.resultFileId,
  });
});

export const PUT = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id, sid } = await params;
  const access = await requireDrivePerm(user, id, "upload");
  const s = await loadOwnedSession(user.id, user.role === "OWNER", id, sid);
  await assertInsideDriveRoot(access, s.parentFolderId);
  if (s.status !== "ACTIVE") throw badRequest(`Upload session is ${s.status.toLowerCase()}`);

  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_CHUNK_BODY_BYTES) {
    throw badRequest(`Upload chunk exceeds ${Math.round(MAX_CHUNK_BODY_BYTES / 1024 ** 2)} MiB limit`);
  }

  const rawSecret = decryptSecret(s.resumableUriEnc, "gdrive-resumable-uri");
  if (!rawSecret) throw badRequest("Upload session expired");
  const decoded = decodeSessionSecret(rawSecret, s.encrypted);

  const offsetParam = req.nextUrl.searchParams.get("offset");
  const plainOffset = offsetParam == null ? (decoded.enc ? encOffsetToPlainOffset(Number(s.received), decoded.enc.rawSize) : Number(s.received)) : parseInt(offsetParam, 10);
  if (!Number.isFinite(plainOffset) || plainOffset < 0) throw badRequest("Invalid offset");

  const plainBuf = await (async () => {
    if (!req.body) return Buffer.alloc(0);
    const reader = req.body.getReader();
    const parts: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > MAX_CHUNK_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          throw badRequest(`Upload chunk exceeds ${Math.round(MAX_CHUNK_BODY_BYTES / 1024 ** 2)} MiB limit`);
        }
        parts.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(parts, total);
  })();
  const totalEnc = Number(s.size);

  let uploadData: Buffer = plainBuf;
  let uploadStart = plainOffset;
  let uploadMime = s.mimeType;

  if (decoded.enc) {
    uploadMime = "application/octet-stream";
    if (plainOffset % LMENC_ALIGNED_PLAIN_BLOCK !== 0) {
      throw badRequest(`Encrypted upload chunks must align to ${LMENC_ALIGNED_PLAIN_BLOCK} bytes`);
    }
    if (decoded.enc.rawSize > 0 && plainBuf.length === 0) {
      throw badRequest("Empty chunk is not valid for a non-empty encrypted upload");
    }
    if (plainBuf.length > LMENC_ALIGNED_PLAIN_BLOCK) {
      throw badRequest(`Encrypted upload chunk exceeds ${LMENC_ALIGNED_PLAIN_BLOCK} bytes`);
    }
    if (plainOffset + plainBuf.length < decoded.enc.rawSize && plainBuf.length !== LMENC_ALIGNED_PLAIN_BLOCK) {
      throw badRequest(`Non-final encrypted upload chunks must be exactly ${LMENC_ALIGNED_PLAIN_BLOCK} bytes`);
    }
    if (plainOffset + plainBuf.length > decoded.enc.rawSize) {
      throw badRequest("Encrypted upload chunk extends beyond declared file size");
    }
    const key = deriveFileKey(Buffer.from(decoded.enc.saltHex, "hex"));
    const blockIdx = Math.floor(plainOffset / LMENC_ALIGNED_PLAIN_BLOCK);
    const frameStride = LMENC_ALIGNED_PLAIN_BLOCK + LMENC_BLOCK_OVERHEAD;

    if (decoded.enc.rawSize === 0) {
      uploadData = Buffer.from(decoded.enc.prefixB64, "base64");
      uploadStart = 0;
    } else if (blockIdx === 0) {
      const prefix = Buffer.from(decoded.enc.prefixB64, "base64");
      const frame = encryptLmencBlock(key, 0, plainBuf);
      uploadData = Buffer.concat([prefix, frame]);
      uploadStart = 0;
    } else {
      uploadData = encryptLmencBlock(key, blockIdx, plainBuf);
      uploadStart = LMENC_ALIGNED_HEADER_BYTES + blockIdx * frameStride;
    }
  } else if (plainOffset + plainBuf.length > totalEnc) {
    throw badRequest("Upload chunk extends beyond declared file size");
  }

  const result = await putResumableChunk(id, decoded.uri, {
    data: uploadData,
    start: uploadStart,
    total: totalEnc,
    mimeType: uploadMime,
  });

  if (result.done) {
    // Verify size & optional MD5 integrity before marking complete.
    // NEVER permanently delete pre-existing Drive files updated in place (`replacedExisting`).
    const discardOnBadIntegrity = () =>
      s.replacedExisting ? Promise.resolve() : deleteDriveFilePermanent(id, result.file.id).catch(() => {});

    const actualSize = result.file.size ? Number(result.file.size) : totalEnc;
    if (actualSize !== totalEnc) {
      await discardOnBadIntegrity();
      await prisma.gDriveUploadSession.update({ where: { id: s.id }, data: { status: "FAILED" } });
      throw badRequest(`Drive upload size mismatch (expected ${totalEnc}, got ${actualSize})`);
    }
    if (!s.encrypted && s.expectedMd5 && result.file.md5Checksum && result.file.md5Checksum.toLowerCase() !== s.expectedMd5) {
      await discardOnBadIntegrity();
      await prisma.gDriveUploadSession.update({ where: { id: s.id }, data: { status: "FAILED" } });
      throw badRequest("Drive upload MD5 checksum mismatch — upload marked failed");
    }
    if (!s.encrypted && plainOffset === 0 && plainBuf.length === totalEnc && result.file.md5Checksum) {
      const md5 = crypto.createHash("md5").update(plainBuf).digest("hex");
      if (result.file.md5Checksum.toLowerCase() !== md5) {
        await discardOnBadIntegrity();
        await prisma.gDriveUploadSession.update({ where: { id: s.id }, data: { status: "FAILED" } });
        throw badRequest("Drive upload MD5 mismatch — upload marked failed");
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.gDriveUploadSession.update({
        where: { id: s.id },
        data: { status: "COMPLETED", received: BigInt(totalEnc), resultFileId: result.file.id },
      });
      if (s.batchId && !s.replacedExisting) {
        await tx.gDriveBatchArtifact.create({
          data: {
            driveAccountId: id,
            userId: user.id,
            batchId: s.batchId,
            kind: "FILE",
            driveFileId: result.file.id,
          },
        });
      }
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "GDRIVE_UPLOAD",
          details: { driveAccountId: id, fileId: result.file.id, name: s.name, size: decoded.enc ? decoded.enc.rawSize : totalEnc, encrypted: s.encrypted },
        },
      });
    });

    void refreshDriveQuota(id).catch(() => {});
    void publish({ type: "changed", dirs: ["__gdrive__"], userId: user.id });
    const reportedTotal = decoded.enc ? decoded.enc.rawSize : totalEnc;
    return NextResponse.json({ done: true, received: reportedTotal, file: serializeDriveFile(result.file, access) });
  }

  await prisma.gDriveUploadSession.update({
    where: { id: s.id },
    data: { received: BigInt(result.committedEnd) },
  });
  const reportedRecv = decoded.enc ? encOffsetToPlainOffset(result.committedEnd, decoded.enc.rawSize) : result.committedEnd;
  return NextResponse.json({ done: false, received: reportedRecv });
});

export const DELETE = route<Ctx>(async (_req, { params }) => {
  const user = await requireUser();
  const { id, sid } = await params;
  const access = await requireDrivePerm(user, id, "upload");
  const s = await loadOwnedSession(user.id, user.role === "OWNER", id, sid);
  await assertInsideDriveRoot(access, s.parentFolderId);
  if (s.status !== "COMPLETED") {
    const raw = decryptSecret(s.resumableUriEnc, "gdrive-resumable-uri");
    if (raw) {
      const { uri } = decodeSessionSecret(raw, s.encrypted);
      await abortResumableUpload(id, uri);
    }
  }
  await prisma.gDriveUploadSession.update({ where: { id: s.id }, data: { status: "CANCELLED" } });
  return NextResponse.json({ success: true });
});
