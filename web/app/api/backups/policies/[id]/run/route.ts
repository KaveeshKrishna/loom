/**
 * POST /api/backups/policies/:id/run — trigger immediate manual backup run (Owner only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, conflict, notFound } from "@/lib/http";
import { encryptSecret } from "@/lib/gdrive/crypto";
import { assertMediaWriteAllowed } from "@/lib/storage-health";
import { notifyScanner } from "@/lib/jobs";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  await assertMediaWriteAllowed();
  const { id } = await params;
  const policy = await prisma.backupPolicy.findUnique({ where: { id } });
  if (!policy) throw notFound("Backup policy not found");
  const body = await readJson<{ note?: unknown; passphrase?: unknown; resumeSnapshotId?: unknown }>(req).catch(() => ({} as { note?: unknown; passphrase?: unknown; resumeSnapshotId?: unknown }));

  let resumeSnapshotId: string | undefined;
  if (typeof body.resumeSnapshotId === "string" && body.resumeSnapshotId.trim()) {
    const cand = await prisma.backupSnapshot.findUnique({ where: { id: body.resumeSnapshotId.trim() } });
    if (!cand || cand.repositoryId !== policy.repositoryId) {
      throw notFound("Snapshot to resume was not found in this vault");
    }
    if (cand.status !== "INCOMPLETE" && cand.status !== "FAILED") {
      throw conflict(`Cannot resume a snapshot in status ${cand.status}`);
    }
    resumeSnapshotId = cand.id;
  }

  const run = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "backup_repositories" WHERE id = ${policy.repositoryId} FOR UPDATE`;
    const active = await tx.backupRun.count({
      where: { repositoryId: policy.repositoryId, status: { in: ["PENDING", "RUNNING", "PAUSED"] } },
    });
    if (active > 0) throw conflict("Another backup or maintenance run is already active or paused for this vault.");
    const created = await tx.backupRun.create({
      data: {
        repositoryId: policy.repositoryId,
        policyId: policy.id,
        snapshotId: resumeSnapshotId ?? null,
        kind: "BACKUP",
        status: "PENDING",
        requestedBy: owner.id,
        payload: {
          trigger: resumeSnapshotId ? "resume" : "manual",
          ...(resumeSnapshotId ? { resumeSnapshotId } : {}),
          note: typeof body.note === "string" ? body.note.slice(0, 200) : undefined,
          ...(typeof body.passphrase === "string" && body.passphrase
            ? { passphraseEnc: encryptSecret(body.passphrase, "backup-run-passphrase") }
            : {}),
        },
      },
    });
    await tx.auditLog.create({
      data: {
        userId: owner.id,
        action: resumeSnapshotId ? "BACKUP_RESUME_QUEUED" : "BACKUP_MANUAL_QUEUED",
        details: { repositoryId: policy.repositoryId, policyId: policy.id, runId: created.id, ...(resumeSnapshotId ? { resumeSnapshotId } : {}) },
      },
    });
    return created;
  });
  await notifyScanner();
  return NextResponse.json({ runId: run.id, resumed: Boolean(resumeSnapshotId) }, { status: 202 });
});
