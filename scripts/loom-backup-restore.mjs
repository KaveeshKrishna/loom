#!/usr/bin/env node
/**
 * scripts/loom-backup-restore.mjs — standalone bare-metal disaster-recovery tool.
 *
 * Restores a LoomVault snapshot (manifest v1 or v2) directly from a local folder
 * of downloaded `.loom-backup/repo-<id>/` files (manifest_*.json[.enc] + *.lmvp)
 * using your Recovery Key or Backup Passphrase — NO Loom server or PostgreSQL needed!
 *
 * Supports: NONE (1×), MIRROR_2X (either copy), XOR_PARITY (k+1), REED_SOLOMON (k+m),
 * repaired/migrated packs (via manifest v2 driveFileName), LRU fd caching, per-chunk
 * SHA-256 verification, and safe env/flag/stdin secret input.
 *
 * Usage:
 *   LOOM_RECOVERY_KEY=XXXX-... node scripts/loom-backup-restore.mjs \
 *     --manifest ./downloaded/manifest_<snapshotId>.json.enc \
 *     --packs-dir ./downloaded \
 *     --out ./restored-files
 */

import fs from "fs/promises";
import { createWriteStream } from "fs";
import path from "path";
import crypto from "crypto";
import zlib from "zlib";
import readline from "readline/promises";

function arg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
}

const manifestPath = arg("--manifest");
const packsDir = arg("--packs-dir");
const outDir = arg("--out");
const recoveryKeyArg = arg("--recovery-key") || process.env.LOOM_RECOVERY_KEY || null;
const passphraseArg = arg("--passphrase") || process.env.LOOM_BACKUP_PASSPHRASE || null;
const MAX_OPEN_PACK_FDS = 64;

if (!manifestPath || !packsDir || !outDir) {
  console.error(
    "Usage: node scripts/loom-backup-restore.mjs --manifest <path> --packs-dir <dir> --out <dir> " +
    "[--recovery-key KEY | --passphrase PASS] (or env LOOM_RECOVERY_KEY / LOOM_BACKUP_PASSPHRASE)"
  );
  process.exit(1);
}

// ─── GF(2^8) Cauchy Reed-Solomon & XOR recovery ──────────────────────────────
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
const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);
const gfInv = (a) => {
  if (a === 0) throw new Error("GF(2^8) division by zero");
  return GF_EXP[255 - GF_LOG[a]];
};
const MUL_TABLE = Array.from({ length: 256 }, (_, a) => {
  const row = new Uint8Array(256);
  for (let b = 0; b < 256; b++) row[b] = gfMul(a, b);
  return row;
});

function padTo(buf, len) {
  if (buf.length === len) return buf;
  const out = Buffer.alloc(len);
  buf.copy(out);
  return out;
}

function reconstructXorData(dataShards, parityShard, origLens, shardSize, targetIdx) {
  const missing = [];
  for (let i = 0; i < dataShards.length; i++) if (!dataShards[i]) missing.push(i);
  if (missing.length + (parityShard ? 0 : 1) > 1) {
    throw new Error(`XOR stripe unrecoverable (${missing.length + (parityShard ? 0 : 1)} shards missing)`);
  }
  if (dataShards[targetIdx]) return dataShards[targetIdx].subarray(0, origLens[targetIdx]);
  const rec = Buffer.alloc(shardSize);
  if (parityShard) for (let i = 0; i < parityShard.length; i++) rec[i] ^= parityShard[i];
  for (let j = 0; j < dataShards.length; j++) {
    const s = dataShards[j];
    if (j === targetIdx || !s) continue;
    for (let i = 0; i < s.length; i++) rec[i] ^= s[i];
  }
  return rec.subarray(0, origLens[targetIdx]);
}

function cauchyParityMatrix(k, m) {
  return Array.from({ length: m }, (_, i) => {
    const row = new Uint8Array(k);
    for (let j = 0; j < k; j++) row[j] = gfInv(i ^ (m + j));
    return row;
  });
}

