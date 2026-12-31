/**
 * ssd-autopark.ts — opt-in Idle SSD Auto-Park & Auto-Wake orchestrator.
 *
 * When enabled (default OFF) and Loom is running in zero-downtime `parent-rslave`
 * mode with both `LOOM_HOST_UNMOUNT_URL` and `LOOM_HOST_MOUNT_URL` configured:
 *  - Tracks real `/media` activity (throttled in memory, flushed <= once/min).
 *  - Parks the SSD (`maintenance_source = "idle-park"`) after `idleHours` of
 *    inactivity when all writers are 0, no jobs are pending/running, and no
 *    scheduled backup is due within 30 minutes.
 *  - Auto-wakes transparently (behind a single coalesced mutex!) whenever a
 *    real file request, upload, backup, or scan needs the SSD — ONLY when
 *    `maintenance_source === "idle-park"`. Manual unmounts (`"manual"`) and
 *    external Sentinel maintenance (`"sentinel"`) NEVER auto-wake.
 */

import { prisma } from "./prisma";
import { HttpError } from "./http-errors";
import { publish } from "./events";

export const AUTOPARK_ENABLED_KEY = "ssd_autopark_enabled";
export const AUTOPARK_HOURS_KEY = "ssd_autopark_hours";
export const LAST_MEDIA_ACCESS_KEY = "ssd_last_media_access_at";
export const AUTOPARK_FAIL_COUNT_KEY = "ssd_autopark_fail_count";
export const AUTOPARK_FAIL_AT_KEY = "ssd_autopark_last_fail_at";
export const MAINT_SOURCE_KEY = "maintenance_source";

const ACTIVITY_FLUSH_MS = 60_000;
const TICK_INTERVAL_MS = 60_000;
const UPCOMING_BACKUP_GUARD_MS = 30 * 60_000;
const WAKE_FAIL_COOLDOWN_MS = 60_000;
const PARK_DRAIN_TIMEOUT_MS = 20_000;
const WAKE_PROPAGATION_TIMEOUT_MS = 10_000;

export type MaintenanceSource = "idle-park" | "manual" | "sentinel" | null;

const g = globalThis as unknown as {
  __loomLastMediaAccessMs?: number;
  __loomLastAccessFlushedAt?: number;
  __loomAutoParkTimer?: ReturnType<typeof setInterval>;
  __loomAutoParkTicking?: boolean;
  __loomWakePromise?: Promise<void> | null;
  __loomWakeLastFailMs?: number;
  __loomWakeLastError?: string;
  __loomParkStateCache?: { checkedAt: number; idleParked: boolean; source: MaintenanceSource; maint: boolean };
};

export function invalidateAutoParkCache(): void {
  g.__loomParkStateCache = undefined;
}

async function upsertKey(key: string, value: string): Promise<void> {
  await prisma.systemStatus.upsert({
    where: { key },
    update: { value },
    create: { key, value },
  });
}

async function notifyOwners(type: string, title: string, message: string): Promise<void> {
  const owners = await prisma.user.findMany({ where: { role: "OWNER" }, select: { id: true } }).catch(() => []);
  if (owners.length === 0) return;
  await prisma.notification
    .createMany({ data: owners.map((o) => ({ userId: o.id, type, title, message })) })
    .catch(() => {});
}

export function getLastMediaAccessMemoryMs(): number {
  return g.__loomLastMediaAccessMs ?? 0;
}

/**
 * Record real `/media` activity (file read/stream/download/upload/write/scan).
 * Never call from passive polls (`/api/health`, `/api/storage`, `mount-status`,
 * Drive APIs, or NVMe `/cache` thumbnail hits).
 */
export function touchMediaActivity(): void {
  const now = Date.now();
  g.__loomLastMediaAccessMs = now;
  const lastFlush = g.__loomLastAccessFlushedAt ?? 0;
  if (now - lastFlush < ACTIVITY_FLUSH_MS) return;
  g.__loomLastAccessFlushedAt = now;
  void upsertKey(LAST_MEDIA_ACCESS_KEY, new Date(now).toISOString()).catch(() => {});
}

