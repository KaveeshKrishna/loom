import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const e2e = require("../web/lib/gdrive/e2e-file.ts");

// 1. LMENC01 buffer round-trip + tamper detection
{
  const secret = Buffer.from("test-secret-for-lmenc-0123456789abcdef", "utf8");
  process.env.LOOM_GDRIVE_ENCRYPTION_KEY = secret.toString("utf8");
  const plain = crypto.randomBytes(5 * 1024 * 1024 + 123);
  const enc = e2e.encryptLmencBuffer(plain, { name: "Secret Tax 2026.pdf", mimeType: "application/pdf" });
  assert.ok(enc.subarray(0, 7).equals(Buffer.from("LMENC01")));
  assert.ok(!enc.includes(Buffer.from("Secret Tax 2026.pdf")), "Original filename must be hidden inside encrypted header");

  const dec = e2e.decryptLmencBuffer(enc);
  assert.equal(dec.header.name, "Secret Tax 2026.pdf");
  assert.equal(dec.header.mimeType, "application/pdf");
  assert.ok(dec.data.equals(plain), "Decrypted bytes must match plaintext byte-for-byte");

  // Flip 1 byte -> GCM auth tag MUST reject
  const tampered = Buffer.from(enc);
  tampered[tampered.length - 10] ^= 0xff;
  assert.throws(() => e2e.decryptLmencBuffer(tampered), "Tampered ciphertext must fail authentication");
  console.log("PASS 1: LMENC01 buffer round-trip + hidden filename + GCM tamper rejection");
}

// 2. Aligned 256 KiB header + 4 MiB frames (Google resumable upload exact alignment!)
{
  const raw = crypto.randomBytes(e2e.LMENC_ALIGNED_PLAIN_BLOCK + 5000);
  const { prefix, key, blockSize } = e2e.buildAlignedLmencHeaderBytes({
    name: "big-video.mp4",
    mimeType: "video/mp4",
    rawSize: raw.length,
  });
  assert.equal(prefix.length, 256 * 1024, "Header prefix must be exact 256 KiB");
  assert.equal(blockSize, 4 * 1024 * 1024 - 28);

  const b0 = e2e.encryptLmencBlock(key, 0, raw.subarray(0, blockSize));
  const b1 = e2e.encryptLmencBlock(key, 1, raw.subarray(blockSize));
  assert.equal(b0.length, 4 * 1024 * 1024, "Full encrypted frame must be exact 4 MiB");

  const combined = Buffer.concat([prefix, b0, b1]);
  assert.equal(combined.length, e2e.lmencCiphertextSize(prefix.length, raw.length, blockSize));

  // Verify standalone CLI script decrypts the aligned container byte-for-byte!
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-lmenc-"));
  const inFile = path.join(tmpDir, "opaque.lmenc");
  const outFile = path.join(tmpDir, "restored.mp4");
  fs.writeFileSync(inFile, combined);
  execFileSync("node", ["scripts/loom-decrypt-file.mjs", inFile, outFile], { env: { ...process.env } });
  const restored = fs.readFileSync(outFile);
  assert.ok(restored.equals(raw), "CLI loom-decrypt-file.mjs output must match plaintext byte-for-byte");
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log("PASS 2: Exact 256 KiB / 4 MiB aligned LMENC01 + standalone CLI decrypt");
}

// 3. Streaming decryptLmencStream round-trip
{
  const raw = crypto.randomBytes(4 * 1024 * 1024 + 777);
  const enc = e2e.encryptLmencBuffer(raw, { name: "stream-test.bin", mimeType: "application/octet-stream" });
  const rs = new ReadableStream({
    start(c) {
      for (let i = 0; i < enc.length; i += 100_000) {
        c.enqueue(enc.subarray(i, Math.min(enc.length, i + 100_000)));
      }
      c.close();
    },
  });
  let seenName = "";
  const decStream = e2e.decryptLmencStream(rs, (h) => {
    seenName = h.name;
  });
  const reader = decStream.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  const out = Buffer.concat(chunks);
  assert.equal(seenName, "stream-test.bin");
  assert.ok(out.equals(raw));
  console.log("PASS 3: Streaming decryptLmencStream arbitrary chunk boundaries");
}

console.log("\nALL V3.1 CORE E2E ENCRYPTION TESTS PASSED!");
