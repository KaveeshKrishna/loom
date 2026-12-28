/**
 * POST /api/gdrive/accounts/:id/refresh-quota — refresh live Google Drive storageQuota.
 */
import { NextResponse } from "next/server";
import { route, requireUser, toJson } from "@/lib/http";
import { requireDrivePerm } from "@/lib/gdrive/permissions";
import { refreshDriveQuota } from "@/lib/gdrive/client";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (_req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "view");
  if (!access.isOwner && !access.isCreator && access.rootFolderId) {
    return NextResponse.json({ ok: true, masked: true });
  }
  const quota = await refreshDriveQuota(id);
  return NextResponse.json(
    toJson({
      quota: {
        limitBytes: quota.limit?.toString() ?? null,
        usedBytes: quota.usage.toString(),
        driveUsedBytes: quota.usageInDrive.toString(),
        trashBytes: quota.usageInDriveTrash.toString(),
      },
    })
  );
});
