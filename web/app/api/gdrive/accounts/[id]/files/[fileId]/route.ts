/**
 * GET   /api/gdrive/accounts/:id/files/:fileId — metadata details
 * PATCH /api/gdrive/accounts/:id/files/:fileId — rename, move, star/unstar
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest, forbidden } from "@/lib/http";
import { assertInsideDriveRoot, invalidateDriveAncestorCache, isInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { getDriveFile, updateDriveFileMeta } from "@/lib/gdrive/client";
import { isValidDriveId, validateDriveName } from "@/lib/gdrive/names";
import { serializeDriveFile } from "@/lib/gdrive/serialize";

type Ctx = { params: Promise<{ id: string; fileId: string }> };

export const GET = route<Ctx>(async (_req, { params }) => {
  const user = await requireUser();
  const { id, fileId } = await params;
  const access = await requireDrivePerm(user, id, "view");
  await assertInsideDriveRoot(access, fileId);
  const file = await getDriveFile(id, fileId);
  return NextResponse.json({ file: serializeDriveFile(file, access) });
});

export const PATCH = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id, fileId } = await params;
  const access = await requireDrivePerm(user, id, "edit");
  await assertInsideDriveRoot(access, fileId);

  const body = await readJson<{ name?: unknown; starred?: unknown; newParentId?: unknown; oldParentId?: unknown }>(req);
  const patch: { name?: string; starred?: boolean } = {};
  let opts: { addParents?: string[]; removeParents?: string[] } | undefined;

  if (body.name !== undefined) {
    try {
      patch.name = validateDriveName(body.name);
    } catch (e) {
      throw badRequest((e as Error).message);
    }
  }
  if (typeof body.starred === "boolean") patch.starred = body.starred;
  if (access.rootFolderId && fileId === access.rootFolderId && (body.name !== undefined || body.newParentId !== undefined)) {
    throw forbidden("Cannot rename or move your assigned Google Drive root folder");
  }
  if (body.newParentId !== undefined) {
    if (!isValidDriveId(body.newParentId)) throw badRequest("Invalid destination folder ID");
    if (body.newParentId === fileId) throw badRequest("Cannot move a folder into itself");
    await assertInsideDriveRoot(access, body.newParentId);
    // Prevent moving a folder into one of its own descendants (cycle check).
    if (await isInsideDriveRoot(id, fileId, body.newParentId)) {
      throw badRequest("Cannot move a folder into one of its own subfolders");
    }
    const current = await getDriveFile(id, fileId, "id,parents");
    const prevParent = typeof body.oldParentId === "string" && isValidDriveId(body.oldParentId) ? body.oldParentId : current.parents?.[0];
    if (access.rootFolderId && prevParent) await assertInsideDriveRoot(access, prevParent);
    opts = {
      addParents: [body.newParentId],
      ...(prevParent && prevParent !== body.newParentId ? { removeParents: [prevParent] } : {}),
    };
  }

  const updated = await updateDriveFileMeta(id, fileId, patch, opts);
  invalidateDriveAncestorCache(id, fileId);
  await prisma.auditLog.create({
    data: {
      userId: user.id,
      action: body.newParentId ? "GDRIVE_MOVE" : body.name ? "GDRIVE_RENAME" : "GDRIVE_EDIT",
      details: { driveAccountId: id, fileId, changed: Object.keys(body) },
    },
  });
  return NextResponse.json({ file: serializeDriveFile(updated, access) });
});
