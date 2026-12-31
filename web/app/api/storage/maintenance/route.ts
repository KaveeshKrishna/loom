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
import { getStorageMountStatus, hasMaintenanceBearer, setStorageMaintenanceMode } from "@/lib/storage-health";
import { pauseAllActiveDriveTransfers, resumeDriveTransfers } from "@/lib/gdrive/transfers";
import { publish } from "@/lib/events";

export const dynamic = "force-dynamic";

const MAINT_REASON_KEY = "maintenance_reason";
const MAINT_SCOPE_KEY = "maintenance_scope";
const MAINT_PAUSED_RUNS_KEY = "maintenance_paused_runs";

const g = globalThis as unknown as { __loomMaintPausedTransfers?: string[] };

async function upsertStatus(key: string, value: string) {
  await prisma.systemStatus.upsert({
    where: { key },
    update: { value },
    create: { key, value },
  });
}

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
    await upsertStatus("media_device_changed_ack", "false").catch(() => {});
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
    await setStorageMaintenanceMode(true);
    await upsertStatus(MAINT_SCOPE_KEY, scope);
    await upsertStatus(MAINT_REASON_KEY, reason ?? "");

    // Capture only currently RUNNING runs so manually Owner-paused runs stay paused on resume.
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

    const pausedTransfers = pauseAllActiveDriveTransfers();
    if (pausedTransfers.length > 0) {
      g.__loomMaintPausedTransfers = [...new Set([...(g.__loomMaintPausedTransfers ?? []), ...pausedTransfers])];
    }
  } else {
    await setStorageMaintenanceMode(false);
    await upsertStatus(MAINT_REASON_KEY, "");
    await upsertStatus(MAINT_SCOPE_KEY, "");

    const shouldResume = body.resumePaused !== false;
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

    const tIds = g.__loomMaintPausedTransfers ?? [];
    g.__loomMaintPausedTransfers = [];
    if (shouldResume && tIds.length > 0) {
      resumeDriveTransfers(tIds);
    }
  }

  // Wake scanner immediately so it notices maintenance ON/OFF without waiting for poll interval.
  await prisma.$executeRaw`SELECT pg_notify('loom_jobs', 'maintenance')`.catch(() => {});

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
