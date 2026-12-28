/**
 * gdrive/e2e-file.ts — optional standalone per-file AES-256-GCM encryption
 * (`LMENC01` container format) for direct Google Drive uploads.
 *
 * Distinct from LoomVault backups (`/backups`):
 *  - LoomVault chunks files with FastCDC, compresses with zstd, encrypts each
 *    chunk with the Vault's dedicated DEK (backed by the Vault's Recovery Key),
 *    and packs/stripes chunks across multiple Drives.
 *  - `LMENC01` wraps a single uploaded file into a self-contained streamable
 *    `.lmenc` file with a domain-separated HKDF subkey (`salt=<per-file random 16B>`,
 *    `info="loom-gdrive-e2e:file-v1"`) derived from `LOOM_GDRIVE_ENCRYPTION_KEY` (or
 *    `BETTER_AUTH_SECRET`). It hides both file contents AND original filename
 *    + MIME type from Google, and supports random-access block decryption
 *    (4 MiB blocks) so Loom can stream/download without buffering whole files.
 *
 * Wire layout:
 *   [0..7]     magic "LMENC01"
 *   [7..23]    16-byte per-file random salt
 *   [23..35]   12-byte header IV
 *   [35..51]   16-byte header GCM auth tag
 *   [51..55]   uint32BE encrypted header length
 *   [55..H]    AES-256-GCM encrypted JSON: { v:1, name, mimeType, rawSize, blockSize }
 *   [H..]      sequence of blocks: [12-byte IV][16-byte tag][ciphertext (<= blockSize)]
 */

import crypto from "crypto";

export const LMENC_MAGIC = Buffer.from("LMENC01");
export const LMENC_EXT = ".lmenc";
export const LMENC_BLOCK_SIZE = 4 * 1024 * 1024; // 4 MiB plaintext per block (standard)
export const LMENC_ALIGNED_PLAIN_BLOCK = 4 * 1024 * 1024 - 28; // 4,194,276 B plaintext -> EXACT 4 MiB encrypted frame!
export const LMENC_ALIGNED_HEADER_BYTES = 256 * 1024; // EXACT 256 KiB aligned prefix for resumable Google uploads
export const LMENC_BLOCK_OVERHEAD = 12 + 16; // iv + tag
export const LMENC_STRIDE = LMENC_BLOCK_SIZE + LMENC_BLOCK_OVERHEAD;
export const LMENC_FIXED_PREFIX = 7 + 16 + 12 + 16 + 4; // 55 bytes

export interface LmencHeader {
  v: 1;
  name: string;
  mimeType: string;
  rawSize: number;
  blockSize: number;
}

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

export function deriveFileKey(salt: Buffer, secretOverride?: Buffer): Buffer {
  const ikm = secretOverride ?? masterDriveFileSecret();
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("loom-gdrive-e2e:file-v1"), 32));
}

export function isLmencName(name: string): boolean {
  return name.toLowerCase().endsWith(LMENC_EXT);
}

/** Deterministic encrypted Drive filename (hides original name from Google). */
export function buildLmencStorageName(): string {
  return `loom-${crypto.randomBytes(8).toString("hex")}${LMENC_EXT}`;
}

/** Compute exact encrypted byte size for a plaintext file of `rawSize`. */
export function buildLmencHeaderBytes(meta: { name: string; mimeType: string; rawSize: number; blockSize?: number }): {
  prefix: Buffer;
  salt: Buffer;
  key: Buffer;
  blockSize: number;
} {
  const blockSize = meta.blockSize ?? LMENC_BLOCK_SIZE;
  const salt = crypto.randomBytes(16);
  const key = deriveFileKey(salt);
  const headerJson = Buffer.from(
    JSON.stringify({ v: 1, name: meta.name, mimeType: meta.mimeType || "application/octet-stream", rawSize: meta.rawSize, blockSize }),
    "utf8"
  );
  const hdrIv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, hdrIv);
  cipher.setAAD(Buffer.concat([LMENC_MAGIC, salt]));
  const encHdr = Buffer.concat([cipher.update(headerJson), cipher.final()]);
  const hdrTag = cipher.getAuthTag();
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(encHdr.length, 0);
  const prefix = Buffer.concat([LMENC_MAGIC, salt, hdrIv, hdrTag, lenBuf, encHdr]);
  return { prefix, salt, key, blockSize };
}

