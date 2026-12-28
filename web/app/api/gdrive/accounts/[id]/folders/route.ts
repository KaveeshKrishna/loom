/**
 * POST /api/gdrive/accounts/:id/folders — create folder (supports `ifExists: "reuse"` for idempotent folder uploads)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { createDriveFolder } from "@/lib/gdrive/client";
import { isValidDriveId, validateDriveName } from "@/lib/gdrive/names";
import { serializeDriveFile } from "@/lib/gdrive/serialize";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "upload");
  const body = await readJson<{ parentId?: unknown; name?: unknown; ifExists?: unknown; batchId?: unknown }>(req);
  const parentId = typeof body.parentId === "string" && isValidDriveId(body.parentId) ? body.parentId : access.rootFolderId ?? "root";
  await assertInsideDriveRoot(access, parentId);
  let name: string;
  try {
    name = validateDriveName(body.name);
  } catch (e) {
    throw badRequest((e as Error).message);
  }
  const ifExists = body.ifExists === "reuse" ? "reuse" : "create";
  const { file, reused } = await createDriveFolder(id, parentId, name, ifExists);
  if (!reused) {
    if (typeof body.batchId === "string" && body.batchId.trim()) {
      await prisma.gDriveBatchArtifact.create({
        data: {
          driveAccountId: id,
          userId: user.id,
          batchId: body.batchId.trim().slice(0, 80),
          kind: "FOLDER",
          driveFileId: file.id,
        },
      });
    }
    await prisma.auditLog.create({
      data: { userId: user.id, action: "GDRIVE_MKDIR", details: { driveAccountId: id, parentId, name, folderId: file.id } },
    });
  }
  return NextResponse.json({ folder: serializeDriveFile(file, access), reused }, { status: reused ? 200 : 201 });
});
