/**
 * PATCH  /api/backups/policies/:id — update schedule/retention/folders (Owner only)
 * DELETE /api/backups/policies/:id — delete policy (snapshots stay intact)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, notFound, toJson } from "@/lib/http";
import { computeNextRunAt } from "@/lib/backup/policy";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = route<Ctx>(async (req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const existing = await prisma.backupPolicy.findUnique({ where: { id } });
  if (!existing) throw notFound("Backup policy not found");
  const body = await readJson<Record<string, unknown>>(req);
  const data: Record<string, unknown> = {};

  if (typeof body.name === "string" && body.name.trim()) data.name = body.name.trim().slice(0, 80);
  if (typeof body.enabled === "boolean") data.enabled = body.enabled;
  if (body.scopeMode === "SELECTED_FOLDERS" || body.scopeMode === "FULL_LIBRARY") data.scopeMode = body.scopeMode;
  if (Array.isArray(body.includePaths)) {
    data.includePaths = [...new Set(body.includePaths.filter((x): x is string => typeof x === "string").map((s) => s.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean))];
  }
  const nextScope = (data.scopeMode ?? existing.scopeMode) as "FULL_LIBRARY" | "SELECTED_FOLDERS";
  const nextIncludes = (data.includePaths ?? (Array.isArray(existing.includePaths) ? existing.includePaths : [])) as string[];
  if (nextScope === "SELECTED_FOLDERS" && nextIncludes.length === 0) {
    throw badRequest("Select at least one folder when scope is Specific folder(s).");
  }
  if (body.priority !== undefined) {
    if (body.priority === null || body.priority === "") data.priority = 0;
    else {
      const pNum = Number(body.priority);
      if (!Number.isFinite(pNum)) throw badRequest("priority must be a number");
      data.priority = Math.max(-10, Math.min(100, Math.round(pNum)));
    }
  }
  if (Array.isArray(body.excludePatterns)) data.excludePatterns = body.excludePatterns.filter((x): x is string => typeof x === "string");
  if (body.scheduleMode === "MANUAL" || body.scheduleMode === "INTERVAL" || body.scheduleMode === "CRON") {
    data.scheduleMode = body.scheduleMode;
    const intervalHours = body.intervalHours !== undefined ? Number(body.intervalHours) : existing.intervalHours;
    const cronExpr = typeof body.cronExpr === "string" ? body.cronExpr : existing.cronExpr;
    data.intervalHours = Number.isFinite(intervalHours) ? intervalHours : existing.intervalHours;
    data.cronExpr = cronExpr;
    data.nextRunAt = computeNextRunAt(body.scheduleMode, { intervalHours: data.intervalHours as number | null, cronExpr });
  } else if (body.enabled === true && !existing.enabled && existing.scheduleMode !== "MANUAL") {
    data.nextRunAt = computeNextRunAt(existing.scheduleMode, {
      intervalHours: existing.intervalHours,
      cronExpr: existing.cronExpr,
    });
  }
  if (body.bandwidthLimitMbps !== undefined) {
    data.bandwidthLimitMbps = body.bandwidthLimitMbps ? Math.max(1, Number(body.bandwidthLimitMbps)) : null;
  }
  if (typeof body.deferDuringUploads === "boolean") data.deferDuringUploads = body.deferDuringUploads;
  if (typeof body.autoPruneAfterBackup === "boolean") data.autoPruneAfterBackup = body.autoPruneAfterBackup;
  if (body.quietHoursStart !== undefined) data.quietHoursStart = typeof body.quietHoursStart === "string" ? body.quietHoursStart : null;
  if (body.quietHoursEnd !== undefined) data.quietHoursEnd = typeof body.quietHoursEnd === "string" ? body.quietHoursEnd : null;
  for (const rk of ["retainLast", "retainDaily", "retainWeekly", "retainMonthly", "retainYearly"] as const) {
    if (body[rk] !== undefined) {
      data[rk] = body[rk] === null || body[rk] === "" ? null : Math.max(0, Math.min(365, Math.round(Number(body[rk]))));
    }
  }

  const updated = await prisma.backupPolicy.update({ where: { id }, data });
  return NextResponse.json(toJson({ policy: updated }));
});

export const DELETE = route<Ctx>(async (_req, { params }) => {
  await requireOwner();
  const { id } = await params;
  await prisma.backupPolicy.delete({ where: { id } });
  return NextResponse.json({ success: true });
});
