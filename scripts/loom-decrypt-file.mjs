#!/usr/bin/env node
/**
 * Standalone decrypt tool for Loom `LMENC01` (.lmenc) files downloaded directly
 * from Google Drive without running Loom.
 *
 * Usage:
 *   LOOM_GDRIVE_ENCRYPTION_KEY=... node scripts/loom-decrypt-file.mjs <in.lmenc> [outPath]
 *   (or set BETTER_AUTH_SECRET if no dedicated LOOM_GDRIVE_ENCRYPTION_KEY was used)
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MAGIC = Buffer.from("LMENC01");
const FIXED = 55;
const OVERHEAD = 28;

const inputPath = process.argv[2];
if (!inputPath) {
  console.error("Usage: node scripts/loom-decrypt-file.mjs <input.lmenc> [outputPath]");
  process.exit(2);
}

const secretStr = process.env.LOOM_GDRIVE_ENCRYPTION_KEY?.trim() || process.env.BETTER_AUTH_SECRET?.trim();
if (!secretStr) {
  console.error("Set LOOM_GDRIVE_ENCRYPTION_KEY (or BETTER_AUTH_SECRET) in your environment.");
  process.exit(2);
}
if (secretStr.length < 16) {
  console.warn("Warning: encryption secret is shorter than 16 characters.");
}

const MAX_HDR_BYTES = 256 * 1024;
const MAX_BLOCK_BYTES = 16 * 1024 * 1024;
let outPath = null;
let completed = false;
const fd = fs.openSync(inputPath, "r");
try {
  const fixed = Buffer.alloc(FIXED);
  if (fs.readSync(fd, fixed, 0, FIXED, 0) !== FIXED || !fixed.subarray(0, 7).equals(MAGIC)) {
    throw new Error("Not a valid LMENC01 file");
  }
  const hdrLen = fixed.readUInt32BE(51);
  if (hdrLen === 0 || hdrLen > MAX_HDR_BYTES) {
    throw new Error(`Invalid LMENC01 header length (${hdrLen})`);
  }
  const encHdr = Buffer.alloc(hdrLen);
  if (fs.readSync(fd, encHdr, 0, hdrLen, FIXED) !== hdrLen) throw new Error("Truncated LMENC01 header");
  const salt = fixed.subarray(7, 23);
  const key = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(secretStr, "utf8"), salt, Buffer.from("loom-gdrive-e2e:file-v1"), 32));
  const hd = crypto.createDecipheriv("aes-256-gcm", key, fixed.subarray(23, 35));
  hd.setAAD(Buffer.concat([MAGIC, salt]));
  hd.setAuthTag(fixed.subarray(35, 51));
  const header = JSON.parse(Buffer.concat([hd.update(encHdr), hd.final()]).toString("utf8"));
  if (!Number.isInteger(header.blockSize) || header.blockSize <= 0 || header.blockSize > MAX_BLOCK_BYTES) {
    throw new Error(`Invalid LMENC01 blockSize (${header.blockSize})`);
  }
  const safeName = path.basename(String(header.name ?? "")).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "");
  if (!safeName || safeName === "." || safeName === "..") {
    throw new Error("Refusing unsafe output filename from LMENC01 header");
  }

  outPath = process.argv[3] || path.join(path.dirname(inputPath), safeName);
  const ws = fs.createWriteStream(outPath);
  const stat = fs.fstatSync(fd);
  const stride = header.blockSize + OVERHEAD;
  let pos = FIXED + hdrLen;
  let idx = 0;
  let total = 0;
  const buf = Buffer.allocUnsafe(stride);

  while (pos < stat.size) {
    const want = Math.min(stride, stat.size - pos);
    const n = fs.readSync(fd, buf, 0, want, pos);
    if (n <= OVERHEAD) throw new Error("Truncated LMENC01 block");
    const frame = buf.subarray(0, n);
    const aad = Buffer.alloc(8);
    aad.writeBigUInt64BE(BigInt(idx++), 0);
    const dc = crypto.createDecipheriv("aes-256-gcm", key, frame.subarray(0, 12));
    dc.setAAD(aad);
    dc.setAuthTag(frame.subarray(12, 28));
    const plain = Buffer.concat([dc.update(frame.subarray(28)), dc.final()]);
    if (!ws.write(plain)) {
      await new Promise((res, rej) => {
        ws.once("drain", res);
        ws.once("error", rej);
      });
    }
    total += plain.length;
    pos += n;
  }
  await new Promise((res, rej) => {
    ws.on("error", rej);
    ws.end(res);
  });
  if (total !== header.rawSize) throw new Error(`Size mismatch: expected ${header.rawSize}, got ${total}`);
  completed = true;
  console.log(`Decrypted "${safeName}" (${total} bytes) -> ${outPath}`);
} finally {
  fs.closeSync(fd);
  if (!completed && outPath) {
    try { fs.rmSync(outPath, { force: true }); } catch { /* ignore */ }
  }
}
