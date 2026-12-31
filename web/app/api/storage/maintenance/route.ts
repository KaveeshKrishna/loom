/**
 * POST /api/storage/maintenance — toggle Storage/Service Maintenance ("Safe to Unmount" / "Safe to Restart") mode.
 *
 * When enabled:
 *  - Sets `storage_maintenance=true` (blocks new SSD writes with 503).
 *  - Pauses ALL RUNNING BackupRun jobs (`BACKUP`, `RESTORE`, `RESTORE_TO_DRIVE`,
 *    `GC`, `VERIFY`, `SCRUB`, `REPAIR`, `DRAIN`, `CONVERT`) cooperatively and records
 *    only those newly-paused IDs so Owner-paused runs stay paused on resume.
 *  - Pauses active in-memory Drive transfers inside loom-web.
 *  - Signals scanner immediately (`pg_notify`) to stop claiming new jobs and pause active rescans.
 *  - Returns live `activeWriters`, `activeJobs`, `safeToUnmount`, and `safeToRestart`.
 *
 * When disabled:
 *  - Clears `storage_maintenance`, `maintenance_reason`, and `maintenance_scope`.
 *  - Automatically resumes runs & Drive transfers that maintenance itself paused
 *    (unless `resumePaused: false` is explicitly passed).
 *
 * Auth: Owner browser session OR scoped `LOOM_MAINTENANCE_TOKEN` (for external host managers).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest } from "@/lib/http";
import {
  enterStorageMaintenance,
  exitStorageMaintenance,
  getStorageMountStatus,
  hasMaintenanceBearer,
  seedVolumeIdMarker,
} from "@/lib/storage-health";
import { publish } from "@/lib/events";

export const dynamic = "force-dynamic";

export const POST = route(async (req) => {
  const viaToken = hasMaintenanceBearer(req);
  let actorId: string | null = null;
  if (!viaToken) {
    const owner = await requireOwner();
    actorId = owner.id;
  }

  const body = await readJson<{
    enabled?: unknown;
    scope?: unknown;
    reason?: unknown;
    resumePaused?: unknown;
    acknowledgeDeviceChange?: unknown;
  }>(req);

  if (body.acknowledgeDeviceChange === true) {
    if (viaToken) throw badRequest("Only the Owner can acknowledge a device change");
    await prisma.systemStatus
      .upsert({
        where: { key: "media_device_changed_ack" },
        update: { value: "false" },
        create: { key: "media_device_changed_ack", value: "false" },
      })
      .catch(() => {});
    const st = await getStorageMountStatus({ includeWriters: false });
    if (!st.mediaMountWarning && st.mounted) {
      await seedVolumeIdMarker().catch(() => null);
      if (st.deviceId) {
        await prisma.systemStatus
          .upsert({
            where: { key: "media_last_st_dev" },
            update: { value: st.deviceId },
            create: { key: "media_last_st_dev", value: st.deviceId },
          })
          .catch(() => {});
      }
    }
    if (typeof body.enabled !== "boolean") {
      return NextResponse.json(await getStorageMountStatus({ includeWriters: true }));
    }
  }
  if (typeof body.enabled !== "boolean") throw badRequest("enabled must be boolean");

  const scope: "storage" | "service" = body.scope === "service" ? "service" : "storage";
  const reason =
    typeof body.reason === "string" && body.reason.trim().length > 0
      ? body.reason.trim().slice(0, 160)
      : null;

  let pausedRunsCount = 0;
  let resumedRunsCount = 0;

  if (body.enabled) {
    const res = await enterStorageMaintenance({
      scope,
      reason,
      source: viaToken ? "sentinel" : "manual",
    });
    pausedRunsCount = res.pausedRunsCount;
  } else {
    const res = await exitStorageMaintenance({ resumePaused: body.resumePaused !== false });
    resumedRunsCount = res.resumedRunsCount;
  }

  await prisma.auditLog.create({
    data: {
      userId: actorId,
      action: body.enabled ? "STORAGE_MAINTENANCE_ON" : "STORAGE_MAINTENANCE_OFF",
      details: {
        source: viaToken ? "maintenance-token" : "owner",
        scope,
        ...(reason ? { reason } : {}),
        pausedRunsCount,
        resumedRunsCount,
      },
    },
  });

  const status = await getStorageMountStatus({ includeWriters: true });
  void publish({ type: "changed", dirs: ["__storage__"] });
  return NextResponse.json(status);
});
