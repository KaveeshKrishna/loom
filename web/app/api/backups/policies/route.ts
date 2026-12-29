/**
 * GET  /api/backups/policies — list backup policies (Owner only)
 * POST /api/backups/policies — create manual/scheduled backup policy (Owner only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, toJson } from "@/lib/http";
import { computeNextRunAt } from "@/lib/backup/policy";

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

  const scopeMode = body.scopeMode === "SELECTED_FOLDERS" ? "SELECTED_FOLDERS" : "FULL_LIBRARY";
  const includePaths = Array.isArray(body.includePaths)
    ? [...new Set(body.includePaths.filter((x): x is string => typeof x === "string").map((s) => s.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean))]
    : [];
  if (scopeMode === "SELECTED_FOLDERS" && includePaths.length === 0) {
    throw badRequest("Select at least one folder when scope is Specific folder(s).");
  }
  const rawPriority = body.priority !== undefined && body.priority !== null && body.priority !== "" ? Number(body.priority) : 0;
  const priority = Number.isFinite(rawPriority) ? Math.max(-10, Math.min(100, Math.round(rawPriority))) : 0;
  const excludePatterns = Array.isArray(body.excludePatterns)
    ? body.excludePatterns.filter((x): x is string => typeof x === "string")
    : [".LoomTrash/**", ".tmp-upload/**", "**/.loom-tmp-*"];
  const scheduleMode =
    body.scheduleMode === "INTERVAL" || body.scheduleMode === "CRON" ? body.scheduleMode : "MANUAL";
  const intervalHours = scheduleMode === "INTERVAL" ? Math.max(1, Math.min(8760, Number(body.intervalHours ?? 24))) : null;
  const cronExpr = scheduleMode === "CRON" && typeof body.cronExpr === "string" ? body.cronExpr.trim() : null;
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
      quietHoursStart: typeof body.quietHoursStart === "string" ? body.quietHoursStart : null,
      quietHoursEnd: typeof body.quietHoursEnd === "string" ? body.quietHoursEnd : null,
      bandwidthLimitMbps: body.bandwidthLimitMbps ? Math.max(1, Number(body.bandwidthLimitMbps)) : null,
      deferDuringUploads: body.deferDuringUploads !== false,
      retainLast: body.retainLast !== undefined ? Number(body.retainLast) : 10,
      retainDaily: body.retainDaily !== undefined ? Number(body.retainDaily) : 7,
      retainWeekly: body.retainWeekly !== undefined ? Number(body.retainWeekly) : 4,
      retainMonthly: body.retainMonthly !== undefined ? Number(body.retainMonthly) : 6,
      retainYearly: body.retainYearly !== undefined ? Number(body.retainYearly) : 2,
      autoPruneAfterBackup: body.autoPruneAfterBackup !== false,
      priority,
      enabled: body.enabled !== false,
      nextRunAt,
    },
  });
  await prisma.auditLog.create({ data: { userId: owner.id, action: "BACKUP_POLICY_CREATED", details: { policyId: policy.id, name, scheduleMode } } });
  return NextResponse.json(toJson({ policy }), { status: 201 });
});
