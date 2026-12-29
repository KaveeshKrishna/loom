/**
 * GET /api/backups/snapshots?repoId= — list versioned snapshots (Owner only),
 * including reusable-chunk byte hints for FAILED snapshots.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, toJson } from "@/lib/http";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  await requireOwner();
  const repoId = req.nextUrl.searchParams.get("repoId") || undefined;
  const snapshots = await prisma.backupSnapshot.findMany({
    where: repoId ? { repositoryId: repoId } : undefined,
    include: { policy: { select: { id: true, name: true } }, repository: { select: { id: true, name: true } } },
    orderBy: { createdAt: "desc" },
    take: 200,
  });

  const failedRepoIds = [...new Set(snapshots.filter((s) => s.status === "FAILED").map((s) => s.repositoryId))];
  const repoStoredMap = new Map<string, bigint>();
  if (failedRepoIds.length > 0) {
    const grouped = await prisma.backupPack.groupBy({
      by: ["repositoryId"],
      where: { repositoryId: { in: failedRepoIds } },
      _sum: { storedSize: true },
    });
    for (const g of grouped) repoStoredMap.set(g.repositoryId, g._sum.storedSize ?? BigInt(0));
  }

  const failedSnapIds = snapshots.filter((s) => s.status === "FAILED").map((s) => s.id);
  const failedRunMap = new Map<string, { uploadedBytes: string; filesDone: number; filesTotal: number }>();
  if (failedSnapIds.length > 0) {
    const runs = await prisma.backupRun.findMany({
      where: { snapshotId: { in: failedSnapIds } },
      select: { snapshotId: true, stats: true },
      orderBy: { createdAt: "desc" },
    });
    for (const r of runs) {
      if (!r.snapshotId || failedRunMap.has(r.snapshotId)) continue;
      const st = (r.stats ?? {}) as Record<string, unknown>;
      failedRunMap.set(r.snapshotId, {
        uploadedBytes: String(st.uploadedBytes ?? "0"),
        filesDone: Number(st.filesDone ?? 0),
        filesTotal: Number(st.filesTotal ?? 0),
      });
    }
  }

  const enriched = snapshots.map((s) => {
    if (s.status !== "FAILED") return s;
    const runInfo = failedRunMap.get(s.id);
    const uploadedFromRun = BigInt(runInfo?.uploadedBytes ?? "0");
    const repoStored = repoStoredMap.get(s.repositoryId) ?? BigInt(0);
    const reusableBytes = uploadedFromRun > BigInt(0) ? uploadedFromRun : repoStored;
    return {
      ...s,
      reusableBytes: reusableBytes.toString(),
      filesDone: runInfo?.filesDone ?? 0,
      filesTotal: runInfo?.filesTotal ?? 0,
    };
  });

  return NextResponse.json(toJson({ snapshots: enriched }));
});
