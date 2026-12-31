/**
 * POST /api/gdrive/accounts/:id/delete — permanently delete Drive item(s) & refresh quota
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest, toJson } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { deleteDriveFilePermanent, refreshDriveQuota } from "@/lib/gdrive/client";
import { publish } from "@/lib/events";

type Ctx = { params: Promise<{ id: string }> };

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
      await deleteDriveFilePermanent(id, fid);
      done.push(fid);
    } catch (e) {
      failed.push({ fileId: fid, error: (e as Error)?.message ?? "Failed to permanently delete item" });
    }
  }

  let quota = null;
  if (done.length > 0) {
    await prisma.auditLog.create({
      data: { userId: user.id, action: "GDRIVE_DELETE_PERMANENT", details: { driveAccountId: id, fileIds: done, failedCount: failed.length } },
    });
    const q = await refreshDriveQuota(id).catch(() => null);
    if (q) {
      quota = {
        limitBytes: q.limit?.toString() ?? null,
        usedBytes: q.usage.toString(),
        driveUsedBytes: q.usageInDrive.toString(),
        trashBytes: q.usageInDriveTrash.toString(),
      };
    }
    void publish({ type: "changed", dirs: ["__gdrive__"], userId: user.id });
  }
  if (done.length === 0 && failed.length > 0) {
    return NextResponse.json(toJson({ error: failed[0].error, deleted: done, failed }), { status: 502 });
  }
  return NextResponse.json(toJson({ deleted: done, failed, quota }));
});
