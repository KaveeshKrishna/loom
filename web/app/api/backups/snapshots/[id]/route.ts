/**
 * PATCH  /api/backups/snapshots/:id — lock/unlock or edit note on a snapshot (Owner only).
 * DELETE /api/backups/snapshots/:id — delete an individual snapshot & optionally queue immediate
 *         Google Drive cleanup (`deleteDriveData: true` / `?gc=1`) even while another run is active.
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

  // Determine explicit Drive cleanup choice (query `?gc=1|0` or JSON body `{ deleteDriveData }`).
  const gcParam = req.nextUrl.searchParams.get("gc");
  let bodyDeleteDrive: boolean | undefined;
  const ct = req.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) {
    const body = await readJson<{ deleteDriveData?: unknown }>(req).catch(() => ({} as { deleteDriveData?: unknown }));
    if (typeof body.deleteDriveData === "boolean") bodyDeleteDrive = body.deleteDriveData;
  }
  const defaultGc = existing.status === "COMPLETE" || existing.status === "DEGRADED" || existing.status === "PRUNED";
  const wantsGc = bodyDeleteDrive !== undefined ? bodyDeleteDrive : gcParam !== null ? gcParam !== "0" : defaultGc;

  const hasManifests = Array.isArray(existing.manifestFileIds) && existing.manifestFileIds.length > 0;
  let gcQueued = false;
  let gcWaitingBehindActive = false;
  let gcRunId: string | null = null;

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "backup_repositories" WHERE id = ${existing.repositoryId} FOR UPDATE`;
    const activeRun = await tx.backupRun.count({
      where: {
        repositoryId: existing.repositoryId,
        status: { in: ["PENDING", "RUNNING", "PAUSED"] },
        OR: [{ snapshotId: id }, { payload: { path: ["resumeSnapshotId"], equals: id } }],
      },
    });
    if (activeRun > 0) {
      throw conflict("Cannot delete a snapshot while a backup or restore job is actively using or paused on it.");
    }
    if (hasManifests) {
      await tx.backupSnapshotEntry.deleteMany({ where: { snapshotId: id } });
      await tx.backupFileCheckpoint.deleteMany({ where: { snapshotId: id } });
      await tx.backupSnapshot.update({ where: { id }, data: { status: "PRUNED", isLocked: false } });
    } else {
      await tx.backupSnapshot.delete({ where: { id } });
    }
    await tx.auditLog.create({
      data: {
        userId: owner.id,
        action: "BACKUP_SNAPSHOT_DELETED",
        details: {
          snapshotId: id,
          repositoryId: existing.repositoryId,
          status: existing.status,
          deleteDriveData: wantsGc,
          markedPrunedForGc: hasManifests,
        },
      },
    });
    if (wantsGc) {
      // Coalesce into an already-queued PENDING GC run for this vault so deleting
      // multiple snapshots runs one clean sweep instead of N duplicate runs.
      const existingPendingGc = await tx.backupRun.findFirst({
        where: { repositoryId: existing.repositoryId, kind: "GC", status: "PENDING" },
        orderBy: { createdAt: "asc" },
      });
      if (existingPendingGc) {
        const prev = (existingPendingGc.payload ?? {}) as Record<string, unknown>;
        const prevIds = Array.isArray(prev.deletedSnapshotIds)
          ? prev.deletedSnapshotIds.filter((x): x is string => typeof x === "string")
          : typeof prev.deletedSnapshotId === "string"
            ? [prev.deletedSnapshotId]
            : [];
        const deletedSnapshotIds = [...new Set([...prevIds, id])].slice(-200);
        await tx.backupRun.update({
          where: { id: existingPendingGc.id },
          data: { payload: { ...prev, trigger: "snapshot-delete", deletedSnapshotIds } as object },
        });
        const otherNonGc = await tx.backupRun.count({
          where: {
            repositoryId: existing.repositoryId,
            id: { not: existingPendingGc.id },
            status: { in: ["PENDING", "RUNNING", "PAUSED"] },
          },
        });
        gcQueued = true;
        gcWaitingBehindActive = otherNonGc > 0;
        gcRunId = existingPendingGc.id;
      } else {
        const otherActive = await tx.backupRun.count({
          where: { repositoryId: existing.repositoryId, status: { in: ["PENDING", "RUNNING", "PAUSED"] } },
        });
        // Always queue a GC run when requested — if another job is active, it waits in PENDING and runs right after!
        const gcRun = await tx.backupRun.create({
          data: {
            repositoryId: existing.repositoryId,
            kind: "GC",
            status: "PENDING",
            requestedBy: owner.id,
            payload: { trigger: "snapshot-delete", deletedSnapshotIds: [id] },
          },
        });
        gcQueued = true;
        gcWaitingBehindActive = otherActive > 0;
        gcRunId = gcRun.id;
      }
    }
  });

  if (gcQueued) await notifyScanner();
  return NextResponse.json({ success: true, gcQueued, gcWaitingBehindActive, gcRunId });
});