export function buildAlignedLmencHeaderBytes(meta: { name: string; mimeType: string; rawSize: number }): {
  prefix: Buffer;
  saltHex: string;
  key: Buffer;
  blockSize: number;
} {
  const blockSize = LMENC_ALIGNED_PLAIN_BLOCK;
  const salt = crypto.randomBytes(16);
  const key = deriveFileKey(salt);
  const rawJson = JSON.stringify({
    v: 1,
    name: meta.name,
    mimeType: meta.mimeType || "application/octet-stream",
    rawSize: meta.rawSize,
    blockSize,
  });
  const targetJsonLen = LMENC_ALIGNED_HEADER_BYTES - LMENC_FIXED_PREFIX;
  if (Buffer.byteLength(rawJson, "utf8") > targetJsonLen) {
    throw new Error("Filename too long for aligned LMENC01 header");
  }
  const padded = Buffer.alloc(targetJsonLen, 0x20); // JSON ignores trailing ASCII spaces
  padded.write(rawJson, 0, "utf8");
  const hdrIv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, hdrIv);
  cipher.setAAD(Buffer.concat([LMENC_MAGIC, salt]));
  const encHdr = Buffer.concat([cipher.update(padded), cipher.final()]);
  const hdrTag = cipher.getAuthTag();
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(encHdr.length, 0);
  const prefix = Buffer.concat([LMENC_MAGIC, salt, hdrIv, hdrTag, lenBuf, encHdr]);
  return { prefix, saltHex: salt.toString("hex"), key, blockSize };
}

