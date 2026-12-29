/**
 * web/lib/backup/reader.ts — self-contained LoomVault pack reader, XOR/RS
 * recovery, AES-256-GCM decryptor, and zstd decompressor for streaming
 * Snapshot Downloads straight to a user's PC or smartphone.
 */

import crypto from "crypto";
import zlib from "zlib";
import { prisma } from "@/lib/prisma";
import { streamDriveMedia } from "@/lib/gdrive/client";
import { deriveKeyFromPassphrase, serverBackupKek } from "./crypto";
import type { BackupRepository } from "@prisma/client";

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}
const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);
const gfInv = (a: number) => {
  if (a === 0) throw new Error("GF(2^8) division by zero");
  return GF_EXP[255 - GF_LOG[a]];
};
const MUL_TABLE: Uint8Array[] = Array.from({ length: 256 }, (_, a) => {
  const row = new Uint8Array(256);
  for (let b = 0; b < 256; b++) row[b] = gfMul(a, b);
  return row;
});

function padTo(buf: Buffer, len: number): Buffer {
  if (buf.length === len) return buf;
  const out = Buffer.alloc(len);
  buf.copy(out);
  return out;
}

function reconstructXor(dataShards: (Buffer | null)[], parityShard: Buffer | null, origLens: number[], shardSize: number): Buffer[] {
  const missing: number[] = [];
  for (let i = 0; i < dataShards.length; i++) if (!dataShards[i]) missing.push(i);
  if (missing.length + (parityShard ? 0 : 1) > 1) throw new Error("XOR stripe unrecoverable");
  const out = dataShards.map((s, i) => (s ? Buffer.from(s.subarray(0, origLens[i])) : Buffer.alloc(0)));
  if (missing.length === 1) {
    const t = missing[0];
    const rec = Buffer.alloc(shardSize);
    if (parityShard) for (let i = 0; i < parityShard.length; i++) rec[i] ^= parityShard[i];
    for (let j = 0; j < dataShards.length; j++) {
      const s = dataShards[j];
      if (j === t || !s) continue;
      for (let i = 0; i < s.length; i++) rec[i] ^= s[i];
    }
    out[t] = rec.subarray(0, origLens[t]);
  }
  return out;
}

function cauchyParityMatrix(k: number, m: number): Uint8Array[] {
  return Array.from({ length: m }, (_, i) => {
    const row = new Uint8Array(k);
    for (let j = 0; j < k; j++) row[j] = gfInv(i ^ (m + j));
    return row;
  });
}

function invertMatrix(matrix: Uint8Array[]): Uint8Array[] {
  const n = matrix.length;
  const aug = matrix.map((r, i) => {
    const row = new Uint8Array(n * 2);
    row.set(r, 0);
    row[n + i] = 1;
    return row;
  });
  for (let col = 0; col < n; col++) {
    let pivot = col;
    while (pivot < n && aug[pivot][col] === 0) pivot++;
    if (pivot === n) throw new Error("Singular Reed-Solomon matrix");
    if (pivot !== col) [aug[col], aug[pivot]] = [aug[pivot], aug[col]];
    const inv = gfInv(aug[col][col]);
    for (let c = 0; c < n * 2; c++) aug[col][c] = gfMul(aug[col][c], inv);
    for (let r = 0; r < n; r++) {
      if (r === col || aug[r][col] === 0) continue;
      const f = aug[r][col];
      for (let c = 0; c < n * 2; c++) aug[r][c] ^= gfMul(f, aug[col][c]);
    }
  }
  return aug.map((r) => r.slice(n));
}

function reconstructRs(allShards: (Buffer | null)[], k: number, m: number, origLens: number[], shardSize: number): Buffer[] {
  const avail: number[] = [];
  for (let i = 0; i < k + m; i++) if (allShards[i]) avail.push(i);
  if (avail.length < k) throw new Error("Reed-Solomon stripe unrecoverable");
  const pMat = cauchyParityMatrix(k, m);
  const picked = avail.slice(0, k);
  const inv = invertMatrix(
    picked.map((idx) => {
      if (idx < k) {
        const r = new Uint8Array(k);
        r[idx] = 1;
        return r;
      }
      return pMat[idx - k];
    })
  );
  const bufs = picked.map((idx) => padTo(allShards[idx]!, shardSize));
  const dataFull: Buffer[] = [];
  for (let j = 0; j < k; j++) {
    const out = Buffer.alloc(shardSize);
    for (let t = 0; t < k; t++) {
      const c = inv[j][t];
      if (!c) continue;
      const tbl = MUL_TABLE[c];
      const src = bufs[t];
      for (let i = 0; i < shardSize; i++) out[i] ^= tbl[src[i]];
    }
    dataFull.push(out);
  }
  return dataFull.map((d, i) => Buffer.from(d.subarray(0, origLens[i])));
}

function unwrapDek(wrapped: string, kek: Buffer): Buffer {
  const parts = wrapped.split(".");
  if (parts.length !== 3) throw new Error("Invalid wrapped DEK format");
  const [iv, tag, enc] = parts.map((p) => Buffer.from(p, "base64url"));
  if (iv.length !== 12 || tag.length !== 16) throw new Error("Invalid wrapped DEK IV/tag length");
  const decipher = crypto.createDecipheriv("aes-256-gcm", kek, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]);
}

