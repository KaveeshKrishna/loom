/**
 * POST /api/gdrive/accounts/:id/trash — move Drive item(s) to Google Drive Trash
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { updateDriveFileMeta } from "@/lib/gdrive/client";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "delete");
  const { fileIds } = await readJson<{ fileIds?: unknown }>(req);
  if (!Array.isArray(fileIds) || fileIds.length === 0) throw badRequest("fileIds must be a non-empty array");

  const done: string[] = [];
  for (const fid of fileIds) {
    if (typeof fid !== "string") continue;
    await assertInsideDriveRoot(access, fid);
    if (access.rootFolderId && fid === access.rootFolderId) throw badRequest("Cannot delete your assigned root folder");
    await updateDriveFileMeta(id, fid, { trashed: true });
    done.push(fid);
  }
  await prisma.auditLog.create({
    data: { userId: user.id, action: "GDRIVE_TRASH", details: { driveAccountId: id, fileIds: done } },
  });
  return NextResponse.json({ trashed: done });
});
