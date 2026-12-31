/**
 * Loom scanner — background worker.
 *
 * Work comes from the scan_jobs table (never from watching the filesystem):
 *   - FULL_RESCAN  (Owner clicks "Scan now")      → rescan lane, one at a time
 *   - PROCESS_FILE (after an upload/edit/rescan)  → processing lane, N in parallel
 *   - INDEX_FILE   (legacy)                        → processing lane
 * Jobs are claimed atomically with SELECT … FOR UPDATE SKIP LOCKED. The web
 * app sends NOTIFY loom_jobs when it queues work, so jobs start within
 * milliseconds; a slow poll is only a fallback.
 *
 * Housekeeping (trash expiry, abandoned uploads, old logs) runs hourly and
 * never walks the media folder, so drives can stay asleep.
 */
import pg from "pg";
import { Prisma } from "@prisma/client";
import { mkdir, readdir } from "fs/promises";
import { join } from "path";
import { prisma, log, setStatus, THUMB_DIR, PREVIEW_DIR, VIDEO_CACHE_DIR, TEMP_DIR } from "./common.js";
import { runFullRescan, repairParentPaths } from "./rescan.js";
import { processNodeById, indexAndProcessPath } from "./process.js";
import { applyMediaHardware } from "./media.js";
import { getScannerHardwareConfig } from "./hardware.js";
import { runMaintenance } from "./maintenance.js";
import { claimAndRunNextBackup, runBackupHealthWatchdog, tickBackupScheduler } from "./backup/scheduler.js";

const MAX_PROCESS_WORKERS = 8;
const POLL_MS = 15_000;
const MAINTENANCE_MS = 60 * 60 * 1000;
const ACTIVE_UPLOAD_WINDOW_MS = 20_000;
const SHUTDOWN_GRACE_MS = 45_000;

type Lane = "rescan" | "process";
const LANE_TYPES: Record<Lane, string[]> = {
  rescan: ["FULL_RESCAN"],
  process: ["PROCESS_FILE", "INDEX_FILE"],
};

interface ClaimedJob {
  id: string;
  type: "FULL_RESCAN" | "INDEX_FILE" | "PROCESS_FILE";
  targetPath: string | null;
  fileNodeId: string | null;
  sourceVersion: string | null;
}

let stopping = false;
let wakeWaiters: (() => void)[] = [];
let listenClient: pg.Client | null = null;
let listenReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let activeBackupPromise: Promise<void> | null = null;
let activeRescanPromise: Promise<void> | null = null;
const activeProcessPromises = new Set<Promise<void>>();
const intervals: ReturnType<typeof setInterval>[] = [];

// Live in-memory view of what loom-scanner is actively executing (published to SystemStatus
// so web's /api/storage/mount-status knows with zero race when backups are truly parked).
const activeOps = {
  backupRunId: null as string | null,
  backupKind: null as string | null,
  backupPausedAck: false,
  rescanJobId: null as string | null,
  processWorkers: 0,
};

async function publishActiveOps() {
  await setStatus(
    "scanner_active_ops",
    JSON.stringify({ ...activeOps, updatedAt: new Date().toISOString() })
  ).catch(() => {});
}

function wakeAll() {
  const w = wakeWaiters;
  wakeWaiters = [];
  w.forEach((f) => f());
}

function sleepUntilWoken(ms: number): Promise<void> {
  if (stopping) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      resolve();
    }
    wakeWaiters.push(done);
  });
}

async function claim(lane: Lane): Promise<ClaimedJob | null> {
  const types = LANE_TYPES[lane];
  const rows = await prisma.$queryRawUnsafe<ClaimedJob[]>(
    `UPDATE "scan_jobs" SET status = 'RUNNING', "startedAt" = now(), attempts = attempts + 1
     WHERE id = (
       SELECT id FROM "scan_jobs"
       WHERE status = 'PENDING' AND type::text = ANY($1::text[])
       ORDER BY "requestedAt" ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, type, "targetPath", "fileNodeId", "sourceVersion"`,
    types
  );
  return rows[0] ?? null;
}

async function finish(id: string, status: "COMPLETED" | "FAILED", error?: string) {
  await prisma.scanJob
    .updateMany({
      // A job the Owner cancelled meanwhile stays cancelled.
      where: { id, status: "RUNNING" },
      data: {
        status,
        completedAt: new Date(),
        processedFiles: status === "COMPLETED" ? 1 : 0,
        error: error?.slice(0, 2000),
      },
    })
    .catch(() => {});
}

