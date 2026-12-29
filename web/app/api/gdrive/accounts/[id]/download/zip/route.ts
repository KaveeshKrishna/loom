/**
 * POST /api/gdrive/accounts/:id/download/zip — streaming ZIP64 download of
 * multiple Google Drive files and folders (zero temp disk buffering!).
 */
import archiver from "archiver";
import { PassThrough, Readable } from "stream";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson, badRequest, HttpError } from "@/lib/http";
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
const MAX_ZIP_PER_USER = 2;
const MAX_ZIP_GLOBAL = 6;
const gZip = globalThis as unknown as { __loomActiveZips?: Map<string, number> };
const activeZips = (gZip.__loomActiveZips ??= new Map<string, number>());
function bumpZip(key: string, delta: number) {
  const n = (activeZips.get(key) ?? 0) + delta;
  if (n <= 0) activeZips.delete(key);
  else activeZips.set(key, n);
}

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const isCheck = req.nextUrl.searchParams.get("check") === "1";
  const access = await requireDrivePerm(user, id, "download");
  let fileIds: unknown;
  let name: unknown;
  const ct = req.headers.get("content-type") ?? "";
  if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {
    const sfs = req.headers.get("sec-fetch-site");
    if (sfs && sfs !== "same-origin" && sfs !== "none") {
      throw badRequest("Cross-origin download form rejected");
    }
    const fd = await req.formData();
    const raw = String(fd.get("payload") ?? "");
    try {
      const parsed = JSON.parse(raw) as { fileIds?: unknown; name?: unknown };
      fileIds = parsed.fileIds;
      name = parsed.name;
    } catch {
      throw badRequest("Invalid ZIP request payload");
    }
  } else {
    const body = await readJson<{ fileIds?: unknown; name?: unknown }>(req);
    fileIds = body.fileIds;
    name = body.name;
  }
  if (!Array.isArray(fileIds) || fileIds.length === 0) throw badRequest("Select at least one item");
  if (isCheck) {
    return Response.json({ ok: true, count: fileIds.length });
  }

  const entries: { fileId: string; zipPath: string; exportMime?: string; size: number; isLmenc?: boolean }[] = [];
  const usedPaths = new Set<string>();
  const visitedIds = new Set<string>();
  let totalBytes = 0;

  const uniqueZipPath = (rawPath: string) => {
    if (!usedPaths.has(rawPath)) {
      usedPaths.add(rawPath);
      return rawPath;
    }
    const slash = rawPath.lastIndexOf("/");
    const dir = slash >= 0 ? rawPath.slice(0, slash + 1) : "";
    const base = slash >= 0 ? rawPath.slice(slash + 1) : rawPath;
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    let n = 2;
    while (usedPaths.has(`${dir}${stem} (${n})${ext}`)) n++;
    const p = `${dir}${stem} (${n})${ext}`;
    usedPaths.add(p);
    return p;
  };

  const walk = async (fid: string, prefix: string, depth = 0) => {
    if (entries.length >= MAX_ZIP_ENTRIES || depth > 32) return;
    await assertInsideDriveRoot(access, fid);
    const raw = await getDriveFile(id, fid);
    const file = await resolveShortcutIfNeeded(id, raw);
    if (visitedIds.has(file.id)) return;
    visitedIds.add(file.id);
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
          await walk(child.id, prefix ? `${prefix}/${safeName}` : safeName, depth + 1);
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
    const zipPath = uniqueZipPath(prefix ? `${prefix}/${entryName}` : entryName);
    entries.push({ fileId: file.id, zipPath, exportMime: exp?.mimeType, size: sz, isLmenc: !exp && safeName.toLowerCase().endsWith(".lmenc") });
  };

  for (const fid of fileIds.slice(0, MAX_ZIP_ENTRIES)) {
    if (typeof fid === "string") await walk(fid, "");
  }
  const truncated = entries.length >= MAX_ZIP_ENTRIES;

  void prisma.auditLog
    .create({ data: { userId: user.id, action: "GDRIVE_ZIP", details: { driveAccountId: id, entryCount: entries.length, truncated } } })
    .catch(() => {});

  if ((activeZips.get(user.id) ?? 0) >= MAX_ZIP_PER_USER || (activeZips.get("*") ?? 0) >= MAX_ZIP_GLOBAL) {
    throw new HttpError(429, "Too many ZIP downloads active right now. Try again shortly.", { retryAfter: 5 });
  }
  bumpZip(user.id, 1);
  bumpZip("*", 1);
  let released = false;
  const releaseZipSlot = () => {
    if (released) return;
    released = true;
    bumpZip(user.id, -1);
    bumpZip("*", -1);
  };

  const zipName = sanitizeLocalFilename(typeof name === "string" && name.trim() ? name.trim() : `${access.account.label}.zip`);
  const finalZipName = zipName.toLowerCase().endsWith(".zip") ? zipName : `${zipName}.zip`;
  const archive = archiver("zip", { zlib: { level: 0 } });
  const pass = new PassThrough();
  archive.on("error", () => {
    pass.destroy(new Error("Archive error"));
  });
  archive.pipe(pass);

  const ctrl = new AbortController();
  req.signal.addEventListener("abort", () => {
    ctrl.abort();
    archive.abort();
    pass.destroy();
    releaseZipSlot();
  }, { once: true });

  const { decryptLmencStream, parseLmencHeaderPrefix, LMENC_FIXED_PREFIX, LMENC_ALIGNED_HEADER_BYTES } = await import("@/lib/gdrive/e2e-file");
  void (async () => {
    try {
      for (const e of entries) {
        if (ctrl.signal.aborted) break;
        const upstream = await streamDriveMedia(id, e.fileId, { exportMime: e.exportMime ?? null, signal: ctrl.signal });
        if (!upstream.ok || !upstream.body) continue;
        let sourceStream: ReadableStream<Uint8Array> = upstream.body;
        let entryZipPath = e.zipPath;
        if (e.isLmenc) {
          // Peek the encrypted header FIRST so archive.append gets the real decrypted filename!
          const reader = upstream.body.getReader();
          const buffered: Uint8Array[] = [];
          let totalBuffered = 0;
          let parsedName: string | null = null;
          while (true) {
            const { done, value } = await reader.read();
            if (value && value.byteLength > 0) {
              buffered.push(value);
              totalBuffered += value.byteLength;
            }
            const combined = Buffer.concat(buffered.map((b) => Buffer.from(b)));
            if (combined.length >= LMENC_FIXED_PREFIX) {
              const p = parseLmencHeaderPrefix(combined);
              if (p) {
                parsedName = sanitizeLocalFilename(p.header.name);
                break;
              }
            }
            if (done || totalBuffered > LMENC_ALIGNED_HEADER_BYTES + LMENC_FIXED_PREFIX) break;
          }
          if (parsedName) {
            entryZipPath = uniqueZipPath(e.zipPath.replace(/[^/]+$/, parsedName));
          }
          const replay = new ReadableStream<Uint8Array>({
            start(controller) {
              for (const b of buffered) controller.enqueue(b);
            },
            async pull(controller) {
              const { done, value } = await reader.read();
              if (done) { controller.close(); return; }
              if (value) controller.enqueue(value);
            },
            cancel(reason) {
              void reader.cancel(reason);
            },
          });
          sourceStream = decryptLmencStream(replay);
        }
        const readable = Readable.fromWeb(sourceStream as import("stream/web").ReadableStream);
        archive.append(readable, { name: entryZipPath });
        await new Promise<void>((resolve, reject) => {
          readable.once("end", resolve);
          readable.once("error", reject);
        });
      }
      if (truncated) {
        archive.append(
          Buffer.from(`This ZIP reached the ${MAX_ZIP_ENTRIES}-file limit. Download remaining folders separately.\n`, "utf8"),
          { name: "_LOOM_ZIP_TRUNCATED.txt" }
        );
      }
      await archive.finalize();
    } catch {
      archive.abort();
      pass.destroy(new Error("Stream decryption or download failed"));
    } finally {
      releaseZipSlot();
    }
  })();

  return new Response(Readable.toWeb(pass) as ReadableStream, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": contentDisposition("attachment", finalZipName),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      ...(truncated ? { "X-Loom-Zip-Truncated": "1" } : {}),
    },
  });
});
