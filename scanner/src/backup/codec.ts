/**
 * scanner/src/backup/codec.ts — Smart lossless Zstandard compression + AEAD
 * AES-256-GCM encryption + scrypt DEK wrapping & Recovery Kit generation.
 *
 * Uses Node 22.15+ built-in `zlib.zstdCompressSync` / `zstdDecompressSync`
 * (zero native npm dependencies!). Automatically bypasses compression when a
 * chunk is incompressible (e.g. MP4/HEVC/JPEG/ZIP) or when zstd does not
 * shrink the output by at least 2%. Guarantees 100% bit-for-bit restoration.
 */

import crypto from "crypto";
import zlib from "zlib";
import { extname } from "path";

const INCOMPRESSIBLE_EXTS = new Set([
  ".mp4", ".m4v", ".mkv", ".mov", ".avi", ".webm", ".wmv", ".flv", ".mts", ".m2ts",
  ".jpg", ".jpeg", ".heic", ".heif", ".webp", ".avif", ".png", ".gif",
  ".mp3", ".aac", ".m4a", ".ogg", ".opus", ".flac",
  ".zip", ".7z", ".rar", ".gz", ".bz2", ".xz", ".zst", ".tgz",
]);

const hasNativeZstd = typeof (zlib as unknown as { zstdCompressSync?: unknown }).zstdCompressSync === "function";

type ZstdFn = (buf: Buffer, opts?: { params?: Record<number, number> }) => Buffer;
const zstdComp: ZstdFn | null = hasNativeZstd
  ? (buf, opts) => (zlib as unknown as { zstdCompressSync: ZstdFn }).zstdCompressSync(buf, opts)
  : null;
const zstdDecomp: ((buf: Buffer) => Buffer) | null = hasNativeZstd
  ? (buf) => (zlib as unknown as { zstdDecompressSync: (b: Buffer) => Buffer }).zstdDecompressSync(buf)
  : null;

export function isLikelyIncompressible(filename: string): boolean {
  return INCOMPRESSIBLE_EXTS.has(extname(filename).toLowerCase());
}

/** Fast Shannon entropy estimate on up to 64 KiB (max 8.0 bits/byte). */
export function estimateEntropy(buf: Buffer): number {
  const sampleLen = Math.min(buf.length, 65536);
  if (sampleLen === 0) return 0;
  const counts = new Uint32Array(256);
  for (let i = 0; i < sampleLen; i++) counts[buf[i]]++;
  let entropy = 0;
  for (let i = 0; i < 256; i++) {
    if (counts[i] === 0) continue;
    const p = counts[i] / sampleLen;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export function compressChunk(
  raw: Buffer,
  opts: { codec: string; level: number; filename?: string }
): { data: Buffer; compression: "zstd" | "none" } {
  if (opts.codec === "none" || !zstdComp || raw.length < 128) {
    return { data: raw, compression: "none" };
  }
  if (opts.filename && isLikelyIncompressible(opts.filename) && estimateEntropy(raw) > 7.75) {
    return { data: raw, compression: "none" };
  }
  if (estimateEntropy(raw) > 7.92) {
    return { data: raw, compression: "none" };
  }
  const zstdLevel = Math.max(1, Math.min(19, Math.round(opts.level || 3)));
  const compLevelKey = (zlib as unknown as { constants?: { ZSTD_c_compressionLevel?: number } }).constants?.ZSTD_c_compressionLevel ?? 100;
  const compressed = zstdComp(raw, { params: { [compLevelKey]: zstdLevel } });
  // Keep compressed only if it saves at least 2% (avoids bloating metadata/CPU on restore).
  if (compressed.length < raw.length * 0.98) {
    return { data: compressed, compression: "zstd" };
  }
  return { data: raw, compression: "none" };
}

export function decompressChunk(data: Buffer, compression: string): Buffer {
  if (compression === "none") return data;
  if (compression === "zstd") {
    if (!zstdDecomp) throw new Error("This Node runtime does not support zstd decompression (requires Node >= 22.15)");
    return zstdDecomp(data);
  }
  throw new Error(`Unsupported chunk compression codec: ${compression}`);
}

// ─── AEAD Encryption (AES-256-GCM) & Key Wrapping ────────────────────────────

export function generateDek(): Buffer {
  return crypto.randomBytes(32);
}

export function generateRecoveryKey(): string {
  // 256-bit human-copyable recovery code grouped into 4-char blocks.
  const hex = crypto.randomBytes(32).toString("hex").toUpperCase();
  return hex.match(/.{1,4}/g)!.join("-");
}

export function normalizeRecoveryKey(raw: string): string {
  return raw.replace(/[\s-]/g, "").toUpperCase();
}

export function deriveKeyFromPassphrase(passphrase: string, saltHex: string): Buffer {
  return crypto.scryptSync(passphrase, Buffer.from(saltHex, "hex"), 32, { N: 16384, r: 8, p: 1 });
}

export function wrapDek(dek: Buffer, kek: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", kek, iv);
  const enc = Buffer.concat([cipher.update(dek), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc].map((b) => b.toString("base64url")).join(".");
}

export function unwrapDek(wrapped: string, kek: Buffer): Buffer {
  const parts = wrapped.split(".");
  if (parts.length !== 3) throw new Error("Invalid wrapped DEK format");
  const [iv, tag, enc] = parts.map((p) => Buffer.from(p, "base64url"));
  if (iv.length !== 12 || tag.length !== 16) throw new Error("Invalid wrapped DEK IV/tag length");
  const decipher = crypto.createDecipheriv("aes-256-gcm", kek, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]);
}

export function serverBackupKek(): Buffer {
  const dedicated = process.env.LOOM_BACKUP_MASTER_KEY?.trim() || process.env.LOOM_GDRIVE_ENCRYPTION_KEY?.trim();
  if (dedicated && dedicated.length >= 16) {
    return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(dedicated, "utf8"), Buffer.from("loom-vault"), Buffer.from("dek-wrap"), 32));
  }
  const authSecret = process.env.BETTER_AUTH_SECRET;
  if (authSecret && authSecret !== "generate_a_long_random_secret_here") {
    return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(authSecret, "utf8"), Buffer.from("loom-vault"), Buffer.from("dek-wrap"), 32));
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("LOOM_BACKUP_MASTER_KEY, LOOM_GDRIVE_ENCRYPTION_KEY, or BETTER_AUTH_SECRET must be set in production");
  }
  return Buffer.from(
    crypto.hkdfSync("sha256", Buffer.from("development-only-secret-do-not-use-in-production-000", "utf8"), Buffer.from("loom-vault"), Buffer.from("dek-wrap"), 32)
  );
}

export function encryptChunk(data: Buffer, dek: Buffer): { ciphertext: Buffer; nonceHex: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", dek, iv);
  const ct = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  return { ciphertext: ct, nonceHex: iv.toString("hex") };
}

export function decryptChunk(ciphertextWithTag: Buffer, dek: Buffer, nonceHex: string): Buffer {
  if (ciphertextWithTag.length < 16) throw new Error("Encrypted chunk truncated");
  if (!/^[0-9a-fA-F]{24}$/.test(nonceHex)) throw new Error("Invalid chunk nonce length");
  const iv = Buffer.from(nonceHex, "hex");
  const tag = ciphertextWithTag.subarray(ciphertextWithTag.length - 16);
  const ct = ciphertextWithTag.subarray(0, ciphertextWithTag.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", dek, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}