async function runJob(job: ClaimedJob) {
  const t0 = Date.now();
  try {
    if (job.type === "FULL_RESCAN") {
      activeOps.rescanJobId = job.id;
      await publishActiveOps();
      const p = runFullRescan(job.id, { isStopping: () => stopping });
      activeRescanPromise = p;
      try {
        await p;
      } finally {
        if (activeRescanPromise === p) activeRescanPromise = null;
        activeOps.rescanJobId = null;
        await publishActiveOps();
      }
      log("INFO", `FULL_RESCAN ${job.id} finished in ${Date.now() - t0}ms`);
      return; // runFullRescan records its own outcome
    }
    if (job.type === "PROCESS_FILE" && job.fileNodeId) {
      if (job.sourceVersion) {
        const node = await prisma.fileNode.findUnique({ where: { id: job.fileNodeId }, select: { sourceVersion: true, inTrash: true } });
        if (!node || node.inTrash || (node.sourceVersion && node.sourceVersion !== job.sourceVersion)) {
          await finish(job.id, "COMPLETED");
          return;
        }
      }
      await processNodeById(job.fileNodeId);
    } else if (job.targetPath) {
      await indexAndProcessPath(job.targetPath);
    } else {
      throw new Error("Job has no target");
    }
    await finish(job.id, "COMPLETED");
  } catch (err) {
    log("WARN", `Job ${job.type} ${job.id} failed after ${Date.now() - t0}ms`, { error: String(err) });
    await finish(job.id, "FAILED", String((err as Error)?.message ?? err));
  }
}

let activeProcessWorkers = 0;

async function isMaintenanceOn(): Promise<boolean> {
  const row = await prisma.systemStatus.findUnique({ where: { key: "storage_maintenance" } }).catch(() => null);
  return row?.value === "true";
}

async function processWaitReason(uploadSettleMs: number): Promise<string | null> {
  const activeCutoff = new Date(Date.now() - ACTIVE_UPLOAD_WINDOW_MS);
  const [statuses, activeLocalUploads, activeDriveUploads] = await Promise.all([
    prisma.systemStatus.findMany({
      where: { key: { in: ["scanner_paused", "scanner_force_until", "last_upload_at", "storage_maintenance"] } },
    }),
    prisma.uploadSession.count({
      where: { result: { equals: Prisma.DbNull }, expiresAt: { gt: new Date() }, updatedAt: { gt: activeCutoff } },
    }),
    prisma.gDriveUploadSession
      .count({
        where: { status: "ACTIVE", expiresAt: { gt: new Date() }, updatedAt: { gt: activeCutoff } },
      })
      .catch(() => 0),
  ]);
  const map = new Map(statuses.map((s) => [s.key, s.value]));
  if (map.get("storage_maintenance") === "true") return "maintenance";
  if (map.get("scanner_paused") === "true") return "paused";

  const forceUntil = map.has("scanner_force_until") ? new Date(map.get("scanner_force_until")!).getTime() : 0;
  if (forceUntil > Date.now()) return null;

  if (activeLocalUploads + activeDriveUploads > 0) return "waiting_for_uploads";
  const lastUpload = map.has("last_upload_at") ? new Date(map.get("last_upload_at")!).getTime() : 0;
  if (lastUpload > 0 && Date.now() - lastUpload < uploadSettleMs) return "waiting_for_uploads";
  return null;
}

async function setIdleGateStatus(gateStatus: string) {
  if (activeProcessWorkers > 0) return;
  const pending = await prisma.scanJob.count({ where: { type: "PROCESS_FILE", status: "PENDING" } }).catch(() => 0);
  if (pending === 0 && gateStatus === "waiting_for_uploads") {
    await setStatus("scanner_status", "idle");
  } else {
    await setStatus("scanner_status", gateStatus);
  }
}

let cachedCfg: Awaited<ReturnType<typeof getScannerHardwareConfig>> | null = null;
let cachedCfgAt = 0;
let cachedGate: string | null = null;
let cachedGateAt = 0;

async function getCachedConfig() {
  if (cachedCfg && Date.now() - cachedCfgAt < 5000) return cachedCfg;
  cachedCfg = await getScannerHardwareConfig();
  cachedCfgAt = Date.now();
  applyMediaHardware(cachedCfg.limits);
  return cachedCfg;
}

async function getCachedGate(uploadSettleMs: number): Promise<string | null> {
  if (Date.now() - cachedGateAt < 1500) return cachedGate;
  cachedGate = await processWaitReason(uploadSettleMs).catch(() => null);
  cachedGateAt = Date.now();
  return cachedGate;
}

