/**
 * scanner/src/backup/scheduler.ts — claims pending `backup_runs`, triggers due
 * scheduled `backup_policies`, and monitors Drive health / Gmail reserve alerts.
 */

import crypto from "crypto";
import { Prisma } from "@prisma/client";
import { prisma, log } from "../common.js";
import { runBackupJob } from "./engine.js";
import { isDriveGloballyEnabled } from "./gdrive.js";

const ACTIVE_UPLOAD_WINDOW_MS = 20_000;
const STALE_ACCOUNT_DAYS = 150; // warn before Google's 6-month inactivity rule
const MAX_BACKUP_RUN_HISTORY = 100;
const WORKER_ID = `scanner-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;

/**
 * Trim finished backup run history so total listings stay at or below `maxTotal`
 * (default 100). Active/pending/paused runs are never deleted.
 */
export async function pruneOldBackupRuns(maxTotal = MAX_BACKUP_RUN_HISTORY): Promise<number> {
  const cap = Math.max(0, Math.floor(maxTotal));
  const activeCount = await prisma.backupRun.count({
    where: { status: { in: ["PENDING", "RUNNING", "PAUSED"] } },
  });
  const keepFinished = Math.max(0, cap - activeCount);
  const deleted = await prisma.$executeRaw`
    DELETE FROM "backup_runs"
    WHERE status IN ('COMPLETED', 'FAILED', 'CANCELLED')
      AND id NOT IN (
        SELECT id FROM "backup_runs"
        WHERE status IN ('COMPLETED', 'FAILED', 'CANCELLED')
        ORDER BY "createdAt" DESC, id DESC
        LIMIT ${keepFinished}
      )
  `;
  return Number(deleted) || 0;
}

function parseCronFieldValues(field: string, min: number, max: number, allow7As0 = false): Set<number> | null {
  const out = new Set<number>();
  for (const rawPart of field.split(",")) {
    const part = rawPart.trim();
    if (!part) return null;
    const pieces = part.split("/");
    if (pieces.length > 2) return null;
    const [rangeStr, stepStr] = pieces;
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step < 1) return null;

    let lo: number;
    let hi: number;
    if (rangeStr === "*") {
      lo = min;
      hi = max;
    } else if (rangeStr.includes("-")) {
      const [aS, bS] = rangeStr.split("-");
      if (!/^\d+$/.test(aS) || !/^\d+$/.test(bS)) return null;
      lo = Number(aS);
      hi = Number(bS);
    } else {
      if (!/^\d+$/.test(rangeStr)) return null;
      lo = Number(rangeStr);
      hi = stepStr !== undefined ? max : lo;
    }

    const effMax = allow7As0 ? 7 : max;
    if (lo < min || hi > effMax || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) {
      out.add(allow7As0 && v === 7 ? 0 : v);
    }
  }
  return out.size > 0 ? out : null;
}

export function computeNextRunAt(
  scheduleMode: "MANUAL" | "INTERVAL" | "CRON",
  opts: { intervalHours?: number | null; cronExpr?: string | null; from?: Date }
): Date | null {
  const base = opts.from ?? new Date();
  if (scheduleMode === "MANUAL") return null;
  if (scheduleMode === "INTERVAL") {
    const hrs = Math.max(1, Math.min(24 * 365, opts.intervalHours ?? 24));
    return new Date(base.getTime() + hrs * 3_600_000);
  }
  const fields = (opts.cronExpr ?? "").trim().split(/\s+/);
  if (fields.length !== 5) return new Date(base.getTime() + 24 * 3_600_000);

  const mins = parseCronFieldValues(fields[0], 0, 59);
  const hours = parseCronFieldValues(fields[1], 0, 23);
  const doms = parseCronFieldValues(fields[2], 1, 31);
  const months = parseCronFieldValues(fields[3], 1, 12);
  const dows = parseCronFieldValues(fields[4], 0, 6, true);
  if (!mins || !hours || !doms || !months || !dows) {
    return new Date(base.getTime() + 24 * 3_600_000);
  }

  const domWild = fields[2] === "*";
  const dowWild = fields[4] === "*";
  const cand = new Date(base.getTime() + 60_000);
  cand.setUTCSeconds(0, 0);

  // Jump day-by-day when month/dom/dow doesn't match (fast, zero 527k-iteration spin).
  for (let dayStep = 0; dayStep <= 366 * 4; dayStep++) {
    const m = cand.getUTCMonth() + 1;
    if (!months.has(m)) {
      cand.setUTCMonth(cand.getUTCMonth() + 1, 1);
      cand.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const domMatch = doms.has(cand.getUTCDate());
    const dowMatch = dows.has(cand.getUTCDay());
    const dayOk = domWild && dowWild ? true : domWild ? dowMatch : dowWild ? domMatch : domMatch || dowMatch;
    if (!dayOk) {
      cand.setUTCDate(cand.getUTCDate() + 1);
      cand.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const startH = cand.getUTCHours();
    for (let h = startH; h < 24; h++) {
      if (!hours.has(h)) continue;
      const startMin = h === startH ? cand.getUTCMinutes() : 0;
      for (let min = startMin; min < 60; min++) {
        if (mins.has(min)) {
          cand.setUTCHours(h, min, 0, 0);
          return cand;
        }
      }
    }
    cand.setUTCDate(cand.getUTCDate() + 1);
    cand.setUTCHours(0, 0, 0, 0);
  }
  return null;
}

function scrubRunPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object") return {};
  const copy = { ...(payload as Record<string, unknown>) };
  delete copy.passphrase;
  delete copy.passphraseEnc;
  return copy;
}

function isInsideQuietHours(now: Date, start?: string | null, end?: string | null): boolean {
  if (!start || !end) return false;
  const parse = (s: string) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
  };
  const a = parse(start);
  const b = parse(end);
  if (a === null || b === null || a === b) return false;
  const cur = now.getUTCHours() * 60 + now.getUTCMinutes();
  return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}

function isNonRetryableError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes("passphrase") ||
    lower.includes("recovery key") ||
    lower.includes("unmounted or empty") ||
    lower.includes("missing folder(s) on disk") ||
    lower.includes("no folders are selected") ||
    lower.includes("requires at least") ||
    lower.includes("unsupported backup run kind") ||
    lower.includes("cannot safely downgrade") ||
    lower.includes("unsafe restore path") ||
    lower.includes("symlink") ||
    lower.includes("sha-256 mismatch") ||
    lower.includes("chunk integrity check failed") ||
    lower.includes("reserve or backup cap") ||
    lower.includes("distinct eligible google drive")
  );
}

export async function claimAndRunNextBackup(opts?: {
  isStopping?: () => boolean;
  onBackupClaimed?: (info: { id: string; kind: string } | null) => void | Promise<void>;
  onPauseStateChange?: (paused: boolean) => void | Promise<void>;
}): Promise<boolean> {
  if (!(await isDriveGloballyEnabled())) return false;

  // Claim next eligible PENDING run whose repository has no currently RUNNING job.
  const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `UPDATE "backup_runs"
     SET status = 'RUNNING',
         "startedAt" = COALESCE("startedAt", now()),
         "heartbeatAt" = now(),
         "workerId" = $1,
         "attemptCount" = "attemptCount" + 1,
         "nextAttemptAt" = NULL
     WHERE id = (
       SELECT br.id FROM "backup_runs" br
       LEFT JOIN "backup_policies" bp ON bp.id = br."policyId"
       WHERE br.status = 'PENDING'
         AND (br."nextAttemptAt" IS NULL OR br."nextAttemptAt" <= now())
         AND NOT EXISTS (
           SELECT 1 FROM "backup_runs" act
           WHERE act."repositoryId" = br."repositoryId" AND act.status = 'RUNNING'
         )
       ORDER BY
         CASE WHEN br.kind IN ('RESTORE', 'RESTORE_TO_DRIVE', 'DRAIN') THEN 1000
              WHEN br.kind = 'GC' THEN 500
              ELSE COALESCE(bp.priority, 0) + LEAST(20, FLOOR(EXTRACT(EPOCH FROM (now() - br."createdAt")) / 3600))
         END DESC,
         br."createdAt" ASC
       LIMIT 1
       FOR UPDATE OF br SKIP LOCKED
     )
     RETURNING id`,
    WORKER_ID
  );
  if (!rows[0]) return false;
  const run = await prisma.backupRun.findUnique({ where: { id: rows[0].id } });
  if (!run) return false;

  await opts?.onBackupClaimed?.({ id: run.id, kind: run.kind });
  const sliceStartedMs = Date.now();
  try {
    const outcome = await runBackupJob(run, {
      isStopping: opts?.isStopping,
      onPauseStateChange: opts?.onPauseStateChange,
    });
    // If the run was skipped (no changes) and removed itself, do not attempt to update it.
    if (outcome?.skippedNoChanges) return true;
    const latest = await prisma.backupRun.findUnique({ where: { id: run.id }, select: { payload: true, status: true, activeMs: true } }).catch(() => null);
    if (latest) {
      const scrub = latest.status === "COMPLETED" || latest.status === "FAILED" || latest.status === "CANCELLED";
      await prisma.backupRun
        .updateMany({
          where: { id: run.id },
          data: {
            workerId: null,
            ...(scrub ? { payload: scrubRunPayload(latest.payload) as object } : {}),
          },
        })
        .catch(() => {});
    }
  } catch (err) {
    const errMsg = String((err as Error)?.message ?? err).slice(0, 2000);
    log("ERROR", `Backup run ${run.id} (${run.kind}) failed (attempt ${run.attemptCount}/${run.maxAttempts})`, { error: errMsg });
    const elapsedSlice = Math.max(0, Date.now() - sliceStartedMs);
    const latest = await prisma.backupRun.findUnique({ where: { id: run.id }, select: { snapshotId: true, payload: true, activeMs: true, attemptCount: true, maxAttempts: true, status: true } }).catch(() => null);

    if (latest?.status === "CANCELLED") {
      await prisma.backupRun.updateMany({ where: { id: run.id }, data: { workerId: null, payload: scrubRunPayload(latest.payload) as object } }).catch(() => {});
      return true;
    }

    const totalActiveMs = Math.max(latest?.activeMs ?? 0, (run.activeMs ?? 0) + elapsedSlice);
    const attemptCount = latest?.attemptCount ?? run.attemptCount;
    const maxAttempts = latest?.maxAttempts ?? run.maxAttempts ?? 3;
    const rawPayload = ((latest?.payload ?? run.payload) ?? {}) as Record<string, unknown>;

    // Clean shutdown (SIGTERM) interrupted an in-flight request — keep PAUSED as PAUSED,
    // return RUNNING to PENDING without burning a retry attempt or marking FAILED.
    if (opts?.isStopping?.()) {
      if (latest?.snapshotId) {
        await prisma.backupSnapshot
          .updateMany({
            where: { id: latest.snapshotId, status: { in: ["BUILDING", "INCOMPLETE"] } },
            data: { status: "INCOMPLETE", lastCheckpointAt: new Date() },
          })
          .catch(() => {});
      }
      if (latest?.status === "PAUSED") {
        await prisma.backupRun
          .updateMany({
            where: { id: run.id, status: "PAUSED" },
            data: { workerId: null, activeMs: totalActiveMs, attemptCount: Math.max(0, attemptCount - 1) },
          })
          .catch(() => {});
      } else {
        await prisma.backupRun
          .updateMany({
            where: { id: run.id, status: "RUNNING" },
            data: {
              status: "PENDING",
              workerId: null,
              activeMs: totalActiveMs,
              attemptCount: Math.max(0, attemptCount - 1),
            },
          })
          .catch(() => {});
      }
      return true;
    }

    const canRetry =
      run.kind === "BACKUP" &&
      attemptCount < maxAttempts &&
      !isNonRetryableError(errMsg);

    if (canRetry) {
      const delayMs = Math.min(15 * 60_000, 30_000 * Math.pow(3, Math.max(0, attemptCount - 1)));
      const nextAttemptAt = new Date(Date.now() + delayMs);
      if (latest?.snapshotId) {
        await prisma.backupSnapshot
          .updateMany({
            where: { id: latest.snapshotId, status: { in: ["BUILDING", "INCOMPLETE"] } },
            data: { status: "INCOMPLETE", lastCheckpointAt: new Date() },
          })
          .catch(() => {});
      }
      await prisma.backupRun
        .update({
          where: { id: run.id },
          data: {
            status: "PENDING",
            workerId: null,
            activeMs: totalActiveMs,
            nextAttemptAt,
            error: `Attempt ${attemptCount}/${maxAttempts} interrupted (${errMsg}). Retrying automatically at ${nextAttemptAt.toISOString()}.`.slice(0, 2000),
          },
        })
        .catch(() => {});
      return true;
    }

    if (run.kind === "DRAIN") {
      const drainAccId = typeof rawPayload.driveAccountId === "string" ? rawPayload.driveAccountId : "";
      const prevState = rawPayload.previousMemberState === "OFFLINE" ? "OFFLINE" : "ACTIVE";
      if (drainAccId) {
        await prisma.backupPoolMember
          .updateMany({
            where: { repositoryId: run.repositoryId, driveAccountId: drainAccId, state: "DRAINING" },
            data: { state: prevState },
          })
          .catch(() => {});
      }
    }
    if (latest?.snapshotId) {
      await prisma.backupSnapshot
        .updateMany({
          where: { id: latest.snapshotId, status: { in: ["BUILDING", "INCOMPLETE"] } },
          data: { status: run.kind === "BACKUP" ? "INCOMPLETE" : "FAILED", completedAt: new Date(), lastCheckpointAt: new Date() },
        })
        .catch(() => {});
    }
    await prisma.backupRun
      .update({
        where: { id: run.id },
        data: {
          status: "FAILED",
          workerId: null,
          activeMs: totalActiveMs,
          completedAt: new Date(),
          payload: scrubRunPayload(rawPayload) as object,
          error: errMsg,
        },
      })
      .catch(() => {});
  } finally {
    await opts?.onBackupClaimed?.(null);
  }
  await pruneOldBackupRuns().catch(() => {});
  return true;
}

export async function tickBackupScheduler(): Promise<void> {
  if (!(await isDriveGloballyEnabled())) return;
  const now = new Date();
  const activeCutoff = new Date(Date.now() - ACTIVE_UPLOAD_WINDOW_MS);
  const [activeLocalUploads, activeDriveUploads] = await Promise.all([
    prisma.uploadSession.count({
      where: {
        result: { equals: Prisma.DbNull },
        expiresAt: { gt: now },
        updatedAt: { gt: activeCutoff },
      },
    }),
    prisma.gDriveUploadSession
      .count({
        where: {
          status: "ACTIVE",
          expiresAt: { gt: now },
          updatedAt: { gt: activeCutoff },
        },
      })
      .catch(() => 0),
  ]);
  const activeUploads = activeLocalUploads + activeDriveUploads;

  const due = await prisma.backupPolicy.findMany({
    where: {
      enabled: true,
      scheduleMode: { not: "MANUAL" },
      nextRunAt: { lte: now },
    },
  });

  for (const policy of due) {
    if (policy.deferDuringUploads && activeUploads > 0) continue;
    if (isInsideQuietHours(now, policy.quietHoursStart, policy.quietHoursEnd)) continue;

    const alreadyQueued = await prisma.backupRun.count({
      where: { policyId: policy.id, status: { in: ["PENDING", "RUNNING", "PAUSED"] } },
    });
    if (alreadyQueued > 0) continue;

    const nextRunAt = computeNextRunAt(policy.scheduleMode, {
      intervalHours: policy.intervalHours,
      cronExpr: policy.cronExpr,
      from: now,
    });
    await prisma.$transaction([
      prisma.backupRun.create({
        data: {
          repositoryId: policy.repositoryId,
          policyId: policy.id,
          kind: "BACKUP",
          status: "PENDING",
          payload: { trigger: "schedule" },
        },
      }),
      prisma.backupPolicy.update({
        where: { id: policy.id },
        data: { lastRunAt: now, nextRunAt },
      }),
    ]);
    log("INFO", `Queued scheduled backup for policy "${policy.name}"`);
  }
}

export async function runBackupHealthWatchdog(): Promise<void> {
  const owners = await prisma.user.findMany({ where: { role: "OWNER", disabled: false }, select: { id: true } });
  if (owners.length === 0) return;

  const [accounts, badStripes] = await Promise.all([
    prisma.googleDriveAccount.findMany(),
    prisma.backupStripe.groupBy({
      by: ["repositoryId", "status"],
      where: { status: { in: ["DEGRADED", "UNRECOVERABLE"] } },
      _count: { _all: true },
    }),
  ]);
  const now = Date.now();
  for (const acc of accounts) {
    let alert: { type: string; title: string; message: string } | null = null;
    if (acc.status === "NEEDS_REAUTH") {
      alert = {
        type: "GDRIVE_REAUTH",
        title: `Reconnect Google Drive: ${acc.label}`,
        message: `${acc.email} needs to be reconnected in Settings → Google Drive so browsing and backups continue.`,
      };
    } else if (acc.status === "ERROR") {
      alert = {
        type: "GDRIVE_ERROR",
        title: `Google Drive error: ${acc.label}`,
        message: `${acc.email} reported an error${acc.lastError ? `: ${acc.lastError}` : ""}. Check Settings → Google Drive.`,
      };
    } else {
      const refTime = acc.lastSuccessAt?.getTime() ?? acc.createdAt.getTime();
      if (now - refTime > STALE_ACCOUNT_DAYS * 86_400_000) {
        alert = {
          type: "GDRIVE_INACTIVITY",
          title: `Google Drive approaching inactivity limit: ${acc.label}`,
          message: `${acc.email} has not been accessed in over ${STALE_ACCOUNT_DAYS} days. Open it in Loom or refresh its quota to prevent Google's 6-month token expiry.`,
        };
      }
    }
    if (!alert) continue;
    for (const o of owners) {
      const exists = await prisma.notification.count({
        where: { userId: o.id, type: alert.type, title: alert.title, read: false },
      });
      if (exists === 0) {
        await prisma.notification.create({ data: { userId: o.id, ...alert } });
      }
    }
  }

  for (const bs of badStripes) {
    const repo = await prisma.backupRepository.findUnique({ where: { id: bs.repositoryId }, select: { name: true } });
    const title = bs.status === "UNRECOVERABLE"
      ? `Unrecoverable backup stripes in ${repo?.name ?? bs.repositoryId}`
      : `Degraded backup stripes in ${repo?.name ?? bs.repositoryId}`;
    const message = `${bs._count._all} stripe(s) are ${bs.status.toLowerCase()}. Open Backups → Vaults to run Repair.`;
    for (const o of owners) {
      const exists = await prisma.notification.count({
        where: { userId: o.id, type: "BACKUP_STRIPE_HEALTH", title, read: false },
      });
      if (exists === 0) {
        await prisma.notification.create({ data: { userId: o.id, type: "BACKUP_STRIPE_HEALTH", title, message } });
      }
    }
  }
}
