/**
 * POST /api/storage/maintenance — toggle Storage Maintenance ("Safe to Unmount") mode.
 *
 * When enabled:
 *  - Sets `storage_maintenance=true` (blocks new SSD writes with 503).
 *  - Pauses any RUNNING BackupRun jobs (`BACKUP`/`RESTORE`) cooperatively.
 *  - Signals scanner to pause claiming new jobs via `SystemStatus`.
 *  - Returns live `activeWriters` + `safeToUnmount`.
 *
 * Auth: Owner browser session OR scoped `LOOM_MAINTENANCE_TOKEN` (for external host managers).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest } from "@/lib/http";
import { getStorageMountStatus, hasMaintenanceBearer, setStorageMaintenanceMode } from "@/lib/storage-health";
import { publish } from "@/lib/events";

export const dynamic = "force-dynamic";

export const POST = route(async (req) => {
  const viaToken = hasMaintenanceBearer(req);
  let actorId: string | null = null;
  if (!viaToken) {
    const owner = await requireOwner();
    actorId = owner.id;
  }

  const body = await readJson<{ enabled?: unknown; acknowledgeDeviceChange?: unknown }>(req);
  if (body.acknowledgeDeviceChange === true) {
    if (viaToken) throw badRequest("Only the Owner can acknowledge a device change");
    await prisma.systemStatus
      .upsert({
        where: { key: "media_device_changed_ack" },
        update: { value: "false" },
        create: { key: "media_device_changed_ack", value: "false" },
      })
      .catch(() => {});
    if (typeof body.enabled !== "boolean") {
      return NextResponse.json(await getStorageMountStatus({ includeWriters: true }));
    }
  }
  if (typeof body.enabled !== "boolean") throw badRequest("enabled must be boolean");

  await setStorageMaintenanceMode(body.enabled);
  if (body.enabled) {
    await prisma.backupRun.updateMany({
      where: { status: "RUNNING", kind: { in: ["BACKUP", "RESTORE"] } },
      data: { status: "PAUSED" },
    });
  }
  // Wake scanner immediately so it notices maintenance ON/OFF without waiting for poll interval.
  await prisma.$executeRaw`SELECT pg_notify('loom_jobs', 'maintenance')`.catch(() => {});

  await prisma.auditLog.create({
    data: {
      userId: actorId,
      action: body.enabled ? "STORAGE_MAINTENANCE_ON" : "STORAGE_MAINTENANCE_OFF",
      details: { source: viaToken ? "maintenance-token" : "owner" },
    },
  });

  const status = await getStorageMountStatus({ includeWriters: true });
  void publish({ type: "changed", dirs: ["__storage__"] });
  return NextResponse.json(status);
});
