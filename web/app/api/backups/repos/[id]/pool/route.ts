/**
 * POST   /api/backups/repos/:id/pool — add or bulk-add Google Drive accounts with reserve caps
 * PATCH  /api/backups/repos/:id/pool — update member reserve/cap/state (ACTIVE | DRAINING | OFFLINE)
 * DELETE /api/backups/repos/:id/pool — remove a pool member (blocked if it still holds backup packs!)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict, toJson } from "@/lib/http";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const body = await readJson<{
    driveAccountIds?: unknown;
    keepFreeGb?: unknown;
    maxBackupGb?: unknown;
    maxBackupPercent?: unknown;
  }>(req);
  if (!Array.isArray(body.driveAccountIds) || body.driveAccountIds.length === 0) {
    throw badRequest("Select at least one Google Drive account");
  }
  const keepFreeBytes = BigInt(Math.max(0, Math.round(Number(body.keepFreeGb ?? 3) * 1024 ** 3)));
  const maxBackupBytes =
    body.maxBackupGb !== undefined && body.maxBackupGb !== null && body.maxBackupGb !== ""
      ? BigInt(Math.max(0, Math.round(Number(body.maxBackupGb) * 1024 ** 3)))
      : null;
  const maxBackupPercent =
    typeof body.maxBackupPercent === "number" && body.maxBackupPercent >= 1 && body.maxBackupPercent <= 100
      ? Math.round(body.maxBackupPercent)
      : null;

  const added = [];
  for (const driveAccountId of [...new Set(body.driveAccountIds)]) {
    if (typeof driveAccountId !== "string") continue;
    const m = await prisma.backupPoolMember.upsert({
      where: { repositoryId_driveAccountId: { repositoryId: id, driveAccountId } },
      update: { keepFreeBytes, maxBackupBytes, maxBackupPercent, state: "ACTIVE" },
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
  if (body.state === "ACTIVE" || body.state === "DRAINING" || body.state === "OFFLINE") data.state = body.state;
  if (body.keepFreeGb !== undefined) data.keepFreeBytes = BigInt(Math.max(0, Math.round(Number(body.keepFreeGb) * 1024 ** 3)));
  if (body.maxBackupGb !== undefined) {
    data.maxBackupBytes =
      body.maxBackupGb === null || body.maxBackupGb === "" ? null : BigInt(Math.max(0, Math.round(Number(body.maxBackupGb) * 1024 ** 3)));
  }
  if (body.maxBackupPercent !== undefined) {
    data.maxBackupPercent =
      body.maxBackupPercent === null || body.maxBackupPercent === ""
        ? null
        : Math.max(1, Math.min(100, Math.round(Number(body.maxBackupPercent))));
  }
  if (typeof body.priority === "number") data.priority = Math.round(body.priority);

  await prisma.backupPoolMember.updateMany({
    where: { repositoryId: id, driveAccountId: { in: ids } },
    data,
  });
  return NextResponse.json({ updated: ids.length });
});

export const DELETE = route<Ctx>(async (req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const body = await readJson<{ driveAccountId?: unknown }>(req);
  if (typeof body.driveAccountId !== "string") throw badRequest("driveAccountId is required");

  const packs = await prisma.backupPack.count({ where: { repositoryId: id, driveAccountId: body.driveAccountId } });
  if (packs > 0) {
    throw conflict(`Cannot remove this Drive from the pool while it holds ${packs} backup pack(s). Set it to DRAINING and run Drain first.`);
  }
  await prisma.backupPoolMember.deleteMany({ where: { repositoryId: id, driveAccountId: body.driveAccountId } });
  return NextResponse.json({ success: true });
});
