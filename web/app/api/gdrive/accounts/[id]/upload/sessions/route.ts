/**
 * POST /api/gdrive/accounts/:id/upload/sessions — initiate a proxy-safe Google Drive
 * resumable upload session (returns Loom session ID, NEVER the raw Google URI).
 */
import { NextResponse } from "next/server";
import mime from "mime-types";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest, forbidden } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { gdriveUploadChunkBytes } from "@/lib/gdrive/config";
import { encryptSecret } from "@/lib/gdrive/crypto";
import { findChildByName, initiateResumableUpload } from "@/lib/gdrive/client";
import { isValidDriveId, validateDriveName } from "@/lib/gdrive/names";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "upload");
  const body = await readJson<{
    parentId?: unknown;
    name?: unknown;
    size?: unknown;
    mimeType?: unknown;
    lastModified?: unknown;
    conflictAction?: unknown;
    batchId?: unknown;
  }>(req);

  const parentId = typeof body.parentId === "string" && isValidDriveId(body.parentId) ? body.parentId : access.rootFolderId ?? "root";
  await assertInsideDriveRoot(access, parentId);
  let name: string;
  try {
    name = validateDriveName(body.name);
  } catch (e) {
    throw badRequest((e as Error).message);
  }
  const size = typeof body.size === "number" ? body.size : typeof body.size === "string" ? Number(body.size) : NaN;
  if (!Number.isFinite(size) || size < 0) throw badRequest("Invalid file size");

  const conflictAction =
    body.conflictAction === "replace" ? "replace" : body.conflictAction === "skip" ? "skip" : "keep";
  if (conflictAction === "replace" && !access.canDelete) {
    throw forbidden("Delete permission is required to replace existing Google Drive files");
  }

  let existingFileId: string | undefined;
  if (conflictAction === "replace" || conflictAction === "skip") {
    const hit = await findChildByName(id, parentId, name);
    if (hit) {
      if (conflictAction === "skip") return NextResponse.json({ skipped: true, existingId: hit.id });
      existingFileId = hit.id;
    }
  }

  const resolvedMime =
    typeof body.mimeType === "string" && body.mimeType.trim()
      ? body.mimeType.trim()
      : mime.lookup(name) || "application/octet-stream";
  const modifiedIso =
    typeof body.lastModified === "number" && Number.isFinite(body.lastModified)
      ? new Date(body.lastModified).toISOString()
      : undefined;

  const sessionUri = await initiateResumableUpload(id, {
    parentId,
    existingFileId,
    name,
    mimeType: resolvedMime,
    size,
    modifiedTime: modifiedIso,
  });

  const session = await prisma.gDriveUploadSession.create({
    data: {
      driveAccountId: id,
      userId: user.id,
      parentFolderId: parentId,
      name,
      mimeType: resolvedMime,
      size: BigInt(Math.round(size)),
      received: BigInt(0),
      resumableUriEnc: encryptSecret(sessionUri, "gdrive-resumable-uri"),
      conflictAction,
      existingFileId: existingFileId ?? null,
      lastModified: typeof body.lastModified === "number" ? BigInt(Math.round(body.lastModified)) : null,
      batchId: typeof body.batchId === "string" ? body.batchId.slice(0, 80) : null,
      status: "ACTIVE",
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  });

  return NextResponse.json(
    {
      sessionId: session.id,
      chunkSize: gdriveUploadChunkBytes(),
      received: 0,
      size,
    },
    { status: 201 }
  );
});