export function lmencCiphertextSize(headerPrefixLen: number, rawSize: number, blockSize = LMENC_BLOCK_SIZE): number {
  if (rawSize === 0) return headerPrefixLen;
  const numBlocks = Math.ceil(rawSize / blockSize);
  return headerPrefixLen + rawSize + numBlocks * LMENC_BLOCK_OVERHEAD;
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

export function decryptLmencBlock(key: Buffer, blockIndex: number, frame: Buffer): Buffer {
  if (frame.length < LMENC_BLOCK_OVERHEAD) throw new Error("Truncated LMENC01 block");
  const iv = frame.subarray(0, 12);
  const tag = frame.subarray(12, 28);
  const ct = frame.subarray(28);
  const aad = Buffer.alloc(8);
  aad.writeBigUInt64BE(BigInt(blockIndex), 0);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export function parseLmencHeaderPrefix(buf: Buffer, secretOverride?: Buffer): { header: LmencHeader; key: Buffer; dataOffset: number } | null {
  if (buf.length < LMENC_FIXED_PREFIX) return null;
  if (!buf.subarray(0, 7).equals(LMENC_MAGIC)) return null;
  const hdrLen = buf.readUInt32BE(51);
  if (hdrLen <= 0 || hdrLen > LMENC_ALIGNED_HEADER_BYTES) throw new Error("Invalid LMENC01 header length");
  const dataOffset = LMENC_FIXED_PREFIX + hdrLen;
  if (buf.length < dataOffset) return null;

  const salt = buf.subarray(7, 23);
  const hdrIv = buf.subarray(23, 35);
  const hdrTag = buf.subarray(35, 51);
  const encHdr = buf.subarray(55, dataOffset);
  const key = deriveFileKey(salt, secretOverride);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, hdrIv);
  decipher.setAAD(Buffer.concat([LMENC_MAGIC, salt]));
  decipher.setAuthTag(hdrTag);
  const plain = Buffer.concat([decipher.update(encHdr), decipher.final()]);
  const header = JSON.parse(plain.toString("utf8")) as LmencHeader;
  if (
    header.v !== 1 ||
    !Number.isFinite(header.rawSize) ||
    header.rawSize < 0 ||
    !Number.isFinite(header.blockSize) ||
    header.blockSize < 1024 ||
    header.blockSize > 16 * 1024 * 1024
  ) {
    throw new Error("Unsupported LMENC01 header");
  }
  return { header, key, dataOffset };
}

/** Encrypt a whole small/medium Buffer into an `LMENC01` container. */
export function encryptLmencBuffer(plain: Buffer, meta: { name: string; mimeType: string }): Buffer {
  const { prefix, key, blockSize } = buildLmencHeaderBytes({ name: meta.name, mimeType: meta.mimeType, rawSize: plain.length });
  const parts: Buffer[] = [prefix];
  let idx = 0;
  for (let off = 0; off < plain.length; off += blockSize) {
    parts.push(encryptLmencBlock(key, idx++, plain.subarray(off, Math.min(plain.length, off + blockSize))));
  }
  return Buffer.concat(parts);
}

/** Decrypt a whole `LMENC01` Buffer back to plaintext + original metadata. */
export function decryptLmencBuffer(enc: Buffer, secretOverride?: Buffer): { header: LmencHeader; data: Buffer } {
  const parsed = parseLmencHeaderPrefix(enc, secretOverride);
  if (!parsed) throw new Error("Invalid or truncated LMENC01 file");
  const { header, key, dataOffset } = parsed;
  const stride = header.blockSize + LMENC_BLOCK_OVERHEAD;
  const out: Buffer[] = [];
  let idx = 0;
  for (let off = dataOffset; off < enc.length; off += stride) {
    out.push(decryptLmencBlock(key, idx++, enc.subarray(off, Math.min(enc.length, off + stride))));
  }
  const data = Buffer.concat(out);
  if (data.length !== header.rawSize) throw new Error("LMENC01 plaintext size mismatch");
  return { header, data };
}

/**
 * Create a streaming Web ReadableStream decrypting an upstream `LMENC01` body
 * chunk-by-chunk (constant ~4 MiB memory regardless of file size).
 */
export function decryptLmencStream(
  upstream: ReadableStream<Uint8Array>,
  onHeader?: (h: LmencHeader) => void,
  secretOverride?: Buffer
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  let pending: Buffer = Buffer.alloc(0);
  let parsed: { header: LmencHeader; key: Buffer; dataOffset: number } | null = null;
  let blockIndex = 0;
  let emitted = 0;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          if (!parsed && pending.length >= LMENC_FIXED_PREFIX) {
            const p = parseLmencHeaderPrefix(pending, secretOverride);
            if (p) {
              parsed = p;
              pending = pending.subarray(p.dataOffset);
              onHeader?.(p.header);
              if (p.header.rawSize === 0) {
                controller.close();
                return;
              }
            }
          }
          if (parsed) {
            const stride = parsed.header.blockSize + LMENC_BLOCK_OVERHEAD;
            if (pending.length >= stride) {
              const frame = pending.subarray(0, stride);
              pending = pending.subarray(stride);
              const plain = decryptLmencBlock(parsed.key, blockIndex++, frame);
              emitted += plain.length;
              if (emitted > parsed.header.rawSize) throw new Error("LMENC01 plaintext overflow");
              controller.enqueue(plain);
              return;
            }
          }
          const { done, value } = await reader.read();
          if (value && value.byteLength > 0) {
            pending = pending.length ? Buffer.concat([pending, Buffer.from(value)]) : Buffer.from(value);
          }
          if (done) {
            if (!parsed) throw new Error("Truncated LMENC01 stream header");
            if (pending.length > 0) {
              const plain = decryptLmencBlock(parsed.key, blockIndex++, pending);
              emitted += plain.length;
              pending = Buffer.alloc(0);
              if (emitted !== parsed.header.rawSize) throw new Error("LMENC01 plaintext size mismatch");
              controller.enqueue(plain);
            } else if (emitted !== parsed.header.rawSize) {
              throw new Error("LMENC01 stream truncated before rawSize");
            }
            controller.close();
            return;
          }
        }
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      void reader.cancel(reason);
    },
  });
}

/**
 * Compute encrypted byte span covering plaintext `[start, end]` (inclusive) so
 * HTTP `206 Partial Content` seeking works on `LMENC01` files in constant memory.
 */
