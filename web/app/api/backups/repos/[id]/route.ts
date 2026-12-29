/**
 * GET    /api/backups/repos/:id — repository details (Owner only)
 * PATCH  /api/backups/repos/:id — update settings (name, description, strategy, compression)
 * DELETE /api/backups/repos/:id?deleteDriveFiles=1 — delete vault metadata & optionally remove `.loom-backup/repo-<id>/` from Drive (Owner only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, conflict, notFound, toJson } from "@/lib/http";
import { deleteDriveFilePermanent } from "@/lib/gdrive/client";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (_req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const repo = await prisma.backupRepository.findUnique({
    where: { id },
    include: {
      poolMembers: { include: { driveAccount: { select: { id: true, label: true, email: true, avatarUrl: true, color: true, status: true, quotaLimitBytes: true, quotaUsedBytes: true, uploadedBytes24h: true, uploadedWindowResetAt: true, lastSuccessAt: true } } } },
      policies: true,
      _count: { select: { snapshots: true, packs: true, stripes: true, chunks: true } },
    },
  });
  if (!repo) throw notFound("Backup repository not found");
  const { wrappedDekPassphraseEnc: _a, wrappedDekServerEnc: _b, salt: _c, recoveryKeyHash: _d, ...safe } = repo;
  void _a; void _b; void _c; void _d;
  return NextResponse.json(toJson({ repo: safe }));
});

export const PATCH = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const body = await readJson<Record<string, unknown>>(req);
  const data: Record<string, unknown> = {};
  if (typeof body.name === "string" && body.name.trim()) data.name = body.name.trim().slice(0, 80);
  if (typeof body.description === "string") data.description = body.description.trim().slice(0, 240);
  if (body.compressionCodec === "zstd" || body.compressionCodec === "none") data.compressionCodec = body.compressionCodec;
  if (body.placementStrategy === "WEIGHTED_HEADROOM" || body.placementStrategy === "BALANCED" || body.placementStrategy === "SEQUENTIAL") {
    data.placementStrategy = body.placementStrategy;
  }
  const updated = await prisma.backupRepository.update({ where: { id }, data });
  await prisma.auditLog.create({ data: { userId: owner.id, action: "BACKUP_REPO_UPDATED", details: { repoId: id, changed: Object.keys(data) } } });
  const { wrappedDekPassphraseEnc: _a, wrappedDekServerEnc: _b, salt: _c, recoveryKeyHash: _d, ...safe } = updated;
  void _a; void _b; void _c; void _d;
  return NextResponse.json(toJson({ repo: safe }));
});

export const DELETE = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const deleteDriveFiles = req.nextUrl.searchParams.get("deleteDriveFiles") === "1";
  const repo = await prisma.backupRepository.findUnique({ where: { id }, include: { poolMembers: true } });
  if (!repo) throw notFound("Backup repository not found");

  const activeRuns = await prisma.backupRun.count({ where: { repositoryId: id, status: { in: ["PENDING", "RUNNING", "PAUSED"] } } });
  if (activeRuns > 0) throw conflict("Cancel or wait for active/paused backup or maintenance runs before deleting this vault.");

  let driveCleanupErrors = 0;
  let driveFilesDeleted = 0;
  if (deleteDriveFiles) {
    // Delete the repo-<id> folder on each pooled Drive (which deletes all packs & manifests inside it cleanly).
    const folderTargets = repo.poolMembers.filter((m) => m.driveBackupFolderId);
    for (const m of folderTargets) {
      try {
        await deleteDriveFilePermanent(m.driveAccountId, m.driveBackupFolderId!);
        driveFilesDeleted++;
      } catch {
        driveCleanupErrors++;
      }
    }
    // Fallback for any packs created without a stored driveBackupFolderId.
    if (folderTargets.length === 0) {
      const packs = await prisma.backupPack.findMany({ where: { repositoryId: id }, select: { driveAccountId: true, driveFileId: true } });
      for (const p of packs) {
        await deleteDriveFilePermanent(p.driveAccountId, p.driveFileId).then(() => driveFilesDeleted++, () => driveCleanupErrors++);
      }
    }
  }

  await prisma.$transaction([
    prisma.backupRepository.delete({ where: { id } }),
    prisma.auditLog.create({
      data: {
        userId: owner.id,
        action: "BACKUP_REPO_DELETED",
        details: { repoId: id, name: repo.name, deleteDriveFiles, driveFilesDeleted, driveCleanupErrors },
      },
    }),
  ]);
  return NextResponse.json({ success: true, driveFilesDeleted, driveCleanupErrors });
});
