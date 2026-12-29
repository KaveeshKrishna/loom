/**
 * GET /api/backups/snapshots?repoId=&status= — list versioned snapshots (Owner only),
 * including last run errors, progress counts, durations, and resumability hints.
 */
import { NextResponse } from "next/server";
import type { BackupSnapshotStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, toJson } from "@/lib/http";

export const dynamic = "force-dynamic";

const VALID_STATUSES = new Set<string>(["BUILDING", "INCOMPLETE", "COMPLETE", "DEGRADED", "PRUNED", "FAILED"]);

export const GET = route(async (req) => {
  await requireOwner();
  const repoId = req.nextUrl.searchParams.get("repoId") || undefined;
  const statusParam = req.nextUrl.searchParams.get("status") || "";
  const status = VALID_STATUSES.has(statusParam) ? (statusParam as BackupSnapshotStatus) : undefined;

  const where = { ...(repoId ? { repositoryId: repoId } : {}), ...(status ? { status } : {}) };
  const [snapshots, total, poolUsageByRepo] = await Promise.all([
    prisma.backupSnapshot.findMany({
      where,
      include: { policy: { select: { id: true, name: true } }, repository: { select: { id: true, name: true } } },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    prisma.backupSnapshot.count({ where }),
    prisma.backupPoolMember.groupBy({ by: ["repositoryId"], _sum: { usedByBackupBytes: true } }),
  ]);

  const repoUsedMap = new Map<string, bigint>(
    poolUsageByRepo.map((g) => [g.repositoryId, g._sum.usedByBackupBytes ?? BigInt(0)])
  );

  const partialSnapIds = snapshots
    .filter((s) => s.status === "FAILED" || s.status === "INCOMPLETE" || s.status === "BUILDING")
    .map((s) => s.id);
  const runMap = new Map<string, { id: string; status: string; error: string | null; uploadedBytes: string; filesDone: number; filesTotal: number; activeMs: number }>();
  if (partialSnapIds.length > 0) {
    const runs = await prisma.backupRun.findMany({
      where: { snapshotId: { in: partialSnapIds } },
      select: { id: true, snapshotId: true, status: true, error: true, stats: true, activeMs: true },
      orderBy: { createdAt: "desc" },
    });
    for (const r of runs) {
      if (!r.snapshotId || runMap.has(r.snapshotId)) continue;
      const st = (r.stats ?? {}) as Record<string, unknown>;
      runMap.set(r.snapshotId, {
        id: r.id,
        status: r.status,
        error: r.error,
        uploadedBytes: String(st.uploadedBytes ?? "0"),
        filesDone: Number(st.filesDone ?? 0),
        filesTotal: Number(st.filesTotal ?? 0),
        activeMs: r.activeMs ?? 0,
      });
    }
  }

  // Also count active chunks per repository so FAILED/INCOMPLETE rows honestly show reusable pooled bytes.
  const repoIds = [...new Set(snapshots.map((s) => s.repositoryId))];
  const chunkCountByRepo = new Map<string, number>();
  if (repoIds.length > 0 && partialSnapIds.length > 0) {
    const cg = await prisma.backupChunk.groupBy({
      by: ["repositoryId"],
      where: { repositoryId: { in: repoIds } },
      _count: { _all: true },
    });
    for (const c of cg) chunkCountByRepo.set(c.repositoryId, c._count._all);
  }

  const enriched = snapshots.map((s) => {
    const isPartial = s.status === "FAILED" || s.status === "INCOMPLETE" || s.status === "BUILDING";
    if (!isPartial) return { ...s, canResume: false, lastRunError: null, lastRunId: null };
    const runInfo = runMap.get(s.id);
    const runUploaded = runInfo?.uploadedBytes && /^\d+$/.test(runInfo.uploadedBytes) ? BigInt(runInfo.uploadedBytes) : BigInt(0);
    const reusableBytes = s.uploadedBytes > runUploaded ? s.uploadedBytes : runUploaded;
    const repoHasChunks = (chunkCountByRepo.get(s.repositoryId) ?? 0) > 0;
    const hasActiveRun = runInfo && (runInfo.status === "RUNNING" || runInfo.status === "PENDING" || runInfo.status === "PAUSED");
    return {
      ...s,
      reusableBytes: reusableBytes.toString(),
      repoBackupBytes: (repoUsedMap.get(s.repositoryId) ?? BigInt(0)).toString(),
      repoHasChunks,
      filesDone: runInfo?.filesDone || s.fileCount,
      filesTotal: runInfo?.filesTotal || s.filesTotal || 0,
      lastRunId: runInfo?.id ?? null,
      lastRunStatus: runInfo?.status ?? null,
      lastRunError: runInfo?.error ?? null,
      durationMs: s.durationMs ?? (runInfo?.activeMs || null),
      canResume: Boolean(s.policyId && (s.status === "INCOMPLETE" || s.status === "FAILED") && !hasActiveRun),
    };
  });

  return NextResponse.json(toJson({ snapshots: enriched, total, truncated: total > snapshots.length }));
});