export function lmencEncryptedSpan(
  meta: { dataOffset: number; rawSize: number; blockSize: number },
  start: number,
  end: number
): { firstBlock: number; lastBlock: number; encStart: number; encEnd: number } {
  const stride = meta.blockSize + LMENC_BLOCK_OVERHEAD;
  const firstBlock = Math.floor(start / meta.blockSize);
  const lastBlock = Math.floor(end / meta.blockSize);
  const encStart = meta.dataOffset + firstBlock * stride;
  const totalEnc = lmencCiphertextSize(meta.dataOffset, meta.rawSize, meta.blockSize);
  const encEnd = Math.min(totalEnc - 1, meta.dataOffset + (lastBlock + 1) * stride - 1);
  return { firstBlock, lastBlock, encStart, encEnd };
}

/** Decrypt an upstream stream covering `[firstBlock..lastBlock]`, slicing exact plaintext `[start..end]`. */
export function decryptLmencRangeStream(
  upstream: ReadableStream<Uint8Array>,
  key: Buffer,
  blockSize: number,
  firstBlock: number,
  start: number,
  end: number
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  const stride = blockSize + LMENC_BLOCK_OVERHEAD;
  let pending: Buffer = Buffer.alloc(0);
  let blockIdx = firstBlock;

  const sliceBlock = (idx: number, plain: Buffer): Buffer | null => {
    const bStart = idx * blockSize;
    const bEnd = bStart + plain.length - 1;
    if (bEnd < start || bStart > end) return null;
    const s = Math.max(0, start - bStart);
    const e = Math.min(plain.length, end - bStart + 1);
    return e > s ? plain.subarray(s, e) : null;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          if (pending.length >= stride) {
            const frame = pending.subarray(0, stride);
            pending = pending.subarray(stride);
            const idx = blockIdx++;
            const out = sliceBlock(idx, decryptLmencBlock(key, idx, frame));
            if (out) {
              controller.enqueue(out);
              return;
            }
            continue;
          }
          const { done, value } = await reader.read();
          if (value && value.byteLength > 0) {
            pending = pending.length ? Buffer.concat([pending, Buffer.from(value)]) : Buffer.from(value);
          }
          if (done) {
            if (pending.length > 0) {
              const idx = blockIdx++;
              const out = sliceBlock(idx, decryptLmencBlock(key, idx, pending));
              pending = Buffer.alloc(0);
              if (out) controller.enqueue(out);
            }
            controller.close();
            return;
          }
        }
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      void reader.cancel(reason);
    },
  });
}

/**
 * Create a streaming Web ReadableStream encrypting plaintext into `LMENC01`.
 */
export function encryptLmencStream(
  plainStream: ReadableStream<Uint8Array>,
  meta: { name: string; mimeType: string; rawSize: number }
): { stream: ReadableStream<Uint8Array>; totalEncryptedSize: number } {
  const { prefix, key, blockSize } = buildLmencHeaderBytes(meta);
  const totalEncryptedSize = lmencCiphertextSize(prefix.length, meta.rawSize, blockSize);
  const reader = plainStream.getReader();
  let sentPrefix = false;
  let pending: Buffer = Buffer.alloc(0);
  let blockIndex = 0;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!sentPrefix) {
          sentPrefix = true;
          controller.enqueue(prefix);
          return;
        }
        while (pending.length < blockSize) {
          const { done, value } = await reader.read();
          if (value && value.byteLength > 0) {
            pending = pending.length ? Buffer.concat([pending, Buffer.from(value)]) : Buffer.from(value);
          }
          if (done) {
            if (pending.length > 0) {
              const frame = encryptLmencBlock(key, blockIndex++, pending);
              pending = Buffer.alloc(0);
              controller.enqueue(frame);
            }
            controller.close();
            return;
          }
        }
        const chunk = pending.subarray(0, blockSize);
        pending = pending.subarray(blockSize);
        controller.enqueue(encryptLmencBlock(key, blockIndex++, chunk));
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      void reader.cancel(reason);
    },
  });

  return { stream, totalEncryptedSize };
}
