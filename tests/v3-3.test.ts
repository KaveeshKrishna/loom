import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const placer = require("../scanner/src/backup/placer.ts");
const scannerE2e = require("../scanner/src/backup/e2e-file.ts");
const webE2e = require("../web/lib/gdrive/e2e-file.ts");
const Module = require("node:module");
const origLoad = Module._load;
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === "@/lib/prisma") return { prisma: {} };
  if (request === "@/lib/gdrive/client") return { streamDriveMedia: async () => { throw new Error("unused"); } };
  return origLoad.call(this, request, parent, isMain);
};
const reader = require("../web/lib/backup/reader.ts");
Module._load = origLoad;
const scannerCodec = require("../scanner/src/backup/codec.ts");

process.env.LOOM_GDRIVE_ENCRYPTION_KEY = "test-v33-lmenc-key-0123456789abcdef";

// 1. Global cross-Vault cap enforcement in placer.ts
{
  const GiB = BigInt(1024 ** 3);
  const sharedCandidate = {
    driveAccountId: "acc1",
    label: "Shared Gmail",
    state: "ACTIVE" as const,
    status: "CONNECTED" as const,
    quotaLimitBytes: BigInt(15) * GiB,
    quotaUsedBytes: BigInt(8) * GiB, // 7 GiB free overall
    usedByBackupBytes: BigInt(2) * GiB, // only 2 GiB in THIS vault
    globalUsedByBackupBytes: BigInt(7) * GiB, // 7 GiB across ALL vaults!
    keepFreeBytes: BigInt(3) * GiB,
    maxBackupBytes: null,
    maxBackupPercent: 50, // 50% of 15 GiB = 7.5 GiB global cap -> only 0.5 GiB left!
    uploadedBytes24h: BigInt(0),
    uploadedWindowResetAt: null,
    priority: 0,
  };
  const hr = placer.computeAccountHeadroom(sharedCandidate);
  assert.equal(hr.eligible, true);
  assert.equal(hr.availableBytes, BigInt(Math.floor(0.5 * 1024 ** 3)), "globalUsedByBackupBytes MUST cap across all Vaults");

  const maxed = { ...sharedCandidate, globalUsedByBackupBytes: BigInt(8) * GiB };
  const hrMax = placer.computeAccountHeadroom(maxed);
  assert.equal(hrMax.eligible, false, "Must block when combined Vaults exceed maxBackupPercent");
  console.log("PASS 1: Global cross-Vault cap enforcement in placer.ts");
}

// 2. Scanner e2e-file.ts matches web/lib/gdrive/e2e-file.ts LMENC01 byte-for-byte
{
  const raw = crypto.randomBytes(scannerE2e.LMENC_ALIGNED_PLAIN_BLOCK + 4096);
  const { prefix, key, blockSize } = scannerE2e.buildAlignedLmencHeader({
    name: "restored-photo.jpg",
    mimeType: "image/jpeg",
    rawSize: raw.length,
  });
  const frames: Buffer[] = [prefix];
  for (let off = 0, idx = 0; off < raw.length; off += blockSize, idx++) {
    frames.push(scannerE2e.encryptLmencBlock(key, idx, raw.subarray(off, Math.min(raw.length, off + blockSize))));
  }
  const encrypted = Buffer.concat(frames);
  assert.equal(encrypted.length, scannerE2e.lmencCiphertextSize(prefix.length, raw.length, blockSize));

  const parsed = webE2e.parseLmencHeaderPrefix(encrypted.subarray(0, webE2e.LMENC_ALIGNED_HEADER_BYTES));
  assert.ok(parsed, "web parser must parse scanner-produced LMENC01 header");
  assert.equal(parsed.header.name, "restored-photo.jpg");
  assert.equal(parsed.header.mimeType, "image/jpeg");
  assert.equal(parsed.header.rawSize, raw.length);

  // Decrypt full stream via web decryptLmencStream
  const rs = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < encrypted.length; i += 65_536) {
        c.enqueue(encrypted.subarray(i, Math.min(encrypted.length, i + 65_536)));
      }
      c.close();
    },
  });
  const outReader = webE2e.decryptLmencStream(rs).getReader();
  const outParts: Buffer[] = [];
  while (true) {
    const { done, value } = await outReader.read();
    if (done) break;
    outParts.push(Buffer.from(value));
  }
  assert.ok(Buffer.concat(outParts).equals(raw), "scanner LMENC01 must decrypt cleanly via web reader");
  console.log("PASS 2: Scanner <-> Web LMENC01 cross-compatibility");
}

// 3. web/lib/backup/reader.ts decrypts & decompresses chunks written by scanner codec.ts
{
  const dek = scannerCodec.generateDek();
  const raw = Buffer.from("Hello LoomVault 3.3.0! ".repeat(500), "utf8");
  const comp = scannerCodec.compressChunk(raw, { codec: "zstd", level: 3, filename: "notes.txt" });
  const enc = scannerCodec.encryptChunk(comp.data, dek);
  const restored = reader.decryptAndDecompressChunk(enc.ciphertext, dek, enc.nonceHex, comp.compression);
  assert.ok(restored.equals(raw), "web reader must recover exact plaintext from scanner chunk");
  console.log("PASS 3: web/lib/backup/reader.ts <-> scanner/src/backup/codec.ts round-trip");
}

// 4. Hygiene check for personal strings in new helpContent
{
  const fs = require("node:fs");
  const src = fs.readFileSync("web/components/help/helpContent.ts", "utf8");
  assert.ok(!/sentinel|\/srv\/storage|\/srv\/apps\/loom|\bAbhi\b|56\.9/i.test(src), "helpContent must remain open-source clean");
  console.log("PASS 4: helpContent open-source hygiene check");
}

console.log("\nALL V3.3 VERIFICATION TESTS PASSED!");
