/**
 * scanner/src/backup/scheduler.ts — claims pending `backup_runs`, triggers due
 * scheduled `backup_policies`, and monitors Drive health / Gmail reserve alerts.
 */

import { Prisma } from "@prisma/client";
import { prisma, log } from "../common.js";
import { runBackupJob } from "./engine.js";

const ACTIVE_UPLOAD_WINDOW_MS = 20_000;
const STALE_ACCOUNT_DAYS = 150; // warn before Google's 6-month inactivity rule

function computeNextRunAt(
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
  const matchField = (field: string, value: number, min: number, max: number): boolean => {
    if (field === "*") return true;
    for (const part of field.split(",")) {
      const [range, stepStr] = part.split("/");
      const step = stepStr ? Math.max(1, parseInt(stepStr, 10) || 1) : 1;
      if (range === "*") {
        if ((value - min) % step === 0) return true;
        continue;
      }
      const [loS, hiS] = range.split("-");
      const lo = parseInt(loS, 10);
      const hi = hiS !== undefined ? parseInt(hiS, 10) : lo;
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
      if (value >= Math.max(min, lo) && value <= Math.min(max, hi) && (value - lo) % step === 0) return true;
    }
    return false;
  };
  const cand = new Date(base.getTime() + 60_000);
  cand.setUTCSeconds(0, 0);
  const limit = base.getTime() + 366 * 86_400_000;
  while (cand.getTime() <= limit) {
    if (
      matchField(fields[3], cand.getUTCMonth() + 1, 1, 12) &&
      matchField(fields[2], cand.getUTCDate(), 1, 31) &&
      matchField(fields[4], cand.getUTCDay(), 0, 6) &&
      matchField(fields[1], cand.getUTCHours(), 0, 23) &&
      matchField(fields[0], cand.getUTCMinutes(), 0, 59)
    ) {
      return cand;
    }
    cand.setUTCMinutes(cand.getUTCMinutes() + 1);
  }
  return new Date(base.getTime() + 24 * 3_600_000);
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

export async function claimAndRunNextBackup(): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `UPDATE "backup_runs" SET status = 'RUNNING', "startedAt" = now(), "heartbeatAt" = now()
     WHERE id = (
       SELECT br.id FROM "backup_runs" br
       LEFT JOIN "backup_policies" bp ON bp.id = br."policyId"
       WHERE br.status = 'PENDING'
       ORDER BY
         CASE WHEN br.kind IN ('RESTORE', 'RESTORE_TO_DRIVE', 'DRAIN') THEN 1000
              ELSE COALESCE(bp.priority, 0) + LEAST(20, FLOOR(EXTRACT(EPOCH FROM (now() - br."createdAt")) / 3600))
         END DESC,
         br."createdAt" ASC
       LIMIT 1
       FOR UPDATE OF br SKIP LOCKED
     )
     RETURNING id`
  );
  if (!rows[0]) return false;
  const run = await prisma.backupRun.findUnique({ where: { id: rows[0].id } });
  if (!run) return false;

  try {
    const outcome = await runBackupJob(run);
    // If the run was skipped (no changes) and removed itself, do not attempt to update it.
    if (outcome?.skippedNoChanges) return true;
    const latest = await prisma.backupRun.findUnique({ where: { id: run.id }, select: { payload: true } }).catch(() => null);
    if (latest) {
      await prisma.backupRun
        .updateMany({ where: { id: run.id }, data: { payload: scrubRunPayload(latest.payload) as object } })
        .catch(() => {});
    }
  } catch (err) {
    log("ERROR", `Backup run ${run.id} (${run.kind}) failed`, { error: String(err) });
    const latest = await prisma.backupRun.findUnique({ where: { id: run.id }, select: { snapshotId: true, payload: true } }).catch(() => null);
    if (run.kind === "DRAIN") {
      const p = ((latest?.payload ?? run.payload) ?? {}) as Record<string, unknown>;
      const drainAccId = typeof p.driveAccountId === "string" ? p.driveAccountId : "";
      const prevState = p.previousMemberState === "OFFLINE" ? "OFFLINE" : "ACTIVE";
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
        .updateMany({ where: { id: latest.snapshotId, status: "BUILDING" }, data: { status: "FAILED", completedAt: new Date() } })
        .catch(() => {});
    }
    await prisma.backupRun
      .update({
        where: { id: run.id },
        data: {
          status: "FAILED",
          completedAt: new Date(),
          payload: scrubRunPayload(latest?.payload ?? run.payload) as object,
          error: String((err as Error)?.message ?? err).slice(0, 2000),
        },
      })
      .catch(() => {});
  }
  return true;
}

export async function tickBackupScheduler(): Promise<void> {
  const now = new Date();
  const activeUploads = await prisma.uploadSession.count({
    where: {
      result: { equals: Prisma.DbNull },
      expiresAt: { gt: now },
      updatedAt: { gt: new Date(Date.now() - ACTIVE_UPLOAD_WINDOW_MS) },
    },
  });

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

  const accounts = await prisma.googleDriveAccount.findMany();
  const now = Date.now();
  for (const acc of accounts) {
    let alert: { type: string; title: string; message: string } | null = null;
    if (acc.status === "NEEDS_REAUTH") {
      alert = {
        type: "GDRIVE_REAUTH",
        title: `Reconnect Google Drive: ${acc.label}`,
        message: `${acc.email} needs to be reconnected in Settings → Google Drive so browsing and backups continue.`,
      };
    } else if (acc.lastSuccessAt && now - acc.lastSuccessAt.getTime() > STALE_ACCOUNT_DAYS * 86_400_000) {
      alert = {
        type: "GDRIVE_INACTIVITY",
        title: `Google Drive approaching inactivity limit: ${acc.label}`,
        message: `${acc.email} has not been accessed in over ${STALE_ACCOUNT_DAYS} days. Open it in Loom or refresh its quota to prevent Google's 6-month token expiry.`,
      };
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
}
