/**
 * GET    /api/backups/runs/:id — run details/progress/duration (Owner only)
 * PATCH  /api/backups/runs/:id { action: "pause"|"resume"|"cancel"|"retry", passphrase? }
 * DELETE /api/backups/runs/:id — remove a single finished run log (COMPLETED/FAILED/CANCELLED)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict, notFound, toJson } from "@/lib/http";
import { encryptSecret } from "@/lib/gdrive/crypto";
import { notifyScanner } from "@/lib/jobs";

type Ctx = { params: Promise<{ id: string }> };

const LIVE_HEARTBEAT_WINDOW_MS = 30_000;

function scrubPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object") return {};
  const p = { ...(payload as Record<string, unknown>) };
  delete p.passphrase;
  delete p.passphraseEnc;
  return p;
}

function durationOf(r: { status: string; activeMs: number; startedAt: Date | null; completedAt: Date | null; stats: unknown }): number | null {
  const st = (r.stats ?? {}) as Record<string, unknown>;
  if (typeof st.durationMs === "number" && st.durationMs >= 0) return st.durationMs;
  if (r.activeMs > 0) return r.activeMs;
  if (r.startedAt && r.completedAt) return Math.max(0, r.completedAt.getTime() - r.startedAt.getTime());
  return null;
}

export const GET = route<Ctx>(async (_req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const run = await prisma.backupRun.findUnique({ where: { id } });
  if (!run) throw notFound("Backup run not found");
  return NextResponse.json(toJson({ run: { ...run, payload: scrubPayload(run.payload), durationMs: durationOf(run) } }));
});

export const PATCH = route<Ctx>(async (req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const existing = await prisma.backupRun.findUnique({ where: { id } });
  if (!existing) throw notFound("Backup run not found");
  const body = await readJson<{ action?: unknown; passphrase?: unknown }>(req);
  const action = body.action;

  if (action === "retry") {
    if (existing.status !== "FAILED" && existing.status !== "CANCELLED") {
      throw conflict("Only failed or cancelled runs can be retried.");
    }
    const existingPayload = scrubPayload(existing.payload);
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "backup_repositories" WHERE id = ${existing.repositoryId} FOR UPDATE`;
      const active = await tx.backupRun.count({
        where: { repositoryId: existing.repositoryId, status: { in: ["PENDING", "RUNNING", "PAUSED"] } },
      });
      if (active > 0) {
        throw conflict(
          existing.kind === "GC"
            ? "Another Drive cleanup or backup run is already queued, running, or paused for this vault."
            : "Another backup or maintenance run is already active or paused for this vault."
        );
      }
      return tx.backupRun.update({
        where: { id },
        data: {
          status: "PENDING",
          workerId: null,
          attemptCount: 0,
          nextAttemptAt: null,
          completedAt: null,
          error: null,
          payload: {
            ...existingPayload,
            ...(existing.snapshotId ? { resumeSnapshotId: existing.snapshotId } : {}),
            ...(typeof body.passphrase === "string" && body.passphrase
              ? { passphraseEnc: encryptSecret(body.passphrase, "backup-run-passphrase") }
              : {}),
          } as object,
        },
      });
    });
    await notifyScanner();
    return NextResponse.json(toJson({ run: { ...updated, payload: scrubPayload(updated.payload), durationMs: durationOf(updated) } }));
  }

  // If resuming a PAUSED run whose worker exited (restart / stale heartbeat), transition to PENDING so the scanner re-claims it!
  const workerAlive =
    Boolean(existing.workerId) &&
    Boolean(existing.heartbeatAt) &&
    Date.now() - existing.heartbeatAt!.getTime() < LIVE_HEARTBEAT_WINDOW_MS;
  const nextStatus =
    action === "pause"
      ? "PAUSED"
      : action === "resume"
        ? workerAlive
          ? "RUNNING"
          : "PENDING"
        : action === "cancel"
          ? "CANCELLED"
          : null;
  if (!nextStatus) throw badRequest("action must be pause, resume, cancel, or retry");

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
      ...(nextStatus === "PENDING" ? { workerId: null, nextAttemptAt: null } : {}),
      ...(nextStatus === "CANCELLED" ? { completedAt: new Date(), workerId: null } : {}),
      ...(nextPayload !== undefined ? { payload: nextPayload as object } : {}),
    },
  });
  if (changed.count === 0) {
    throw conflict("Run state changed concurrently. Refresh and try again.");
  }
  const updated = await prisma.backupRun.findUniqueOrThrow({ where: { id } });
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
  return NextResponse.json(toJson({ run: { ...updated, payload: scrubPayload(updated.payload), durationMs: durationOf(updated) } }));
});

export const DELETE = route<Ctx>(async (_req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const existing = await prisma.backupRun.findUnique({ where: { id }, select: { id: true, status: true, repositoryId: true, kind: true } });
  if (!existing) throw notFound("Backup run not found");
  if (existing.status !== "COMPLETED" && existing.status !== "FAILED" && existing.status !== "CANCELLED") {
    throw conflict("Only finished runs (completed, failed, or cancelled) can be removed. Cancel active runs first.");
  }
  const deleted = await prisma.backupRun.deleteMany({
    where: { id, status: { in: ["COMPLETED", "FAILED", "CANCELLED"] } },
  });
  if (deleted.count === 0) {
    throw conflict("Run state changed concurrently. Refresh and try again.");
  }
  await prisma.auditLog.create({
    data: {
      userId: owner.id,
      action: "BACKUP_RUN_DELETED",
      details: { runId: id, repositoryId: existing.repositoryId, kind: existing.kind, status: existing.status },
    },
  });
  return NextResponse.json({ success: true });
});