export function resolveVaultDekForDownload(repo: BackupRepository, passphrase?: string): Buffer | null {
  if (!repo.encryptionEnabled) return null;
  if (repo.encryptionKeyMode === "SERVER_MANAGED_WRAPPED" && repo.wrappedDekServerEnc) {
    return unwrapDek(repo.wrappedDekServerEnc, serverBackupKek());
  }
  if (passphrase && repo.salt && repo.wrappedDekPassphraseEnc) {
    try {
      return unwrapDek(repo.wrappedDekPassphraseEnc, deriveKeyFromPassphrase(passphrase, repo.salt));
    } catch {
      throw new Error("Incorrect vault passphrase or recovery key. Please verify and try again.");
    }
  }
  throw new Error("This vault is passphrase-locked. Enter your vault passphrase to download.");
}

export function decryptAndDecompressChunk(ciphertextWithTag: Buffer, dek: Buffer | null, nonceHex: string | null, compression: string): Buffer {
  let buf = ciphertextWithTag;
  if (dek) {
    if (!nonceHex) throw new Error("Encrypted chunk is missing its AES-GCM nonce metadata");
    if (!/^[0-9a-fA-F]{24}$/.test(nonceHex)) throw new Error("Invalid AES-GCM nonce length");
    if (buf.length < 16) throw new Error("Encrypted chunk truncated");
    const iv = Buffer.from(nonceHex, "hex");
    const tag = buf.subarray(buf.length - 16);
    const ct = buf.subarray(0, buf.length - 16);
    const decipher = crypto.createDecipheriv("aes-256-gcm", dek, iv);
    decipher.setAuthTag(tag);
    buf = Buffer.concat([decipher.update(ct), decipher.final()]);
  }
  if (compression === "none") return buf;
  if (compression === "zstd") {
    const zstd = (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }).zstdDecompressSync;
    if (!zstd) throw new Error("Node runtime missing zstd decompression");
    return zstd(buf);
  }
  throw new Error(`Unsupported chunk compression: ${compression}`);
}

async function downloadVerifiedPackFromDrive(
  pack: { driveAccountId: string; driveFileId: string; storedSize: bigint; driveMd5: string | null },
  signal?: AbortSignal
): Promise<Buffer> {
  const res = await streamDriveMedia(pack.driveAccountId, pack.driveFileId, { signal });
  if (!res.ok) throw new Error(`Drive pack download failed (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (BigInt(buf.length) !== pack.storedSize) {
    throw new Error(`Drive pack size mismatch (expected ${pack.storedSize}, got ${buf.length})`);
  }
  if (pack.driveMd5) {
    const md5 = crypto.createHash("md5").update(buf).digest("hex");
    if (md5 !== pack.driveMd5.toLowerCase()) throw new Error("Drive pack MD5 mismatch");
  }
  return buf;
}

export async function readVaultPackWithRecovery(packId: string, signal?: AbortSignal): Promise<Buffer> {
  const pack = await prisma.backupPack.findUniqueOrThrow({ where: { id: packId } });
  let primaryErr: unknown = new Error(`Pack ${pack.id} is marked ${pack.status}`);
  if (pack.status === "HEALTHY") {
    try {
      return await downloadVerifiedPackFromDrive(pack, signal);
    } catch (err) {
      primaryErr = err;
    }
  }
  if (!pack.stripeId) throw primaryErr;
  const stripe = await prisma.backupStripe.findUnique({ where: { id: pack.stripeId }, include: { packs: true } });
  if (!stripe) throw primaryErr;
  if (stripe.redundancyMode === "MIRROR_2X") {
    const peers = stripe.packs.filter((p) => p.id !== pack.id).sort((a, b) => (a.status === "HEALTHY" ? -1 : 1) - (b.status === "HEALTHY" ? -1 : 1));
    for (const peer of peers) {
      try {
        return await downloadVerifiedPackFromDrive(peer, signal);
      } catch (err) {
        primaryErr = err;
      }
    }
    throw primaryErr;
  }
  const dataPacks = stripe.packs.filter((p) => p.role === "DATA").sort((a, b) => a.shardIndex - b.shardIndex);
  const parityPacks = stripe.packs.filter((p) => p.role === "PARITY").sort((a, b) => a.shardIndex - b.shardIndex);
  const targetIdx = dataPacks.findIndex((dp) => dp.id === pack.id);
  if (targetIdx < 0) throw new Error("Requested pack is not a DATA shard in its stripe");
  const tryRead = async (p: typeof pack): Promise<Buffer | null> => {
    if (p.id === pack.id || p.status !== "HEALTHY") return null;
    return downloadVerifiedPackFromDrive(p, signal).catch(() => null);
  };
  const dataBufs: (Buffer | null)[] = [];
  for (const dp of dataPacks) dataBufs.push(await tryRead(dp));
  const parityBufs: (Buffer | null)[] = [];
  for (const pp of parityPacks) parityBufs.push(await tryRead(pp));
  const origLens = dataPacks.map((dp) => Number(dp.storedSize));
  const shardSize = Number(stripe.shardSizeBytes);
  if (stripe.redundancyMode === "XOR_PARITY") {
    return reconstructXor(dataBufs, parityBufs[0] ?? null, origLens, shardSize)[targetIdx];
  }
  return reconstructRs([...dataBufs, ...parityBufs], stripe.dataShards, stripe.parityShards, origLens, shardSize)[targetIdx];
}