async function laneWorker(lane: Lane, n: number) {
  while (!stopping) {
    if (lane === "process") {
      const cfg = await getCachedConfig();
      if (n > cfg.limits.workerConcurrency) {
        await sleepUntilWoken(POLL_MS + n * 250);
        continue;
      }
      const gate = await getCachedGate(cfg.limits.uploadSettleMs);
      if (gate) {
        if (n === 1) await setIdleGateStatus(gate);
        const waitMs = gate === "paused" || gate === "maintenance" ? 5000 : Math.min(2000, Math.max(500, cfg.limits.uploadSettleMs));
        await sleepUntilWoken(waitMs);
        continue;
      }
      let job: ClaimedJob | null = null;
      try {
        job = await claim(lane);
      } catch (err) {
        log("ERROR", `Could not claim a ${lane} job`, { error: String(err) });
      }
      if (job) {
        activeProcessWorkers++;
        activeOps.processWorkers = activeProcessWorkers;
        await publishActiveOps();
        if (activeProcessWorkers === 1) await setStatus("scanner_status", "processing");
        const p = runJob(job);
        activeProcessPromises.add(p);
        try {
          await p;
        } finally {
          activeProcessPromises.delete(p);
          activeProcessWorkers--;
          activeOps.processWorkers = activeProcessWorkers;
          await publishActiveOps();
          if (activeProcessWorkers === 0) await setStatus("scanner_status", "idle");
        }
        if (cfg.limits.jobDelayMs > 0) await sleepUntilWoken(cfg.limits.jobDelayMs);
        continue;
      }
      if (n === 1 && activeProcessWorkers === 0) await setStatus("scanner_status", "idle");
      await sleepUntilWoken(POLL_MS + n * 250);
      continue;
    }

    if (await isMaintenanceOn()) {
      await sleepUntilWoken(5000);
      continue;
    }

    let job: ClaimedJob | null = null;
    try {
      job = await claim(lane);
    } catch (err) {
      log("ERROR", `Could not claim a ${lane} job`, { error: String(err) });
    }
    if (job) {
      await runJob(job);
      continue;
    }
    await sleepUntilWoken(POLL_MS + n * 250);
  }
}

async function listenForWakeups() {
  let attempt = 0;
  const scheduleReconnect = () => {
    if (stopping || listenReconnectTimer) return;
    const delay = Math.min(60_000, 3_000 * Math.pow(2, Math.min(attempt, 4)));
    attempt++;
    listenReconnectTimer = setTimeout(() => {
      listenReconnectTimer = null;
      void connect();
    }, delay);
    listenReconnectTimer.unref();
  };
  const connect = async () => {
    if (stopping) return;
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    listenClient = client;
    let reconnecting = false;
    const onDrop = (reason: string, err?: unknown) => {
      if (stopping || reconnecting) return;
      reconnecting = true;
      if (listenClient === client) listenClient = null;
      log("WARN", `LISTEN connection ${reason} — reconnecting`, err ? { error: String(err) } : undefined);
      client.end().catch(() => {});
      scheduleReconnect();
    };
    client.on("notification", () => wakeAll());
    client.on("error", (err) => onDrop("lost", err));
    client.on("end", () => onDrop("ended"));
    try {
      await client.connect();
      await client.query("LISTEN loom_jobs");
      attempt = 0;
      log("INFO", "Listening for new jobs (LISTEN loom_jobs)");
    } catch (err) {
      onDrop("unavailable", err);
    }
  };
  await connect();
}

