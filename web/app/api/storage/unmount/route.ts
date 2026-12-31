/**
 * POST /api/storage/unmount — Owner-only 1-click SSD unmount workflow.
 *
 * 1. Enters storage maintenance mode and pauses all running LoomVault runs,
 *    Drive transfers, and scanner rescans.
 * 2. Waits up to 20s for active writers (including scanner checkpoint ack) to reach 0.
 *    If still busy, returns 409 Conflict (keeping maintenance ON safely).
 * 3. If `LOOM_HOST_UNMOUNT_URL` is configured (Sentinel webhook on host/private network),
 *    calls it to perform the physical `sync && umount` without granting Loom root/CAP_SYS_ADMIN.
 *    Otherwise returns `{ prepared: true, unmounted: false, hostHookConfigured: false }`.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner } from "@/lib/http";
import {
  callHostStorageHook,
  enterStorageMaintenance,
  getHostHookConfig,
  getStorageMountStatus,
} from "@/lib/storage-health";
import { publish } from "@/lib/events";

export const dynamic = "force-dynamic";

const DRAIN_TIMEOUT_MS = 20_000;
const DRAIN_POLL_MS = 1_000;

export const POST = route(async () => {
  const owner = await requireOwner();
  const before = await getStorageMountStatus({ includeWriters: true });
  const { pausedRunsCount } = await enterStorageMaintenance({
    scope: "storage",
    reason: "Owner UI unmount",
    source: "manual",
  });

  await prisma.auditLog.create({
    data: {
      userId: owner.id,
      action: "STORAGE_MAINTENANCE_ON",
      details: {
        source: "owner-unmount",
        scope: "storage",
        pausedRunsCount,
        convertedFromIdlePark: before.isIdleParked,
      },
    },
  });

  // If the SSD was already detached by idle auto-park, flipping source to "manual"
  // is all that's needed to disable auto-wake for physical unplugging.
  if (before.isIdleParked && before.mediaMountWarning) {
    const after = await getStorageMountStatus({ includeWriters: true });
    void publish({ type: "changed", dirs: ["__storage__"] });
    return NextResponse.json({
      ok: true,
      prepared: true,
      unmounted: true,
      hostHookConfigured: getHostHookConfig().unmountConfigured,
      message: "Switched from power-save sleep to manual unmount — auto-wake is now disabled. You can unplug the SSD safely.",
      status: after,
    });
  }

  let status = await getStorageMountStatus({ includeWriters: true });
  const deadline = Date.now() + DRAIN_TIMEOUT_MS;
  while (!status.safeToUnmount && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, DRAIN_POLL_MS));
    status = await getStorageMountStatus({ includeWriters: true });
  }

  void publish({ type: "changed", dirs: ["__storage__"] });

  if (!status.safeToUnmount) {
    return NextResponse.json(
      {
        ok: false,
        prepared: false,
        unmounted: false,
        error: `Maintenance is active, but ${status.activeWriters.total} active job(s) have not stopped yet. Wait for them to finish or pause, then click Unmount SSD again.`,
        activeJobs: status.activeJobs,
        status,
      },
      { status: 409 }
    );
  }

  const hookCfg = getHostHookConfig();
  if (!hookCfg.unmountConfigured) {
    return NextResponse.json({
      ok: true,
      prepared: true,
      unmounted: false,
      hostHookConfigured: false,
      message:
        "Loom is paused with 0 active writers and ready to unmount. Configure LOOM_HOST_UNMOUNT_URL (Sentinel webhook) to trigger the physical host unmount directly from this button.",
      status,
    });
  }

  const hook = await callHostStorageHook("unmount", {
    action: "unmount",
    source: "loom",
    mediaPath: status.mediaRoot,
    deviceMajorMinor: status.deviceMajorMinor,
    fsType: status.fsType,
    mountSource: status.mountSource,
    mountPropagation: status.mountPropagation,
    zeroDowntimeUnmountReady: status.zeroDowntimeUnmountReady,
  });

  const after = await getStorageMountStatus({ includeWriters: true });
  if (!hook.ok) {
    await prisma.auditLog.create({
      data: {
        userId: owner.id,
        action: "STORAGE_HOST_UNMOUNT_FAILED",
        details: { error: hook.error ?? "unknown", statusCode: hook.statusCode ?? null },
      },
    });
    return NextResponse.json(
      {
        ok: false,
        prepared: true,
        unmounted: false,
        hostHookConfigured: true,
        error: hook.error ?? "Host unmount failed — Loom remains safely paused.",
        status: after,
      },
      { status: 502 }
    );
  }

  await prisma.auditLog.create({
    data: {
      userId: owner.id,
      action: "STORAGE_HOST_UNMOUNT_SUCCEEDED",
      details: {
        deviceMajorMinor: status.deviceMajorMinor,
        mountSource: status.mountSource,
        mountPropagation: status.mountPropagation,
      },
    },
  });
  void publish({ type: "changed", dirs: ["__storage__"] });

  return NextResponse.json({
    ok: true,
    prepared: true,
    unmounted: true,
    hostHookConfigured: true,
    message: after.mediaMountWarning
      ? "SSD safely unmounted — you can unplug it now."
      : "Host unmount completed — verify mount status before unplugging.",
    status: after,
  });
});
