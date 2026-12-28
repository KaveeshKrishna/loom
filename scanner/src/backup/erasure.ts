/**
 * scanner/src/backup/erasure.ts — pure-TypeScript fault tolerance codecs:
 *
 *  1. `XOR_PARITY` (`k + 1`): bitwise XOR parity across k data shards.
 *     Survives loss of ANY 1 shard per stripe at only 1/k overhead (e.g. 25% for 4+1).
 *
 *  2. `REED_SOLOMON` (`k + m`): systematic Cauchy Reed-Solomon coding over
 *     GF(2^8) (primitive polynomial 0x11d). Every square submatrix of a Cauchy
 *     matrix is guaranteed invertible, so ANY m simultaneous shard losses (data
 *     and/or parity) across k+m distinct Google Drive accounts reconstruct
 *     bit-for-bit identically!
 *
 * Zero native dependencies.
 */

// ─── GF(2^8) tables (primitive poly x^8 + x^4 + x^3 + x^2 + 1 = 0x11d) ────────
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

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function gfInv(a: number): number {
  if (a === 0) throw new Error("GF(2^8) division by zero");
  return GF_EXP[255 - GF_LOG[a]];
}

// Precomputed multiply table for blazing-fast shard encoding/decoding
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

// ─── XOR Parity (k + 1) ──────────────────────────────────────────────────────

export function encodeXorParity(dataShards: Buffer[]): { parity: Buffer; shardSize: number } {
  if (dataShards.length < 1) throw new Error("XOR parity needs at least 1 data shard");
  const shardSize = Math.max(...dataShards.map((s) => s.length));
  const parity = Buffer.alloc(shardSize);
  for (const shard of dataShards) {
    for (let i = 0; i < shard.length; i++) parity[i] ^= shard[i];
  }
  return { parity, shardSize };
}

export function reconstructXorStripe(
  dataShards: (Buffer | null)[],
  parityShard: Buffer | null,
  originalLengths: number[],
  shardSize: number
): Buffer[] {
  const missingDataIdx: number[] = [];
  for (let i = 0; i < dataShards.length; i++) if (!dataShards[i]) missingDataIdx.push(i);
  const missingCount = missingDataIdx.length + (parityShard ? 0 : 1);
  if (missingCount > 1) {
    throw new Error(`XOR stripe is unrecoverable (${missingCount} shards missing; max 1 tolerated)`);
  }
  const out = dataShards.map((s, i) => (s ? Buffer.from(s.subarray(0, originalLengths[i])) : Buffer.alloc(0)));
  if (missingDataIdx.length === 1) {
    const target = missingDataIdx[0];
    const rec = Buffer.alloc(shardSize);
    if (parityShard) {
      for (let i = 0; i < parityShard.length; i++) rec[i] ^= parityShard[i];
    }
    for (let j = 0; j < dataShards.length; j++) {
      const s = dataShards[j];
      if (j === target || !s) continue;
      for (let i = 0; i < s.length; i++) rec[i] ^= s[i];
    }
    out[target] = rec.subarray(0, originalLengths[target]);
  }
  return out;
}

// ─── Systematic Cauchy Reed-Solomon (k + m, max k+m <= 256) ──────────────────

function cauchyParityMatrix(k: number, m: number): Uint8Array[] {
  if (k < 1 || m < 1 || k + m > 256) {
    throw new Error(`Invalid Reed-Solomon parameters (${k}+${m}); require k>=1, m>=1, k+m<=256`);
  }
  // x_i = i (for parity rows 0..m-1), y_j = m + j (for data cols 0..k-1) -> all distinct!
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
    if (pivot === n) throw new Error("Singular matrix in Reed-Solomon decoding");
    if (pivot !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivot];
      aug[pivot] = tmp;
    }
    const inv = gfInv(aug[col][col]);
    for (let c = 0; c < n * 2; c++) aug[col][c] = gfMul(aug[col][c], inv);
    for (let r = 0; r < n; r++) {
      if (r === col || aug[r][col] === 0) continue;
      const factor = aug[r][col];
      for (let c = 0; c < n * 2; c++) aug[r][c] ^= gfMul(factor, aug[col][c]);
    }
  }
  return aug.map((r) => r.slice(n));
}

export function encodeReedSolomon(dataShards: Buffer[], parityCount: number): { parityShards: Buffer[]; shardSize: number } {
  const k = dataShards.length;
  const m = parityCount;
  const shardSize = Math.max(...dataShards.map((s) => s.length));
  const padded = dataShards.map((s) => padTo(s, shardSize));
  const mat = cauchyParityMatrix(k, m);
  const parityShards: Buffer[] = [];

  for (let p = 0; p < m; p++) {
    const out = Buffer.alloc(shardSize);
    for (let j = 0; j < k; j++) {
      const coeff = mat[p][j];
      const tbl = MUL_TABLE[coeff];
      const src = padded[j];
      for (let i = 0; i < shardSize; i++) out[i] ^= tbl[src[i]];
    }
    parityShards.push(out);
  }
  return { parityShards, shardSize };
}

/**
 * Reconstruct all `k` data shards (and optionally regenerate missing parity)
 * given any `k` surviving shards out of `k + m`.
 */
export function reconstructReedSolomon(
  allShards: (Buffer | null)[], // length k + m: [data0..data_{k-1}, parity0..parity_{m-1}]
  k: number,
  m: number,
  originalDataLengths: number[],
  shardSize: number
): { dataShards: Buffer[]; parityShards: Buffer[] } {
  if (allShards.length !== k + m) throw new Error("Invalid shard array length");
  const available: number[] = [];
  for (let i = 0; i < k + m; i++) if (allShards[i]) available.push(i);
  if (available.length < k) {
    throw new Error(`Reed-Solomon stripe unrecoverable: only ${available.length} of ${k} required shards present`);
  }

  const pMat = cauchyParityMatrix(k, m);
  const rowOf = (idx: number): Uint8Array => {
    if (idx < k) {
      const r = new Uint8Array(k);
      r[idx] = 1;
      return r;
    }
    return pMat[idx - k];
  };

  // Pick first k surviving shards to solve for the original k data shards.
  const picked = available.slice(0, k);
  const subMat = picked.map((idx) => rowOf(idx));
  const inv = invertMatrix(subMat);
  const pickedBufs = picked.map((idx) => padTo(allShards[idx]!, shardSize));

  const dataFull: Buffer[] = [];
  for (let j = 0; j < k; j++) {
    const out = Buffer.alloc(shardSize);
    for (let t = 0; t < k; t++) {
      const coeff = inv[j][t];
      if (coeff === 0) continue;
      const tbl = MUL_TABLE[coeff];
      const src = pickedBufs[t];
      for (let i = 0; i < shardSize; i++) out[i] ^= tbl[src[i]];
    }
    dataFull.push(out);
  }

  const { parityShards } = encodeReedSolomon(dataFull, m);
  return {
    dataShards: dataFull.map((d, i) => Buffer.from(d.subarray(0, originalDataLengths[i]))),
    parityShards,
  };
}
