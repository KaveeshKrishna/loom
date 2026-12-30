/**
 * GET    /api/backups/runs — list recent backup/restore/maintenance runs with exact durationMs (Owner only)
 * DELETE /api/backups/runs — clear all finished run logs (COMPLETED/FAILED/CANCELLED); active runs untouched
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, toJson } from "@/lib/http";

export const dynamic = "force-dynamic";

const MAX_RUN_HISTORY = 100;
const TERMINAL_STATUSES = ["COMPLETED", "FAILED", "CANCELLED"] as const;

function computeRunDuration(r: {
  status: string;
  activeMs: number;
  startedAt: Date | null;
  completedAt: Date | null;
  heartbeatAt: Date | null;
  stats: unknown;
}): number | null {
  const st = (r.stats ?? {}) as Record<string, unknown>;
  if (typeof st.durationMs === "number" && st.durationMs >= 0) return st.durationMs;
  if (r.activeMs > 0 && r.status !== "RUNNING") return r.activeMs;
  if (r.startedAt && r.completedAt) return Math.max(0, r.completedAt.getTime() - r.startedAt.getTime());
  if (r.status === "RUNNING" && r.startedAt) {
    if (r.activeMs > 0 && r.heartbeatAt) {
      return r.activeMs + Math.max(0, Date.now() - r.heartbeatAt.getTime());
    }
    return Math.max(0, Date.now() - r.startedAt.getTime());
  }
  return r.activeMs > 0 ? r.activeMs : null;
}

export const GET = route(async () => {
  await requireOwner();
  const [runs, totalCount, finishedCount] = await Promise.all([
    prisma.backupRun.findMany({
      include: {
        repository: { select: { id: true, name: true } },
        policy: { select: { id: true, name: true } },
        snapshot: { select: { id: true, status: true, createdAt: true, fileCount: true } },
      },
      orderBy: { createdAt: "desc" },
      take: MAX_RUN_HISTORY,
    }),
    prisma.backupRun.count(),
    prisma.backupRun.count({ where: { status: { in: [...TERMINAL_STATUSES] } } }),
  ]);
  const scrubbed = runs.map((r) => {
    const payload = r.payload && typeof r.payload === "object" ? { ...(r.payload as Record<string, unknown>) } : {};
    delete payload.passphrase;
    delete payload.passphraseEnc;
    return {
      ...r,
      payload,
      durationMs: computeRunDuration(r),
    };
  });
  return NextResponse.json(toJson({ runs: scrubbed, totalCount, finishedCount, maxHistory: MAX_RUN_HISTORY }));
});

export const DELETE = route(async () => {
  const owner = await requireOwner();
  const result = await prisma.backupRun.deleteMany({
    where: { status: { in: [...TERMINAL_STATUSES] } },
  });
  await prisma.auditLog.create({
    data: {
      userId: owner.id,
      action: "BACKUP_RUNS_CLEARED",
      details: { deletedCount: result.count },
    },
  });
  return NextResponse.json({ success: true, deletedCount: result.count });
});