export async function getAutoParkConfig(): Promise<{
  enabled: boolean;
  idleHours: number;
  lastMediaAccessAt: string | null;
  failCount: number;
  lastFailAt: string | null;
}> {
  const rows = await prisma.systemStatus.findMany({
    where: {
      key: {
        in: [AUTOPARK_ENABLED_KEY, AUTOPARK_HOURS_KEY, LAST_MEDIA_ACCESS_KEY, AUTOPARK_FAIL_COUNT_KEY, AUTOPARK_FAIL_AT_KEY],
      },
    },
  });
  const m = new Map(rows.map((r) => [r.key, r.value]));
  const rawHours = parseInt(m.get(AUTOPARK_HOURS_KEY) ?? "12", 10);
  const idleHours = Number.isFinite(rawHours) ? Math.max(1, Math.min(168, rawHours)) : 12;
  const dbAccess = m.get(LAST_MEDIA_ACCESS_KEY) ?? null;
  const dbMs = dbAccess && Number.isFinite(Date.parse(dbAccess)) ? Date.parse(dbAccess) : 0;
  const effMs = Math.max(dbMs, g.__loomLastMediaAccessMs ?? 0);
  const failCount = Math.max(0, parseInt(m.get(AUTOPARK_FAIL_COUNT_KEY) ?? "0", 10) || 0);
  return {
    enabled: m.get(AUTOPARK_ENABLED_KEY) === "true",
    idleHours,
    lastMediaAccessAt: effMs > 0 ? new Date(effMs).toISOString() : null,
    failCount,
    lastFailAt: m.get(AUTOPARK_FAIL_AT_KEY) || null,
  };
}

export async function getMaintenanceState(): Promise<{
  maint: boolean;
  source: MaintenanceSource;
  idleParked: boolean;
}> {
  const cached = g.__loomParkStateCache;
  if (cached && Date.now() - cached.checkedAt < 1500) {
    return { maint: cached.maint, source: cached.source, idleParked: cached.idleParked };
  }
  const rows = await prisma.systemStatus.findMany({
    where: { key: { in: ["storage_maintenance", MAINT_SOURCE_KEY] } },
  });
  const m = new Map(rows.map((r) => [r.key, r.value]));
  const maint = m.get("storage_maintenance") === "true";
  const raw = m.get(MAINT_SOURCE_KEY);
  const source: MaintenanceSource =
    raw === "idle-park" || raw === "manual" || raw === "sentinel" ? raw : null;
  const idleParked = maint && source === "idle-park";
  g.__loomParkStateCache = { checkedAt: Date.now(), maint, source, idleParked };
  return { maint, source, idleParked };
}

/**
 * If the SSD is currently idle-parked (`maintenance_source === "idle-park"`),
 * wake it via Sentinel and wait for `parent-rslave` propagation (coalescing
 * concurrent callers behind one single webhook call).
 *
 * Manual unmounts (`"manual"`) and external Sentinel maintenance (`"sentinel"`)
 * are NEVER auto-woken.
 */
