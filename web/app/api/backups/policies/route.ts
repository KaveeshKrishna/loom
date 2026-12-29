/**
 * GET  /api/backups/policies — list backup policies (Owner only)
 * POST /api/backups/policies — create manual/scheduled backup policy (Owner only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, notFound, toJson } from "@/lib/http";
import { computeNextRunAt, isValidCronExpr } from "@/lib/backup/policy";

function parseQuietHour(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") throw badRequest("Quiet hours must be HH:MM");
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw badRequest("Quiet hours must be valid HH:MM (00:00–23:59 UTC)");
  return `${m[1].padStart(2, "0")}:${m[2]}`;
}

function parseRetain(v: unknown, fallback: number): number {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw badRequest("Retention counts must be valid numbers");
  return Math.max(0, Math.min(365, Math.round(n)));
}

export const GET = route(async () => {
  await requireOwner();
  const policies = await prisma.backupPolicy.findMany({
    include: { repository: { select: { id: true, name: true, redundancyMode: true } } },
    orderBy: { createdAt: "desc" },
  });
  return NextResponse.json(toJson({ policies }));
});

export const POST = route(async (req) => {
  const owner = await requireOwner();
  const body = await readJson<Record<string, unknown>>(req);
  const repositoryId = typeof body.repositoryId === "string" ? body.repositoryId : "";
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
  if (!repositoryId || !name) throw badRequest("repositoryId and name are required");
  const repo = await prisma.backupRepository.findUnique({ where: { id: repositoryId }, select: { id: true } });
  if (!repo) throw notFound("Backup repository not found");

  const scopeMode = body.scopeMode === "SELECTED_FOLDERS" ? "SELECTED_FOLDERS" : "FULL_LIBRARY";
  const includePaths = Array.isArray(body.includePaths)
    ? [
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
      ]
    : [];
  if (scopeMode === "SELECTED_FOLDERS" && includePaths.length === 0) {
    throw badRequest("Select at least one folder when scope is Specific folder(s).");
  }
  const rawPriority = body.priority !== undefined && body.priority !== null && body.priority !== "" ? Number(body.priority) : 0;
  if (!Number.isFinite(rawPriority)) throw badRequest("priority must be a valid number");
  const priority = Math.max(-10, Math.min(100, Math.round(rawPriority)));
  const excludePatterns = Array.isArray(body.excludePatterns)
    ? body.excludePatterns.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean)
    : [".LoomTrash/**", ".tmp-upload/**", "**/.loom-tmp-*"];
  const scheduleMode =
    body.scheduleMode === "INTERVAL" || body.scheduleMode === "CRON" ? body.scheduleMode : "MANUAL";
  let intervalHours: number | null = null;
  if (scheduleMode === "INTERVAL") {
    const ih = Number(body.intervalHours ?? 24);
    if (!Number.isFinite(ih) || ih < 1 || ih > 8760) throw badRequest("intervalHours must be 1–8760");
    intervalHours = Math.round(ih);
  }
  const cronExpr = scheduleMode === "CRON" && typeof body.cronExpr === "string" ? body.cronExpr.trim() : null;
  if (scheduleMode === "CRON" && (!cronExpr || !isValidCronExpr(cronExpr))) {
    throw badRequest("Cron expression must be a valid 5-field UTC schedule (e.g. '0 3 * * 0').");
  }
  let bandwidthLimitMbps: number | null = null;
  if (body.bandwidthLimitMbps !== undefined && body.bandwidthLimitMbps !== null && body.bandwidthLimitMbps !== "") {
    const bw = Number(body.bandwidthLimitMbps);
    if (!Number.isFinite(bw) || bw < 1 || bw > 10000) throw badRequest("bandwidthLimitMbps must be 1–10000");
    bandwidthLimitMbps = Math.round(bw);
  }
  const quietHoursStart = parseQuietHour(body.quietHoursStart);
  const quietHoursEnd = parseQuietHour(body.quietHoursEnd);
  const nextRunAt = computeNextRunAt(scheduleMode, { intervalHours, cronExpr });

  const policy = await prisma.backupPolicy.create({
    data: {
      repositoryId,
      name,
      scopeMode,
      includePaths,
      excludePatterns,
      scheduleMode,
      intervalHours,
      cronExpr,
      quietHoursStart,
      quietHoursEnd,
      bandwidthLimitMbps,
      deferDuringUploads: body.deferDuringUploads !== false,
      retainLast: parseRetain(body.retainLast, 10),
      retainDaily: parseRetain(body.retainDaily, 7),
      retainWeekly: parseRetain(body.retainWeekly, 4),
      retainMonthly: parseRetain(body.retainMonthly, 6),
      retainYearly: parseRetain(body.retainYearly, 2),
      autoPruneAfterBackup: body.autoPruneAfterBackup !== false,
      priority,
      enabled: body.enabled !== false,
      nextRunAt,
    },
  });
  await prisma.auditLog.create({ data: { userId: owner.id, action: "BACKUP_POLICY_CREATED", details: { policyId: policy.id, name, scheduleMode } } });
  return NextResponse.json(toJson({ policy }), { status: 201 });
});
