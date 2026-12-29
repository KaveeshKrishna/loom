/**
 * GET    /api/fs/jobs/:id — a background job's status and progress.
 * DELETE /api/fs/jobs/:id — cancel it (files already copied stay).
 * Only the user who started the job (or an Owner) can see or cancel it.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, notFound, readJson, badRequest } from "@/lib/http";
import { cancelCopyJob } from "@/lib/copy-jobs";
import { cancelDriveTransferJob, setDriveTransferPaused } from "@/lib/gdrive/transfers";

type Ctx = { params: Promise<{ id: string }> };

async function ownJob(id: string) {
  const user = await requireUser();
  const job = await prisma.backgroundJob.findUnique({ where: { id } });
  if (!job || (job.userId !== user.id && user.role !== "OWNER")) throw notFound("Job not found");
  return job;
}

export const GET = route<Ctx>(async (_req, { params }) => {
  const job = await ownJob((await params).id);
  const start = job.startedAt ?? job.createdAt;
  const durationMs =
    job.activeMs > 0
      ? job.activeMs
      : job.completedAt
        ? Math.max(0, job.completedAt.getTime() - start.getTime())
        : job.status === "COMPLETED" || job.status === "FAILED" || job.status === "CANCELLED"
          ? Math.max(0, job.updatedAt.getTime() - start.getTime())
          : job.status === "RUNNING"
            ? Math.max(0, Date.now() - start.getTime())
            : null;
  return NextResponse.json({
    id: job.id,
    kind: job.type,
    status: job.status,
    progress: job.progress,
    error: job.error,
    payload: job.payload,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    activeMs: job.activeMs,
    durationMs,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  });
});

export const PATCH = route<Ctx>(async (req, { params }) => {
  const job = await ownJob((await params).id);
  const body = await readJson<{ action?: unknown }>(req);
  if (body.action !== "pause" && body.action !== "resume") throw badRequest("action must be pause or resume");
  const ok = setDriveTransferPaused(job.id, body.action === "pause");
  if (!ok) {
    return NextResponse.json({ ok: false, error: "This job is not running or does not support pause/resume" }, { status: 409 });
  }
  return NextResponse.json({ ok, paused: body.action === "pause" });
});

export const DELETE = route<Ctx>(async (_req, { params }) => {
  const job = await ownJob((await params).id);
  return NextResponse.json({ cancelled: cancelCopyJob(job.id) || cancelDriveTransferJob(job.id) });
});
