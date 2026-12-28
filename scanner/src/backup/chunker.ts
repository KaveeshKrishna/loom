/**
 * scanner/src/backup/chunker.ts — FastCDC Content-Defined Chunking + SHA-256.
 *
 * Uses a deterministic Gear rolling hash table so inserting or deleting bytes
 * near the start of a huge file only shifts the chunks around the edit, while
 * every remaining chunk keeps identical boundaries and deduplicates cleanly!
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

export interface ChunkSlice {
  data: Buffer;
  sha256: string;
  rawSize: number;
}

/**
 * Split an arbitrary byte Buffer into content-defined chunks using FastCDC
 * (normalized dual-mask: tighter before avg, looser after avg).
 */
export function chunkBufferFastCdc(input: Buffer, cfg: CdcConfig = DEFAULT_CDC_CONFIG): ChunkSlice[] {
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
    const normalPos = Math.min(maxPos, cfg.avgBytes);
    let fp = 0;
    let cut = maxPos;

    for (let i = cfg.minBytes; i < normalPos; i++) {
      fp = ((fp << 1) + GEAR[input[offset + i]]) >>> 0;
      if ((fp & maskS) === 0) {
        cut = i + 1;
        break;
      }
    }
    if (cut === maxPos) {
      for (let i = normalPos; i < maxPos; i++) {
        fp = ((fp << 1) + GEAR[input[offset + i]]) >>> 0;
        if ((fp & maskL) === 0) {
          cut = i + 1;
          break;
        }
      }
    }

    const slice = input.subarray(offset, offset + cut);
    out.push({ data: slice, sha256: sha256Buf(slice), rawSize: slice.length });
    offset += cut;
  }
  return out;
}

/**
 * Streaming FastCDC reader: processes any Readable stream (e.g. a 50 GB video)
 * with bounded RAM (at most `maxBytes` buffered at once), yielding chunks in order.
 */
export async function* streamFastCdcChunks(
  stream: AsyncIterable<Buffer | Uint8Array>,
  cfg: CdcConfig = DEFAULT_CDC_CONFIG
): AsyncGenerator<ChunkSlice> {
  const avgBits = Math.round(Math.log2(Math.max(4096, cfg.avgBytes)));
  const maskS = maskForBits(avgBits + 1);
  const maskL = maskForBits(avgBits - 1);

  let buf = Buffer.alloc(0);
  for await (const raw of stream) {
    const piece = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (piece.length === 0) continue;
    buf = buf.length === 0 ? piece : Buffer.concat([buf, piece]);

    while (buf.length >= cfg.maxBytes) {
      const cut = findCut(buf, cfg.minBytes, cfg.avgBytes, cfg.maxBytes, maskS, maskL);
      const data = Buffer.from(buf.subarray(0, cut));
      buf = buf.subarray(cut);
      yield { data, sha256: sha256Buf(data), rawSize: data.length };
    }
  }
  while (buf.length > 0) {
    if (buf.length <= cfg.minBytes) {
      const data = Buffer.from(buf);
      yield { data, sha256: sha256Buf(data), rawSize: data.length };
      break;
    }
    const cut = findCut(buf, cfg.minBytes, cfg.avgBytes, Math.min(buf.length, cfg.maxBytes), maskS, maskL);
    const data = Buffer.from(buf.subarray(0, cut));
    buf = buf.subarray(cut);
    yield { data, sha256: sha256Buf(data), rawSize: data.length };
  }
}

function findCut(buf: Buffer, minBytes: number, avgBytes: number, maxPos: number, maskS: number, maskL: number): number {
  const normalPos = Math.min(maxPos, avgBytes);
  let fp = 0;
  for (let i = minBytes; i < normalPos; i++) {
    fp = ((fp << 1) + GEAR[buf[i]]) >>> 0;
    if ((fp & maskS) === 0) return i + 1;
  }
  for (let i = normalPos; i < maxPos; i++) {
    fp = ((fp << 1) + GEAR[buf[i]]) >>> 0;
    if ((fp & maskL) === 0) return i + 1;
  }
  return maxPos;
}

export function sha256Buf(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}
