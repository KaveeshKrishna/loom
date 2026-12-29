import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const e2e = require("../web/lib/gdrive/e2e-file.ts");
const sendFile = require("../web/lib/send-file.ts");

async function readStream(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function toWebStream(buf: Buffer, chunkSize = 65536): ReadableStream<Uint8Array> {
  let off = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (off >= buf.length) {
        controller.close();
        return;
      }
      const end = Math.min(buf.length, off + chunkSize);
      controller.enqueue(buf.subarray(off, end));
      off = end;
    },
  });
}

async function main() {
  // 1. Aligned LMENC01 round-trip for 0-byte, small (< 4 MiB), and multi-block (> 4 MiB) payloads
  for (const size of [0, 137, e2e.LMENC_ALIGNED_PLAIN_BLOCK, e2e.LMENC_ALIGNED_PLAIN_BLOCK + 12345]) {
    const plain = size === 0 ? Buffer.alloc(0) : crypto.randomBytes(size);
    const origName = "café + holiday (final).mp4";
    const { prefix, key, blockSize } = e2e.buildAlignedLmencHeaderBytes({
      name: origName,
      mimeType: "video/mp4",
      rawSize: size,
    });
    assert.equal(prefix.length, e2e.LMENC_ALIGNED_HEADER_BYTES, "aligned header must be exactly 256 KiB");

    const frames: Buffer[] = [prefix];
    let idx = 0;
    for (let off = 0; off < size; off += blockSize) {
      frames.push(e2e.encryptLmencBlock(key, idx++, plain.subarray(off, Math.min(size, off + blockSize))));
    }
    const encrypted = Buffer.concat(frames);
    assert.equal(encrypted.length, e2e.lmencCiphertextSize(prefix.length, size, blockSize));

    const parsed = e2e.parseLmencHeaderPrefix(encrypted.subarray(0, e2e.LMENC_ALIGNED_HEADER_BYTES));
    assert.ok(parsed, "header must parse from 256 KiB prefix");
    assert.equal(parsed.header.name, origName);
    assert.equal(parsed.header.mimeType, "video/mp4");
    assert.equal(parsed.header.rawSize, size);
    assert.equal(parsed.dataOffset, e2e.LMENC_ALIGNED_HEADER_BYTES);

    if (size > 0) {
      // Full 200 OK stream decryption
      const fullSpan = e2e.lmencEncryptedSpan(
        { dataOffset: parsed.dataOffset, rawSize: size, blockSize: parsed.header.blockSize },
        0,
        size - 1
      );
      const decryptedFull = await readStream(
        e2e.decryptLmencRangeStream(
          toWebStream(encrypted.subarray(fullSpan.encStart, fullSpan.encEnd + 1)),
          parsed.key,
          parsed.header.blockSize,
          fullSpan.firstBlock,
          0,
          size - 1
        )
      );
      assert.deepEqual(decryptedFull, plain, `full decrypt mismatch for size=${size}`);

      // Partial 206 range across block boundary (if > 1 block) or middle slice
      const start = Math.max(0, size - 4096);
      const end = size - 1;
      const rangeSpan = e2e.lmencEncryptedSpan(
        { dataOffset: parsed.dataOffset, rawSize: size, blockSize: parsed.header.blockSize },
        start,
        end
      );
      const decryptedRange = await readStream(
        e2e.decryptLmencRangeStream(
          toWebStream(encrypted.subarray(rangeSpan.encStart, rangeSpan.encEnd + 1)),
          parsed.key,
          parsed.header.blockSize,
          rangeSpan.firstBlock,
          start,
          end
        )
      );
      assert.deepEqual(decryptedRange, plain.subarray(start, end + 1), `range decrypt mismatch for size=${size}`);
    }

    // Content-Disposition encodes original Unicode filename via RFC 5987
    const cd = sendFile.contentDisposition("attachment", parsed.header.name);
    assert.equal(
      cd,
      `attachment; filename="caf_ + holiday (final).mp4"; filename*=UTF-8''caf%C3%A9%20%2B%20holiday%20%28final%29.mp4`
    );
  }
  console.log("PASS 1: LMENC01 aligned encrypt -> 200/206 decrypt -> Content-Disposition (0B, small, exact block, multi-block)");

  // 2. Rejects cross-block-size or corrupted tag cleanly
  {
    const plain = crypto.randomBytes(1024);
    const enc = e2e.encryptLmencBuffer(plain, { name: "secret.pdf", mimeType: "application/pdf" });
    enc[enc.length - 1] ^= 0xff;
    assert.throws(() => e2e.decryptLmencBuffer(enc), /Unable to authenticate|Unsupported state/);
  }
  console.log("PASS 2: LMENC01 rejects tampered ciphertext");

  console.log("\nALL V3.3.2 REGRESSION TESTS PASSED!");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
