/**
 * scanner/src/backup/chunker.ts — FastCDC Content-Defined Chunking + SHA-256.
 *
 * Uses a deterministic Gear rolling hash table so inserting or deleting bytes
 * near the start of a huge file only shifts the chunks around the edit, while
 * every remaining chunk keeps identical boundaries and deduplicates cleanly!
 *
 * Streaming uses a bounded Buffer[] accumulator (no O(N^2) Buffer.concat per
 * 64 KiB read piece) so hashing multi-GB videos uses flat RAM and full SSD speed.
 */

import crypto from "crypto";

export interface CdcConfig {
  minBytes: number;
  avgBytes: number;
  maxBytes: number;
}

export const DEFAULT_CDC_CONFIG: CdcConfig = {
  minBytes: 1 * 1024 * 1024, // 1 MiB
  avgBytes: 4 * 1024 * 1024, // 4 MiB
  maxBytes: 8 * 1024 * 1024, // 8 MiB
};

// Deterministic Gear table (256 x 32-bit unsigned integers)
const GEAR = new Uint32Array(256);
{
  let seed = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    GEAR[i] = seed >>> 0;
  }
}

function maskForBits(bits: number): number {
  const b = Math.max(1, Math.min(30, bits));
  return ((1 << b) - 1) >>> 0;
}

function normalizeConfig(cfg: CdcConfig): CdcConfig {
  const minBytes = Math.max(1, Math.floor(cfg.minBytes));
  const avgBytes = Math.max(minBytes, Math.floor(cfg.avgBytes));
  const maxBytes = Math.max(avgBytes, Math.floor(cfg.maxBytes));
  return { minBytes, avgBytes, maxBytes };
}

export interface ChunkSlice {
  data: Buffer;
  sha256: string;
  rawSize: number;
}

/**
 * Split an arbitrary byte Buffer into content-defined chunks using FastCDC
 * (normalized dual-mask: tighter before avg, looser after avg).
 */
export function chunkBufferFastCdc(input: Buffer, rawCfg: CdcConfig = DEFAULT_CDC_CONFIG): ChunkSlice[] {
  const cfg = normalizeConfig(rawCfg);
  const out: ChunkSlice[] = [];
  if (input.length === 0) return out;

  const avgBits = Math.round(Math.log2(Math.max(4096, cfg.avgBytes)));
  const maskS = maskForBits(avgBits + 1);
  const maskL = maskForBits(avgBits - 1);

  let offset = 0;
  while (offset < input.length) {
    const remaining = input.length - offset;
    if (remaining <= cfg.minBytes) {
      const slice = input.subarray(offset);
      out.push({ data: slice, sha256: sha256Buf(slice), rawSize: slice.length });
      break;
    }

    const maxPos = Math.min(remaining, cfg.maxBytes);
    const cut = findCutAt(input, offset, cfg.minBytes, cfg.avgBytes, maxPos, maskS, maskL);
    const slice = input.subarray(offset, offset + cut);
    out.push({ data: slice, sha256: sha256Buf(slice), rawSize: slice.length });
    offset += cut;
  }
  return out;
}

/**
 * Streaming FastCDC reader: processes any Readable stream (e.g. a 50 GB video)
 * with bounded RAM (at most ~`maxBytes + readChunk` buffered at once), yielding
 * chunks in order with identical boundaries to `chunkBufferFastCdc`.
 */
export async function* streamFastCdcChunks(
  stream: AsyncIterable<Buffer | Uint8Array>,
  rawCfg: CdcConfig = DEFAULT_CDC_CONFIG
): AsyncGenerator<ChunkSlice> {
  const cfg = normalizeConfig(rawCfg);
  const avgBits = Math.round(Math.log2(Math.max(4096, cfg.avgBytes)));
  const maskS = maskForBits(avgBits + 1);
  const maskL = maskForBits(avgBits - 1);

  // Accumulate incoming pieces in an array and consolidate once total >= maxBytes
  // (avoids O(N^2) Buffer.concat copying on every 64 KiB stream read!).
  let pending: Buffer[] = [];
  let pendingLen = 0;

  const consolidate = (): Buffer => {
    if (pending.length === 0) return Buffer.alloc(0);
    if (pending.length === 1) {
      const only = pending[0];
      pending = [];
      pendingLen = 0;
      return only;
    }
    const merged = Buffer.concat(pending, pendingLen);
    pending = [];
    pendingLen = 0;
    return merged;
  };

  for await (const raw of stream) {
    const piece = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (piece.length === 0) continue;
    pending.push(piece);
    pendingLen += piece.length;

    if (pendingLen < cfg.maxBytes) continue;

    const buf = consolidate();
    let off = 0;
    while (buf.length - off >= cfg.maxBytes) {
      const cut = findCutAt(buf, off, cfg.minBytes, cfg.avgBytes, cfg.maxBytes, maskS, maskL);
      // Copy slice out so the caller never pins the larger consolidated backing buffer.
      const data = Buffer.allocUnsafe(cut);
      buf.copy(data, 0, off, off + cut);
      off += cut;
      yield { data, sha256: sha256Buf(data), rawSize: data.length };
    }
    if (off < buf.length) {
      const remLen = buf.length - off;
      const tail = Buffer.allocUnsafe(remLen);
      buf.copy(tail, 0, off, buf.length);
      pending.push(tail);
      pendingLen = remLen;
    }
  }

  if (pendingLen > 0) {
    const buf = consolidate();
    let off = 0;
    while (off < buf.length) {
      const rem = buf.length - off;
      if (rem <= cfg.minBytes) {
        const data = off === 0 ? buf : Buffer.allocUnsafe(rem);
        if (off !== 0) buf.copy(data, 0, off, buf.length);
        yield { data, sha256: sha256Buf(data), rawSize: data.length };
        break;
      }
      const cut = findCutAt(buf, off, cfg.minBytes, cfg.avgBytes, Math.min(rem, cfg.maxBytes), maskS, maskL);
      const data = Buffer.allocUnsafe(cut);
      buf.copy(data, 0, off, off + cut);
      off += cut;
      yield { data, sha256: sha256Buf(data), rawSize: data.length };
    }
  }
}

function findCutAt(buf: Buffer, offset: number, minBytes: number, avgBytes: number, maxPos: number, maskS: number, maskL: number): number {
  const normalPos = Math.max(minBytes, Math.min(maxPos, avgBytes));
  let fp = 0;
  for (let i = minBytes; i < normalPos; i++) {
    fp = ((fp << 1) + GEAR[buf[offset + i]]) >>> 0;
    if ((fp & maskS) === 0) return i + 1;
  }
  for (let i = normalPos; i < maxPos; i++) {
    fp = ((fp << 1) + GEAR[buf[offset + i]]) >>> 0;
    if ((fp & maskL) === 0) return i + 1;
  }
  return maxPos;
}

export function sha256Buf(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}