export async function ensureMediaAwake(opts: { reason?: string; touch?: boolean } = {}): Promise<void> {
  const st = await getMaintenanceState();
  if (!st.idleParked) {
    if (opts.touch !== false && !st.maint) touchMediaActivity();
    return;
  }

  if (g.__loomWakePromise) {
    await g.__loomWakePromise;
    if (opts.touch !== false) touchMediaActivity();
    return;
  }

  const lastFail = g.__loomWakeLastFailMs ?? 0;
  if (lastFail > 0 && Date.now() - lastFail < WAKE_FAIL_COOLDOWN_MS) {
    throw new HttpError(
      503,
      g.__loomWakeLastError || "The SSD is waking from power-save sleep. Please try again in a moment."
    );
  }

  const wake = (async () => {
    const sh = await import("./storage-health");
    const hookCfg = sh.getHostHookConfig();
    if (!hookCfg.mountConfigured) {
      throw new HttpError(503, "SSD is in power-save sleep, but LOOM_HOST_MOUNT_URL is not configured.");
    }

    // Re-verify inside mutex so we never wake a drive switched to manual unmount meanwhile.
    invalidateAutoParkCache();
    const freshState = await getMaintenanceState();
    if (!freshState.idleParked) return;

    const hook = await sh.callHostStorageHook("mount", {
      action: "mount",
      source: "loom-autopark-wake",
      reason: opts.reason ?? "file-access",
    });
    if (!hook.ok) {
      g.__loomWakeLastFailMs = Date.now();
      g.__loomWakeLastError = hook.error ?? "Could not wake the SSD automatically. Check Sentinel or remount manually.";
      await prisma.auditLog
        .create({
          data: {
            action: "STORAGE_AUTOPARK_WAKE_FAILED",
            details: { reason: opts.reason ?? "file-access", error: hook.error ?? "unknown" },
          },
        })
        .catch(() => {});
      await notifyOwners(
        "STORAGE_AUTOPARK_WAKE_FAILED",
        "Could not auto-wake SSD",
        `Loom tried to wake your sleeping SSD (${opts.reason ?? "file access"}) but Sentinel returned an error: ${hook.error ?? "unknown error"}.`
      );
      throw new HttpError(503, g.__loomWakeLastError);
    }

    // Wait for parent-rslave propagation and verify .volume-id silently (no renumber spam!).
    const deadline = Date.now() + WAKE_PROPAGATION_TIMEOUT_MS;
    let status = await sh.getStorageMountStatus({ includeWriters: false, suppressRenumberNotify: true });
    while (status.mediaMountWarning && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      status = await sh.getStorageMountStatus({ includeWriters: false, suppressRenumberNotify: true });
    }
    if (status.mediaMountWarning) {
      g.__loomWakeLastFailMs = Date.now();
      g.__loomWakeLastError = "SSD wake ran, but Loom still cannot see the drive. Please check the USB connection or Sentinel.";
      await prisma.auditLog
        .create({
          data: {
            action: "STORAGE_AUTOPARK_WAKE_FAILED",
            details: { reason: opts.reason ?? "file-access", error: "submount-still-detached" },
          },
        })
        .catch(() => {});
      await notifyOwners(
        "STORAGE_AUTOPARK_WAKE_FAILED",
        "SSD did not reappear after wake",
        "Sentinel ran the mount command, but the SSD submount did not appear inside Loom within 10s. Check the drive/USB cable or Sentinel logs."
      );
      throw new HttpError(503, g.__loomWakeLastError);
    }

    await sh.exitStorageMaintenance({ resumePaused: true });
    g.__loomWakeLastFailMs = 0;
    g.__loomWakeLastError = undefined;
    invalidateAutoParkCache();
    touchMediaActivity();
    await upsertKey(LAST_MEDIA_ACCESS_KEY, new Date().toISOString()).catch(() => {});
    await prisma.auditLog
      .create({
        data: {
          action: "STORAGE_AUTOPARK_WOKE",
          details: {
            reason: opts.reason ?? "file-access",
            deviceId: status.deviceId,
            mountSource: status.mountSource,
            volumeIdVerified: status.volumeIdVerified,
          },
        },
      })
      .catch(() => {});
    void publish({ type: "changed", dirs: ["__storage__"] });
  })();

  g.__loomWakePromise = wake;
  try {
    await wake;
  } finally {
    if (g.__loomWakePromise === wake) g.__loomWakePromise = null;
  }
  if (opts.touch !== false) touchMediaActivity();
}

function backoffMsForFailures(failCount: number): number {
  if (failCount <= 1) return 15 * 60_000;
  if (failCount === 2) return 60 * 60_000;
  return 4 * 60 * 60_000;
}

