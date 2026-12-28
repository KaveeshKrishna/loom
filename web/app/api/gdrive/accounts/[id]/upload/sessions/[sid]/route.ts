/**
 * GET    /api/gdrive/accounts/:id/upload/sessions/:sid — query committed byte offset (308 recovery)
 * PUT    /api/gdrive/accounts/:id/upload/sessions/:sid?offset=N — relay 256 KiB-aligned chunk to Drive
 * DELETE /api/gdrive/accounts/:id/upload/sessions/:sid — cancel upload session
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, badRequest, forbidden, notFound } from "@/lib/http";
import { requireDrivePerm } from "@/lib/gdrive/permissions";
import { decryptSecret } from "@/lib/gdrive/crypto";
import { putResumableChunk, queryResumableOffset } from "@/lib/gdrive/client";
import { serializeDriveFile } from "@/lib/gdrive/serialize";

type Ctx = { params: Promise<{ id: string; sid: string }> };

async function loadOwnedSession(userId: string, isOwner: boolean, accountId: string, sid: string) {
  const s = await prisma.gDriveUploadSession.findFirst({ where: { id: sid, driveAccountId: accountId } });
  if (!s) throw notFound("Upload session not found");
  if (!isOwner && s.userId !== userId) throw forbidden("Upload session belongs to another user");
  return s;
}

export const GET = route<Ctx>(async (_req, { params }) => {
  const user = await requireUser();
  const { id, sid } = await params;
  await requireDrivePerm(user, id, "upload");
  const s = await loadOwnedSession(user.id, user.role === "OWNER", id, sid);
  const uri = decryptSecret(s.resumableUriEnc, "gdrive-resumable-uri");
  if (!uri) throw badRequest("Upload session URI unreadable");
  const offset = s.status === "COMPLETED" ? Number(s.size) : await queryResumableOffset(id, uri, Number(s.size));
  return NextResponse.json({
    sessionId: s.id,
    status: s.status,
    received: offset,
    size: Number(s.size),
    resultFileId: s.resultFileId,
  });
});

export const PUT = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id, sid } = await params;
  const access = await requireDrivePerm(user, id, "upload");
  const s = await loadOwnedSession(user.id, user.role === "OWNER", id, sid);
  if (s.status !== "ACTIVE") throw badRequest(`Upload session is ${s.status.toLowerCase()}`);

  const offsetParam = req.nextUrl.searchParams.get("offset");
  const offset = offsetParam == null ? Number(s.received) : parseInt(offsetParam, 10);
  if (!Number.isFinite(offset) || offset < 0) throw badRequest("Invalid offset");

  const uri = decryptSecret(s.resumableUriEnc, "gdrive-resumable-uri");
  if (!uri) throw badRequest("Upload session expired");

  const buf = Buffer.from(await req.arrayBuffer());
  const total = Number(s.size);
  const result = await putResumableChunk(id, uri, {
    data: buf,
    start: offset,
    total,
    mimeType: s.mimeType,
  });

  if (result.done) {
    await prisma.gDriveUploadSession.update({
      where: { id: s.id },
      data: { status: "COMPLETED", received: BigInt(total), resultFileId: result.file.id },
    });
    await prisma.auditLog.create({
      data: { userId: user.id, action: "GDRIVE_UPLOAD", details: { driveAccountId: id, fileId: result.file.id, name: s.name, size: total } },
    });
    return NextResponse.json({ done: true, received: total, file: serializeDriveFile(result.file, access) });
  }

  await prisma.gDriveUploadSession.update({
    where: { id: s.id },
    data: { received: BigInt(result.committedEnd) },
  });
  return NextResponse.json({ done: false, received: result.committedEnd });
});

export const DELETE = route<Ctx>(async (_req, { params }) => {
  const user = await requireUser();
  const { id, sid } = await params;
  await requireDrivePerm(user, id, "upload");
  const s = await loadOwnedSession(user.id, user.role === "OWNER", id, sid);
  await prisma.gDriveUploadSession.update({ where: { id: s.id }, data: { status: "CANCELLED" } });
  return NextResponse.json({ success: true });
});
