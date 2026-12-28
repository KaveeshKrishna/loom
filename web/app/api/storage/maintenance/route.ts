/**
 * POST /api/storage/maintenance — toggle Storage Maintenance ("Safe to Unmount") mode.
 *
 * When enabled:
 *  - Sets `storage_maintenance=true` (blocks new SSD writes with 503).
 *  - Pauses any RUNNING BackupRun jobs (`BACKUP`/`RESTORE`) cooperatively.
 *  - Signals scanner to pause claiming new jobs via `SystemStatus`.
 *  - Returns live `activeWriters` + `safeToUnmount`.
 *
 * Auth: Owner browser session OR scoped `LOOM_MAINTENANCE_TOKEN` (for Sentinel).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest } from "@/lib/http";
import { getStorageMountStatus, hasMaintenanceBearer, setStorageMaintenanceMode } from "@/lib/storage-health";
import { publish } from "@/lib/events";

export const dynamic = "force-dynamic";

export const POST = route(async (req) => {
  const viaSentinel = hasMaintenanceBearer(req);
  let actorId: string | null = null;
  if (!viaSentinel) {
    const owner = await requireOwner();
    actorId = owner.id;
  }

  const body = await readJson<{ enabled?: unknown }>(req);
  if (typeof body.enabled !== "boolean") throw badRequest("enabled must be boolean");

  await setStorageMaintenanceMode(body.enabled);
  if (body.enabled) {
    await prisma.backupRun.updateMany({
      where: { status: "RUNNING", kind: { in: ["BACKUP", "RESTORE"] } },
      data: { status: "PAUSED" },
    });
  } else {
    // Let paused maintenance backups stay user-visible so user or Sentinel can resume explicitly,
    // or wake scanner back up.
    await prisma.$executeRaw`NOTIFY loom_jobs`.catch(() => {});
  }

  await prisma.auditLog.create({
    data: {
      userId: actorId,
      action: body.enabled ? "STORAGE_MAINTENANCE_ON" : "STORAGE_MAINTENANCE_OFF",
      details: { source: viaSentinel ? "sentinel" : "owner" },
    },
  });

  const status = await getStorageMountStatus({ includeWriters: true });
  void publish({ type: "changed", dirs: ["__storage__"] });
  return NextResponse.json(status);
});
