/**
 * POST /api/gdrive/accounts/:id/files/:fileId/copy — duplicate/copy within the same Drive account.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { copyDriveFile, getDriveFile } from "@/lib/gdrive/client";
import { isValidDriveId, validateDriveName } from "@/lib/gdrive/names";
import { serializeDriveFile } from "@/lib/gdrive/serialize";

type Ctx = { params: Promise<{ id: string; fileId: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id, fileId } = await params;
  const access = await requireDrivePerm(user, id, "edit");
  await assertInsideDriveRoot(access, fileId);

  const body = await readJson<{ name?: unknown; parentId?: unknown }>(req);
  const src = await getDriveFile(id, fileId, "id,name,parents");
  const parentId = typeof body.parentId === "string" && isValidDriveId(body.parentId) ? body.parentId : src.parents?.[0] ?? access.rootFolderId ?? "root";
  await assertInsideDriveRoot(access, parentId);
  const name = body.name !== undefined ? validateDriveName(body.name) : `${src.name} (copy)`;

  const copied = await copyDriveFile(id, fileId, { name, parentId });
  await prisma.auditLog.create({
    data: { userId: user.id, action: "GDRIVE_COPY", details: { driveAccountId: id, srcId: fileId, destId: copied.id } },
  });
  return NextResponse.json({ file: serializeDriveFile(copied, access) }, { status: 201 });
});
