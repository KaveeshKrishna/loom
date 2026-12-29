/**
 * POST   /api/backups/repos/:id/pool — add or bulk-add Google Drive accounts with reserve caps
 * PATCH  /api/backups/repos/:id/pool — update member reserve/cap/state (manual ACTIVE | OFFLINE; DRAINING is automatic)
 * DELETE /api/backups/repos/:id/pool — remove a pool member (blocked if it still holds backup packs!)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict, notFound, toJson } from "@/lib/http";

type Ctx = { params: Promise<{ id: string }> };

function minDrivesRequired(mode: string, parityShards: number): number {
  if (mode === "NONE") return 1;
  if (mode === "MIRROR_2X") return 2;
  if (mode === "XOR_PARITY") return 2;
  return 1 + Math.max(1, parityShards);
}

function fullStripeWidth(mode: string, dataShards: number, parityShards: number): number {
  if (mode === "NONE") return 1;
  if (mode === "MIRROR_2X") return 2;
  if (mode === "XOR_PARITY") return Math.max(2, dataShards) + 1;
  return Math.max(2, dataShards) + Math.max(1, parityShards);
}

export const POST = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const repo = await prisma.backupRepository.findUnique({ where: { id }, select: { id: true } });
  if (!repo) throw notFound("Backup repository not found");
  const body = await readJson<{
    driveAccountIds?: unknown;
    keepFreeGb?: unknown;
    maxBackupGb?: unknown;
    maxBackupPercent?: unknown;
  }>(req);
  if (!Array.isArray(body.driveAccountIds) || body.driveAccountIds.length === 0) {
    throw badRequest("Select at least one Google Drive account");
  }
  const keepFreeNum = Number(body.keepFreeGb ?? 3);
  if (!Number.isFinite(keepFreeNum) || keepFreeNum < 0) throw badRequest("keepFreeGb must be a non-negative number");
  const keepFreeBytes = BigInt(Math.round(keepFreeNum * 1024 ** 3));
  let maxBackupBytes: bigint | null = null;
  if (body.maxBackupGb !== undefined && body.maxBackupGb !== null && body.maxBackupGb !== "") {
    const n = Number(body.maxBackupGb);
    if (!Number.isFinite(n) || n < 0) throw badRequest("maxBackupGb must be a non-negative number");
    maxBackupBytes = BigInt(Math.round(n * 1024 ** 3));
  }
  const maxBackupPercent =
    typeof body.maxBackupPercent === "number" && Number.isFinite(body.maxBackupPercent) && body.maxBackupPercent >= 1 && body.maxBackupPercent <= 100
      ? Math.round(body.maxBackupPercent)
      : null;

  const added = [];
  for (const driveAccountId of [...new Set(body.driveAccountIds)]) {
    if (typeof driveAccountId !== "string") continue;
    const m = await prisma.backupPoolMember.upsert({
      where: { repositoryId_driveAccountId: { repositoryId: id, driveAccountId } },
      // Preserve existing state (OFFLINE / DRAINING) when updating reserve limits on an existing member.
      update: { keepFreeBytes, maxBackupBytes, maxBackupPercent },
      create: { repositoryId: id, driveAccountId, keepFreeBytes, maxBackupBytes, maxBackupPercent, state: "ACTIVE" },
    });
    added.push(m);
  }
  await prisma.auditLog.create({
    data: { userId: owner.id, action: "BACKUP_POOL_UPDATED", details: { repoId: id, addedCount: added.length } },
  });
  return NextResponse.json(toJson({ members: added }), { status: 201 });
});

export const PATCH = route<Ctx>(async (req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const repo = await prisma.backupRepository.findUnique({ where: { id }, include: { poolMembers: true } });
  if (!repo) throw notFound("Backup repository not found");
  const body = await readJson<{
    driveAccountId?: unknown;
    driveAccountIds?: unknown;
    state?: unknown;
    keepFreeGb?: unknown;
    maxBackupGb?: unknown;
    maxBackupPercent?: unknown;
    priority?: unknown;
  }>(req);

  const ids = Array.isArray(body.driveAccountIds)
    ? body.driveAccountIds.filter((x): x is string => typeof x === "string")
    : typeof body.driveAccountId === "string"
      ? [body.driveAccountId]
      : [];
  if (ids.length === 0) throw badRequest("driveAccountId is required");

  const data: Record<string, unknown> = {};
  if (body.state !== undefined) {
    if (body.state === "DRAINING") {
      throw badRequest("Draining is managed automatically while a Drain job runs. Use the Drain button to migrate packs, or choose Active / Offline.");
    }
    if (body.state !== "ACTIVE" && body.state !== "OFFLINE") {
      throw badRequest("state must be ACTIVE or OFFLINE");
    }
    const drainingTarget = repo.poolMembers.find((m) => ids.includes(m.driveAccountId) && m.state === "DRAINING");
    if (drainingTarget) {
      throw conflict("Cannot change state manually while a Drain job is in progress for this Drive. Wait for draining to complete or cancel the run.");
    }
    data.state = body.state;
  }
  if (body.keepFreeGb !== undefined) {
    const n = Number(body.keepFreeGb);
    if (!Number.isFinite(n) || n < 0) throw badRequest("keepFreeGb must be a non-negative number");
    data.keepFreeBytes = BigInt(Math.round(n * 1024 ** 3));
  }
  if (body.maxBackupGb !== undefined) {
    if (body.maxBackupGb === null || body.maxBackupGb === "") data.maxBackupBytes = null;
    else {
      const n = Number(body.maxBackupGb);
      if (!Number.isFinite(n) || n < 0) throw badRequest("maxBackupGb must be a non-negative number");
      data.maxBackupBytes = BigInt(Math.round(n * 1024 ** 3));
    }
  }
  if (body.maxBackupPercent !== undefined) {
    if (body.maxBackupPercent === null || body.maxBackupPercent === "") data.maxBackupPercent = null;
    else {
      const n = Number(body.maxBackupPercent);
      if (!Number.isFinite(n)) throw badRequest("maxBackupPercent must be 1–100");
      data.maxBackupPercent = Math.max(1, Math.min(100, Math.round(n)));
    }
  }
  if (typeof body.priority === "number") data.priority = Math.round(body.priority);

  await prisma.backupPoolMember.updateMany({
    where: { repositoryId: id, driveAccountId: { in: ids } },
    data,
  });

  const activeCount = await prisma.backupPoolMember.count({ where: { repositoryId: id, state: "ACTIVE" } });
  const minRequired = minDrivesRequired(repo.redundancyMode, repo.parityShards);
  const recommendedCount = fullStripeWidth(repo.redundancyMode, repo.dataShards, repo.parityShards);
  let warning: string | null = null;
  if (activeCount < minRequired) {
    warning = `Only ${activeCount} Active Drive(s) remain — ${repo.redundancyMode} requires at least ${minRequired} Active Drive(s) for new backups.`;
  } else if (activeCount < recommendedCount) {
    warning = `${activeCount} Active Drive(s) remain (full stripes need ${recommendedCount}). New backups will wait or fail until enough Drives are Active.`;
  }

  return NextResponse.json({ updated: ids.length, activeCount, minRequired, recommendedCount, warning });
});

export const DELETE = route<Ctx>(async (req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const body = await readJson<{ driveAccountId?: unknown }>(req);
  if (typeof body.driveAccountId !== "string") throw badRequest("driveAccountId is required");

  const activeRun = await prisma.backupRun.count({
    where: { repositoryId: id, status: { in: ["PENDING", "RUNNING"] } },
  });
  if (activeRun > 0) {
    throw conflict("Wait for active backup or maintenance runs to finish before removing a pool member.");
  }
  const packs = await prisma.backupPack.count({ where: { repositoryId: id, driveAccountId: body.driveAccountId } });
  if (packs > 0) {
    throw conflict(`Cannot remove this Drive from the pool while it holds ${packs} backup pack(s). Click Drain first (or downgrade vault redundancy if no spare Drive exists).`);
  }

  const snaps = await prisma.backupSnapshot.findMany({
    where: { repositoryId: id, status: { in: ["COMPLETE", "DEGRADED"] } },
    select: { manifestDriveIds: true },
  });
  const manifestRefCount = snaps.filter(
    (s) => Array.isArray(s.manifestDriveIds) && (s.manifestDriveIds as unknown[]).includes(body.driveAccountId)
  ).length;

  await prisma.backupPoolMember.deleteMany({ where: { repositoryId: id, driveAccountId: body.driveAccountId } });
  const manifestWarning =
    manifestRefCount > 0
      ? `Removed from pool. Note: ${manifestRefCount} snapshot manifest copy/copies were stored on this Drive — run a backup soon to refresh manifest quorum across your remaining Drives.`
      : null;
  return NextResponse.json({ success: true, manifestRefCount, manifestWarning });
});