function invertMatrix(matrix) {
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

function reconstructRsData(allShards, k, m, origLens, shardSize, targetIdx) {
  const avail = [];
  for (let i = 0; i < k + m; i++) if (allShards[i]) avail.push(i);
  if (avail.length < k) {
    throw new Error(`Reed-Solomon stripe unrecoverable (only ${avail.length}/${k} shards present)`);
  }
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
  const bufs = picked.map((idx) => padTo(allShards[idx], shardSize));
  const out = Buffer.alloc(shardSize);
  for (let t = 0; t < k; t++) {
    const c = inv[targetIdx][t];
    if (!c) continue;
    const tbl = MUL_TABLE[c];
    const src = bufs[t];
    for (let i = 0; i < shardSize; i++) out[i] ^= tbl[src[i]];
  }
  return out.subarray(0, origLens[targetIdx]);
}

// ─── Crypto helpers ──────────────────────────────────────────────────────────
function unwrapDek(blob, kek) {
  const parts = String(blob ?? "").split(".");
  if (parts.length !== 3) throw new Error("Invalid wrapped DEK format");
  const [iv, tag, enc] = parts.map((p) => Buffer.from(p, "base64url"));
  if (iv.length !== 12 || tag.length !== 16) throw new Error("Invalid wrapped DEK IV/tag length");
  const d = crypto.createDecipheriv("aes-256-gcm", kek, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]);
}

function decryptBlob(buf, dek, nonceHex) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) throw new Error("Encrypted blob truncated");
  if (!/^[0-9a-fA-F]{24}$/.test(String(nonceHex ?? ""))) throw new Error("Invalid AES-GCM nonce");
  const iv = Buffer.from(nonceHex, "hex");
  const tag = buf.subarray(buf.length - 16);
  const ct = buf.subarray(0, buf.length - 16);
  const d = crypto.createDecipheriv("aes-256-gcm", dek, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

function decompress(buf, codec) {
  if (codec === "none") return buf;
  if (codec === "zstd" && typeof zlib.zstdDecompressSync === "function") return zlib.zstdDecompressSync(buf);
  throw new Error(`Unsupported compression codec: ${codec} (requires Node >= 22.15)`);
}

function looksEncryptedManifest(rawBuf) {
  const nl = rawBuf.indexOf(10);
  if (nl <= 0 || nl > 16 * 1024) return false;
  try {
    const hdr = JSON.parse(rawBuf.subarray(0, nl).toString("utf8"));
    return hdr && hdr.enc === "aes-256-gcm" && typeof hdr.n === "string";
  } catch {
    return false;
  }
}

async function promptSecret(label) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(`${label}: `)).trim();
  } finally {
    rl.close();
  }
}