/** Attempt to park the SSD right now (shared between idle timer and Owner "Sleep now" button). */
export async function performAutoPark(trigger: "idle-timer" | "manual-sleep"): Promise<{
  ok: boolean;
  parked: boolean;
  error?: string;
}> {
  const sh = await import("./storage-health");
  const hookCfg = sh.getHostHookConfig();
  if (!hookCfg.unmountConfigured || !hookCfg.mountConfigured) {
    return {
      ok: false,
      parked: false,
      error: "Both LOOM_HOST_UNMOUNT_URL and LOOM_HOST_MOUNT_URL must be configured for Auto-Park.",
    };
  }
  const before = await sh.getStorageMountStatus({ includeWriters: true });
  if (before.mountPropagation !== "parent-rslave" || !before.zeroDowntimeUnmountReady) {
    return {
      ok: false,
      parked: false,
      error: `Auto-Park requires parent-rslave mode (currently ${before.mountPropagation}).`,
    };
  }
  if (before.maintenanceMode || before.mediaMountWarning || !before.mounted) {
    return { ok: false, parked: false, error: "SSD is already unmounted or in maintenance mode." };
  }
  if (before.activeWriters.total > 0) {
    return { ok: false, parked: false, error: `${before.activeWriters.total} active job(s) running — skipping sleep.` };
  }

  await sh.enterStorageMaintenance({
    scope: "storage",
    reason: trigger === "manual-sleep" ? "Owner sleep (auto-wake enabled)" : "Idle SSD auto-park",
    source: "idle-park",
  });
  invalidateAutoParkCache();

  let status = await sh.getStorageMountStatus({ includeWriters: true });
  const deadline = Date.now() + PARK_DRAIN_TIMEOUT_MS;
  while (!status.safeToUnmount && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    status = await sh.getStorageMountStatus({ includeWriters: true });
  }
  if (!status.safeToUnmount) {
    await sh.exitStorageMaintenance({ resumePaused: true });
    invalidateAutoParkCache();
    return { ok: false, parked: false, error: "Active jobs did not drain in time — SSD stayed awake." };
  }

  const hook = await sh.callHostStorageHook("unmount", {
    action: "unmount",
    source: "loom-autopark",
    mediaPath: status.mediaRoot,
    deviceMajorMinor: status.deviceMajorMinor,
    fsType: status.fsType,
    mountSource: status.mountSource,
    mountPropagation: status.mountPropagation,
    zeroDowntimeUnmountReady: status.zeroDowntimeUnmountReady,
  });

  if (!hook.ok) {
    // Keep the SSD awake & usable rather than stuck in maintenance on a failed auto-park.
    await sh.exitStorageMaintenance({ resumePaused: true });
    invalidateAutoParkCache();
    const cfg = await getAutoParkConfig();
    const nextFails = cfg.failCount + 1;
    await upsertKey(AUTOPARK_FAIL_COUNT_KEY, String(nextFails)).catch(() => {});
    await upsertKey(AUTOPARK_FAIL_AT_KEY, new Date().toISOString()).catch(() => {});
    await prisma.auditLog
      .create({
        data: {
          action: "STORAGE_AUTOPARK_FAILED",
          details: { trigger, failCount: nextFails, error: hook.error ?? "unknown" },
        },
      })
      .catch(() => {});
    await notifyOwners(
      "STORAGE_AUTOPARK_FAILED",
      "Idle SSD Auto-Park failed",
      `Loom could not put your SSD to sleep (${hook.error ?? "unknown error"}). The SSD remains mounted and usable.`
    );
    return { ok: false, parked: false, error: hook.error ?? "Host unmount hook failed" };
  }

  await upsertKey(AUTOPARK_FAIL_COUNT_KEY, "0").catch(() => {});
  await upsertKey(AUTOPARK_FAIL_AT_KEY, "").catch(() => {});
  invalidateAutoParkCache();
  await prisma.auditLog
    .create({
      data: {
        action: "STORAGE_AUTOPARK_ENTERED",
        details: { trigger, deviceMajorMinor: status.deviceMajorMinor, mountSource: status.mountSource },
      },
    })
    .catch(() => {});
  void publish({ type: "changed", dirs: ["__storage__"] });
  return { ok: true, parked: true };
}

