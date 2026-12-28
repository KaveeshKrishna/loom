/**
 * PATCH /api/backups/snapshots/:id — lock/unlock a snapshot so auto-prune GFS
 * never deletes it (Owner only).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, notFound, toJson } from "@/lib/http";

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