async function main() {
  const rawManifest = await fs.readFile(manifestPath);
  let manifest;
  let dek = null;

  if (manifestPath.endsWith(".enc") || looksEncryptedManifest(rawManifest)) {
    const nl = rawManifest.indexOf(10);
    if (nl <= 0) throw new Error("Malformed encrypted manifest (missing header newline)");
    const hdr = JSON.parse(rawManifest.subarray(0, nl).toString("utf8"));
    const body = rawManifest.subarray(nl + 1);
    let secret = recoveryKeyArg ? recoveryKeyArg.replace(/[\s-]/g, "").toUpperCase() : passphraseArg;
    if (!secret && process.stdin.isTTY) {
      const entered = await promptSecret("Enter Recovery Key or Vault Passphrase");
      secret = entered.includes("-") ? entered.replace(/[\s-]/g, "").toUpperCase() : entered;
    }
    if (!secret) throw new Error("Encrypted manifest requires LOOM_RECOVERY_KEY, LOOM_BACKUP_PASSPHRASE, --recovery-key, or --passphrase");
    if (!hdr.salt || !hdr.wrappedDekPassphraseEnc) {
      throw new Error("Encrypted manifest header is missing salt/wrappedDekPassphraseEnc; cannot unwrap DEK.");
    }
    const kek = crypto.scryptSync(secret, Buffer.from(hdr.salt, "hex"), 32, { N: 16384, r: 8, p: 1 });
    try {
      dek = unwrapDek(hdr.wrappedDekPassphraseEnc, kek);
      manifest = JSON.parse(decryptBlob(body, dek, hdr.n).toString("utf8"));
    } catch {
      console.error("Failed to unwrap/decrypt manifest. Verify your Recovery Key or Backup Passphrase.");
      process.exit(1);
    }
  } else {
    manifest = JSON.parse(rawManifest.toString("utf8"));
  }

  const chunkMap = new Map(manifest.chunks.map((c) => [c.sha256, c]));
  const packMetaMap = new Map(manifest.packs.map((p) => [p.id, p]));
  const stripeMetaMap = new Map((manifest.stripes ?? []).map((s) => [s.id, s]));
  const packsByStripe = new Map();
  for (const p of manifest.packs) {
    if (!p.stripeId) continue;
    const arr = packsByStripe.get(p.stripeId) ?? [];
    arr.push(p);
    packsByStripe.set(p.stripeId, arr);
  }

  const dirFiles = await fs.readdir(packsDir);
  const dirFileSet = new Set(dirFiles);
  const packFiles = new Map();
  for (const p of manifest.packs) {
    if (p.driveFileName && dirFileSet.has(p.driveFileName)) {
      packFiles.set(p.id, path.join(packsDir, p.driveFileName));
      continue;
    }
    for (const f of dirFiles) {
      const matched =
        (p.driveFileName && f === p.driveFileName) ||
        f.includes(p.id) ||
        (p.driveFileId && f.includes(p.driveFileId)) ||
        (p.stripeId && f.startsWith(`repaired_${p.stripeId}_${p.shardIndex}`)) ||
        (p.stripeId && f.includes(p.stripeId) && (f.includes(`_d${p.shardIndex}.`) || f.includes(`_m.lmvp.${p.shardIndex}`)));
      if (matched) {
        packFiles.set(p.id, path.join(packsDir, f));
        break;
      }
    }
  }

  // LRU file-descriptor cache (never exhausts OS ulimit -n on large vaults!)
  const fdLru = new Map();
  const getPackHandle = async (pFile) => {
    let fh = fdLru.get(pFile);
    if (fh) {
      fdLru.delete(pFile);
      fdLru.set(pFile, fh);
      return fh;
    }
    while (fdLru.size >= MAX_OPEN_PACK_FDS) {
      const oldestKey = fdLru.keys().next().value;
      const oldestFh = fdLru.get(oldestKey);
      fdLru.delete(oldestKey);
      await oldestFh.close().catch(() => {});
    }
    fh = await fs.open(pFile, "r");
    fdLru.set(pFile, fh);
    return fh;
  };

  const readVerifiedLocalPack = async (pack) => {
    const pFile = packFiles.get(pack.id);
    if (!pFile) return null;
    const buf = await fs.readFile(pFile);
    if (pack.storedSize && String(buf.length) !== String(pack.storedSize)) return null;
    if (pack.driveMd5) {
      const md5 = crypto.createHash("md5").update(buf).digest("hex");
      if (md5 !== String(pack.driveMd5).toLowerCase()) return null;
    }
    return buf;
  };

  const reconstructedPackCache = new Map();
  const resolvePackFileOrBuffer = async (packId) => {
    const direct = packFiles.get(packId);
    if (direct) return { kind: "file", path: direct };
    const cached = reconstructedPackCache.get(packId);
    if (cached) return { kind: "buf", buf: cached };

    const pack = packMetaMap.get(packId);
    if (!pack || !pack.stripeId) {
      throw new Error(`Missing pack file for packId ${packId}${pack?.driveFileName ? ` (${pack.driveFileName})` : ""}`);
    }
    const peers = packsByStripe.get(pack.stripeId) ?? [];
    const stripeMeta = stripeMetaMap.get(pack.stripeId);
    const mode = stripeMeta?.redundancyMode ?? manifest.repository?.redundancyMode;

    if (mode === "MIRROR_2X") {
      for (const peer of peers) {
        if (peer.id === pack.id) continue;
        const pFile = packFiles.get(peer.id);
        if (pFile) return { kind: "file", path: pFile };
      }
      throw new Error(`Missing both primary and mirror pack for stripe ${pack.stripeId}`);
    }

    const dataPacks = peers.filter((p) => p.role === "DATA").sort((a, b) => a.shardIndex - b.shardIndex);
    const parityPacks = peers.filter((p) => p.role === "PARITY").sort((a, b) => a.shardIndex - b.shardIndex);
    const targetIdx = dataPacks.findIndex((p) => p.id === pack.id);
    if (targetIdx < 0) throw new Error(`Pack ${packId} is not a DATA shard in stripe ${pack.stripeId}`);

    const dataBufs = [];
    for (const dp of dataPacks) dataBufs.push(await readVerifiedLocalPack(dp));
    const parityBufs = [];
    for (const pp of parityPacks) parityBufs.push(await readVerifiedLocalPack(pp));
    const origLens = dataPacks.map((dp) => Number(dp.storedSize));
    const shardSize = stripeMeta ? Number(stripeMeta.shardSizeBytes) : Math.max(...origLens, ...parityBufs.filter(Boolean).map((b) => b.length));

    const rec =
      mode === "XOR_PARITY"
        ? reconstructXorData(dataBufs, parityBufs[0] ?? null, origLens, shardSize, targetIdx)
        : reconstructRsData(
            [...dataBufs, ...parityBufs],
            stripeMeta?.dataShards ?? dataPacks.length,
            stripeMeta?.parityShards ?? parityPacks.length,
            origLens,
            shardSize,
            targetIdx
          );
    if (reconstructedPackCache.size >= 2) reconstructedPackCache.clear();
    reconstructedPackCache.set(packId, rec);
    return { kind: "buf", buf: rec };
  };

  const outRoot = path.resolve(outDir);
  await fs.mkdir(outRoot, { recursive: true });
  const t0 = Date.now();
  let restored = 0;

  try {
    for (const entry of manifest.entries) {
      const rel = String(entry.relativePath ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
      const target = path.resolve(outRoot, rel);
      if (target !== outRoot && !target.startsWith(outRoot + path.sep)) {
        throw new Error(`Unsafe path rejected in manifest: ${entry.relativePath}`);
      }
      if (entry.type === "DIRECTORY") {
        await fs.mkdir(target, { recursive: true });
        continue;
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      const existing = await fs.lstat(target).catch(() => null);
      if (existing?.isSymbolicLink()) throw new Error(`Refusing to overwrite symlink at ${target}`);

      const ws = createWriteStream(target, { flags: "w" });
      let wsErr = null;
      ws.on("error", (err) => { wsErr = err; });
      const hasher = crypto.createHash("sha256");
      try {
        for (const ref of entry.chunkHashes || []) {
          if (wsErr) throw wsErr;
          const ch = chunkMap.get(ref.h);
          if (!ch || !ch.packId) throw new Error(`Missing chunk metadata: ${ref.h}`);
          const src = await resolvePackFileOrBuffer(ch.packId);
          let data;
          if (src.kind === "file") {
            const fh = await getPackHandle(src.path);
            data = Buffer.allocUnsafe(ch.packLength);
            const { bytesRead } = await fh.read(data, 0, ch.packLength, ch.packOffset);
            if (bytesRead !== ch.packLength) throw new Error(`Truncated chunk read for ${ref.h}`);
          } else {
            data = Buffer.from(src.buf.subarray(ch.packOffset, ch.packOffset + ch.packLength));
          }
          if (dek && ch.nonce) data = decryptBlob(data, dek, ch.nonce);
          const raw = decompress(data, ch.compression);
          const chunkSha = crypto.createHash("sha256").update(raw).digest("hex");
          if (chunkSha !== ref.h) throw new Error(`Chunk SHA-256 mismatch for ${ref.h}`);
          hasher.update(raw);
          if (!ws.write(raw)) {
            await new Promise((resolve, reject) => {
              if (wsErr) return reject(wsErr);
              const onDrain = () => { ws.off("error", onErr); resolve(); };
              const onErr = (err) => { ws.off("drain", onDrain); reject(err); };
              ws.once("drain", onDrain);
              ws.once("error", onErr);
            });
          }
        }
        await new Promise((resolve, reject) => {
          if (wsErr) return reject(wsErr);
          ws.once("error", reject);
          ws.end(() => (wsErr ? reject(wsErr) : resolve()));
        });
      } catch (err) {
        ws.destroy();
        await fs.rm(target, { force: true }).catch(() => {});
        throw err;
      }
      const digest = hasher.digest("hex");
      if (entry.sha256 && digest !== entry.sha256) {
        await fs.rm(target, { force: true }).catch(() => {});
        throw new Error(`SHA-256 mismatch on ${entry.relativePath}`);
      }
      restored++;
    }
  } finally {
    for (const fh of fdLru.values()) await fh.close().catch(() => {});
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`Restored ${restored} file(s) successfully into ${outRoot} in ${secs}s`);
}

main().catch((err) => {
  console.error("Restore failed:", err.message);
  process.exit(1);
});
