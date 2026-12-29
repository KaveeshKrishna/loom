/**
 * GET /api/fs/jobs — list the current user's recent background jobs with durationMs
 * (copy/move & Google Drive transfer jobs).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, toJson } from "@/lib/http";

export const dynamic = "force-dynamic";

function jobDurationMs(j: {
  status: string;
  activeMs: number;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): number | null {
  if (j.activeMs > 0) return j.activeMs;
  const start = j.startedAt ?? j.createdAt;
  if (j.completedAt) return Math.max(0, j.completedAt.getTime() - start.getTime());
  if (j.status === "COMPLETED" || j.status === "FAILED" || j.status === "CANCELLED") {
    return Math.max(0, j.updatedAt.getTime() - start.getTime());
  }
  if (j.status === "RUNNING") return Math.max(0, Date.now() - start.getTime());
  return null;
}

export const GET = route(async () => {
  const user = await requireUser();
  const jobs = await prisma.backgroundJob.findMany({
    where: user.role === "OWNER" ? undefined : { userId: user.id },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return NextResponse.json(
    toJson({
      jobs: jobs.map((j) => ({
        id: j.id,
        kind: j.type,
        status: j.status,
        progress: j.progress,
        error: j.error,
        payload: j.payload,
        startedAt: j.startedAt,
        completedAt: j.completedAt,
        activeMs: j.activeMs,
        durationMs: jobDurationMs(j),
        createdAt: j.createdAt,
        updatedAt: j.updatedAt,
      })),
    }),
    { headers: { "Cache-Control": "no-store" } }
  );
});
