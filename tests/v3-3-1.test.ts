import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const placer = require("../scanner/src/backup/placer.ts");
const policy = require("../web/lib/backup/policy.ts");
const names = require("../web/lib/gdrive/names.ts");
const Module = require("node:module");
const origLoad = Module._load;
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === "@/lib/prisma") return { prisma: {} };
  if (request === "@/lib/gdrive/client") return { streamDriveMedia: async () => { throw new Error("unused"); } };
  return origLoad.call(this, request, parent, isMain);
};
const reader = require("../web/lib/backup/reader.ts");
Module._load = origLoad;

// 1. BALANCED strategy sorts by globalUsedByBackupBytes across ALL Vaults, not per-Vault usedByBackupBytes.
{
  const GiB = BigInt(1024 ** 3);
  const a = {
    driveAccountId: "a",
    label: "Drive A (heavily used in another Vault)",
    state: "ACTIVE" as const,
    status: "CONNECTED" as const,
    quotaLimitBytes: BigInt(15) * GiB,
    quotaUsedBytes: BigInt(8) * GiB,
    usedByBackupBytes: BigInt(0),
    globalUsedByBackupBytes: BigInt(8) * GiB,
    keepFreeBytes: BigInt(3) * GiB,
    maxBackupBytes: null,
    maxBackupPercent: null,
    uploadedBytes24h: BigInt(0),
    uploadedWindowResetAt: null,
    priority: 0,
  };
  const b = {
    ...a,
    driveAccountId: "b",
    label: "Drive B (lighter globally)",
    quotaUsedBytes: BigInt(2) * GiB,
    usedByBackupBytes: BigInt(1) * GiB,
    globalUsedByBackupBytes: BigInt(1) * GiB,
  };
  const picked = placer.selectDistinctAccounts([a, b], 1, BigInt(1024), "BALANCED");
  assert.equal(picked[0].driveAccountId, "b", "BALANCED must pick Drive with lower globalUsedByBackupBytes");
  console.log("PASS 1: BALANCED uses globalUsedByBackupBytes");
}

// 2. policy.ts quiet-hours & cron evaluation strictly uses UTC matching scanner/src/backup/scheduler.ts.
{
  const utcNight = new Date("2026-12-29T02:30:00Z");
  assert.equal(policy.isInsideQuietHours(utcNight, "02:00", "04:00"), true);
  assert.equal(policy.isInsideQuietHours(utcNight, "05:00", "07:00"), false);
  const next = policy.computeNextRunAt("CRON", { cronExpr: "0 3 * * *", from: new Date("2026-12-29T02:30:00Z") });
  assert.equal(next?.toISOString(), "2026-12-29T03:00:00.000Z");
  console.log("PASS 2: policy.ts UTC cron & quiet-hours parity");
}

// 3. reader.ts throws when DEK is active and chunk nonce is missing (no silent plaintext bypass).
{
  const fakeDek = Buffer.alloc(32, 7);
  assert.throws(
    () => reader.decryptAndDecompressChunk(Buffer.from("corrupt"), fakeDek, null, "none"),
    /missing its AES-GCM nonce/
  );
  console.log("PASS 3: reader.ts rejects missing nonce when encrypted");
}

// 4. ensureExportExtension & escapeDriveQuery hygiene
{
  assert.equal(names.ensureExportExtension("Notes", ".md"), "Notes.md");
  assert.equal(names.ensureExportExtension("Notes.MD", ".md"), "Notes.MD");
  assert.equal(names.ensureExportExtension("Sheet", ".csv"), "Sheet.csv");
  assert.equal(names.ensureExportExtension("Drawing", ".png"), "Drawing.png");
  assert.equal(names.escapeDriveQuery("a\rb\nc\0'd\\e"), "a b c \\'d\\\\e");
  console.log("PASS 4: ensureExportExtension & escapeDriveQuery");
}

// 5. Open-source hygiene across edited UI/demo files
{
  for (const rel of ["web/components/help/helpContent.ts", "web/lib/demo/mockServer.ts", "docs/BACKUPS.md", "docs/GOOGLE-DRIVE.md"]) {
    const text = fs.readFileSync(rel, "utf8");
    assert.ok(!/sentinel|\/srv\/storage|\/srv\/apps\/loom|\bAbhi\b|56\.9 GB/i.test(text), `${rel} must remain free of private paths/names`);
  }
  console.log("PASS 5: Open-source hygiene check");
}

console.log("\nALL V3.3.1 REGRESSION TESTS PASSED!");
