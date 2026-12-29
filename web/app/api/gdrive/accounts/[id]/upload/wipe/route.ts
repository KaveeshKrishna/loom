/**
 * POST /api/gdrive/accounts/:id/upload/wipe — surgical batch cancellation:
 *  1. Aborts all ACTIVE resumable sessions in `batchId` (`DELETE sessionUri` on Google).
 *  2. Moves ONLY newly created batch files (never pre-existing replaced targets)
 *     to Google Drive Trash.
 *  3. Trashes newly created batch folders only if empty (deepest/newest first).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { decryptSecret } from "@/lib/gdrive/crypto";
import { abortResumableUpload, listDriveFiles, updateDriveFileMeta } from "@/lib/gdrive/client";
import { escapeDriveQuery } from "@/lib/gdrive/names";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "upload");
  const body = await readJson<{ batchId?: unknown }>(req);
  const batchId = typeof body.batchId === "string" ? body.batchId.trim() : "";
  if (!batchId || batchId.length > 80) throw badRequest("Valid batchId is required");

  const ownerFilter = user.role === "OWNER" ? {} : { userId: user.id };
  const sessions = await prisma.gDriveUploadSession.findMany({
    where: { driveAccountId: id, batchId, ...ownerFilter },
  });
  let sessionsAborted = 0;
  for (const s of sessions) {
    if (s.status === "ACTIVE" || s.status === "FAILED") {
      const raw = decryptSecret(s.resumableUriEnc, "gdrive-resumable-uri");
      if (raw) {
        let uri = raw;
        if (s.encrypted) {
          try {
            uri = (JSON.parse(raw) as { uri: string }).uri;
          } catch {
            uri = "";
          }
        }
        if (uri) await abortResumableUpload(id, uri);
      }
      await prisma.gDriveUploadSession.update({ where: { id: s.id }, data: { status: "CANCELLED" } });
      sessionsAborted++;
    }
  }

  const artifacts = await prisma.gDriveBatchArtifact.findMany({
    where: { driveAccountId: id, batchId, ...ownerFilter },
    orderBy: { createdAt: "desc" },
  });

  let filesRemoved = 0;
  let foldersRemoved = 0;
  for (const a of artifacts.filter((x) => x.kind === "FILE")) {
    const inside = await assertInsideDriveRoot(access, a.driveFileId).then(() => true, () => false);
    if (!inside) continue;
    const trashed = await updateDriveFileMeta(id, a.driveFileId, { trashed: true }).then(() => true, () => false);
    if (trashed) filesRemoved++;
  }
  for (const a of artifacts.filter((x) => x.kind === "FOLDER")) {
    const inside = await assertInsideDriveRoot(access, a.driveFileId).then(() => true, () => false);
    if (!inside) continue;
    const children = await listDriveFiles(id, {
      q: `'${escapeDriveQuery(a.driveFileId)}' in parents and trashed = false`,
      pageSize: 1,
    }).catch(() => ({ files: [{}] }));
    if (!children.files.length) {
      const trashed = await updateDriveFileMeta(id, a.driveFileId, { trashed: true }).then(() => true, () => false);
      if (trashed) foldersRemoved++;
    }
  }

  await prisma.gDriveBatchArtifact.deleteMany({ where: { driveAccountId: id, batchId, ...ownerFilter } });
  return NextResponse.json({ sessionsAborted, filesRemoved, foldersRemoved });
});
