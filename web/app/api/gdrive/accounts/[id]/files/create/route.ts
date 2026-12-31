/**
 * POST /api/gdrive/accounts/:id/files/create — create a new blank text/markdown file on Drive
 */
import { NextResponse } from "next/server";
import mime from "mime-types";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { refreshDriveQuota, uploadDriveContentSimple } from "@/lib/gdrive/client";
import { publish } from "@/lib/events";
import { isValidDriveId, validateDriveName } from "@/lib/gdrive/names";
import { serializeDriveFile } from "@/lib/gdrive/serialize";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "upload");
  const body = await readJson<{ parentId?: unknown; name?: unknown; content?: unknown }>(req);
  const parentId = typeof body.parentId === "string" && isValidDriveId(body.parentId) ? body.parentId : access.rootFolderId ?? "root";
  await assertInsideDriveRoot(access, parentId);
  let name: string;
  try {
    name = validateDriveName(body.name);
  } catch (e) {
    throw badRequest((e as Error).message);
  }
  const content = Buffer.from(typeof body.content === "string" ? body.content : "", "utf8");
  const mimeType = mime.lookup(name) || "text/plain";
  const created = await uploadDriveContentSimple(id, { parentId, name, mimeType, content });
  await prisma.auditLog.create({
    data: { userId: user.id, action: "GDRIVE_UPLOAD", details: { driveAccountId: id, fileId: created.id, name } },
  });
  void refreshDriveQuota(id).catch(() => {});
  void publish({ type: "changed", dirs: ["__gdrive__"], userId: user.id });
  return NextResponse.json({ file: serializeDriveFile(created, access) }, { status: 201 });
});
