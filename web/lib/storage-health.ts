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
import crypto from "crypto";
import type { NextRequest } from "next/server";
import { prisma } from "./prisma";
import { MEDIA_ROOT } from "./path-security";
import { HttpError } from "./http-errors";
import { UNFINISHED } from "./uploads";

const MAINT_KEY = "storage_maintenance";
const LAST_DEV_KEY = "media_last_st_dev";
const DEV_CHANGED_KEY = "media_device_changed_ack";

export interface StorageMountStatus {
  mediaRoot: string;
  mounted: boolean;
  /** True when `/media` is empty or unreadable even though DB has indexed files. */
  mediaMountWarning: boolean;
  warningReason: string | null;
  entryCount: number;
  indexedFileCount: number;
  maintenanceMode: boolean;
  deviceId: string | null;
  deviceChanged: boolean;
  activeWriters: {
    uploads: number;
    copyJobs: number;
    driveTransfers: number;
    backupRuns: number;
    scannerJobs: number;
    total: number;
  };
  safeToUnmount: boolean;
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
  if (await isStorageMaintenanceMode()) {
    throw new HttpError(503, "Storage maintenance mode is active (Safe to Unmount). Try again after maintenance ends.");
  }
  const st = await getStorageMountStatus({ includeWriters: false });
  if (st.mediaMountWarning) {
    throw new HttpError(503, st.warningReason ?? "Media drive appears unmounted or unavailable.");
  }
}

export async function getStorageMountStatus(opts: { includeWriters?: boolean } = {}): Promise<StorageMountStatus> {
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

  const [indexedFileCount, maintRow, lastDevRow, changedFlagRow] = await Promise.all([
    prisma.fileNode.count({ where: { inTrash: false, type: "FILE" } }),
    prisma.systemStatus.findUnique({ where: { key: MAINT_KEY } }),
    prisma.systemStatus.findUnique({ where: { key: LAST_DEV_KEY } }),
    prisma.systemStatus.findUnique({ where: { key: DEV_CHANGED_KEY } }),
  ]);

  let mediaMountWarning = !mounted;
  if (mounted && entryCount === 0 && indexedFileCount > 0) {
    mediaMountWarning = true;
    mounted = false;
    warningReason = `Media drive appears unmounted or empty (0 entries on disk, but ${indexedFileCount.toLocaleString()} files are indexed). Remount the drive on the host to restore access.`;
  }

  let deviceChanged = changedFlagRow?.value === "true";
  if (deviceId && !mediaMountWarning && lastDevRow?.value && lastDevRow.value !== deviceId) {
    deviceChanged = true;
    await prisma.systemStatus
      .upsert({
        where: { key: DEV_CHANGED_KEY },
        update: { value: "true" },
        create: { key: DEV_CHANGED_KEY, value: "true" },
      })
      .catch(() => {});
  }
  if (deviceId && !mediaMountWarning && (!lastDevRow || lastDevRow.value !== deviceId)) {
    await prisma.systemStatus
      .upsert({
        where: { key: LAST_DEV_KEY },
        update: { value: deviceId },
        create: { key: LAST_DEV_KEY, value: deviceId },
      })
      .catch(() => {});
  }

  let activeWriters = { uploads: 0, copyJobs: 0, driveTransfers: 0, backupRuns: 0, scannerJobs: 0, total: 0 };
  if (includeWriters) {
    const recentCutoff = new Date(Date.now() - 10 * 60_000);
    const [uploads, copyJobs, driveTransfers, backupRuns, scannerJobs] = await Promise.all([
      prisma.uploadSession.count({ where: { ...UNFINISHED, updatedAt: { gte: recentCutoff } } }),
      prisma.backgroundJob.count({ where: { status: "RUNNING", NOT: { type: { startsWith: "GDRIVE_" } } } }),
      prisma.backgroundJob.count({ where: { status: "RUNNING", type: { in: ["GDRIVE_DRIVE_TO_LOCAL", "GDRIVE_LOCAL_TO_DRIVE"] } } }),
      prisma.backupRun.count({ where: { status: "RUNNING", kind: { in: ["BACKUP", "RESTORE"] } } }),
      prisma.scanJob.count({ where: { status: "RUNNING" } }),
    ]);
    activeWriters = {
      uploads,
      copyJobs,
      driveTransfers,
      backupRuns,
      scannerJobs,
      total: uploads + copyJobs + driveTransfers + backupRuns + scannerJobs,
    };
  }

  const maintenanceMode = maintRow?.value === "true";
  return {
    mediaRoot: MEDIA_ROOT,
    mounted,
    mediaMountWarning,
    warningReason,
    entryCount,
    indexedFileCount,
    maintenanceMode,
    deviceId,
    deviceChanged,
    activeWriters,
    safeToUnmount: maintenanceMode && activeWriters.total === 0,
  };
}
