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
    let uploadedFromRun = BigInt(0);
    if (runInfo?.uploadedBytes && /^\d+$/.test(runInfo.uploadedBytes)) {
      uploadedFromRun = BigInt(runInfo.uploadedBytes);
    }
    return {
      ...s,
      reusableBytes: uploadedFromRun.toString(),
      filesDone: runInfo?.filesDone ?? 0,
      filesTotal: runInfo?.filesTotal ?? 0,
    };
  });

  return NextResponse.json(toJson({ snapshots: enriched }));
});
