/**
 * POST   /api/gdrive/accounts/:id/trash — move Drive item(s) to Google Drive Trash & refresh quota
 * DELETE /api/gdrive/accounts/:id/trash — empty entire personal Google Drive Trash (full-account only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest, forbidden, toJson } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { emptyDriveTrash, refreshDriveQuota, updateDriveFileMeta } from "@/lib/gdrive/client";
import { publish } from "@/lib/events";

type Ctx = { params: Promise<{ id: string }> };

function serializeQuota(q: Awaited<ReturnType<typeof refreshDriveQuota>> | null) {
  if (!q) return null;
  return {
    limitBytes: q.limit?.toString() ?? null,
    usedBytes: q.usage.toString(),
    driveUsedBytes: q.usageInDrive.toString(),
    trashBytes: q.usageInDriveTrash.toString(),
  };
}

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "delete");
  const { fileIds } = await readJson<{ fileIds?: unknown }>(req);
  if (!Array.isArray(fileIds) || fileIds.length === 0) throw badRequest("fileIds must be a non-empty array");

  const done: string[] = [];
  const failed: { fileId: string; error: string }[] = [];
  for (const fid of [...new Set(fileIds)]) {
    if (typeof fid !== "string") continue;
    try {
      await assertInsideDriveRoot(access, fid);
      if (access.rootFolderId && fid === access.rootFolderId) throw badRequest("Cannot delete your assigned root folder");
      await updateDriveFileMeta(id, fid, { trashed: true });
      done.push(fid);
    } catch (e) {
      failed.push({ fileId: fid, error: (e as Error)?.message ?? "Failed to trash item" });
    }
  }

  let quota = null;
  if (done.length > 0) {
    await prisma.auditLog.create({
      data: { userId: user.id, action: "GDRIVE_TRASH", details: { driveAccountId: id, fileIds: done, failedCount: failed.length } },
    });
    quota = serializeQuota(await refreshDriveQuota(id).catch(() => null));
    void publish({ type: "changed", dirs: ["__gdrive__"], userId: user.id });
  }
  if (done.length === 0 && failed.length > 0) {
    return NextResponse.json(toJson({ error: failed[0].error, trashed: done, failed }), { status: 502 });
  }
  return NextResponse.json(toJson({ trashed: done, failed, quota }));
});

export const DELETE = route<Ctx>(async (_req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "delete");
  if (access.rootFolderId) {
    throw forbidden("Scoped accounts cannot empty the entire Google Drive Trash. Delete items individually.");
  }
  await emptyDriveTrash(id);
  await prisma.auditLog.create({
    data: { userId: user.id, action: "GDRIVE_EMPTY_TRASH", details: { driveAccountId: id } },
  });
  const quota = serializeQuota(await refreshDriveQuota(id).catch(() => null));
  void publish({ type: "changed", dirs: ["__gdrive__"], userId: user.id });
  return NextResponse.json(toJson({ emptied: true, quota }));
});
