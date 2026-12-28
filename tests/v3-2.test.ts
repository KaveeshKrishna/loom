import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const e2e = require("../web/lib/gdrive/e2e-file.ts");
const policy = require("../web/lib/backup/policy.ts");

process.env.LOOM_GDRIVE_ENCRYPTION_KEY = "test-v32-lmenc-key-0123456789abcdef";

// 1. Aligned LMENC01 HTTP 206 range-seeking round-trip across multiple blocks
{
  const raw = crypto.randomBytes(e2e.LMENC_ALIGNED_PLAIN_BLOCK * 2 + 12345);
  const { prefix, key, blockSize } = e2e.buildAlignedLmencHeaderBytes({
    name: "seek-video.mp4",
    mimeType: "video/mp4",
    rawSize: raw.length,
  });
  const frames: Buffer[] = [prefix];
  for (let off = 0, idx = 0; off < raw.length; off += blockSize, idx++) {
    frames.push(e2e.encryptLmencBlock(key, idx, raw.subarray(off, Math.min(raw.length, off + blockSize))));
  }
  const combined = Buffer.concat(frames);

  const ranges: [number, number][] = [
    [0, 1023],
    [100, blockSize - 1],
    [blockSize - 50, blockSize + 500],
    [blockSize * 2 - 10, raw.length - 1],
    [raw.length - 256, raw.length - 1],
  ];
  for (const [start, end] of ranges) {
    const span = e2e.lmencEncryptedSpan({ dataOffset: prefix.length, rawSize: raw.length, blockSize }, start, end);
    const sliceEnc = combined.subarray(span.encStart, span.encEnd + 1);
    const rs = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < sliceEnc.length; i += 65_536) {
          c.enqueue(sliceEnc.subarray(i, Math.min(sliceEnc.length, i + 65_536)));
        }
        c.close();
      },
    });
    const outStream = e2e.decryptLmencRangeStream(rs, key, blockSize, span.firstBlock, start, end);
    const reader = outStream.getReader();
    const parts: Buffer[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(Buffer.from(value));
    }
    const out = Buffer.concat(parts);
    assert.ok(out.equals(raw.subarray(start, end + 1)), `Range ${start}-${end} mismatch`);
  }
  console.log("PASS 1: Aligned LMENC01 HTTP 206 range seeking across block boundaries");
}

// 2. Truncated ciphertext rejected by decryptLmencStream (emitted !== rawSize)
{
  const raw = crypto.randomBytes(128 * 1024);
  const enc = e2e.encryptLmencBuffer(raw, { name: "trunc.bin", mimeType: "application/octet-stream" });
  const truncated = enc.subarray(0, enc.length - 1024);
  const rs = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(truncated);
      c.close();
    },
  });
  let threw = false;
  try {
    const reader = e2e.decryptLmencStream(rs).getReader();
    while (!(await reader.read()).done) {
      /* drain */
    }
  } catch {
    threw = true;
  }
  assert.ok(threw, "Truncated LMENC01 stream MUST fail integrity check");
  console.log("PASS 2: decryptLmencStream rejects truncated ciphertext");
}

// 3. Linear-time ReDoS-immune glob matching
{
  assert.equal(policy.matchesExclude(".LoomTrash/foo/bar.jpg", [".LoomTrash/**"]), true);
  assert.equal(policy.matchesExclude("photos/sub/.loom-tmp-abc", ["**/.loom-tmp-*"]), true);
  assert.equal(policy.matchesExclude("photos/vacation/img.jpg", [".LoomTrash/**", "*.tmp"]), false);
  const t0 = Date.now();
  const pathological = `${"a".repeat(200)}!`;
  assert.equal(policy.matchesExclude(pathological, ["*a*a*a*a*a*a*a*a*a*a*b"]), false);
  assert.ok(Date.now() - t0 < 50, "globMatch must execute in linear time without backtracking");
  console.log("PASS 3: Linear-time ReDoS-immune matchesExclude()");
}

// 4. Fail-closed production secret checks
{
  const savedNodeEnv = process.env.NODE_ENV;
  const savedKey = process.env.LOOM_GDRIVE_ENCRYPTION_KEY;
  const savedAuth = process.env.BETTER_AUTH_SECRET;
  try {
    process.env.NODE_ENV = "production";
    delete process.env.LOOM_GDRIVE_ENCRYPTION_KEY;
    delete process.env.BETTER_AUTH_SECRET;
    assert.throws(() => e2e.deriveFileKey(crypto.randomBytes(16)), /must be set in production/i);
  } finally {
    process.env.NODE_ENV = savedNodeEnv;
    process.env.LOOM_GDRIVE_ENCRYPTION_KEY = savedKey;
    process.env.BETTER_AUTH_SECRET = savedAuth;
  }
  console.log("PASS 4: e2e-file.ts fails closed in production when encryption secrets are missing");
}

console.log("\nALL V3.2 VERIFICATION TESTS PASSED!");
