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

const fd = fs.openSync(inputPath, "r");
try {
  const fixed = Buffer.alloc(FIXED);
  if (fs.readSync(fd, fixed, 0, FIXED, 0) !== FIXED || !fixed.subarray(0, 7).equals(MAGIC)) {
    throw new Error("Not a valid LMENC01 file");
  }
  const hdrLen = fixed.readUInt32BE(51);
  const encHdr = Buffer.alloc(hdrLen);
  if (fs.readSync(fd, encHdr, 0, hdrLen, FIXED) !== hdrLen) throw new Error("Truncated LMENC01 header");
  const salt = fixed.subarray(7, 23);
  const key = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(secretStr, "utf8"), salt, Buffer.from("loom-gdrive-e2e:file-v1"), 32));
  const hd = crypto.createDecipheriv("aes-256-gcm", key, fixed.subarray(23, 35));
  hd.setAAD(Buffer.concat([MAGIC, salt]));
  hd.setAuthTag(fixed.subarray(35, 51));
  const header = JSON.parse(Buffer.concat([hd.update(encHdr), hd.final()]).toString("utf8"));

  const outPath = process.argv[3] || path.join(path.dirname(inputPath), path.basename(header.name));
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
    ws.write(plain);
    total += plain.length;
    pos += n;
  }
  await new Promise((res, rej) => {
    ws.on("error", rej);
    ws.end(res);
  });
  if (total !== header.rawSize) throw new Error(`Size mismatch: expected ${header.rawSize}, got ${total}`);
  console.log(`Decrypted "${header.name}" (${total} bytes) -> ${outPath}`);
} finally {
  fs.closeSync(fd);
}
