/**
 * Owner-only scanner controls.
 * POST   /api/scan         — queue a full rescan or apply scanner/hardware actions
 * GET    /api/scan         — recent rescans, background-queue stats, scanner status, hardware profile
 * DELETE /api/scan?id=     — cancel a queued/running job, or delete a finished one;
 *                            without id, clear finished rescans from the list
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, notFound, badRequest } from "@/lib/http";
import { notifyScanner } from "@/lib/jobs";
import { getHardwareReport, setHardwareProfile, parsePreset } from "@/lib/hardware";
import { UNFINISHED } from "@/lib/uploads";

async function setSysStatus(key: string, value: string) {
  await prisma.systemStatus.upsert({ where: { key }, update: { value }, create: { key, value } });
}

export const POST = route(async (req) => {
  const owner = await requireOwner();
  let body: { action?: unknown; profile?: unknown } = {};
  try {
    const text = await req.text();
    if (text.trim()) {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as { action?: unknown; profile?: unknown };
      } else {
        throw badRequest("JSON body must be an object");
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message === "JSON body must be an object") throw err;
    throw badRequest("Invalid JSON body");
  }

  const action = typeof body.action === "string" ? body.action : "rescan";

  if (action === "set_profile") {
    const next = parsePreset(body.profile);
    if (body.profile !== "auto" && next === "auto") throw badRequest("Invalid hardware profile");
    const hardware = await setHardwareProfile(next);
    await prisma.auditLog.create({ data: { userId: owner.id, action: "SCANNER_PROFILE_SET", details: { profile: next } } });
    await notifyScanner();
    return NextResponse.json({ success: true, hardware });
  }

  if (action === "pause_processing" || action === "resume_processing") {
    const paused = action === "pause_processing";
    await setSysStatus("scanner_paused", paused ? "true" : "false");
    if (!paused) await notifyScanner();
    return NextResponse.json({ success: true, paused });
  }

  if (action === "process_now") {
    await setSysStatus("scanner_paused", "false");
    // Allow immediate background processing for the next 15 minutes even during upload activity.
    await setSysStatus("scanner_force_until", new Date(Date.now() + 15 * 60_000).toISOString());
    await notifyScanner();
    return NextResponse.json({ success: true });
  }

  const existing = await prisma.scanJob.findFirst({
    where: { type: "FULL_RESCAN", status: { in: ["PENDING", "RUNNING"] } },
  });
  if (existing) return NextResponse.json({ job: existing, alreadyQueued: true });
  const job = await prisma.scanJob.create({
    data: { type: "FULL_RESCAN", status: "PENDING", requestedBy: owner.id },
  });
  await prisma.auditLog.create({ data: { userId: owner.id, action: "RESCAN_REQUESTED", details: {} } });
  await notifyScanner();
  return NextResponse.json({ job });
});

export const GET = route(async () => {
  await requireOwner();
  const activeCutoff = new Date(Date.now() - 20_000);
  const [jobs, queue, failedRecent, statuses, activeUploads, hardware] = await Promise.all([
    prisma.scanJob.findMany({
      where: { type: { in: ["FULL_RESCAN", "INDEX_FILE"] } },
      orderBy: { requestedAt: "desc" },
      take: 10,
    }),
    prisma.scanJob.groupBy({
      by: ["status"],
      where: { type: "PROCESS_FILE", status: { in: ["PENDING", "RUNNING"] } },
      _count: { _all: true },
    }),
    prisma.scanJob.count({
      where: { type: "PROCESS_FILE", status: "FAILED", completedAt: { gt: new Date(Date.now() - 86_400_000) } },
    }),
    prisma.systemStatus.findMany({
      where: { key: { in: ["scanner_status", "scanner_heartbeat", "last_upload_at", "scanner_paused", "scanner_force_until"] } },
    }),
    prisma.uploadSession.count({
      where: { ...UNFINISHED, expiresAt: { gt: new Date() }, updatedAt: { gt: activeCutoff } },
    }),
    getHardwareReport(),
  ]);

  const byKey = new Map(statuses.map((s) => [s.key, s.value]));
  const count = (s: string) => queue.find((q) => q.status === s)?._count._all ?? 0;
  const lastBeat = byKey.has("scanner_heartbeat") ? new Date(byKey.get("scanner_heartbeat")!).getTime() : 0;
  const lastUploadMs = byKey.has("last_upload_at") ? new Date(byKey.get("last_upload_at")!).getTime() : 0;
  const forceUntilMs = byKey.has("scanner_force_until") ? new Date(byKey.get("scanner_force_until")!).getTime() : 0;
  const scannerStatus = byKey.get("scanner_status") ?? "idle";

  return NextResponse.json(
    {
      jobs: jobs.map((j) => ({
        ...j,
        durationMs: j.startedAt && j.completedAt ? Math.max(0, j.completedAt.getTime() - j.startedAt.getTime()) : null,
      })),
      scannerStatus,
      scannerOnline: Date.now() - lastBeat < 90_000,
      processing: { pending: count("PENDING"), running: count("RUNNING"), failedLast24h: failedRecent },
      hardware,
      uploadActivity: {
        activeUploads,
        lastUploadAt: byKey.get("last_upload_at") ?? null,
        pausedByUser: byKey.get("scanner_paused") === "true",
        forced: forceUntilMs > Date.now(),
        waitingForUploads: scannerStatus === "waiting_for_uploads" || activeUploads > 0 || (lastUploadMs > 0 && Date.now() - lastUploadMs < hardware.limits.uploadSettleMs),
      },
    },
    { headers: { "Cache-Control": "no-store" } }
  );
});

export const DELETE = route(async (req) => {
  await requireOwner();
  const id = req.nextUrl.searchParams.get("id");
  if (!id) {
    await prisma.scanJob.deleteMany({
      where: { type: { in: ["FULL_RESCAN", "INDEX_FILE"] }, status: { in: ["COMPLETED", "FAILED", "CANCELLED"] } },
    });
    return NextResponse.json({ success: true });
  }
  const job = await prisma.scanJob.findUnique({ where: { id } });
  if (!job) throw notFound();
  if (job.status === "RUNNING" || job.status === "PENDING") {
    await prisma.scanJob.update({ where: { id }, data: { status: "CANCELLED", completedAt: new Date() } });
  } else {
    await prisma.scanJob.delete({ where: { id } });
  }
  return NextResponse.json({ success: true });
});
