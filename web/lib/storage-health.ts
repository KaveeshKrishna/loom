/**
 * storage-health.ts — unprivileged external-media mount detection &
 * host-manager-compatible Storage Maintenance ("Safe to Unmount") helpers.
 *
 * Loom runs as UID 1000 without CAP_SYS_ADMIN so it never mounts/unmounts disks
 * directly. Instead it detects unmounted/empty/swapped media drives, pauses
 * writers cleanly, and exposes active writer counts so an external host manager
 * (or the Owner) can unmount/remount the external SSD safely.
 */

import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import type { NextRequest } from "next/server";
import { prisma } from "./prisma";
import { MEDIA_ROOT } from "./path-security";
import { HttpError } from "./http-errors";
import { UNFINISHED } from "./uploads";

const MAINT_KEY = "storage_maintenance";
const MAINT_REASON_KEY = "maintenance_reason";
const MAINT_SCOPE_KEY = "maintenance_scope";
const MAINT_SOURCE_KEY = "maintenance_source";
const MAINT_PAUSED_RUNS_KEY = "maintenance_paused_runs";
const SCANNER_OPS_KEY = "scanner_active_ops";
const LAST_DEV_KEY = "media_last_st_dev";
const DEV_CHANGED_KEY = "media_device_changed_ack";
const VOLUME_ID_KEY = "media_volume_id";
const VOLUME_ID_FILENAME = ".volume-id";
const VOLUME_ID_REGEX = /^[a-f0-9]{32,128}$/;

export interface ActiveJobSummary {
  kind: string;
  id: string;
  label: string;
}

interface ScannerActiveOps {
  backupRunId?: string | null;
  backupKind?: string | null;
  backupPausedAck?: boolean;
  rescanJobId?: string | null;
  processWorkers?: number;
  updatedAt?: string;
}

export type MountPropagationMode = "parent-rslave" | "parent-detached" | "direct-rslave" | "local";

interface MountInfoEntry {
  majorMinor: string;
  mountPoint: string;
  hasMaster: boolean;
  fsType: string;
  mountSource: string;
}

