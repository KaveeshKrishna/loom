/**
 * POST /api/gdrive/accounts/:id/download/zip — streaming ZIP64 download of
 * multiple Google Drive files and folders (zero temp disk buffering!).
 */
import archiver from "archiver";
import { PassThrough, Readable } from "stream";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { getDriveFile, listDriveFiles, resolveShortcutIfNeeded, streamDriveMedia } from "@/lib/gdrive/client";
import { contentDisposition } from "@/lib/send-file";
import {
  DRIVE_FOLDER_MIME,
  defaultExportFor,
  ensureExportExtension,
  escapeDriveQuery,
  isGoogleWorkspaceFile,
  sanitizeLocalFilename,
} from "@/lib/gdrive/names";

type Ctx = { params: Promise<{ id: string }> };
const MAX_ZIP_ENTRIES = 500;
const MAX_ZIP_BYTES = 20 * 1024 * 1024 * 1024;

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "download");
  const { fileIds, name } = await readJson<{ fileIds?: unknown; name?: unknown }>(req);
  if (!Array.isArray(fileIds) || fileIds.length === 0) throw badRequest("Select at least one item");

  const entries: { fileId: string; zipPath: string; exportMime?: string; size: number }[] = [];
  let totalBytes = 0;

  const walk = async (fid: string, prefix: string) => {
    if (entries.length >= MAX_ZIP_ENTRIES) return;
    await assertInsideDriveRoot(access, fid);
    const raw = await getDriveFile(id, fid);
    const file = await resolveShortcutIfNeeded(id, raw);
    if (access.rootFolderId && file.id !== raw.id) await assertInsideDriveRoot(access, file.id);

    const safeName = sanitizeLocalFilename(file.name);
    if (file.mimeType === DRIVE_FOLDER_MIME) {
      let pageToken: string | undefined;
      do {
        const page = await listDriveFiles(id, {
          q: `'${escapeDriveQuery(file.id)}' in parents and trashed = false`,
          pageSize: 100,
          pageToken,
        });
        for (const child of page.files) {
          await walk(child.id, prefix ? `${prefix}/${safeName}` : safeName);
          if (entries.length >= MAX_ZIP_ENTRIES) break;
        }
        pageToken = page.nextPageToken;
      } while (pageToken && entries.length < MAX_ZIP_ENTRIES);
      return;
    }

    const exp = isGoogleWorkspaceFile(file.mimeType) ? defaultExportFor(file.mimeType) : null;
    const entryName = exp ? ensureExportExtension(safeName, exp.ext) : safeName;
    const sz = Number(file.size ?? "0");
    totalBytes += sz;
    if (totalBytes > MAX_ZIP_BYTES) throw badRequest("Selection exceeds the 20 GB streaming ZIP limit");
    entries.push({ fileId: file.id, zipPath: prefix ? `${prefix}/${entryName}` : entryName, exportMime: exp?.mimeType, size: sz });
  };

  for (const fid of fileIds.slice(0, MAX_ZIP_ENTRIES)) {
    if (typeof fid === "string") await walk(fid, "");
  }

  void prisma.auditLog
    .create({ data: { userId: user.id, action: "GDRIVE_ZIP", details: { driveAccountId: id, entryCount: entries.length } } })
    .catch(() => {});

  const zipName = sanitizeLocalFilename(typeof name === "string" && name.trim() ? name.trim() : `${access.account.label}.zip`);
  const finalZipName = zipName.toLowerCase().endsWith(".zip") ? zipName : `${zipName}.zip`;
  const archive = archiver("zip", { zlib: { level: 0 } });
  const pass = new PassThrough();
  archive.pipe(pass);

  const ctrl = new AbortController();
  req.signal.addEventListener("abort", () => {
    ctrl.abort();
    archive.abort();
    pass.destroy();
  }, { once: true });

  void (async () => {
    try {
      for (const e of entries) {
        if (ctrl.signal.aborted) break;
        const upstream = await streamDriveMedia(id, e.fileId, { exportMime: e.exportMime ?? null, signal: ctrl.signal });
        if (!upstream.ok || !upstream.body) continue;
        const readable = Readable.fromWeb(upstream.body as import("stream/web").ReadableStream);
        archive.append(readable, { name: e.zipPath });
        await new Promise<void>((resolve) => {
          readable.once("end", resolve);
          readable.once("error", resolve);
        });
      }
      await archive.finalize();
    } catch {
      archive.abort();
      pass.destroy();
    }
  })();

  return new Response(Readable.toWeb(pass) as ReadableStream, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": contentDisposition("attachment", finalZipName),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
});