export async function tickAutoPark(): Promise<void> {
  if (g.__loomAutoParkTicking) return;
  g.__loomAutoParkTicking = true;
  try {
    const st = await getMaintenanceState();

    // 1. If currently idle-parked, auto-wake when a scan/backup is queued or a scheduled backup is due.
    if (st.idleParked) {
      const now = new Date();
      const [pendingBackup, pendingScan, duePolicy] = await Promise.all([
        prisma.backupRun.count({ where: { status: { in: ["PENDING", "RUNNING"] } } }),
        prisma.scanJob.count({ where: { status: { in: ["PENDING", "RUNNING"] } } }),
        prisma.backupPolicy.count({
          where: { enabled: true, scheduleMode: { not: "MANUAL" }, nextRunAt: { lte: now } },
        }),
      ]);
      if (pendingBackup > 0 || pendingScan > 0 || duePolicy > 0) {
        const why = pendingScan > 0 ? "scan-job" : pendingBackup > 0 ? "backup-run" : "scheduled-backup";
        await ensureMediaAwake({ reason: why }).catch(() => {});
      }
      return;
    }

    // Never auto-park if maintenance is already ON manually/externally.
    if (st.maint) return;

    const cfg = await getAutoParkConfig();
    if (!cfg.enabled) return;

    // Respect exponential backoff after failed unmount attempts.
    if (cfg.failCount > 0 && cfg.lastFailAt) {
      const elapsed = Date.now() - Date.parse(cfg.lastFailAt);
      if (Number.isFinite(elapsed) && elapsed < backoffMsForFailures(cfg.failCount)) return;
    }

    // Seed last access timestamp cleanly on first enable/boot so we never park immediately.
    if (!cfg.lastMediaAccessAt) {
      const nowIso = new Date().toISOString();
      g.__loomLastMediaAccessMs = Date.now();
      await upsertKey(LAST_MEDIA_ACCESS_KEY, nowIso).catch(() => {});
      return;
    }

    // Factor in latest finished scanner/backup job so scanner activity keeps the SSD awake properly.
    const [lastBackup, lastScan] = await Promise.all([
      prisma.backupRun.findFirst({
        where: { completedAt: { not: null } },
        orderBy: { completedAt: "desc" },
        select: { completedAt: true },
      }),
      prisma.scanJob.findFirst({
        where: { completedAt: { not: null } },
        orderBy: { completedAt: "desc" },
        select: { completedAt: true },
      }),
    ]);
    const effectiveLastMs = Math.max(
      Date.parse(cfg.lastMediaAccessAt),
      lastBackup?.completedAt?.getTime() ?? 0,
      lastScan?.completedAt?.getTime() ?? 0
    );
    if (Date.now() - effectiveLastMs < cfg.idleHours * 3_600_000) return;

    // Skip if any backup/scan is queued, running, or scheduled within the next 30 minutes.
    const soon = new Date(Date.now() + UPCOMING_BACKUP_GUARD_MS);
    const [busyBackup, busyScan, upcomingPolicy] = await Promise.all([
      prisma.backupRun.count({ where: { status: { in: ["PENDING", "RUNNING"] } } }),
      prisma.scanJob.count({ where: { status: { in: ["PENDING", "RUNNING"] } } }),
      prisma.backupPolicy.count({
        where: { enabled: true, scheduleMode: { not: "MANUAL" }, nextRunAt: { lte: soon } },
      }),
    ]);
    if (busyBackup > 0 || busyScan > 0 || upcomingPolicy > 0) return;

    await performAutoPark("idle-timer");
  } catch {
    /* best-effort background tick */
  } finally {
    g.__loomAutoParkTicking = false;
  }
}

export function startAutoParkScheduler(): void {
  if (process.env.NEXT_PUBLIC_DEMO_MODE === "1" || g.__loomAutoParkTimer) return;
  g.__loomAutoParkTimer = setInterval(() => {
    void tickAutoPark();
  }, TICK_INTERVAL_MS);
  g.__loomAutoParkTimer.unref?.();
}
