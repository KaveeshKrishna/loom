/**
 * POST /api/backups/maintenance — queue VERIFY, SCRUB, REPAIR, GC, or DRAIN (Owner only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, notFound } from "@/lib/http";
import { selectSnapshotsToKeep } from "@/lib/backup/policy";
import { notifyScanner } from "@/lib/jobs";

export const POST = route(async (req) => {
  const owner = await requireOwner();
  const body = await readJson<{
    repositoryId?: unknown;
    kind?: unknown;
    driveAccountId?: unknown;
    applyRetention?: unknown;
  }>(req);

  const repositoryId = typeof body.repositoryId === "string" ? body.repositoryId : "";
  const kind = body.kind;
  if (!repositoryId || (kind !== "VERIFY" && kind !== "SCRUB" && kind !== "REPAIR" && kind !== "GC" && kind !== "DRAIN")) {
    throw badRequest("Valid repositoryId and kind (VERIFY|SCRUB|REPAIR|GC|DRAIN) are required");
  }
  const repo = await prisma.backupRepository.findUnique({ where: { id: repositoryId }, include: { policies: true } });
  if (!repo) throw notFound("Backup repository not found");

  if (kind === "DRAIN" && typeof body.driveAccountId !== "string") {
    throw badRequest("driveAccountId is required for DRAIN");
  }

  // Optionally mark snapshots outside policy GFS retention as PRUNED before running GC.
  if (kind === "GC" && body.applyRetention === true) {
    for (const policy of repo.policies) {
      const snaps = await prisma.backupSnapshot.findMany({ where: { policyId: policy.id } });
      const keep = selectSnapshotsToKeep(snaps, policy);
      const toPrune = snaps.filter((s) => !keep.has(s.id) && s.status !== "PRUNED").map((s) => s.id);
      if (toPrune.length > 0) {
        await prisma.backupSnapshot.updateMany({ where: { id: { in: toPrune } }, data: { status: "PRUNED" } });
      }
    }
  }

  const run = await prisma.backupRun.create({
    data: {
      repositoryId,
      kind,
      status: "PENDING",
      requestedBy: owner.id,
      payload: {
        ...(typeof body.driveAccountId === "string" ? { driveAccountId: body.driveAccountId } : {}),
      },
    },
  });
  await prisma.auditLog.create({ data: { userId: owner.id, action: `BACKUP_${kind}_QUEUED`, details: { repositoryId, runId: run.id } } });
  await notifyScanner();
  return NextResponse.json({ runId: run.id }, { status: 202 });
});
