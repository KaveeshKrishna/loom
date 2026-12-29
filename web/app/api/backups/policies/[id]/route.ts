/**
 * PATCH  /api/backups/policies/:id — update schedule/retention/folders (Owner only)
 * DELETE /api/backups/policies/:id — delete policy (snapshots stay intact)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, notFound, toJson } from "@/lib/http";
import { computeNextRunAt, isValidCronExpr } from "@/lib/backup/policy";

type Ctx = { params: Promise<{ id: string }> };

function parseQuietHour(v: unknown): string | null {
  if (v === null || v === "") return null;
  if (typeof v !== "string") throw badRequest("Quiet hours must be HH:MM");
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw badRequest("Quiet hours must be valid HH:MM (00:00–23:59 UTC)");
  return `${m[1].padStart(2, "0")}:${m[2]}`;
}

export const PATCH = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const existing = await prisma.backupPolicy.findUnique({ where: { id } });
  if (!existing) throw notFound("Backup policy not found");
  const body = await readJson<Record<string, unknown>>(req);
  const data: Record<string, unknown> = {};

  if (typeof body.name === "string" && body.name.trim()) data.name = body.name.trim().slice(0, 80);
  if (typeof body.enabled === "boolean") data.enabled = body.enabled;
  if (body.scopeMode === "SELECTED_FOLDERS" || body.scopeMode === "FULL_LIBRARY") data.scopeMode = body.scopeMode;
  if (Array.isArray(body.includePaths)) {
    data.includePaths = [
      ...new Set(
        body.includePaths
          .filter((x): x is string => typeof x === "string")
          .map((s) => s.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
          .filter((s) => {
            if (!s) return false;
            if (s.split("/").some((seg) => seg === "..")) throw badRequest("includePaths cannot contain '..' segments");
            return true;
          })
      ),
    ];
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
  if (Array.isArray(body.excludePatterns)) {
    data.excludePatterns = body.excludePatterns.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean);
  }
  const nextScheduleMode =
    body.scheduleMode === "MANUAL" || body.scheduleMode === "INTERVAL" || body.scheduleMode === "CRON"
      ? body.scheduleMode
      : existing.scheduleMode;
  if (body.scheduleMode !== undefined || body.intervalHours !== undefined || body.cronExpr !== undefined) {
    data.scheduleMode = nextScheduleMode;
    let intervalHours = existing.intervalHours;
    if (body.intervalHours !== undefined && body.intervalHours !== null && body.intervalHours !== "") {
      const ih = Number(body.intervalHours);
      if (!Number.isFinite(ih) || ih < 1 || ih > 8760) throw badRequest("intervalHours must be 1–8760");
      intervalHours = Math.round(ih);
    }
    const cronExpr = typeof body.cronExpr === "string" ? body.cronExpr.trim() : existing.cronExpr;
    if (nextScheduleMode === "CRON" && (!cronExpr || !isValidCronExpr(cronExpr))) {
      throw badRequest("Cron expression must be a valid 5-field UTC schedule (e.g. '0 3 * * 0').");
    }
    data.intervalHours = nextScheduleMode === "INTERVAL" ? intervalHours ?? 24 : null;
    data.cronExpr = nextScheduleMode === "CRON" ? cronExpr : null;
    data.nextRunAt = computeNextRunAt(nextScheduleMode, {
      intervalHours: data.intervalHours as number | null,
      cronExpr: data.cronExpr as string | null,
    });
  } else if (body.enabled === true && !existing.enabled && existing.scheduleMode !== "MANUAL") {
    data.nextRunAt = computeNextRunAt(existing.scheduleMode, {
      intervalHours: existing.intervalHours,
      cronExpr: existing.cronExpr,
    });
  }
  if (body.bandwidthLimitMbps !== undefined) {
    if (body.bandwidthLimitMbps === null || body.bandwidthLimitMbps === "") data.bandwidthLimitMbps = null;
    else {
      const bw = Number(body.bandwidthLimitMbps);
      if (!Number.isFinite(bw) || bw < 1 || bw > 10000) throw badRequest("bandwidthLimitMbps must be 1–10000");
      data.bandwidthLimitMbps = Math.round(bw);
    }
  }
  if (typeof body.deferDuringUploads === "boolean") data.deferDuringUploads = body.deferDuringUploads;
  if (typeof body.autoPruneAfterBackup === "boolean") data.autoPruneAfterBackup = body.autoPruneAfterBackup;
  if (body.quietHoursStart !== undefined) data.quietHoursStart = parseQuietHour(body.quietHoursStart);
  if (body.quietHoursEnd !== undefined) data.quietHoursEnd = parseQuietHour(body.quietHoursEnd);
  for (const rk of ["retainLast", "retainDaily", "retainWeekly", "retainMonthly", "retainYearly"] as const) {
    if (body[rk] !== undefined) {
      if (body[rk] === null || body[rk] === "") data[rk] = null;
      else {
        const rv = Number(body[rk]);
        if (!Number.isFinite(rv)) throw badRequest(`${rk} must be a valid number`);
        data[rk] = Math.max(0, Math.min(365, Math.round(rv)));
      }
    }
  }

  const updated = await prisma.backupPolicy.update({ where: { id }, data });
  await prisma.auditLog.create({
    data: { userId: owner.id, action: "BACKUP_POLICY_UPDATED", details: { policyId: id, changed: Object.keys(data) } },
  });
  return NextResponse.json(toJson({ policy: updated }));
});

export const DELETE = route<Ctx>(async (_req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const existing = await prisma.backupPolicy.findUnique({ where: { id }, select: { name: true } });
  if (!existing) throw notFound("Backup policy not found");
  await prisma.$transaction([
    prisma.backupPolicy.delete({ where: { id } }),
    prisma.auditLog.create({ data: { userId: owner.id, action: "BACKUP_POLICY_DELETED", details: { policyId: id, name: existing.name } } }),
  ]);
  return NextResponse.json({ success: true });
});
