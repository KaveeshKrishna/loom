/**
 * PATCH  /api/backups/snapshots/:id — lock/unlock or edit note on a snapshot (Owner only).
 * DELETE /api/backups/snapshots/:id — delete an individual snapshot & optionally queue GC (Owner only).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict, notFound, toJson } from "@/lib/http";
import { notifyScanner } from "@/lib/jobs";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const existing = await prisma.backupSnapshot.findUnique({ where: { id } });
  if (!existing) throw notFound("Snapshot not found");
  const body = await readJson<{ isLocked?: unknown; note?: unknown }>(req);
  const data: Record<string, unknown> = {};
  if (typeof body.isLocked === "boolean") data.isLocked = body.isLocked;
  if (body.note !== undefined) {
    if (body.note === null || body.note === "") data.note = null;
    else if (typeof body.note === "string") data.note = body.note.trim().slice(0, 200);
    else throw badRequest("note must be a string");
  }
  const updated = await prisma.backupSnapshot.update({ where: { id }, data });
  await prisma.auditLog.create({
    data: { userId: owner.id, action: "BACKUP_SNAPSHOT_UPDATED", details: { snapshotId: id, changed: Object.keys(data) } },
  });
  return NextResponse.json(toJson({ snapshot: updated }));
});

export const DELETE = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const existing = await prisma.backupSnapshot.findUnique({ where: { id } });
  if (!existing) throw notFound("Snapshot not found");
  const force = req.nextUrl.searchParams.get("force") === "1";
  if (existing.isLocked && !force) {
    throw conflict("This snapshot is locked. Unlock it before deleting.");
  }
  const activeRun = await prisma.backupRun.count({
    where: { snapshotId: id, status: { in: ["PENDING", "RUNNING", "PAUSED"] } },
  });
  if (activeRun > 0) {
    throw conflict("Cannot delete a snapshot while a backup or restore job is actively using or paused on it.");
  }
  const hasManifests = Array.isArray(existing.manifestFileIds) && existing.manifestFileIds.length > 0;
  // Mark PRUNED (instead of hard-deleting) when manifest files need Drive GC cleanup so they aren't leaked!
  if (hasManifests) {
    await prisma.$transaction([
      prisma.backupSnapshotEntry.deleteMany({ where: { snapshotId: id } }),
      prisma.backupSnapshot.update({ where: { id }, data: { status: "PRUNED", isLocked: false } }),
      prisma.auditLog.create({
        data: { userId: owner.id, action: "BACKUP_SNAPSHOT_DELETED", details: { snapshotId: id, repositoryId: existing.repositoryId, status: existing.status, markedPrunedForGc: true } },
      }),
    ]);
  } else {
    await prisma.$transaction([
      prisma.backupSnapshot.delete({ where: { id } }),
      prisma.auditLog.create({
        data: { userId: owner.id, action: "BACKUP_SNAPSHOT_DELETED", details: { snapshotId: id, repositoryId: existing.repositoryId, status: existing.status } },
      }),
    ]);
  }
  const runGc = req.nextUrl.searchParams.get("gc") !== "0" && (existing.status === "COMPLETE" || existing.status === "DEGRADED" || existing.status === "PRUNED");
  let gcQueued = false;
  if (runGc) {
    const busy = await prisma.backupRun.count({ where: { repositoryId: existing.repositoryId, status: { in: ["PENDING", "RUNNING", "PAUSED"] } } });
    if (busy === 0) {
      await prisma.backupRun.create({
        data: { repositoryId: existing.repositoryId, kind: "GC", status: "PENDING", requestedBy: owner.id, payload: { trigger: "snapshot-delete" } },
      });
      await notifyScanner();
      gcQueued = true;
    }
  }
  return NextResponse.json({ success: true, gcQueued });
});
