/**
 * POST /api/backups/maintenance — queue VERIFY, SCRUB, REPAIR, GC, DRAIN, or CONVERT (Owner only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict, notFound } from "@/lib/http";
import { selectSnapshotsToKeep } from "@/lib/backup/policy";
import { encryptSecret } from "@/lib/gdrive/crypto";
import { notifyScanner } from "@/lib/jobs";

export const POST = route(async (req) => {
  const owner = await requireOwner();
  const body = await readJson<{
    repositoryId?: unknown;
    kind?: unknown;
    driveAccountId?: unknown;
    applyRetention?: unknown;
    passphrase?: unknown;
    targetRedundancyMode?: unknown;
    targetDataShards?: unknown;
    targetParityShards?: unknown;
  }>(req);

  const repositoryId = typeof body.repositoryId === "string" ? body.repositoryId : "";
  const kind = body.kind;
  const validKinds = ["VERIFY", "SCRUB", "REPAIR", "GC", "DRAIN", "CONVERT"];
  if (!repositoryId || typeof kind !== "string" || !validKinds.includes(kind)) {
    throw badRequest("Valid repositoryId and kind (VERIFY|SCRUB|REPAIR|GC|DRAIN|CONVERT) are required");
  }
  const repo = await prisma.backupRepository.findUnique({ where: { id: repositoryId }, include: { policies: true, poolMembers: true } });
  if (!repo) throw notFound("Backup repository not found");

  const dup = await prisma.backupRun.count({ where: { repositoryId, status: { in: ["PENDING", "RUNNING"] } } });
  if (dup > 0) {
    throw conflict("Another backup or maintenance job is already running for this vault. Wait for it to finish or cancel it first.");
  }

  let drainPreviousState: "ACTIVE" | "OFFLINE" | undefined;
  if (kind === "DRAIN") {
    if (typeof body.driveAccountId !== "string") throw badRequest("driveAccountId is required for DRAIN");
    const member = repo.poolMembers.find((m) => m.driveAccountId === body.driveAccountId);
    if (!member) throw notFound("Drive account is not a member of this vault pool");
    if (member.state === "DRAINING") {
      throw conflict("This Drive account is already draining.");
    }
    drainPreviousState = member.state === "OFFLINE" ? "OFFLINE" : "ACTIVE";
    // Automatically switch to DRAINING while the Drain job runs; engine/scheduler/cancel restores previous state.
    await prisma.backupPoolMember.update({ where: { id: member.id }, data: { state: "DRAINING" } });
  }

  if (kind === "CONVERT") {
    const targetMode = body.targetRedundancyMode;
    if (targetMode !== "NONE" && targetMode !== "MIRROR_2X" && targetMode !== "XOR_PARITY" && targetMode !== "REED_SOLOMON") {
      throw badRequest("targetRedundancyMode must be NONE, MIRROR_2X, XOR_PARITY, or REED_SOLOMON");
    }
    const activeMembers = repo.poolMembers.filter((m) => m.state === "ACTIVE").length;
    const minNeed = targetMode === "NONE" ? 1 : targetMode === "MIRROR_2X" ? 2 : targetMode === "XOR_PARITY" ? 2 : 1 + Math.max(1, Number(body.targetParityShards ?? 2));
    if (activeMembers < minNeed) {
      throw badRequest(`${targetMode} needs at least ${minNeed} active Google Drive account(s) in this pool (currently ${activeMembers}).`);
    }
  }

  // Optionally mark snapshots outside policy GFS retention as PRUNED before running GC.
  if (kind === "GC" && body.applyRetention === true) {
    for (const policy of repo.policies) {
      const snaps = await prisma.backupSnapshot.findMany({ where: { policyId: policy.id } });
      const keep = selectSnapshotsToKeep(snaps, policy);
      const toPrune = snaps.filter((s) => !keep.has(s.id) && s.status !== "PRUNED" && s.status !== "BUILDING").map((s) => s.id);
      if (toPrune.length > 0) {
        await prisma.backupSnapshot.updateMany({ where: { id: { in: toPrune } }, data: { status: "PRUNED" } });
      }
    }
  }

  const run = await prisma.backupRun.create({
    data: {
      repositoryId,
      kind: kind as "VERIFY" | "SCRUB" | "REPAIR" | "GC" | "DRAIN" | "CONVERT",
      status: "PENDING",
      requestedBy: owner.id,
      payload: {
        ...(typeof body.driveAccountId === "string" ? { driveAccountId: body.driveAccountId } : {}),
        ...(drainPreviousState ? { previousMemberState: drainPreviousState } : {}),
        ...(typeof body.passphrase === "string" && body.passphrase
          ? { passphraseEnc: encryptSecret(body.passphrase, "backup-run-passphrase") }
          : {}),
        ...(kind === "CONVERT" && typeof body.targetRedundancyMode === "string"
          ? {
              targetRedundancyMode: body.targetRedundancyMode,
              ...(body.targetDataShards ? { targetDataShards: Number(body.targetDataShards) } : {}),
              ...(body.targetParityShards !== undefined && body.targetParityShards !== null ? { targetParityShards: Number(body.targetParityShards) } : {}),
            }
          : {}),
      },
    },
  });
  await prisma.auditLog.create({ data: { userId: owner.id, action: `BACKUP_${kind}_QUEUED`, details: { repositoryId, runId: run.id } } });
  await notifyScanner();
  return NextResponse.json({ runId: run.id }, { status: 202 });
});
