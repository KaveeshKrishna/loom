/**
 * GET /api/gdrive/accounts/:id/files/:fileId/content — read text/code/Markdown (≤ 5 MB)
 * PUT /api/gdrive/accounts/:id/files/:fileId/content — save with modifiedTime conflict detection (409)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest, conflict } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { getDriveFile, resolveShortcutIfNeeded, streamDriveMedia, uploadDriveContentSimple } from "@/lib/gdrive/client";
import { isLmencName } from "@/lib/gdrive/e2e-file";
import { isGoogleWorkspaceFile } from "@/lib/gdrive/names";

type Ctx = { params: Promise<{ id: string; fileId: string }> };
const MAX_TEXT_BYTES = 5 * 1024 * 1024;

export const GET = route<Ctx>(async (_req, { params }) => {
  const user = await requireUser();
  const { id, fileId } = await params;
  const access = await requireDrivePerm(user, id, "view");
  await assertInsideDriveRoot(access, fileId);

  const raw = await getDriveFile(id, fileId);
  const file = await resolveShortcutIfNeeded(id, raw);
  if (file.id !== fileId) await assertInsideDriveRoot(access, file.id);
  if (isLmencName(file.name)) {
    throw badRequest("Encrypted files cannot be edited directly in the text editor.");
  }
  const isGDoc = isGoogleWorkspaceFile(file.mimeType);
  if (!isGDoc && Number(file.size ?? "0") > MAX_TEXT_BYTES) {
    throw badRequest("This text file is larger than 5 MB. Download it to edit locally.");
  }

  const res = await streamDriveMedia(id, file.id, {
    exportMime: isGDoc ? (file.mimeType === "application/vnd.google-apps.spreadsheet" ? "text/csv" : "text/plain") : null,
  });
  if (!res.ok) throw badRequest("Unable to read text content from Google Drive");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_TEXT_BYTES) throw badRequest("File exceeds 5 MB editor limit");

  return NextResponse.json({
    content: buf.toString("utf8"),
    version: file.modifiedTime ?? file.md5Checksum ?? "0",
    editable: access.canEdit && !isGDoc,
  });
});

export const PUT = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id, fileId } = await params;
  const access = await requireDrivePerm(user, id, "edit");
  await assertInsideDriveRoot(access, fileId);

  const body = await readJson<{ content?: unknown; baseVersion?: unknown }>(req);
  if (typeof body.content !== "string") throw badRequest("content must be a string");
  const buf = Buffer.from(body.content, "utf8");
  if (buf.length > MAX_TEXT_BYTES) throw badRequest("Text content exceeds 5 MB limit");

  const raw = await getDriveFile(id, fileId);
  const current = await resolveShortcutIfNeeded(id, raw);
  if (current.id !== fileId) await assertInsideDriveRoot(access, current.id);
  if (isLmencName(current.name)) {
    throw badRequest("Encrypted files cannot be overwritten as plain text.");
  }
  if (isGoogleWorkspaceFile(current.mimeType)) {
    throw badRequest("Native Google Docs/Sheets must be edited in Google Drive.");
  }
  const curVersion = current.modifiedTime ?? current.md5Checksum ?? "0";
  if (typeof body.baseVersion === "string" && body.baseVersion && body.baseVersion !== curVersion) {
    throw conflict("This file was modified on Google Drive after you opened it.");
  }

  const updated = await uploadDriveContentSimple(id, {
    fileId: current.id,
    name: current.name,
    mimeType: current.mimeType || "text/plain",
    content: buf,
  });

  await prisma.auditLog.create({
    data: { userId: user.id, action: "GDRIVE_EDIT", details: { driveAccountId: id, fileId, name: current.name, size: buf.length } },
  });
  return NextResponse.json({ version: updated.modifiedTime ?? updated.md5Checksum ?? "0" });
});