async function waitForMigrations() {
  let expected: string[];
  try {
    const entries = await readdir(join(process.cwd(), "prisma", "migrations"), { withFileTypes: true });
    expected = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return;
  }
  for (let attempt = 0; ; attempt++) {
    let pending = expected.length;
    try {
      const rows = await prisma.$queryRaw<{ migration_name: string }[]>`
        SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
      const done = new Set(rows.map((r) => r.migration_name));
      pending = expected.filter((n) => !done.has(n)).length;
      if (pending === 0) return;
    } catch {
      /* table not there yet */
    }
    if (attempt % 12 === 0) log("INFO", `Waiting for loom-web to apply database migrations (${pending} pending)`);
    await new Promise((r) => setTimeout(r, 5_000));
  }
}

async function recoverInterruptedBackups() {
  // Recover interrupted RUNNING runs with bounded retries & exponential backoff (never infinite loops!).
  const interrupted = await prisma.backupRun.findMany({
    where: { status: "RUNNING" },
    include: { repository: { select: { encryptionEnabled: true, encryptionKeyMode: true } } },
  });
  let requeued = 0;
  let failed = 0;
  for (const r of interrupted) {
    const payload = (r.payload ?? {}) as Record<string, unknown>;
    const needsPassphrase = r.repository.encryptionEnabled && r.repository.encryptionKeyMode === "PASSPHRASE_ONLY";
    const missingPassphrase = needsPassphrase && !payload.passphraseEnc && !payload.passphrase;
    const exhausted = r.attemptCount >= (r.maxAttempts || 3);

    if (missingPassphrase || exhausted) {
      const reason = missingPassphrase
        ? "Interrupted by scanner restart — vault passphrase was already scrubbed from memory. Click Resume and re-enter your passphrase."
        : `Stopped automatically after ${r.attemptCount}/${r.maxAttempts} interrupted attempts (likely out-of-memory or crash). Click Resume to continue from the last checkpoint.`;
      await prisma.backupRun.update({
        where: { id: r.id },
        data: { status: "FAILED", workerId: null, completedAt: new Date(), error: reason },
      });
      if (r.snapshotId) {
        await prisma.backupSnapshot.updateMany({
          where: { id: r.snapshotId, status: { in: ["BUILDING", "INCOMPLETE"] } },
          data: { status: "INCOMPLETE", lastCheckpointAt: new Date() },
        });
      }
      if (r.kind === "DRAIN" && typeof payload.driveAccountId === "string") {
        const prevState = payload.previousMemberState === "OFFLINE" ? "OFFLINE" : "ACTIVE";
        await prisma.backupPoolMember.updateMany({
          where: { repositoryId: r.repositoryId, driveAccountId: payload.driveAccountId, state: "DRAINING" },
          data: { state: prevState },
        }).catch(() => {});
      }
      failed++;
    } else {
      const delayMs = Math.min(10 * 60_000, 15_000 * Math.pow(3, Math.max(0, r.attemptCount - 1)));
      const nextAttemptAt = new Date(Date.now() + delayMs);
      await prisma.backupRun.update({
        where: { id: r.id },
        data: {
          status: "PENDING",
          workerId: null,
          nextAttemptAt,
          error: `Interrupted by scanner restart (attempt ${r.attemptCount}/${r.maxAttempts}). Resuming from last checkpoint at ${nextAttemptAt.toISOString()}.`,
        },
      });
      if (r.snapshotId) {
        await prisma.backupSnapshot.updateMany({
          where: { id: r.snapshotId, status: "BUILDING" },
          data: { status: "INCOMPLETE", lastCheckpointAt: new Date() },
        });
      }
      requeued++;
    }
  }
  if (requeued) log("INFO", `Scheduled ${requeued} interrupted backup run(s) to resume from checkpoint`);
  if (failed) log("WARN", `Stopped ${failed} interrupted backup run(s) after reaching retry limit or missing passphrase`);

  // Mark only truly orphaned BUILDING snapshots (not attached to any PENDING/RUNNING/PAUSED run) as INCOMPLETE.
  const activeSnapIds = new Set(
    (await prisma.backupRun.findMany({
      where: { status: { in: ["PENDING", "RUNNING", "PAUSED"] }, snapshotId: { not: null } },
      select: { snapshotId: true },
    })).map((x) => x.snapshotId!).filter(Boolean)
  );
  const buildingSnaps = await prisma.backupSnapshot.findMany({
    where: { status: "BUILDING" },
    select: { id: true },
  });
  const orphanIds = buildingSnaps.map((s) => s.id).filter((id) => !activeSnapIds.has(id));
  if (orphanIds.length > 0) {
    await prisma.backupSnapshot.updateMany({
      where: { id: { in: orphanIds } },
      data: { status: "INCOMPLETE", lastCheckpointAt: new Date() },
    });
    log("INFO", `Marked ${orphanIds.length} orphaned BUILDING snapshot(s) as INCOMPLETE (resumable)`);
  }
}

async function main() {
  const hw = await getScannerHardwareConfig().catch(() => null);
  if (hw) applyMediaHardware(hw.limits);
  log(
    "INFO",
    `Loom scanner starting (tier=${hw?.detectedTier ?? "unknown"}, profile=${hw?.effectiveProfile ?? "eco"}, concurrency=${hw?.limits.workerConcurrency ?? 1}, cpus=${hw?.cpuCount ?? 1}, ram=${hw?.ramMb ?? 0}MB)`
  );
  try {
    for (const d of [THUMB_DIR, PREVIEW_DIR, VIDEO_CACHE_DIR, TEMP_DIR]) await mkdir(d, { recursive: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      log("ERROR", "Can't write to the cache folder. It must be writable by uid 1000. On the host run: sudo chown -R 1000:1000 <your LOOM_CACHE_PATH>", { error: String(err) });
      process.exit(1);
    }
    throw err;
  }

  await waitForMigrations();
  await repairParentPaths();

  const recovered = await prisma.scanJob.updateMany({ where: { status: "RUNNING" }, data: { status: "PENDING" } });
  if (recovered.count) log("INFO", `Re-queued ${recovered.count} interrupted job(s)`);
  await recoverInterruptedBackups();
  await setStatus("scanner_status", "idle");

  const beat = async () => {
    await setStatus("scanner_heartbeat", new Date().toISOString());
    await publishActiveOps();
  };
  await beat();
  intervals.push(setInterval(beat, 30_000));
  intervals.forEach((t) => t.unref());

  await listenForWakeups();

  // Run initial housekeeping & watchdog asynchronously so workers start instantly.
  setTimeout(() => void runMaintenance(), 5_000).unref();
  setTimeout(() => void tickBackupScheduler().catch((e) => log("WARN", "Backup scheduler tick failed", { error: String(e) })), 10_000).unref();
  setTimeout(() => void runBackupHealthWatchdog().catch(() => {}), 30_000).unref();

  intervals.push(setInterval(() => void runMaintenance(), MAINTENANCE_MS));
  intervals.push(setInterval(() => void tickBackupScheduler().catch((e) => log("WARN", "Backup scheduler tick failed", { error: String(e) })), 60_000));
  intervals.push(setInterval(() => void runBackupHealthWatchdog().catch(() => {}), 6 * 60 * 60 * 1000));
  intervals.forEach((t) => t.unref());

  const backupWorker = async () => {
    while (!stopping) {
      if (await isMaintenanceOn()) {
        await sleepUntilWoken(5000);
        continue;
      }
      try {
        let ran = false;
        const p = claimAndRunNextBackup({
          isStopping: () => stopping,
          onBackupClaimed: async (info) => {
            activeOps.backupRunId = info?.id ?? null;
            activeOps.backupKind = info?.kind ?? null;
            activeOps.backupPausedAck = false;
            await publishActiveOps();
          },
          onPauseStateChange: async (paused) => {
            activeOps.backupPausedAck = paused;
            await publishActiveOps();
          },
        }).then((r) => {
          ran = r;
        });
        activeBackupPromise = p;
        try {
          await p;
        } finally {
          if (activeBackupPromise === p) activeBackupPromise = null;
          activeOps.backupRunId = null;
          activeOps.backupKind = null;
          activeOps.backupPausedAck = false;
          await publishActiveOps();
        }
        if (ran) continue;
      } catch (err) {
        log("ERROR", "Backup worker loop error", { error: String(err) });
      }
      await sleepUntilWoken(POLL_MS);
    }
  };

  const workers = [laneWorker("rescan", 0), backupWorker()];
  for (let i = 0; i < MAX_PROCESS_WORKERS; i++) workers.push(laneWorker("process", i + 1));
  await Promise.all(workers);
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log("INFO", "Scanner shutting down gracefully — flushing active backup checkpoint...");
  stopping = true;
  wakeAll();
  for (const t of intervals) clearInterval(t);
  intervals.length = 0;
  if (listenReconnectTimer) {
    clearTimeout(listenReconnectTimer);
    listenReconnectTimer = null;
  }
  const inflight: Promise<unknown>[] = [];
  if (activeBackupPromise) inflight.push(activeBackupPromise.catch(() => {}));
  if (activeRescanPromise) inflight.push(activeRescanPromise.catch(() => {}));
  for (const pp of activeProcessPromises) inflight.push(pp.catch(() => {}));
  if (inflight.length > 0) {
    await Promise.race([
      Promise.all(inflight),
      new Promise<void>((res) => setTimeout(res, SHUTDOWN_GRACE_MS)),
    ]);
  }
  activeOps.backupRunId = null;
  activeOps.backupKind = null;
  activeOps.backupPausedAck = false;
  activeOps.rescanJobId = null;
  activeOps.processWorkers = 0;
  await publishActiveOps();
  await listenClient?.end().catch(() => {});
  await setStatus("scanner_status", "idle");
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

main().catch(async (err) => {
  log("ERROR", "Fatal scanner error", { error: String(err) });
  await prisma.$disconnect();
  process.exit(1);
});
