/**
 * GET    /api/backups/repos/:id — repository details (Owner only)
 * PATCH  /api/backups/repos/:id — update settings (name, description, strategy, compression)
 * DELETE /api/backups/repos/:id — delete repository metadata (Owner only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, notFound, toJson } from "@/lib/http";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (_req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const repo = await prisma.backupRepository.findUnique({
    where: { id },
    include: {
      poolMembers: { include: { driveAccount: { select: { id: true, label: true, email: true, color: true, status: true, quotaLimitBytes: true, quotaUsedBytes: true, uploadedBytes24h: true, uploadedWindowResetAt: true, lastSuccessAt: true } } } },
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

export const DELETE = route<Ctx>(async (_req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const repo = await prisma.backupRepository.findUnique({ where: { id } });
  if (!repo) throw notFound("Backup repository not found");
  await prisma.$transaction([
    prisma.backupRepository.delete({ where: { id } }),
    prisma.auditLog.create({ data: { userId: owner.id, action: "BACKUP_REPO_DELETED", details: { repoId: id, name: repo.name } } }),
  ]);
  return NextResponse.json({ success: true });
});
