/**
 * GET  /api/gdrive/accounts/:id/upload/sessions — list caller's ACTIVE resumable
 *      sessions (NEVER exposes raw Google upload URI) so interrupted uploads resume.
 * POST /api/gdrive/accounts/:id/upload/sessions — initiate a proxy-safe Google Drive
 *      resumable upload session (supports optional `encrypt: true` LMENC01 container,
 *      default `false`!).
 */
import { NextResponse } from "next/server";
import mime from "mime-types";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest, forbidden, toJson } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { gdriveUploadChunkBytes } from "@/lib/gdrive/config";
import { encryptSecret } from "@/lib/gdrive/crypto";
import { findChildByName, initiateResumableUpload } from "@/lib/gdrive/client";
import { isValidDriveId, validateDriveName } from "@/lib/gdrive/names";
import {
  buildAlignedLmencHeaderBytes,
  buildLmencStorageName,
  LMENC_ALIGNED_PLAIN_BLOCK,
  lmencCiphertextSize,
} from "@/lib/gdrive/e2e-file";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  await requireDrivePerm(user, id, "upload");
  const parentId = req.nextUrl.searchParams.get("parentId");
  const sessions = await prisma.gDriveUploadSession.findMany({
    where: {
      driveAccountId: id,
      status: "ACTIVE",
      expiresAt: { gt: new Date() },
      ...(user.role === "OWNER" ? {} : { userId: user.id }),
      ...(parentId ? { parentFolderId: parentId } : {}),
    },
    select: {
      id: true,
      parentFolderId: true,
      name: true,
      mimeType: true,
      size: true,
      received: true,
      lastModified: true,
      batchId: true,
      encrypted: true,
      expiresAt: true,
      createdAt: true,
      updatedAt: true,
    },
    orderBy: { updatedAt: "desc" },
    take: 100,
  });
  return NextResponse.json(
    toJson({
      sessions: sessions.map((s) => ({
        ...s,
        sessionId: s.id,
        chunkSize: s.encrypted ? LMENC_ALIGNED_PLAIN_BLOCK : gdriveUploadChunkBytes(),
      })),
    })
  );
});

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
    encrypt?: unknown;
    expectedMd5?: unknown;
  }>(req);

  const parentId = typeof body.parentId === "string" && isValidDriveId(body.parentId) ? body.parentId : access.rootFolderId ?? "root";
  await assertInsideDriveRoot(access, parentId);
  let originalName: string;
  try {
    originalName = validateDriveName(body.name);
  } catch (e) {
    throw badRequest((e as Error).message);
  }
  const rawSize = typeof body.size === "number" ? body.size : typeof body.size === "string" ? Number(body.size) : NaN;
  if (!Number.isFinite(rawSize) || rawSize < 0) throw badRequest("Invalid file size");

  const encrypt = body.encrypt === true;
  const conflictAction =
    body.conflictAction === "replace" ? "replace" : body.conflictAction === "skip" ? "skip" : "keep";
  if (conflictAction === "replace" && !access.canDelete) {
    throw forbidden("Delete permission is required to replace existing Google Drive files");
  }

  let existingFileId: string | undefined;
  let replacedExisting = false;
  if (!encrypt && (conflictAction === "replace" || conflictAction === "skip")) {
    const hit = await findChildByName(id, parentId, originalName);
    if (hit) {
      if (conflictAction === "skip") return NextResponse.json({ skipped: true, existingId: hit.id });
      existingFileId = hit.id;
      replacedExisting = true;
    }
  }

  const origMime =
    typeof body.mimeType === "string" && body.mimeType.trim()
      ? body.mimeType.trim()
      : mime.lookup(originalName) || "application/octet-stream";
  const modifiedIso =
    typeof body.lastModified === "number" && Number.isFinite(body.lastModified)
      ? new Date(body.lastModified).toISOString()
      : undefined;

  let storageName = originalName;
  let storageMime = origMime;
  let uploadSize = Math.round(rawSize);
  let uriPayload: string;
  let chunkSize = gdriveUploadChunkBytes();

  if (encrypt) {
    const { prefix, saltHex, blockSize } = buildAlignedLmencHeaderBytes({
      name: originalName,
      mimeType: origMime,
      rawSize: Math.round(rawSize),
    });
    storageName = buildLmencStorageName();
    storageMime = "application/octet-stream";
    uploadSize = lmencCiphertextSize(prefix.length, Math.round(rawSize), blockSize);
    chunkSize = blockSize;
    const sessionUri = await initiateResumableUpload(id, {
      parentId,
      name: storageName,
      mimeType: storageMime,
      size: uploadSize,
      modifiedTime: modifiedIso,
    });
    uriPayload = JSON.stringify({
      uri: sessionUri,
      saltHex,
      prefixB64: prefix.toString("base64"),
      rawSize: Math.round(rawSize),
    });
  } else {
    const sessionUri = await initiateResumableUpload(id, {
      parentId,
      existingFileId,
      name: storageName,
      mimeType: storageMime,
      size: uploadSize,
      modifiedTime: modifiedIso,
    });
    uriPayload = sessionUri;
  }

  const expectedMd5 =
    typeof body.expectedMd5 === "string" && /^[a-f0-9]{32}$/i.test(body.expectedMd5.trim())
      ? body.expectedMd5.trim().toLowerCase()
      : null;

  const session = await prisma.gDriveUploadSession.create({
    data: {
      driveAccountId: id,
      userId: user.id,
      parentFolderId: parentId,
      name: encrypt ? originalName : storageName,
      mimeType: origMime,
      size: BigInt(uploadSize),
      received: BigInt(0),
      resumableUriEnc: encryptSecret(uriPayload, "gdrive-resumable-uri"),
      conflictAction,
      existingFileId: existingFileId ?? null,
      lastModified: typeof body.lastModified === "number" ? BigInt(Math.round(body.lastModified)) : null,
      batchId: typeof body.batchId === "string" ? body.batchId.slice(0, 80) : null,
      encrypted: encrypt,
      expectedMd5,
      replacedExisting,
      status: "ACTIVE",
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  });

  return NextResponse.json(
    {
      sessionId: session.id,
      chunkSize,
      received: 0,
      size: encrypt ? Math.round(rawSize) : uploadSize,
      encrypted: encrypt,
      storageName,
    },
    { status: 201 }
  );
});
