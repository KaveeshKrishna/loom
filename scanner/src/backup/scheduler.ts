/**
 * scanner/src/backup/scheduler.ts — claims pending `backup_runs`, triggers due
 * scheduled `backup_policies`, and monitors Drive health / Gmail reserve alerts.
 */

import { prisma, log } from "../common.js";
import { runBackupJob } from "./engine.js";

const ACTIVE_UPLOAD_WINDOW_MS = 20_000;
const STALE_ACCOUNT_DAYS = 150; // warn before Google's 6-month inactivity rule

function isInsideQuietHours(now: Date, start?: string | null, end?: string | null): boolean {
  if (!start || !end) return false;
  const parse = (s: string) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const a = parse(start);
  const b = parse(end);
  if (a === null || b === null || a === b) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}

export async function claimAndRunNextBackup(): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `UPDATE "backup_runs" SET status = 'RUNNING', "startedAt" = now(), "heartbeatAt" = now()
     WHERE id = (
       SELECT id FROM "backup_runs"
       WHERE status = 'PENDING'
       ORDER BY "createdAt" ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id`
  );
  if (!rows[0]) return false;
  const run = await prisma.backupRun.findUnique({ where: { id: rows[0].id } });
  if (!run) return false;

  try {
    await runBackupJob(run);
  } catch (err) {
    log("ERROR", `Backup run ${run.id} (${run.kind}) failed`, { error: String(err) });
    await prisma.backupRun
      .update({
        where: { id: run.id },
        data: { status: "FAILED", completedAt: new Date(), error: String((err as Error)?.message ?? err).slice(0, 2000) },
      })
      .catch(() => {});
  }
  return true;
}

export async function tickBackupScheduler(): Promise<void> {
  const now = new Date();
  const activeUploads = await prisma.uploadSession.count({
    where: { updatedAt: { gt: new Date(Date.now() - ACTIVE_UPLOAD_WINDOW_MS) } },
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
      where: { policyId: policy.id, status: { in: ["PENDING", "RUNNING"] } },
    });
    if (alreadyQueued > 0) continue;

    const nextHours = policy.scheduleMode === "INTERVAL" ? Math.max(1, policy.intervalHours ?? 24) : 24;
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
        data: { lastRunAt: now, nextRunAt: new Date(now.getTime() + nextHours * 3_600_000) },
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
