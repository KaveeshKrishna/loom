/**
 * Comprehensive unit & chaos verification suite for Loom 3.0.0 core algorithms:
 *  - FastCDC content-defined chunking + shift deduplication
 *  - Smart lossless Zstandard (zstd) compression + incompressible bypass
 *  - AES-256-GCM chunk encryption + DEK wrapping + tamper rejection
 *  - XOR Parity (k+1) reconstruction for EVERY single-shard loss
 *  - Cauchy Reed-Solomon (4+2 and 6+2) reconstruction for EVERY k-of-(k+m) combination!
 *  - Multi-account headroom placer: Gmail reserve, maxBackupBytes, maxBackupPercent,
 *    750 GB/day rolling upload cap, DRAINING/OFFLINE exclusion, stripe distinctness
 *  - GFS retention, glob exclude patterns, quiet hours, cron scheduling
 *  - Drive filename sanitization, query escaping, SSRF redirect allowlist,
 *    Google external link allowlist, reserved category name blocking
 *  - Standalone bare-metal disaster recovery script round-trip check
 *
 * Run inside node:22-alpine (with built-in zstd):
 *   docker run --rm -v /srv/apps/loom:/repo -w /repo node:22-alpine /repo/scanner/node_modules/.bin/tsx tests/v3-core.test.ts
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { chunkBufferFastCdc, streamFastCdcChunks, sha256Buf } from "../scanner/src/backup/chunker.js";
import {
  compressChunk,
  decompressChunk,
  generateDek,
  generateRecoveryKey,
  normalizeRecoveryKey,
  deriveKeyFromPassphrase,
  wrapDek,
  unwrapDek,
  encryptChunk,
  decryptChunk,
} from "../scanner/src/backup/codec.js";
import {
  encodeXorParity,
  reconstructXorStripe,
  encodeReedSolomon,
  reconstructReedSolomon,
} from "../scanner/src/backup/erasure.js";
import { computeAccountHeadroom, selectDistinctAccounts, GOOGLE_DAILY_UPLOAD_LIMIT, type PoolAccountCandidate } from "../scanner/src/backup/placer.js";
import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
const { matchesExclude, selectSnapshotsToKeep, isInsideQuietHours, computeNextRunAt } = req("../web/lib/backup/policy") as typeof import("../web/lib/backup/policy");
const {
  escapeDriveQuery,
  isAllowedGoogleHost,
  isValidDriveId,
  safeGoogleWebLink,
  sanitizeLocalFilename,
  uniqueNameWithCounter,
} = req("../web/lib/gdrive/names") as typeof import("../web/lib/gdrive/names");
const { encryptSecret, decryptSecret, createPkcePair, sha256Hex } = req("../web/lib/gdrive/crypto") as typeof import("../web/lib/gdrive/crypto");
const { validateCategoryName } = req("../web/lib/user-categories") as typeof import("../web/lib/user-categories");

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

function combinations(n: number, k: number): number[][] {
  const res: number[][] = [];
  const go = (start: number, cur: number[]) => {
    if (cur.length === k) {
      res.push([...cur]);
      return;
    }
    for (let i = start; i <= n - (k - cur.length); i++) {
      cur.push(i);
      go(i + 1, cur);
      cur.pop();
    }
  };
  go(0, []);
  return res;
}

async function main() {
  console.log("Loom 3.0.0 core verification suite\n");

  // 1. FastCDC chunking & shift deduplication
  await test("FastCDC round-trip (buffer & stream) matches SHA-256", async () => {
    const data = crypto.randomBytes(2 * 1024 * 1024 + 137);
    const cfg = { minBytes: 32 * 1024, avgBytes: 128 * 1024, maxBytes: 256 * 1024 };
    const chunks = chunkBufferFastCdc(data, cfg);
    assert.ok(chunks.length >= 4);
    assert.equal(Buffer.concat(chunks.map((c) => c.data)).equals(data), true);

    async function* gen() {
      for (let i = 0; i < data.length; i += 17_777) {
        yield data.subarray(i, Math.min(data.length, i + 17_777));
      }
    }
    const streamed = [];
    for await (const c of streamFastCdcChunks(gen(), cfg)) streamed.push(c);
    assert.equal(sha256Buf(Buffer.concat(streamed.map((c) => c.data))), sha256Buf(data));
  });

  await test("FastCDC preserves most chunks after inserting bytes at start", () => {
    const cfg = { minBytes: 16 * 1024, avgBytes: 64 * 1024, maxBytes: 128 * 1024 };
    const base = crypto.randomBytes(1024 * 1024);
    const shifted = Buffer.concat([Buffer.from("INSERTED_HEADER_BYTES_123456"), base]);
    const h1 = new Set(chunkBufferFastCdc(base, cfg).map((c) => c.sha256));
    const c2 = chunkBufferFastCdc(shifted, cfg);
    const reused = c2.filter((c) => h1.has(c.sha256)).length;
    assert.ok(reused >= c2.length - 3, `Expected strong dedup reuse, got ${reused}/${c2.length}`);
  });

  // 2. Smart lossless zstd compression
  await test("zstd shrinks repetitive text heavily & restores bit-for-bit", () => {
    const text = Buffer.from("LoomVault backup test line with repetitive content.\n".repeat(4000), "utf8");
    const comp = compressChunk(text, { codec: "zstd", level: 3, filename: "notes.txt" });
    assert.equal(comp.compression, "zstd");
    assert.ok(comp.data.length < text.length * 0.05, `Expected huge compression, got ${comp.data.length}/${text.length}`);
    assert.equal(decompressChunk(comp.data, comp.compression).equals(text), true);
  });

  await test("incompressible random/mp4 chunk bypasses zstd safely", () => {
    const rand = crypto.randomBytes(256 * 1024);
    const comp = compressChunk(rand, { codec: "zstd", level: 3, filename: "clip.mp4" });
    assert.equal(comp.compression, "none");
    assert.equal(comp.data.equals(rand), true);
  });

  // 3. AEAD encryption & DEK wrapping
  await test("AES-256-GCM chunk encryption, DEK wrap/unwrap & tamper detection", () => {
    const dek = generateDek();
    const rk = normalizeRecoveryKey(generateRecoveryKey());
    const salt = crypto.randomBytes(16).toString("hex");
    const kek = deriveKeyFromPassphrase(rk, salt);
    const wrapped = wrapDek(dek, kek);
    assert.equal(unwrapDek(wrapped, kek).equals(dek), true);
    assert.throws(() => unwrapDek(wrapped, deriveKeyFromPassphrase("WRONG_KEY", salt)));

    const payload = Buffer.from("top secret family photo bytes");
    const { ciphertext, nonceHex } = encryptChunk(payload, dek);
    assert.equal(decryptChunk(ciphertext, dek, nonceHex).equals(payload), true);

    const tampered = Buffer.from(ciphertext);
    tampered[0] ^= 0xff;
    assert.throws(() => decryptChunk(tampered, dek, nonceHex));
  });

  // 4. XOR parity (4+1) chaos test
  await test("XOR parity (4+1) recovers EVERY single missing shard identically", () => {
    const lens = [1001, 2048, 777, 1500];
    const data = lens.map((l) => crypto.randomBytes(l));
    const { parity, shardSize } = encodeXorParity(data);

    // Lose each data shard individually
    for (let missing = 0; missing < data.length; missing++) {
      const shards = data.map((s, i) => (i === missing ? null : s));
      const rec = reconstructXorStripe(shards, parity, lens, shardSize);
      for (let i = 0; i < data.length; i++) assert.equal(rec[i].equals(data[i]), true);
    }
    // Lose parity shard
    const recP = reconstructXorStripe(data, null, lens, shardSize);
    for (let i = 0; i < data.length; i++) assert.equal(recP[i].equals(data[i]), true);
    // Lose 2 shards -> MUST throw unrecoverable
    assert.throws(() => reconstructXorStripe([null, null, data[2], data[3]], parity, lens, shardSize));
  });

  // 5. Cauchy Reed-Solomon (4+2 and 6+2) exhaustive chaos test
  await test("Cauchy Reed-Solomon (4+2) recovers ALL 15 combinations of 2 simultaneous account losses", () => {
    const k = 4, m = 2;
    const lens = [4096, 3333, 5000, 1234];
    const data = lens.map((l) => crypto.randomBytes(l));
    const { parityShards, shardSize } = encodeReedSolomon(data, m);
    const full = [...data, ...parityShards];

    for (const loss of combinations(k + m, m)) {
      const damaged = full.map((s, i) => (loss.includes(i) ? null : s));
      const rec = reconstructReedSolomon(damaged, k, m, lens, shardSize);
      for (let j = 0; j < k; j++) assert.equal(rec.dataShards[j].equals(data[j]), true, `Mismatch on loss ${loss}`);
      for (let p = 0; p < m; p++) assert.equal(rec.parityShards[p].equals(parityShards[p]), true);
    }
    // Losing k-1 surviving shards (3 missing in 4+2) MUST throw
    assert.throws(() => reconstructReedSolomon([null, null, null, data[3], parityShards[0], parityShards[1]], k, m, lens, shardSize));
  });

  await test("Cauchy Reed-Solomon (6+2) recovers ALL 28 combinations of 2 simultaneous account losses", () => {
    const k = 6, m = 2;
    const lens = [2500, 1999, 2501, 800, 1600, 2400];
    const data = lens.map((l) => crypto.randomBytes(l));
    const { parityShards, shardSize } = encodeReedSolomon(data, m);
    const full = [...data, ...parityShards];

    for (const loss of combinations(k + m, m)) {
      const damaged = full.map((s, i) => (loss.includes(i) ? null : s));
      const rec = reconstructReedSolomon(damaged, k, m, lens, shardSize);
      for (let j = 0; j < k; j++) assert.equal(rec.dataShards[j].equals(data[j]), true, `Mismatch on 6+2 loss ${loss}`);
    }
  });

  // 6. Multi-account placement & Gmail reserve enforcement across 35 simulated 15 GB accounts
  await test("Placer protects Gmail reserve, maxBackupPercent, 750GB/day cap & distinctness across 35 accounts", () => {
    const GiB = BigInt(1024 ** 3);
    const pool: PoolAccountCandidate[] = Array.from({ length: 35 }, (_, i) => ({
      driveAccountId: `acc_${i}`,
      label: `Gmail ${i}`,
      state: i === 0 ? "DRAINING" : i === 1 ? "OFFLINE" : "ACTIVE",
      status: i === 2 ? "NEEDS_REAUTH" : "CONNECTED",
      quotaLimitBytes: BigInt(15) * GiB,
      quotaUsedBytes: i === 3 ? BigInt(12) * GiB : BigInt(2) * GiB, // acc_3 has 12GB Gmail used + 3GB reserve = 0 free!
      usedByBackupBytes: i === 4 ? BigInt(10) * GiB : BigInt(0),
      keepFreeBytes: BigInt(3) * GiB,
      maxBackupBytes: i === 4 ? BigInt(10) * GiB : null, // acc_4 hit explicit 10 GB backup cap!
      maxBackupPercent: i === 5 ? 50 : null,
      uploadedBytes24h: i === 6 ? GOOGLE_DAILY_UPLOAD_LIMIT : BigInt(0), // acc_6 hit 750 GB/day!
      uploadedWindowResetAt: i === 6 ? new Date(Date.now() + 3_600_000) : null,
      priority: 0,
    }));

    for (const blocked of ["acc_0", "acc_1", "acc_2", "acc_3", "acc_4", "acc_6"]) {
      const hr = computeAccountHeadroom(pool.find((p) => p.driveAccountId === blocked)!);
      assert.equal(hr.eligible, false, `${blocked} must NOT be eligible`);
    }
    const acc5 = computeAccountHeadroom(pool[5]);
    assert.equal(acc5.availableBytes, (BigInt(15) * GiB * BigInt(50)) / BigInt(100));

    const picked = selectDistinctAccounts(pool, 8, BigInt(64 * 1024 * 1024), "WEIGHTED_HEADROOM");
    assert.equal(new Set(picked.map((p) => p.driveAccountId)).size, 8);
    assert.equal(picked.some((p) => ["acc_0", "acc_1", "acc_2", "acc_3", "acc_4", "acc_6"].includes(p.driveAccountId)), false);
  });

  // 7. Policy, GFS retention, globs, quiet hours, cron
  await test("Policy excludes, GFS retention, quiet hours & cron scheduling", () => {
    assert.equal(matchesExclude(".LoomTrash/foo", [".LoomTrash/**", ".tmp-upload/**"]), true);
    assert.equal(matchesExclude("Photos/2026/a.loom-tmp-1", ["**/.loom-tmp-*", "*.loom-tmp-*"]), false);
    assert.equal(matchesExclude("Photos/.loom-tmp-1", ["**/.loom-tmp-*"]), true);
    assert.equal(matchesExclude("Photos/holiday.jpg", [".LoomTrash/**"]), false);

    const snaps = Array.from({ length: 15 }, (_, i) => ({
      id: `s${i}`,
      createdAt: new Date(Date.UTC(2026, 11, 28 - i, 3, 0, 0)),
      isLocked: i === 14,
      status: "COMPLETE",
    }));
    const keep = selectSnapshotsToKeep(snaps, { retainLast: 3, retainDaily: 5, retainWeekly: 0, retainMonthly: 0, retainYearly: 0 });
    assert.ok(keep.has("s0") && keep.has("s1") && keep.has("s2") && keep.has("s14"));
    assert.equal(keep.has("s10"), false);

    const midnight = new Date(2026, 11, 28, 2, 30);
    assert.equal(isInsideQuietHours(midnight, "23:00", "06:00"), true);
    assert.equal(isInsideQuietHours(new Date(2026, 11, 28, 12, 0), "23:00", "06:00"), false);

    const next = computeNextRunAt("CRON", { cronExpr: "30 4 * * *", from: new Date(2026, 11, 28, 2, 0) });
    assert.ok(next && next.getHours() === 4 && next.getMinutes() === 30);
  });

  // 8. Security & sanitization guards
  await test("Drive SSRF allowlist, filename sanitization, query escaping, reserved category guard", () => {
    assert.equal(isAllowedGoogleHost("https://www.googleapis.com/drive/v3/files"), true);
    assert.equal(isAllowedGoogleHost("https://doc-0c-docs.googleusercontent.com/docs/securesc/x"), true);
    assert.equal(isAllowedGoogleHost("http://www.googleapis.com/drive/v3/files"), false);
    assert.equal(isAllowedGoogleHost("https://evil.example.com/googleapis.com"), false);
    assert.equal(isAllowedGoogleHost("http://169.254.169.254/latest/meta-data/"), false);

    assert.equal(safeGoogleWebLink("https://drive.google.com/file/d/abc/view"), "https://drive.google.com/file/d/abc/view");
    assert.equal(safeGoogleWebLink("javascript:alert(1)"), null);
    assert.equal(safeGoogleWebLink("https://evil.com/phish"), null);

    assert.equal(sanitizeLocalFilename("../../etc/passwd"), ".._.._etc_passwd");
    assert.equal(sanitizeLocalFilename("CON"), "_CON");
    assert.equal(sanitizeLocalFilename('a:b*c?"<>|.txt'), "a_b_c_____.txt");
    assert.equal(uniqueNameWithCounter("photo.jpg", new Set(["photo.jpg", "photo (1).jpg"])), "photo (2).jpg");
    assert.equal(escapeDriveQuery("bob's \\folder"), "bob\\'s \\\\folder");
    assert.equal(isValidDriveId("1AbC_def-123456"), true);
    assert.equal(isValidDriveId("../root"), false);

    assert.throws(() => validateCategoryName("Owner"));
    assert.throws(() => validateCategoryName("ADMIN"));
    assert.throws(() => validateCategoryName("root"));
    assert.deepEqual(validateCategoryName("  Close Friends  "), { name: "Close Friends", slug: "close-friends" });

    const enc = encryptSecret("ya29.secret-token", "oauth-tokens");
    assert.equal(decryptSecret(enc, "oauth-tokens"), "ya29.secret-token");
    assert.equal(decryptSecret(enc, "wrong-purpose"), null);
    const pkce = createPkcePair();
    assert.ok(pkce.verifier.length > 30 && pkce.challenge !== pkce.verifier);
    assert.equal(sha256Hex("abc").length, 64);
  });

  // 9. Standalone disaster recovery script end-to-end test
  await test("Standalone scripts/loom-backup-restore.mjs restores encrypted zstd snapshot bit-for-bit", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "loomvault-dr-"));
    try {
      const original = Buffer.from("Bare-metal recovery check payload! ".repeat(500), "utf8");
      const fileHash = sha256Buf(original);
      const comp = compressChunk(original, { codec: "zstd", level: 3, filename: "important.txt" });
      const dek = generateDek();
      const rkRaw = generateRecoveryKey();
      const rkNorm = normalizeRecoveryKey(rkRaw);
      const salt = crypto.randomBytes(16).toString("hex");
      const wrappedDek = wrapDek(dek, deriveKeyFromPassphrase(rkNorm, salt));
      const { ciphertext, nonceHex } = encryptChunk(comp.data, dek);

      const magic = Buffer.from("LMVP01");
      const packId = "pack_dr_1";
      await fs.writeFile(path.join(tmp, `${packId}.lmvp`), Buffer.concat([magic, ciphertext]));

      const manifestObj = {
        format: "loomvault-manifest-v1",
        entries: [{ relativePath: "docs/important.txt", type: "FILE", size: String(original.length), sha256: fileHash, chunkHashes: [{ h: fileHash, s: original.length }] }],
        packs: [{ id: packId, driveFileId: "df1", role: "DATA", shardIndex: 0 }],
        chunks: [{ sha256: fileHash, rawSize: original.length, storedSize: comp.data.length, compression: comp.compression, packId, packOffset: magic.length, packLength: ciphertext.length, nonce: nonceHex }],
      };
      const encManifest = encryptChunk(Buffer.from(JSON.stringify(manifestObj), "utf8"), dek);
      const hdr = JSON.stringify({ v: 1, enc: "aes-256-gcm", n: encManifest.nonceHex, salt, wrappedDekPassphraseEnc: wrappedDek });
      const manifestPath = path.join(tmp, "manifest_snap1.json.enc");
      await fs.writeFile(manifestPath, Buffer.concat([Buffer.from(hdr + "\n"), encManifest.ciphertext]));

      const outDir = path.join(tmp, "restored");
      execFileSync("node", ["scripts/loom-backup-restore.mjs", "--manifest", manifestPath, "--packs-dir", tmp, "--out", outDir, "--recovery-key", rkRaw]);

      const restored = await fs.readFile(path.join(outDir, "docs/important.txt"));
      assert.equal(restored.equals(original), true);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  console.log(`\nALL ${passed} LOOM 3.0.0 CORE TESTS PASSED!`);
}

main().catch((err) => {
  console.error("\nTEST FAILED:", err);
  process.exit(1);
});