function unescapeMountField(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

async function inspectMediaMount(mediaRoot: string): Promise<{
  mountPropagation: MountPropagationMode;
  zeroDowntimeUnmountReady: boolean;
  mountHasMaster: boolean;
  submountDetached: boolean;
  deviceMajorMinor: string | null;
  fsType: string | null;
  mountSource: string | null;
}> {
  const normalized = path.resolve(mediaRoot);
  try {
    const raw = await fs.readFile("/proc/self/mountinfo", "utf8");
    const byPoint = new Map<string, MountInfoEntry>();
    for (const line of raw.split("\n")) {
      const sep = line.indexOf(" - ");
      if (sep === -1) continue;
      const left = line.slice(0, sep).trim().split(" ");
      const right = line.slice(sep + 3).trim().split(" ");
      if (left.length < 6 || right.length < 2) continue;
      const mountPoint = path.resolve(unescapeMountField(left[4]));
      const opts = left.slice(6);
      byPoint.set(mountPoint, {
        majorMinor: left[2],
        mountPoint,
        hasMaster: opts.some((o) => o.startsWith("master:")),
        fsType: right[0],
        mountSource: unescapeMountField(right[1]),
      });
    }

    const mediaEntry = byPoint.get(normalized);
    let ancestor: MountInfoEntry | undefined;
    let cur = path.dirname(normalized);
    while (cur && cur !== "/" && cur !== path.dirname(cur)) {
      const hit = byPoint.get(cur);
      if (hit) {
        ancestor = hit;
        break;
      }
      cur = path.dirname(cur);
    }

    if (ancestor && ancestor.hasMaster) {
      if (mediaEntry && mediaEntry.hasMaster && mediaEntry.majorMinor !== ancestor.majorMinor) {
        return {
          mountPropagation: "parent-rslave",
          zeroDowntimeUnmountReady: true,
          mountHasMaster: true,
          submountDetached: false,
          deviceMajorMinor: mediaEntry.majorMinor,
          fsType: mediaEntry.fsType,
          mountSource: mediaEntry.mountSource,
        };
      }
      if (!mediaEntry) {
        return {
          mountPropagation: "parent-detached",
          zeroDowntimeUnmountReady: true,
          mountHasMaster: false,
          submountDetached: true,
          deviceMajorMinor: null,
          fsType: null,
          mountSource: null,
        };
      }
      return {
        mountPropagation: "local",
        zeroDowntimeUnmountReady: false,
        mountHasMaster: mediaEntry.hasMaster,
        submountDetached: false,
        deviceMajorMinor: mediaEntry.majorMinor,
        fsType: mediaEntry.fsType,
        mountSource: mediaEntry.mountSource,
      };
    }

    if (mediaEntry) {
      return {
        mountPropagation: mediaEntry.hasMaster ? "direct-rslave" : "local",
        zeroDowntimeUnmountReady: false,
        mountHasMaster: mediaEntry.hasMaster,
        submountDetached: false,
        deviceMajorMinor: mediaEntry.majorMinor,
        fsType: mediaEntry.fsType,
        mountSource: mediaEntry.mountSource,
      };
    }
  } catch {
    /* non-Linux or unreadable mountinfo */
  }
  return {
    mountPropagation: "local",
    zeroDowntimeUnmountReady: false,
    mountHasMaster: false,
    submountDetached: false,
    deviceMajorMinor: null,
    fsType: null,
    mountSource: null,
  };
}

export interface StorageMountStatus {
  mediaRoot: string;
  mounted: boolean;
  /** True when `/media` is empty or unreadable even though DB has indexed files. */
  mediaMountWarning: boolean;
  warningReason: string | null;
  entryCount: number;
  indexedFileCount: number;
  maintenanceMode: boolean;
  maintenanceReason: string | null;
  maintenanceScope: "storage" | "service" | null;
  maintenanceSource: "idle-park" | "manual" | "sentinel" | null;
  isIdleParked: boolean;
  maintenancePausedRuns: number;
  deviceId: string | null;
  deviceMajorMinor: string | null;
  fsType: string | null;
  mountSource: string | null;
  mountPropagation: MountPropagationMode;
  mountHasMaster: boolean;
  zeroDowntimeUnmountReady: boolean;
  deviceChanged: boolean;
  volumeIdVerified: boolean;
  hostUnmountConfigured: boolean;
  hostMountConfigured: boolean;
  activeWriters: {
    uploads: number;
    copyJobs: number;
    driveTransfers: number;
    backupRuns: number;
    backupMaintenance: number;
    backupPausedNotAcked: number;
    scannerJobs: number;
    total: number;
  };
  activeJobs: ActiveJobSummary[];
  safeToUnmount: boolean;
  safeToRestart: boolean;
}

export function hasMaintenanceBearer(req: NextRequest): boolean {
  const configured = process.env.LOOM_MAINTENANCE_TOKEN?.trim();
  if (!configured || configured.length < 24) return false;
  const auth = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!m) return false;
  const a = Buffer.from(m[1], "utf8");
  const b = Buffer.from(configured, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function isStorageMaintenanceMode(): Promise<boolean> {
  const row = await prisma.systemStatus.findUnique({ where: { key: MAINT_KEY } });
  return row?.value === "true";
}

export async function setStorageMaintenanceMode(enabled: boolean): Promise<void> {
  await prisma.systemStatus.upsert({
    where: { key: MAINT_KEY },
    update: { value: enabled ? "true" : "false" },
    create: { key: MAINT_KEY, value: enabled ? "true" : "false" },
  });
}

export async function assertMediaWriteAllowed(): Promise<void> {
  const { ensureMediaAwake } = await import("./ssd-autopark");
  await ensureMediaAwake({ reason: "media-write" });
  if (await isStorageMaintenanceMode()) {
    throw new HttpError(503, "Storage maintenance mode is active (Safe to Unmount). Try again after maintenance ends.");
  }
  const st = await getStorageMountStatus({ includeWriters: false });
  if (st.mediaMountWarning) {
    throw new HttpError(503, st.warningReason ?? "Media drive appears unmounted or unavailable.");
  }
}

export async function getStorageMountStatus(
  opts: { includeWriters?: boolean; suppressRenumberNotify?: boolean } = {}
): Promise<StorageMountStatus> {
  const includeWriters = opts.includeWriters !== false;
  let mounted = true;
  let entryCount = 0;
  let deviceId: string | null = null;
  let warningReason: string | null = null;

  try {
    const stat = await fs.stat(MEDIA_ROOT);
    deviceId = String(stat.dev);
    const entries = await fs.readdir(MEDIA_ROOT);
    // Ignore Loom's internal dot-dirs so a stray .tmp-upload on an unmounted root dir doesn't hide detachment.
    entryCount = entries.filter((n) => n !== "." && n !== ".." && n !== ".tmp-upload" && n !== ".LoomTrash").length;
  } catch (err) {
    mounted = false;
    warningReason = `Media directory unreadable (${(err as NodeJS.ErrnoException).code ?? "error"}). Drive may be detached.`;
  }

  const [indexedFileCount, statusRows, mountInfo] = await Promise.all([
    prisma.fileNode.count({ where: { inTrash: false, type: "FILE" } }),
    prisma.systemStatus.findMany({
      where: {
        key: {
          in: [
            MAINT_KEY,
            MAINT_REASON_KEY,
            MAINT_SCOPE_KEY,
            MAINT_SOURCE_KEY,
            MAINT_PAUSED_RUNS_KEY,
            SCANNER_OPS_KEY,
            LAST_DEV_KEY,
            DEV_CHANGED_KEY,
            VOLUME_ID_KEY,
          ],
        },
      },
    }),
    inspectMediaMount(MEDIA_ROOT),
  ]);
  const statusMap = new Map(statusRows.map((r) => [r.key, r.value]));
  const maintRow = statusMap.get(MAINT_KEY);
  const lastDevRow = statusMap.get(LAST_DEV_KEY);
  const changedFlagRow = statusMap.get(DEV_CHANGED_KEY);
  const dbVolumeId = statusMap.get(VOLUME_ID_KEY)?.trim() || null;
  const maintenanceReason = statusMap.get(MAINT_REASON_KEY) || null;
  const rawScope = statusMap.get(MAINT_SCOPE_KEY);
  const maintenanceScope: "storage" | "service" | null =
    rawScope === "service" || rawScope === "storage" ? rawScope : null;
  const rawSource = statusMap.get(MAINT_SOURCE_KEY);
  const maintenanceSource: "idle-park" | "manual" | "sentinel" | null =
    rawSource === "idle-park" || rawSource === "manual" || rawSource === "sentinel" ? rawSource : null;
  let maintenancePausedRuns = 0;
  try {
    const parsed = JSON.parse(statusMap.get(MAINT_PAUSED_RUNS_KEY) ?? "[]");
    if (Array.isArray(parsed)) maintenancePausedRuns = parsed.length;
  } catch {
    maintenancePausedRuns = 0;
  }

  let mediaMountWarning = !mounted;
  if (mountInfo.submountDetached) {
    mediaMountWarning = true;
    mounted = false;
    warningReason = "External media drive is detached (parent mount is active, but the SSD submount is not mounted). Remount the drive on the host to restore access.";
  } else if (mounted && entryCount === 0 && indexedFileCount > 0) {
    mediaMountWarning = true;
    mounted = false;
    warningReason = `Media drive appears unmounted or empty (0 entries on disk, but ${indexedFileCount.toLocaleString()} files are indexed). Remount the drive on the host to restore access.`;
  }

  let deviceChanged = changedFlagRow === "true";
  let volumeIdVerified = false;
  const maintenanceActive = maintRow === "true";

  // Seed hidden volume marker inside .tmp-upload/.volume-id once on a healthy mounted SSD.
  if (deviceId && !mediaMountWarning && !maintenanceActive && !dbVolumeId) {
    const existingDiskId = await readVolumeIdMarker();
    if (existingDiskId) {
      await upsertStatus(VOLUME_ID_KEY, existingDiskId).catch(() => {});
      volumeIdVerified = true;
    } else if (!deviceChanged) {
      volumeIdVerified = Boolean(await seedVolumeIdMarker());
    }
  } else if (deviceId && !mediaMountWarning && dbVolumeId && (!lastDevRow || lastDevRow === deviceId)) {
    volumeIdVerified = await verifyVolumeIdMarker(dbVolumeId);
  }

  if (deviceId && !mediaMountWarning && lastDevRow && lastDevRow !== deviceId) {
    const matched = dbVolumeId ? await verifyVolumeIdMarker(dbVolumeId) : false;
    if (matched) {
      // Exact same physical SSD (e.g. Linux renumbered /dev/sdb1 -> /dev/sda1 on reboot).
      // Claim the transition atomically so concurrent polls send exactly one notification.
      const claimed = await prisma.systemStatus
        .updateMany({ where: { key: LAST_DEV_KEY, value: lastDevRow }, data: { value: deviceId } })
        .catch(() => ({ count: 0 }));
      deviceChanged = false;
      volumeIdVerified = true;
      await upsertStatus(DEV_CHANGED_KEY, "false").catch(() => {});
      if (claimed.count === 1) {
        const srcText = mountInfo.mountSource ? ` (${mountInfo.mountSource})` : "";
        const title = "SSD device ID changed (verified)";
        const message = `Your SSD was assigned a new Linux device ID (${lastDevRow} → ${deviceId}${srcText}) after a reboot or remount. Loom verified it is the exact same drive using its hidden volume marker — no action needed.`;
        await prisma.auditLog
          .create({
            data: {
              action: "STORAGE_DEVICE_ID_AUTO_VERIFIED",
              details: {
                previousDeviceId: lastDevRow,
                deviceId,
                deviceMajorMinor: mountInfo.deviceMajorMinor,
                mountSource: mountInfo.mountSource,
              },
            },
          })
          .catch(() => {});
        const owners = opts.suppressRenumberNotify
          ? []
          : await prisma.user.findMany({ where: { role: "OWNER" }, select: { id: true } }).catch(() => []);
        if (owners.length > 0) {
          await prisma.notification
            .createMany({
              data: owners.map((o) => ({
                userId: o.id,
                type: "STORAGE_DEVICE_RENUMBERED",
                title,
                message,
              })),
            })
            .catch(() => {});
        }
      }
    } else {
      deviceChanged = true;
      volumeIdVerified = false;
      await upsertStatus(DEV_CHANGED_KEY, "true").catch(() => {});
      await upsertStatus(LAST_DEV_KEY, deviceId).catch(() => {});
    }
  } else if (deviceId && !mediaMountWarning && !lastDevRow) {
    await upsertStatus(LAST_DEV_KEY, deviceId).catch(() => {});
  }

  let activeWriters = {
    uploads: 0,
    copyJobs: 0,
    driveTransfers: 0,
    backupRuns: 0,
    backupMaintenance: 0,
    backupPausedNotAcked: 0,
    scannerJobs: 0,
    total: 0,
  };
  const activeJobs: ActiveJobSummary[] = [];

  if (includeWriters) {
    const recentCutoff = new Date(Date.now() - 10 * 60_000);
    const [uploads, copyJobs, driveTransfersDb, runningBackupRows, runningScanRows] = await Promise.all([
      prisma.uploadSession.count({ where: { ...UNFINISHED, updatedAt: { gte: recentCutoff } } }),
      prisma.backgroundJob.count({ where: { status: "RUNNING", NOT: { type: { startsWith: "GDRIVE_" } } } }),
      prisma.backgroundJob.findMany({
        where: { status: "RUNNING", type: { in: ["GDRIVE_DRIVE_TO_LOCAL", "GDRIVE_LOCAL_TO_DRIVE"] } },
        select: { id: true, type: true },
      }),
      prisma.backupRun.findMany({
        where: { status: "RUNNING" },
        select: { id: true, kind: true },
      }),
      prisma.scanJob.findMany({
        where: { status: "RUNNING" },
        select: { id: true, type: true },
      }),
    ]);

    // Check in-memory Drive transfers so transfers parked cleanly by maintenance don't block unmount/restart.
    const { getRunningDriveTransferStats } = await import("./gdrive/transfers");
    const memTransfers = getRunningDriveTransferStats();
    const driveTransfers =
      memTransfers.active + memTransfers.paused > 0 ? memTransfers.active : driveTransfersDb.length;

    let backupRuns = 0;
    let backupMaintenance = 0;
    const runningBackupIds = new Set<string>();
    for (const br of runningBackupRows) {
      runningBackupIds.add(br.id);
      if (br.kind === "BACKUP" || br.kind === "RESTORE" || br.kind === "RESTORE_TO_DRIVE") backupRuns++;
      else backupMaintenance++;
      activeJobs.push({ kind: `BACKUP_${br.kind}`, id: br.id, label: `LoomVault ${br.kind} run` });
    }

    // Race-free pause ack: if DB already shows PAUSED but loom-scanner has NOT yet parked
    // inside waitIfPausedOrCancelled (e.g. still flushing a checkpoint/upload chunk), block!
    let backupPausedNotAcked = 0;
    let ops: ScannerActiveOps | null = null;
    try {
      const rawOps = statusMap.get(SCANNER_OPS_KEY);
      if (rawOps) ops = JSON.parse(rawOps) as ScannerActiveOps;
    } catch {
      ops = null;
    }
    const opsFresh =
      ops?.updatedAt && Number.isFinite(Date.parse(ops.updatedAt))
        ? Date.now() - Date.parse(ops.updatedAt) < 45_000
        : false;
    if (opsFresh && ops?.backupRunId && !ops.backupPausedAck && !runningBackupIds.has(ops.backupRunId)) {
      backupPausedNotAcked = 1;
      activeJobs.push({
        kind: `BACKUP_${ops.backupKind ?? "ACTIVE"}_FLUSHING`,
        id: ops.backupRunId,
        label: `Flushing ${ops.backupKind ?? "backup"} checkpoint before pausing`,
      });
    }

    let scannerJobs = runningScanRows.length;
    for (const sj of runningScanRows) {
      activeJobs.push({ kind: `SCAN_${sj.type}`, id: sj.id, label: sj.type === "FULL_RESCAN" ? "Full SSD rescan" : "Media processing job" });
    }
    if (opsFresh && ops?.rescanJobId && !runningScanRows.some((s) => s.id === ops!.rescanJobId)) {
      scannerJobs++;
      activeJobs.push({ kind: "SCAN_FULL_RESCAN_FLUSHING", id: ops.rescanJobId, label: "Stopping full SSD rescan" });
    }

    if (uploads > 0) activeJobs.push({ kind: "UPLOAD", id: "uploads", label: `${uploads} active upload session(s)` });
    if (copyJobs > 0) activeJobs.push({ kind: "COPY_JOB", id: "copy", label: `${copyJobs} active file copy/move job(s)` });
    if (driveTransfers > 0) {
      activeJobs.push({ kind: "DRIVE_TRANSFER", id: "gdrive", label: `${driveTransfers} active Google Drive transfer(s)` });
    }

    activeWriters = {
      uploads,
      copyJobs,
      driveTransfers,
      backupRuns,
      backupMaintenance,
      backupPausedNotAcked,
      scannerJobs,
      total: uploads + copyJobs + driveTransfers + backupRuns + backupMaintenance + backupPausedNotAcked + scannerJobs,
    };
  }

  const maintenanceMode = maintRow === "true";
  const allQuiesced = maintenanceMode && activeWriters.total === 0;
  return {
    mediaRoot: MEDIA_ROOT,
    mounted,
    mediaMountWarning,
    warningReason,
    entryCount,
    indexedFileCount,
    maintenanceMode,
    maintenanceReason: maintenanceMode ? maintenanceReason : null,
    maintenanceScope: maintenanceMode ? maintenanceScope : null,
    maintenanceSource: maintenanceMode ? maintenanceSource : null,
    isIdleParked: maintenanceMode && maintenanceSource === "idle-park",
    maintenancePausedRuns,
    deviceId,
    deviceMajorMinor: mountInfo.deviceMajorMinor,
    fsType: mountInfo.fsType,
    mountSource: mountInfo.mountSource,
    mountPropagation: mountInfo.mountPropagation,
    mountHasMaster: mountInfo.mountHasMaster,
    zeroDowntimeUnmountReady: mountInfo.zeroDowntimeUnmountReady,
    deviceChanged,
    volumeIdVerified,
    hostUnmountConfigured: getHostHookConfig().unmountConfigured,
    hostMountConfigured: getHostHookConfig().mountConfigured,
    activeWriters,
    activeJobs,
    safeToUnmount: allQuiesced,
    safeToRestart: allQuiesced,
  };
}

// ─── Shared maintenance quiesce/resume + Sentinel outbound unmount/mount hooks ──

const gMaint = globalThis as unknown as { __loomMaintPausedTransfers?: string[] };

async function upsertStatus(key: string, value: string): Promise<void> {
  await prisma.systemStatus.upsert({
    where: { key },
    update: { value },
    create: { key, value },
  });
}

function volumeIdFilePath(): string {
  return path.join(MEDIA_ROOT, ".tmp-upload", VOLUME_ID_FILENAME);
}

export async function readVolumeIdMarker(): Promise<string | null> {
  const filePath = volumeIdFilePath();
  try {
    const st = await fs.lstat(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size < 32 || st.size > 160) return null;
    const raw = (await fs.readFile(filePath, "utf8")).trim().toLowerCase();
    return VOLUME_ID_REGEX.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

export async function verifyVolumeIdMarker(expected: string): Promise<boolean> {
  const normExpected = expected.trim().toLowerCase();
  if (!VOLUME_ID_REGEX.test(normExpected)) return false;
  const actual = await readVolumeIdMarker();
  if (!actual) return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(normExpected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function seedVolumeIdMarker(): Promise<string | null> {
  const tmpDir = path.join(MEDIA_ROOT, ".tmp-upload");
  const filePath = volumeIdFilePath();
  const id = crypto.randomBytes(32).toString("hex");
  try {
    await fs.mkdir(tmpDir, { recursive: true });
    const existing = await fs.lstat(filePath).catch(() => null);
    if (existing?.isSymbolicLink()) return null;
    const stagePath = path.join(tmpDir, `.volume-id.tmp-${process.pid}-${Date.now()}`);
    await fs.writeFile(stagePath, `${id}\n`, { mode: 0o600 });
    await fs.rename(stagePath, filePath);
    await upsertStatus(VOLUME_ID_KEY, id);
    return id;
  } catch {
    return null;
  }
}

export function isAllowedHostHookUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "host.docker.internal" || host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = octets;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function getHostHookConfig(): {
  unmountUrl: string | null;
  mountUrl: string | null;
  token: string | null;
  unmountConfigured: boolean;
  mountConfigured: boolean;
} {
  const rawUnmount = process.env.LOOM_HOST_UNMOUNT_URL?.trim() || "";
  const rawMount = process.env.LOOM_HOST_MOUNT_URL?.trim() || "";
  const rawToken = process.env.LOOM_HOST_UNMOUNT_TOKEN?.trim() || "";
  const unmountUrl = rawUnmount && isAllowedHostHookUrl(rawUnmount) ? rawUnmount : null;
  const mountUrl = rawMount && isAllowedHostHookUrl(rawMount) ? rawMount : null;
  const token = rawToken.length >= 24 ? rawToken : null;
  return {
    unmountUrl,
    mountUrl,
    token,
    unmountConfigured: Boolean(unmountUrl),
    mountConfigured: Boolean(mountUrl),
  };
}

export async function enterStorageMaintenance(opts: {
  scope: "storage" | "service";
  reason: string | null;
  source?: "idle-park" | "manual" | "sentinel";
}): Promise<{ pausedRunsCount: number }> {
  await setStorageMaintenanceMode(true);
  await upsertStatus(MAINT_SCOPE_KEY, opts.scope);
  await upsertStatus(MAINT_REASON_KEY, opts.reason ?? "");
  await upsertStatus(MAINT_SOURCE_KEY, opts.source ?? "manual");
  const { invalidateAutoParkCache } = await import("./ssd-autopark");
  invalidateAutoParkCache();

  let pausedRunsCount = 0;
  const running = await prisma.backupRun.findMany({
    where: { status: "RUNNING" },
    select: { id: true },
  });
  if (running.length > 0) {
    const prevRow = await prisma.systemStatus.findUnique({ where: { key: MAINT_PAUSED_RUNS_KEY } });
    let prevIds: string[] = [];
    try {
      const parsed = JSON.parse(prevRow?.value ?? "[]");
      if (Array.isArray(parsed)) prevIds = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      prevIds = [];
    }
    const ids = running.map((r) => r.id);
    await prisma.backupRun.updateMany({
      where: { id: { in: ids }, status: "RUNNING" },
      data: { status: "PAUSED" },
    });
    pausedRunsCount = ids.length;
    const merged = [...new Set([...prevIds, ...ids])].slice(-100);
    await upsertStatus(MAINT_PAUSED_RUNS_KEY, JSON.stringify(merged));
  }

  const { pauseAllActiveDriveTransfers } = await import("./gdrive/transfers");
  const pausedTransfers = pauseAllActiveDriveTransfers();
  if (pausedTransfers.length > 0) {
    gMaint.__loomMaintPausedTransfers = [...new Set([...(gMaint.__loomMaintPausedTransfers ?? []), ...pausedTransfers])];
  }

  await prisma.$executeRaw`SELECT pg_notify('loom_jobs', 'maintenance')`.catch(() => {});
  return { pausedRunsCount };
}

export async function exitStorageMaintenance(opts: { resumePaused?: boolean } = {}): Promise<{ resumedRunsCount: number }> {
  await setStorageMaintenanceMode(false);
  await upsertStatus(MAINT_REASON_KEY, "");
  await upsertStatus(MAINT_SCOPE_KEY, "");
  await upsertStatus(MAINT_SOURCE_KEY, "");
  const { invalidateAutoParkCache } = await import("./ssd-autopark");
  invalidateAutoParkCache();

  const shouldResume = opts.resumePaused !== false;
  let resumedRunsCount = 0;
  const prevRow = await prisma.systemStatus.findUnique({ where: { key: MAINT_PAUSED_RUNS_KEY } });
  let pausedIds: string[] = [];
  try {
    const parsed = JSON.parse(prevRow?.value ?? "[]");
    if (Array.isArray(parsed)) pausedIds = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    pausedIds = [];
  }
  if (shouldResume && pausedIds.length > 0) {
    const res = await prisma.backupRun.updateMany({
      where: { id: { in: pausedIds }, status: "PAUSED" },
      data: { status: "PENDING" },
    });
    resumedRunsCount = res.count;
  }
  await upsertStatus(MAINT_PAUSED_RUNS_KEY, "[]");

  const tIds = gMaint.__loomMaintPausedTransfers ?? [];
  gMaint.__loomMaintPausedTransfers = [];
  if (shouldResume && tIds.length > 0) {
    const { resumeDriveTransfers } = await import("./gdrive/transfers");
    resumeDriveTransfers(tIds);
  }

  await prisma.$executeRaw`SELECT pg_notify('loom_jobs', 'maintenance')`.catch(() => {});
  return { resumedRunsCount };
}

export async function callHostStorageHook(
  action: "unmount" | "mount",
  payload: Record<string, unknown>
): Promise<{ ok: boolean; statusCode?: number; body?: Record<string, unknown>; error?: string }> {
  const cfg = getHostHookConfig();
  const url = action === "unmount" ? cfg.unmountUrl : cfg.mountUrl;
  if (!url) return { ok: false, error: `Host ${action} hook is not configured` };
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, statusCode: res.status, error: "Host hook unexpectedly returned a redirect (blocked for security)." };
    }
    if (!res.ok) {
      const msg = typeof body.error === "string" ? body.error : `Host ${action} hook failed (HTTP ${res.status})`;
      return { ok: false, statusCode: res.status, body, error: msg };
    }
    return { ok: true, statusCode: res.status, body };
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string; errors?: Array<{ code?: string }> } };
    let detail = e?.name === "TimeoutError" ? "timed out after 30s" : (e?.message ?? "network error");
    const code = e?.cause?.code ?? e?.cause?.errors?.find((x) => x?.code)?.code;
    if (code) detail = `${detail} (${code})`;
    else if (e?.cause?.message && e.cause.message !== detail) detail = `${detail} (${e.cause.message})`;
    if (code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") {
      detail = `${detail} — check host firewall allows Docker bridge access to the hook port`;
    } else if (code === "ECONNREFUSED") {
      detail = `${detail} — ensure the host hook is listening on 0.0.0.0 or the Docker bridge IP, not only 127.0.0.1`;
    }
    return {
      ok: false,
      error: `Could not reach host ${action} hook: ${detail}`,
    };
  }
}
