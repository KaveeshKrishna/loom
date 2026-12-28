#!/usr/bin/env node
/**
 * scripts/loom-backup-restore.mjs — standalone bare-metal disaster-recovery tool.
 *
 * Restores a LoomVault snapshot directly from a local folder of downloaded
 * `.loom-backup/repo-<id>/` files (manifest_*.json[.enc] + *.lmvp packs) using
 * your Recovery Key or Backup Passphrase — NO Loom server or PostgreSQL needed!
 *
 * Usage:
 *   node scripts/loom-backup-restore.mjs \
 *     --manifest ./downloaded/manifest_<snapshotId>.json.enc \
 *     --packs-dir ./downloaded \
 *     --out ./restored-files \
 *     --recovery-key XXXX-XXXX-...
 */

import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import zlib from "zlib";

function arg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
}

const manifestPath = arg("--manifest");
const packsDir = arg("--packs-dir");
const outDir = arg("--out");
const recoveryKey = arg("--recovery-key");
const passphrase = arg("--passphrase");

if (!manifestPath || !packsDir || !outDir) {
  console.error("Usage: node scripts/loom-backup-restore.mjs --manifest <path> --packs-dir <dir> --out <dir> [--recovery-key KEY | --passphrase PASS]");
  process.exit(1);
}

function unwrapDek(blob, kek) {
  const [iv, tag, enc] = blob.split(".").map((p) => Buffer.from(p, "base64url"));
  const d = crypto.createDecipheriv("aes-256-gcm", kek, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]);
}

function decryptBlob(buf, dek, nonceHex) {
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

async function main() {
  const rawManifest = await fs.readFile(manifestPath);
  let manifest;
  let dek = null;

  if (manifestPath.endsWith(".enc")) {
    const nl = rawManifest.indexOf(10);
    const hdr = JSON.parse(rawManifest.subarray(0, nl).toString("utf8"));
    const body = rawManifest.subarray(nl + 1);
    const secret = recoveryKey ? recoveryKey.replace(/[\s-]/g, "").toUpperCase() : passphrase;
    if (!secret) throw new Error("Encrypted manifest requires --recovery-key or --passphrase");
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
  const packFiles = new Map();
  for (const f of await fs.readdir(packsDir)) {
    for (const p of manifest.packs) {
      if (f.includes(p.id) || f.includes(p.driveFileId) || (p.stripeId && f.includes(p.stripeId) && f.includes(`_d${p.shardIndex}.`))) {
        packFiles.set(p.id, path.join(packsDir, f));
      }
    }
  }

  let restored = 0;
  for (const entry of manifest.entries) {
    const target = path.join(outDir, entry.relativePath);
    if (entry.type === "DIRECTORY") {
      await fs.mkdir(target, { recursive: true });
      continue;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    const hasher = crypto.createHash("sha256");
    const parts = [];
    for (const ref of entry.chunkHashes || []) {
      const ch = chunkMap.get(ref.h);
      if (!ch || !ch.packId) throw new Error(`Missing chunk metadata: ${ref.h}`);
      const pFile = packFiles.get(ch.packId);
      if (!pFile) throw new Error(`Missing pack file for packId ${ch.packId}`);
      const pBuf = await fs.readFile(pFile);
      let data = pBuf.subarray(ch.packOffset, ch.packOffset + ch.packLength);
      if (dek && ch.nonce) data = decryptBlob(data, dek, ch.nonce);
      const raw = decompress(data, ch.compression);
      hasher.update(raw);
      parts.push(raw);
    }
    const full = Buffer.concat(parts);
    const digest = hasher.digest("hex");
    if (entry.sha256 && digest !== entry.sha256) {
      throw new Error(`SHA-256 mismatch on ${entry.relativePath}`);
    }
    await fs.writeFile(target, full);
    restored++;
  }
  console.log(`Restored ${restored} file(s) successfully into ${outDir}`);
}

main().catch((err) => {
  console.error("Restore failed:", err.message);
  process.exit(1);
});
