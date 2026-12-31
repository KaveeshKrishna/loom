/**
 * POST /api/storage/mount — Owner-only 1-click SSD remount via Sentinel host hook.
 *
 * Calls `LOOM_HOST_MOUNT_URL` to remount the SSD on the host, checks that Loom
 * sees the drive healthy, then exits maintenance mode and resumes paused runs.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest } from "@/lib/http";
import {
  callHostStorageHook,
  exitStorageMaintenance,
  getHostHookConfig,
  getStorageMountStatus,
} from "@/lib/storage-health";
import { publish } from "@/lib/events";

export const dynamic = "force-dynamic";

export const POST = route(async (req) => {
  const owner = await requireOwner();
  const body = await readJson<{ resumePaused?: unknown }>(req).catch(() => ({} as { resumePaused?: unknown }));
  const hookCfg = getHostHookConfig();
  if (!hookCfg.mountConfigured) {
    throw badRequest("LOOM_HOST_MOUNT_URL is not configured. Mount the SSD on the host or via Sentinel.");
  }

  const hook = await callHostStorageHook("mount", { action: "mount", source: "loom" });
  if (!hook.ok) {
    await prisma.auditLog.create({
      data: {
        userId: owner.id,
        action: "STORAGE_HOST_MOUNT_FAILED",
        details: { error: hook.error ?? "unknown", statusCode: hook.statusCode ?? null },
      },
    });
    return NextResponse.json(
      { ok: false, mounted: false, error: hook.error ?? "Host mount failed" },
      { status: 502 }
    );
  }

  // Wait briefly for rslave propagation into container namespace.
  let after = await getStorageMountStatus({ includeWriters: true });
  for (let i = 0; i < 6 && after.mediaMountWarning; i++) {
    await new Promise((r) => setTimeout(r, 500));
    after = await getStorageMountStatus({ includeWriters: true });
  }

  let resumedRunsCount = 0;
  if (!after.mediaMountWarning && after.maintenanceMode) {
    const res = await exitStorageMaintenance({ resumePaused: body.resumePaused !== false });
    resumedRunsCount = res.resumedRunsCount;
    after = await getStorageMountStatus({ includeWriters: true });
  }

  await prisma.auditLog.create({
    data: {
      userId: owner.id,
      action: "STORAGE_HOST_MOUNT_SUCCEEDED",
      details: { mounted: after.mounted, mediaMountWarning: after.mediaMountWarning, resumedRunsCount },
    },
  });
  void publish({ type: "changed", dirs: ["__storage__"] });

  return NextResponse.json({
    ok: !after.mediaMountWarning,
    mounted: !after.mediaMountWarning,
    resumedRunsCount,
    message: after.mediaMountWarning
      ? "Host mount ran, but Loom still does not see the SSD. Check host mount status."
      : "SSD remounted and Loom resumed normal operation.",
    status: after,
  });
});
