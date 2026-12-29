/**
 * scanner/src/backup/e2e-file.ts — `LMENC01` header & block encryptor matching
 * `web/lib/gdrive/e2e-file.ts` byte-for-byte so files restored with
 * "Re-encrypt as .lmenc" stream & seek seamlessly inside `/drive`.
 */

import crypto from "crypto";

export const LMENC_MAGIC = Buffer.from("LMENC01");
export const LMENC_ALIGNED_PLAIN_BLOCK = 4 * 1024 * 1024 - 28; // exact 4 MiB encrypted frame
export const LMENC_ALIGNED_HEADER_BYTES = 256 * 1024;
export const LMENC_BLOCK_OVERHEAD = 12 + 16;
export const LMENC_FIXED_PREFIX = 7 + 16 + 12 + 16 + 4;

function masterDriveFileSecret(): Buffer {
  const dedicated = process.env.LOOM_GDRIVE_ENCRYPTION_KEY?.trim();
  if (dedicated && dedicated.length >= 16) return Buffer.from(dedicated, "utf8");
  const authSecret = process.env.BETTER_AUTH_SECRET;
  if (authSecret && authSecret !== "generate_a_long_random_secret_here") {
    return Buffer.from(authSecret, "utf8");
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("LOOM_GDRIVE_ENCRYPTION_KEY or BETTER_AUTH_SECRET must be set in production");
  }
  return Buffer.from("development-only-secret-do-not-use-in-production-000", "utf8");
}

export function buildLmencStorageName(): string {
  return `loom-${crypto.randomBytes(8).toString("hex")}.lmenc`;
}

export function lmencCiphertextSize(headerLen: number, rawSize: number, blockSize = LMENC_ALIGNED_PLAIN_BLOCK): number {
  if (rawSize === 0) return headerLen;
  return headerLen + rawSize + Math.ceil(rawSize / blockSize) * LMENC_BLOCK_OVERHEAD;
}

export function buildAlignedLmencHeader(meta: { name: string; mimeType: string; rawSize: number }): {
  prefix: Buffer;
  key: Buffer;
  blockSize: number;
} {
  const blockSize = LMENC_ALIGNED_PLAIN_BLOCK;
  const salt = crypto.randomBytes(16);
  const key = Buffer.from(crypto.hkdfSync("sha256", masterDriveFileSecret(), salt, Buffer.from("loom-gdrive-e2e:file-v1"), 32));
  const rawJson = JSON.stringify({
    v: 1,
    name: meta.name,
    mimeType: meta.mimeType || "application/octet-stream",
    rawSize: meta.rawSize,
    blockSize,
  });
  const targetLen = LMENC_ALIGNED_HEADER_BYTES - LMENC_FIXED_PREFIX;
  if (Buffer.byteLength(rawJson, "utf8") > targetLen) {
    throw new Error("Filename too long for aligned LMENC01 header");
  }
  const padded = Buffer.alloc(targetLen, 0x20);
  padded.write(rawJson, 0, "utf8");
  const hdrIv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, hdrIv);
  cipher.setAAD(Buffer.concat([LMENC_MAGIC, salt]));
  const encHdr = Buffer.concat([cipher.update(padded), cipher.final()]);
  const hdrTag = cipher.getAuthTag();
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(encHdr.length, 0);
  return {
    prefix: Buffer.concat([LMENC_MAGIC, salt, hdrIv, hdrTag, lenBuf, encHdr]),
    key,
    blockSize,
  };
}

export function encryptLmencBlock(key: Buffer, blockIndex: number, plaintext: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const aad = Buffer.alloc(8);
  aad.writeBigUInt64BE(BigInt(blockIndex), 0);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}
