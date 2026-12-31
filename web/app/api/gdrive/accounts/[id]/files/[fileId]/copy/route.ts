/**
 * POST /api/gdrive/accounts/:id/files/:fileId/copy — duplicate/copy within the same Drive account.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { copyDriveFile, getDriveFile, refreshDriveQuota } from "@/lib/gdrive/client";
import { publish } from "@/lib/events";
import { isValidDriveId, validateDriveName } from "@/lib/gdrive/names";
import { serializeDriveFile } from "@/lib/gdrive/serialize";

type Ctx = { params: Promise<{ id: string; fileId: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id, fileId } = await params;
  const access = await requireDrivePerm(user, id, "edit");
  await requireDrivePerm(user, id, "upload");
  await assertInsideDriveRoot(access, fileId);

  const body = await readJson<{ name?: unknown; parentId?: unknown }>(req);
  const src = await getDriveFile(id, fileId, "id,name,parents");
  const parentId = typeof body.parentId === "string" && isValidDriveId(body.parentId) ? body.parentId : src.parents?.[0] ?? access.rootFolderId ?? "root";
  await assertInsideDriveRoot(access, parentId);
  let name = `${src.name} (copy)`;
  if (body.name !== undefined) {
    try {
      name = validateDriveName(body.name);
    } catch (e) {
      throw badRequest((e as Error).message);
    }
  }

  const copied = await copyDriveFile(id, fileId, { name, parentId });
  await prisma.auditLog.create({
    data: { userId: user.id, action: "GDRIVE_COPY", details: { driveAccountId: id, srcId: fileId, destId: copied.id } },
  });
  void refreshDriveQuota(id).catch(() => {});
  void publish({ type: "changed", dirs: ["__gdrive__"], userId: user.id });
  return NextResponse.json({ file: serializeDriveFile(copied, access) }, { status: 201 });
});
