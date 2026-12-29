/**
 * Phase 1 unit & stress test suite for LoomVault backup engine & bare-metal DR.
 * Run with Node >= 22 (via docker node:22-alpine or tsx).
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { chunkBufferFastCdc, streamFastCdcChunks, sha256Buf } from "../src/backup/chunker.ts";
import { compressChunk, decompressChunk, decryptChunk, deriveKeyFromPassphrase, encryptChunk, generateDek, wrapDek, unwrapDek } from "../src/backup/codec.ts";
import { encodeXorParity, reconstructXorStripe, encodeReedSolomon, reconstructReedSolomon } from "../src/backup/erasure.ts";
import { computeNextRunAt } from "../src/backup/scheduler.ts";

async function* piecesOf(buf, size) {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, Math.min(buf.length, i + size));
}

async function testFastCdcParityAndEdgeCases() {
  const data = crypto.randomBytes(12 * 1024 * 1024 + 12345);
  const cfg = { minBytes: 256 * 1024, avgBytes: 1024 * 1024, maxBytes: 2 * 1024 * 1024 };
  const buffered = chunkBufferFastCdc(data, cfg);
  const streamed = [];
  for await (const c of streamFastCdcChunks(piecesOf(data, 64 * 1024), cfg)) streamed.push(c);

  assert.equal(streamed.length, buffered.length, "chunk count mismatch");
  for (let i = 0; i < buffered.length; i++) {
    assert.equal(streamed[i].sha256, buffered[i].sha256, `chunk ${i} hash mismatch`);
    assert.equal(streamed[i].rawSize, buffered[i].rawSize, `chunk ${i} size mismatch`);
  }
  const rebuilt = Buffer.concat(streamed.map((c) => c.data));
  assert.equal(sha256Buf(rebuilt), sha256Buf(data), "rebuilt stream mismatch");

  // minBytes >= avgBytes clamp regression check
  const edgeCfg = { minBytes: 1024, avgBytes: 512, maxBytes: 4096 };
  const edge = chunkBufferFastCdc(crypto.randomBytes(10_000), edgeCfg);
  for (let i = 0; i < edge.length - 1; i++) {
    assert.ok(edge[i].rawSize >= edgeCfg.minBytes, `chunk ${i} smaller than minBytes`);
  }
  console.log("PASS: FastCDC streaming/buffered parity & edge cases");
}

async function testLargeStreamBoundedMemory() {
  // Simulate a 512 MiB stream in 64 KiB pieces (scaled fast stress test verifying flat RSS + high throughput!)
  const totalBytes = 512 * 1024 * 1024;
  const pieceSize = 64 * 1024;
  const pattern = crypto.randomBytes(pieceSize);
  const t0 = Date.now();
  let seenBytes = 0;
  let maxRss = 0;
  let chunkCount = 0;
  async function* gen() {
    let rem = totalBytes;
    while (rem > 0) {
      const n = Math.min(rem, pieceSize);
      rem -= n;
      yield pattern.subarray(0, n);
    }
  }
  for await (const c of streamFastCdcChunks(gen(), { minBytes: 1024 * 1024, avgBytes: 4 * 1024 * 1024, maxBytes: 8 * 1024 * 1024 })) {
    seenBytes += c.rawSize;
    chunkCount++;
    if (chunkCount % 16 === 0) maxRss = Math.max(maxRss, process.memoryUsage().rss);
  }
  const elapsedMs = Date.now() - t0;
  const mbps = (totalBytes / (1024 * 1024)) / (elapsedMs / 1000);
  const rssMb = maxRss / (1024 * 1024);
  assert.equal(seenBytes, totalBytes);
  assert.ok(rssMb < 400, `RSS too high: ${rssMb.toFixed(1)} MiB`);
  console.log(`PASS: 512 MiB stream hashed in ${elapsedMs}ms (${mbps.toFixed(1)} MB/s), peak RSS ${rssMb.toFixed(1)} MiB, ${chunkCount} chunks`);
}

function testCodecAndErasure() {
  const dek = generateDek();
  const salt = crypto.randomBytes(16).toString("hex");
  const kek = deriveKeyFromPassphrase("super-secret-pass", salt);
  const wrapped = wrapDek(dek, kek);
  assert.deepEqual(unwrapDek(wrapped, kek), dek);

  // Short IV / wrong tag length rejected
  const badIv = [Buffer.alloc(8), Buffer.alloc(16), Buffer.alloc(32)].map((b) => b.toString("base64url")).join(".");
  assert.throws(() => unwrapDek(badIv, kek), /length/i);

  const sample = Buffer.from("LoomVault compressible text ".repeat(500));
  const comp = compressChunk(sample, { codec: "zstd", level: 3, filename: "notes.txt" });
  const enc = encryptChunk(comp.data, dek);
  assert.throws(() => decryptChunk(enc.ciphertext, dek, "abcd"), /nonce/i);
  const dec = decryptChunk(enc.ciphertext, dek, enc.nonceHex);
  assert.deepEqual(decompressChunk(dec, comp.compression), sample);

  // XOR 4+1
  const dShards = [100_000, 120_000, 80_000, 120_000].map((n) => crypto.randomBytes(n));
  const origLens = dShards.map((b) => b.length);
  const xor = encodeXorParity(dShards);
  const recXor = reconstructXorStripe([dShards[0], null, dShards[2], dShards[3]], xor.parity, origLens, xor.shardSize);
  assert.deepEqual(recXor[1], dShards[1]);

  // RS 4+2 (lose 2 shards simultaneously)
  const rs = encodeReedSolomon(dShards, 2);
  const recRs = reconstructReedSolomon([null, dShards[1], null, dShards[3], rs.parityShards[0], rs.parityShards[1]], 4, 2, origLens, rs.shardSize);
  assert.deepEqual(recRs.dataShards[0], dShards[0]);
  assert.deepEqual(recRs.dataShards[2], dShards[2]);
  console.log("PASS: Codec GCM validation + zstd + XOR 4+1 + RS 4+2");
}

function testCron() {
  // DOW 7 treated as Sunday (0)
  const sun = computeNextRunAt("CRON", { cronExpr: "0 3 * * 7", from: new Date("2026-12-28T00:00:00Z") });
  assert.ok(sun && sun.getUTCDay() === 0 && sun.getUTCHours() === 3, `Expected Sunday 03:00 UTC, got ${sun}`);
  // Impossible date returns null quickly (no spin)
  const t0 = Date.now();
  const imp = computeNextRunAt("CRON", { cronExpr: "0 0 31 2 *", from: new Date("2026-01-01T00:00:00Z") });
  assert.equal(imp, null);
  assert.ok(Date.now() - t0 < 500, "impossible cron took too long");
  console.log("PASS: Cron parser (DOW 7, impossible date fast null)");
}

async function testBareMetalDrMatrix() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "loom-dr-test-"));
  const packsDir = path.join(tmp, "packs");
  const outDir = path.join(tmp, "out");
  await fs.mkdir(packsDir, { recursive: true });
  const dek = generateDek();
  const salt = crypto.randomBytes(16).toString("hex");
  const recoveryKey = "ABCD-1234-EFGH-5678";
  const normKey = recoveryKey.replace(/[\s-]/g, "").toUpperCase();
  const wrappedDekPassphraseEnc = wrapDek(dek, deriveKeyFromPassphrase(normKey, salt));

  const PACK_MAGIC = Buffer.from("LMVP01");
  const makeChunk = (buf) => {
    const sha = sha256Buf(buf);
    const enc = encryptChunk(buf, dek);
    return { sha, rawSize: buf.length, storedSize: buf.length, compression: "none", nonce: enc.nonceHex, payload: enc.ciphertext };
  };
  const makePack = (chunks) => {
    const parts = [PACK_MAGIC];
    let off = PACK_MAGIC.length;
    const meta = [];
    for (const c of chunks) {
      parts.push(c.payload);
      meta.push({ sha256: c.sha, rawSize: c.rawSize, storedSize: c.storedSize, compression: c.compression, nonce: c.nonce, packOffset: off, packLength: c.payload.length });
      off += c.payload.length;
    }
    return { buf: Buffer.concat(parts), meta };
  };

  // File 1: NONE pack (random filename matched via driveFileName)
  const f1 = crypto.randomBytes(50_000);
  const c1 = makeChunk(f1);
  const p1 = makePack([c1]);
  const p1Name = "pack_1766999999_deadbeef.lmvp";
  await fs.writeFile(path.join(packsDir, p1Name), p1.buf);

  // File 2: MIRROR_2X stripe (primary MISSING, only mirror .1 survives!)
  const f2 = crypto.randomBytes(50_000);
  const c2 = makeChunk(f2);
  const p2 = makePack([c2]);
  const p2MirrorName = "stripe_stm1_m.lmvp.1";
  await fs.writeFile(path.join(packsDir, p2MirrorName), p2.buf);

  // File 3: XOR_PARITY 2+1 stripe (data shard 0 MISSING, recovered via d1 + p0!)
  const f3a = crypto.randomBytes(50_000);
  const f3b = crypto.randomBytes(40_000);
  const c3a = makeChunk(f3a);
  const c3b = makeChunk(f3b);
  const p3a = makePack([c3a]);
  const p3b = makePack([c3b]);
  const xorEnc = encodeXorParity([p3a.buf, p3b.buf]);
  await fs.writeFile(path.join(packsDir, "repaired_stx1_1_999.lmvp"), p3b.buf);
  await fs.writeFile(path.join(packsDir, "stripe_stx1_p0.lmvp"), xorEnc.parity);

  // File 4: REED_SOLOMON 2+2 stripe (both data shards MISSING, recovered via p0 + p1!)
  const f4a = crypto.randomBytes(32_000);
  const f4b = crypto.randomBytes(28_000);
  const c4a = makeChunk(f4a);
  const c4b = makeChunk(f4b);
  const p4a = makePack([c4a]);
  const p4b = makePack([c4b]);
  const rsEnc = encodeReedSolomon([p4a.buf, p4b.buf], 2);
  await fs.writeFile(path.join(packsDir, "stripe_strs_p0.lmvp"), rsEnc.parityShards[0]);
  await fs.writeFile(path.join(packsDir, "stripe_strs_p1.lmvp"), rsEnc.parityShards[1]);

  const md5Of = (b) => crypto.createHash("md5").update(b).digest("hex");
  const manifestObj = {
    format: "loomvault-manifest-v2",
    repository: { id: "repo1", name: "Hybrid", redundancyMode: "XOR_PARITY", dataShards: 2, parityShards: 1, encryptionEnabled: true, salt, wrappedDekPassphraseEnc },
    snapshot: { id: "snap1", createdAt: new Date().toISOString(), fileCount: 5, rawBytes: String(f1.length + f2.length + f3a.length + f3b.length + f4a.length) },
    stripes: [
      { id: "stm1", redundancyMode: "MIRROR_2X", dataShards: 1, parityShards: 1, shardSizeBytes: String(p2.buf.length) },
      { id: "stx1", redundancyMode: "XOR_PARITY", dataShards: 2, parityShards: 1, shardSizeBytes: String(xorEnc.shardSize) },
      { id: "strs", redundancyMode: "REED_SOLOMON", dataShards: 2, parityShards: 2, shardSizeBytes: String(rsEnc.shardSize) },
    ],
    entries: [
      { relativePath: "none.bin", type: "FILE", size: String(f1.length), sha256: sha256Buf(f1), chunkHashes: [{ h: c1.sha, s: c1.rawSize }] },
      { relativePath: "mirror.bin", type: "FILE", size: String(f2.length), sha256: sha256Buf(f2), chunkHashes: [{ h: c2.sha, s: c2.rawSize }] },
      { relativePath: "xor_missing_d0.bin", type: "FILE", size: String(f3a.length), sha256: sha256Buf(f3a), chunkHashes: [{ h: c3a.sha, s: c3a.rawSize }] },
      { relativePath: "xor_repaired_d1.bin", type: "FILE", size: String(f3b.length), sha256: sha256Buf(f3b), chunkHashes: [{ h: c3b.sha, s: c3b.rawSize }] },
      { relativePath: "rs_both_data_missing.bin", type: "FILE", size: String(f4a.length), sha256: sha256Buf(f4a), chunkHashes: [{ h: c4a.sha, s: c4a.rawSize }] },
    ],
    packs: [
      { id: "p_none", stripeId: null, role: "DATA", shardIndex: 0, driveFileId: "id1", driveFileName: p1Name, driveMd5: md5Of(p1.buf), storedSize: String(p1.buf.length), rawSize: String(f1.length) },
      { id: "p_m0", stripeId: "stm1", role: "DATA", shardIndex: 0, driveFileId: "id_m0_gone", driveFileName: "stripe_stm1_m.lmvp.0", storedSize: String(p2.buf.length), rawSize: String(f2.length) },
      { id: "p_m1", stripeId: "stm1", role: "MIRROR", shardIndex: 1, driveFileId: "id_m1", driveFileName: p2MirrorName, driveMd5: md5Of(p2.buf), storedSize: String(p2.buf.length), rawSize: String(f2.length) },
      { id: "p_x0", stripeId: "stx1", role: "DATA", shardIndex: 0, driveFileId: "id_x0_gone", driveFileName: "stripe_stx1_d0.lmvp", storedSize: String(p3a.buf.length), rawSize: String(f3a.length) },
      { id: "p_x1", stripeId: "stx1", role: "DATA", shardIndex: 1, driveFileId: "id_x1", driveFileName: "repaired_stx1_1_999.lmvp", driveMd5: md5Of(p3b.buf), storedSize: String(p3b.buf.length), rawSize: String(f3b.length) },
      { id: "p_xp0", stripeId: "stx1", role: "PARITY", shardIndex: 2, driveFileId: "id_xp0", driveFileName: "stripe_stx1_p0.lmvp", driveMd5: md5Of(xorEnc.parity), storedSize: String(xorEnc.parity.length), rawSize: String(xorEnc.parity.length) },
      { id: "p_r0", stripeId: "strs", role: "DATA", shardIndex: 0, driveFileId: "id_r0_gone", driveFileName: "stripe_strs_d0.lmvp", storedSize: String(p4a.buf.length), rawSize: String(f4a.length) },
      { id: "p_r1", stripeId: "strs", role: "DATA", shardIndex: 1, driveFileId: "id_r1_gone", driveFileName: "stripe_strs_d1.lmvp", storedSize: String(p4b.buf.length), rawSize: String(f4b.length) },
      { id: "p_rp0", stripeId: "strs", role: "PARITY", shardIndex: 2, driveFileId: "id_rp0", driveFileName: "stripe_strs_p0.lmvp", driveMd5: md5Of(rsEnc.parityShards[0]), storedSize: String(rsEnc.parityShards[0].length), rawSize: String(rsEnc.parityShards[0].length) },
      { id: "p_rp1", stripeId: "strs", role: "PARITY", shardIndex: 3, driveFileId: "id_rp1", driveFileName: "stripe_strs_p1.lmvp", driveMd5: md5Of(rsEnc.parityShards[1]), storedSize: String(rsEnc.parityShards[1].length), rawSize: String(rsEnc.parityShards[1].length) },
    ],
    chunks: [
      ...p1.meta.map((m) => ({ ...m, packId: "p_none" })),
      ...p2.meta.map((m) => ({ ...m, packId: "p_m0" })),
      ...p3a.meta.map((m) => ({ ...m, packId: "p_x0" })),
      ...p3b.meta.map((m) => ({ ...m, packId: "p_x1" })),
      ...p4a.meta.map((m) => ({ ...m, packId: "p_r0" })),
      ...p4b.meta.map((m) => ({ ...m, packId: "p_r1" })),
    ],
  };

  const manifestEnc = encryptChunk(Buffer.from(JSON.stringify(manifestObj), "utf8"), dek);
  const manifestPath = path.join(packsDir, "manifest_snap1.json.enc");
  await fs.writeFile(
    manifestPath,
    Buffer.concat([
      Buffer.from(JSON.stringify({ v: 2, enc: "aes-256-gcm", n: manifestEnc.nonceHex, salt, wrappedDekPassphraseEnc }) + "\n"),
      manifestEnc.ciphertext,
    ])
  );

  const localDrScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/loom-backup-restore.mjs");
  const drScript = await fs.stat("/scripts/loom-backup-restore.mjs").then(() => "/scripts/loom-backup-restore.mjs", () => localDrScript);
  execFileSync("node", [drScript, "--manifest", manifestPath, "--packs-dir", packsDir, "--out", outDir], {
    env: { ...process.env, LOOM_RECOVERY_KEY: recoveryKey },
    stdio: "inherit",
  });

  assert.deepEqual(await fs.readFile(path.join(outDir, "none.bin")), f1);
  assert.deepEqual(await fs.readFile(path.join(outDir, "mirror.bin")), f2);
  assert.deepEqual(await fs.readFile(path.join(outDir, "xor_missing_d0.bin")), f3a);
  assert.deepEqual(await fs.readFile(path.join(outDir, "xor_repaired_d1.bin")), f3b);
  assert.deepEqual(await fs.readFile(path.join(outDir, "rs_both_data_missing.bin")), f4a);
  await fs.rm(tmp, { recursive: true, force: true });
  console.log("PASS: Bare-metal DR matrix (NONE + MIRROR fallback + XOR d0/repaired + RS dual loss)");
}

await testFastCdcParityAndEdgeCases();
await testLargeStreamBoundedMemory();
testCodecAndErasure();
testCron();
await testBareMetalDrMatrix();
console.log("ALL PHASE 1 TESTS PASSED");
