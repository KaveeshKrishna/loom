/**
 * GET   /api/backups/runs/:id — run details/progress (Owner only)
 * PATCH /api/backups/runs/:id { action: "pause"|"resume"|"cancel" }
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict, notFound, toJson } from "@/lib/http";
import { notifyScanner } from "@/lib/jobs";

type Ctx = { params: Promise<{ id: string }> };

function scrubPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object") return {};
  const p = { ...(payload as Record<string, unknown>) };
  delete p.passphrase;
  delete p.passphraseEnc;
  return p;
}

export const GET = route<Ctx>(async (_req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const run = await prisma.backupRun.findUnique({ where: { id } });
  if (!run) throw notFound("Backup run not found");
  return NextResponse.json(toJson({ run: { ...run, payload: scrubPayload(run.payload) } }));
});

export const PATCH = route<Ctx>(async (req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const existing = await prisma.backupRun.findUnique({ where: { id } });
  if (!existing) throw notFound("Backup run not found");
  const { action } = await readJson<{ action?: unknown }>(req);
  // Resume restores RUNNING if the worker had already started this run (otherwise PENDING).
  const nextStatus =
    action === "pause"
      ? "PAUSED"
      : action === "resume"
        ? existing.startedAt
          ? "RUNNING"
          : "PENDING"
        : action === "cancel"
          ? "CANCELLED"
          : null;
  if (!nextStatus) throw badRequest("action must be pause, resume, or cancel");

  // Guard state transitions so finished runs can never be replayed accidentally.
  if (existing.status === "COMPLETED" || existing.status === "FAILED" || existing.status === "CANCELLED") {
    throw conflict(`Cannot ${String(action)} a run that is already ${existing.status.toLowerCase()}.`);
  }
  if (action === "pause" && existing.status !== "RUNNING" && existing.status !== "PENDING") {
    throw conflict("Only pending or running jobs can be paused.");
  }
  if (action === "resume" && existing.status !== "PAUSED") {
    throw conflict("Only paused jobs can be resumed.");
  }

  const nextPayload = nextStatus === "CANCELLED" ? scrubPayload(existing.payload) : undefined;
  const changed = await prisma.backupRun.updateMany({
    where: { id, status: existing.status },
    data: {
      status: nextStatus,
      ...(nextStatus === "CANCELLED" ? { completedAt: new Date() } : {}),
      ...(nextPayload !== undefined ? { payload: nextPayload as object } : {}),
    },
  });
  if (changed.count === 0) {
    throw conflict("Run state changed concurrently. Refresh and try again.");
  }
  const updated = await prisma.backupRun.findUniqueOrThrow({ where: { id } });
  // If cancelling a queued or paused DRAIN before the worker finishes, restore its prior ACTIVE/OFFLINE state right away.
  if (nextStatus === "CANCELLED" && existing.kind === "DRAIN" && existing.status !== "RUNNING") {
    const p = (existing.payload ?? {}) as Record<string, unknown>;
    const drainAccId = typeof p.driveAccountId === "string" ? p.driveAccountId : "";
    const prevState = p.previousMemberState === "OFFLINE" ? "OFFLINE" : "ACTIVE";
    if (drainAccId) {
      await prisma.backupPoolMember
        .updateMany({
          where: { repositoryId: existing.repositoryId, driveAccountId: drainAccId, state: "DRAINING" },
          data: { state: prevState },
        })
        .catch(() => {});
    }
  }
  if (nextStatus === "PENDING" || nextStatus === "RUNNING") await notifyScanner();
  return NextResponse.json(toJson({ run: { ...updated, payload: scrubPayload(updated.payload) } }));
});
