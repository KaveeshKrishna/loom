/**
 * GET   /api/storage/autopark — read Idle SSD Auto-Park settings & live status (Owner only).
 * PATCH /api/storage/autopark — enable/disable Idle SSD Auto-Park and set idleHours (Owner only).
 * POST  /api/storage/autopark — trigger `{ action: "sleep_now" | "wake_now" }` (Owner only).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest } from "@/lib/http";
import {
  AUTOPARK_ENABLED_KEY,
  AUTOPARK_HOURS_KEY,
  ensureMediaAwake,
  getAutoParkConfig,
  getMaintenanceState,
  invalidateAutoParkCache,
  performAutoPark,
  touchMediaActivity,
} from "@/lib/ssd-autopark";
import { getHostHookConfig, getStorageMountStatus } from "@/lib/storage-health";
import { publish } from "@/lib/events";

export const dynamic = "force-dynamic";

export const GET = route(async () => {
  await requireOwner();
  const [cfg, status] = await Promise.all([
    getAutoParkConfig(),
    getStorageMountStatus({ includeWriters: true }),
  ]);
  const hook = getHostHookConfig();
  return NextResponse.json(
    {
      ...cfg,
      ready:
        hook.unmountConfigured &&
        hook.mountConfigured &&
        (status.mountPropagation === "parent-rslave" || status.mountPropagation === "parent-detached"),
      hostUnmountConfigured: hook.unmountConfigured,
      hostMountConfigured: hook.mountConfigured,
      mountPropagation: status.mountPropagation,
      isIdleParked: status.isIdleParked,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
});

export const PATCH = route(async (req) => {
  const owner = await requireOwner();
  const body = await readJson<{ enabled?: unknown; idleHours?: unknown }>(req);
  const data: { enabled?: boolean; idleHours?: number } = {};

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") throw badRequest("enabled must be a boolean");
    data.enabled = body.enabled;
  }
  if (body.idleHours !== undefined) {
    const hrs = typeof body.idleHours === "number" ? Math.round(body.idleHours) : NaN;
    if (!Number.isFinite(hrs) || hrs < 1 || hrs > 168) {
      throw badRequest("idleHours must be an integer between 1 and 168");
    }
    data.idleHours = hrs;
  }
  if (data.enabled === true) {
    const hook = getHostHookConfig();
    if (!hook.unmountConfigured || !hook.mountConfigured) {
      throw badRequest("Configure both LOOM_HOST_UNMOUNT_URL and LOOM_HOST_MOUNT_URL before enabling Idle Auto-Park.");
    }
    const status = await getStorageMountStatus({ includeWriters: false });
    if (status.mountPropagation !== "parent-rslave" && status.mountPropagation !== "parent-detached") {
      throw badRequest("Idle Auto-Park requires parent-rslave bind mount mode.");
    }
  }

  if (data.enabled !== undefined) {
    await prisma.systemStatus.upsert({
      where: { key: AUTOPARK_ENABLED_KEY },
      update: { value: data.enabled ? "true" : "false" },
      create: { key: AUTOPARK_ENABLED_KEY, value: data.enabled ? "true" : "false" },
    });
    if (data.enabled) touchMediaActivity();
  }
  if (data.idleHours !== undefined) {
    await prisma.systemStatus.upsert({
      where: { key: AUTOPARK_HOURS_KEY },
      update: { value: String(data.idleHours) },
      create: { key: AUTOPARK_HOURS_KEY, value: String(data.idleHours) },
    });
  }
  invalidateAutoParkCache();

  await prisma.auditLog.create({
    data: { userId: owner.id, action: "STORAGE_AUTOPARK_CONFIG_UPDATED", details: data },
  });
  void publish({ type: "changed", dirs: ["__storage__"] });

  const cfg = await getAutoParkConfig();
  return NextResponse.json({ ok: true, ...cfg });
});

export const POST = route(async (req) => {
  await requireOwner();
  const body = await readJson<{ action?: unknown }>(req);
  if (body.action === "sleep_now") {
    const r = await performAutoPark("manual-sleep");
    if (!r.ok) return NextResponse.json({ ok: false, error: r.error ?? "Could not sleep SSD" }, { status: 409 });
    return NextResponse.json({
      ok: true,
      parked: true,
      message: "SSD is now in power-save sleep — it wakes automatically when someone opens a file.",
    });
  }
  if (body.action === "wake_now") {
    invalidateAutoParkCache();
    const st = await getMaintenanceState();
    if (!st.idleParked) {
      const status = await getStorageMountStatus({ includeWriters: false });
      if (status.mediaMountWarning || st.maint) {
        return NextResponse.json(
          {
            ok: false,
            error: "SSD is manually unmounted (not in idle auto-park). Use Remount SSD or Resume Normal Mode instead.",
          },
          { status: 409 }
        );
      }
      return NextResponse.json({ ok: true, awake: true, message: "SSD is already awake and mounted." });
    }
    await ensureMediaAwake({ reason: "owner-wake" });
    return NextResponse.json({ ok: true, awake: true, message: "SSD is awake and ready." });
  }
  throw badRequest("action must be 'sleep_now' or 'wake_now'");
});
