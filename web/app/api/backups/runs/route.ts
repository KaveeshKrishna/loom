/**
 * GET /api/backups/runs — list recent backup/restore/maintenance runs with exact durationMs (Owner only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, toJson } from "@/lib/http";

export const dynamic = "force-dynamic";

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
  const runs = await prisma.backupRun.findMany({
    include: {
      repository: { select: { id: true, name: true } },
      policy: { select: { id: true, name: true } },
      snapshot: { select: { id: true, status: true, createdAt: true, fileCount: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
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
  return NextResponse.json(toJson({ runs: scrubbed }));
});
