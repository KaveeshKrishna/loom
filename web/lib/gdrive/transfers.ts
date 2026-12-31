/**
 * gdrive/transfers.ts — background cross-storage transfers using Loom's existing
 * `BackgroundJob` table and SSE `job` events (immune to Cloudflare's 100s timeout).
 *
 * Supported directions:
 *  - `local_to_drive` (copy or move; moves local file to .LoomTrash ONLY after
 *     Drive upload completes and size is verified!)
 *  - `drive_to_local` (copy or move; streams to hidden `.loom-tmp-…` with
 *     fs-journal crash recovery + atomic O_EXCL + quota lock + PROCESS_FILE;
 *     moves Drive item to Drive Trash ONLY after local file is flushed & verified!)
 *  - `drive_to_drive` (copy or move; streams chunks directly from Drive A to
 *     Drive B's 256 KiB-aligned resumable upload without buffering full files!)
 */

import fs from "fs/promises";
import { createWriteStream } from "fs";
import crypto from "crypto";
import path from "path";
import mime from "mime-types";
import { prisma } from "../prisma";
import { publish, publishTreeChange } from "../events";
import { queueProcessFile, notifyScanner } from "../jobs";
import { forbidden, badRequest, HttpError, type SessionUser } from "../http";
import type { UserScope } from "../scope";
import { resolveMediaPath, joinRel, parentOf, baseName } from "../fs-guard";
import { beginTemp } from "../fs-journal";
import { upsertFileNodeFromDisk } from "../node-index";
import { trashItem } from "../file-ops";
import { assertMediaWriteAllowed } from "../storage-health";
import { acquireMultiPathLock } from "../fs-locks";
import { assertQuotaAvailable, quotaLockKey, releaseCopyQuota, reserveCopyQuota, withQuotaLock } from "../quota";
import { gdriveUploadChunkBytes } from "./config";
import {
  abortResumableUpload,
  createDriveFolder,
  findChildByName,
  getDriveFile,
  initiateResumableUpload,
  listDriveFiles,
  putResumableChunk,
  queryResumableOffset,
  resolveShortcutIfNeeded,
  streamDriveMedia,
  updateDriveFileMeta,
  type DriveFile,
} from "./client";
import { assertInsideDriveRoot, requireDrivePerm, type DriveAccess } from "./permissions";
import {
  DRIVE_FOLDER_MIME,
  defaultExportFor,
  ensureExportExtension,
  escapeDriveQuery,
  isGoogleWorkspaceFile,
  sanitizeLocalFilename,
  uniqueNameWithCounter,
} from "./names";

export type TransferDirection = "local_to_drive" | "drive_to_local" | "drive_to_drive";
export type TransferMode = "copy" | "move";

export interface DriveTransferRequest {
  direction: TransferDirection;
  mode: TransferMode;
  conflictAction?: "keep" | "replace" | "skip";
  // local_to_drive
  localPaths?: string[];
  destDriveAccountId?: string;
  destFolderId?: string;
  // drive_to_local
  srcDriveAccountId?: string;
  srcFileIds?: string[];
  destLocalDir?: string;
  // drive_to_drive (uses srcDriveAccountId, srcFileIds, destDriveAccountId, destFolderId)
}

interface TransferStats {
  done: number;
  skipped: number;
  failed: number;
  bytesDone: number;
  bytesTotal: number;
  errors: { path: string; error: string }[];
}

const g = globalThis as unknown as {
  __loomGdTransfers?: Map<string, { userId: string; ctrl: AbortController; accountIds: string[]; paused: boolean }>;
  __loomGdTransfersRecovered?: boolean;
};
const runningTransfers = (g.__loomGdTransfers ??= new Map());

if (!g.__loomGdTransfersRecovered) {
  g.__loomGdTransfersRecovered = true;
  void prisma.backgroundJob
    .updateMany({
      where: { status: "RUNNING", type: { startsWith: "GDRIVE_" } },
      data: { status: "FAILED", error: "Server restarted while transfer was in progress" },
    })
    .catch(() => {});
}

export function abortDriveTransfersForAccount(accountId: string): void {
  for (const t of runningTransfers.values()) {
    if (t.accountIds.includes(accountId)) t.ctrl.abort();
  }
}

export function cancelDriveTransferJob(id: string): boolean {
  const entry = runningTransfers.get(id);
  if (!entry) return false;
  entry.paused = false;
  entry.ctrl.abort();
  return true;
}

export function setDriveTransferPaused(id: string, paused: boolean): boolean {
  const entry = runningTransfers.get(id);
  if (!entry) return false;
  entry.paused = paused;
  return true;
}

/** Pause all currently active (non-paused) Drive transfers and return their IDs. */
export function pauseAllActiveDriveTransfers(): string[] {
  const pausedIds: string[] = [];
  for (const [id, entry] of runningTransfers.entries()) {
    if (!entry.paused && !entry.ctrl.signal.aborted) {
      entry.paused = true;
      pausedIds.push(id);
    }
  }
  return pausedIds;
}

/** Resume Drive transfers previously paused by maintenance mode. */
export function resumeDriveTransfers(ids: string[]): number {
  let resumed = 0;
  for (const id of ids) {
    const entry = runningTransfers.get(id);
    if (entry && entry.paused && !entry.ctrl.signal.aborted) {
      entry.paused = false;
      resumed++;
    }
  }
  return resumed;
}

/** IDs of in-memory Drive transfers that are currently unpaused and executing. */
export function getRunningDriveTransferStats(): { active: number; paused: number } {
  let active = 0;
  let paused = 0;
  for (const entry of runningTransfers.values()) {
    if (entry.ctrl.signal.aborted) continue;
    if (entry.paused) paused++;
    else active++;
  }
  return { active, paused };
}

async function waitWhilePaused(jobId: string, signal: AbortSignal): Promise<void> {
  while (!signal.aborted && runningTransfers.get(jobId)?.paused) {
    await new Promise((r) => setTimeout(r, 400));
  }
}

async function listLocalRecursive(realPath: string, relBase: string): Promise<{ real: string; rel: string; isDir: boolean; size: number; mtimeMs: number }[]> {
  const abs = await resolveMediaPath(realPath, true);
  const st = await fs.lstat(abs);
  if (st.isSymbolicLink()) return [];
  if (!st.isDirectory()) return [{ real: realPath, rel: relBase, isDir: false, size: st.size, mtimeMs: st.mtimeMs }];
  const out: { real: string; rel: string; isDir: boolean; size: number; mtimeMs: number }[] = [
    { real: realPath, rel: relBase, isDir: true, size: 0, mtimeMs: st.mtimeMs },
  ];
  const entries = await fs.readdir(abs, { withFileTypes: true });
  for (const e of entries) {
    if (e.name === ".LoomTrash" || e.name === ".tmp-upload" || e.name.startsWith(".loom-tmp-")) continue;
    const childReal = joinRel(realPath, e.name);
    const childRel = relBase ? `${relBase}/${e.name}` : e.name;
    out.push(...(await listLocalRecursive(childReal, childRel)));
  }
  return out;
}

const MAX_DRIVE_TRANSFERS_PER_USER = 5;

async function listDriveRecursive(
  access: DriveAccess,
  fileId: string,
  prefix: string,
  visited = new Set<string>(),
  depth = 0
): Promise<{ file: DriveFile; rel: string; isDir: boolean }[]> {
  if (depth > 32) return [];
  const accountId = access.account.id;
  await assertInsideDriveRoot(access, fileId);
  const raw = await getDriveFile(accountId, fileId);
  const file = await resolveShortcutIfNeeded(accountId, raw);
  if (file.id !== raw.id) await assertInsideDriveRoot(access, file.id);
  if (visited.has(file.id)) return [];
  visited.add(file.id);
  const isDir = file.mimeType === DRIVE_FOLDER_MIME;
  const rel = prefix ? `${prefix}/${file.name}` : file.name;
  const out: { file: DriveFile; rel: string; isDir: boolean }[] = [{ file, rel, isDir }];
  if (!isDir) return out;

  let pageToken: string | undefined;
  do {
    const page = await listDriveFiles(accountId, {
      q: `'${escapeDriveQuery(file.id)}' in parents and trashed = false`,
      pageSize: 200,
      pageToken,
    });
    for (const child of page.files) {
      out.push(...(await listDriveRecursive(access, child.id, rel, visited, depth + 1)));
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  return out;
}

async function streamLocalFileToDrive(
  absPath: string,
  size: number,
  mimeType: string,
  destAccountId: string,
  parentId: string,
  name: string,
  existingFileId: string | undefined,
  mtime: Date,
  signal: AbortSignal,
  onBytes: (b: number) => void
): Promise<DriveFile> {
  const sessionUri = await initiateResumableUpload(destAccountId, {
    parentId,
    existingFileId,
    name,
    mimeType,
    size,
    modifiedTime: mtime.toISOString(),
  });
  if (size === 0) {
    const r = await putResumableChunk(destAccountId, sessionUri, { data: Buffer.alloc(0), start: 0, total: 0, mimeType, signal });
    if (!r.done) throw new Error("Empty file upload did not finalize");
    return r.file;
  }

  const chunkBytes = gdriveUploadChunkBytes();
  const fh = await fs.open(absPath, "r");
  try {
    let offset = 0;
    const buf = Buffer.allocUnsafe(Math.min(chunkBytes, size));
    while (offset < size) {
      if (signal.aborted) throw new Error("Cancelled");
      const toRead = Math.min(buf.length, size - offset);
      const { bytesRead } = await fh.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      let sent = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const r = await putResumableChunk(destAccountId, sessionUri, {
            data: slice,
            start: offset,
            total: size,
            mimeType,
            signal,
          });
          offset += bytesRead;
          onBytes(bytesRead);
          if (r.done) return r.file;
          sent = true;
          break;
        } catch (err) {
          if (signal.aborted || attempt === 3) throw err;
          await new Promise((r) => setTimeout(r, 600 * Math.pow(2, attempt)));
          const committed = await queryResumableOffset(destAccountId, sessionUri, size).catch(() => offset);
          if (committed >= size) {
            return await getDriveFile(destAccountId, existingFileId || "root").catch(() => {
              throw new Error("Drive upload completed on retry but final metadata could not be verified");
            });
          }
          if (committed >= offset + bytesRead) {
            offset = committed;
            onBytes(bytesRead);
            sent = true;
            break;
          }
          offset = committed;
        }
      }
      if (!sent) throw new Error("Chunk retry exhausted");
    }
    throw new Error("Drive upload ended unexpectedly before completion");
  } catch (err) {
    await abortResumableUpload(destAccountId, sessionUri);
    throw err;
  } finally {
    await fh.close();
  }
}

async function streamDriveFileToDrive(
  srcAccountId: string,
  srcFile: DriveFile,
  destAccountId: string,
  destParentId: string,
  destName: string,
  existingFileId: string | undefined,
  signal: AbortSignal,
  onBytes: (b: number) => void
): Promise<DriveFile> {
  const isDoc = isGoogleWorkspaceFile(srcFile.mimeType);
  const exp = isDoc ? defaultExportFor(srcFile.mimeType) : null;
  const exportMime = exp?.mimeType ?? null;
  const finalName = exp ? ensureExportExtension(destName, exp.ext) : destName;
  const contentType = exp?.mimeType ?? srcFile.mimeType ?? "application/octet-stream";

  const upstream = await streamDriveMedia(srcAccountId, srcFile.id, { exportMime, signal });
  if (!upstream.ok || !upstream.body) throw new Error(`Failed to read source file from Google Drive (${upstream.status})`);

  if (exportMime) {
    // Exported Workspace docs have unknown length until read (capped at 10 MB by Google)
    const buf = Buffer.from(await upstream.arrayBuffer());
    const uri = await initiateResumableUpload(destAccountId, {
      parentId: destParentId,
      existingFileId,
      name: finalName,
      mimeType: contentType,
      size: buf.length,
    });
    try {
      const r = await putResumableChunk(destAccountId, uri, { data: buf, start: 0, total: buf.length, mimeType: contentType, signal });
      onBytes(buf.length);
      if (!r.done) throw new Error("Exported doc upload did not finalize");
      return r.file;
    } catch (err) {
      await abortResumableUpload(destAccountId, uri);
      throw err;
    }
  }

  const parsedSize = Number(srcFile.size ?? upstream.headers.get("content-length") ?? "");
  if (!Number.isFinite(parsedSize) || parsedSize < 0) {
    throw new Error(`Source file "${srcFile.name}" has unknown size; cannot initiate resumable Drive transfer`);
  }
  const totalSize = parsedSize;
  const sessionUri = await initiateResumableUpload(destAccountId, {
    parentId: destParentId,
    existingFileId,
    name: finalName,
    mimeType: contentType,
    size: totalSize,
    modifiedTime: srcFile.modifiedTime,
  });

  if (totalSize === 0) {
    try {
      const r = await putResumableChunk(destAccountId, sessionUri, { data: Buffer.alloc(0), start: 0, total: 0, mimeType: contentType, signal });
      if (!r.done) throw new Error("Empty file upload did not finalize");
      return r.file;
    } catch (err) {
      await abortResumableUpload(destAccountId, sessionUri);
      throw err;
    }
  }

  const chunkSize = gdriveUploadChunkBytes(); // exact multiple of 256 KiB
  const reader = upstream.body.getReader();
  let pending: Buffer[] = [];
  let pendingLen = 0;
  let offset = 0;

  try {
    while (true) {
      if (signal.aborted) throw new Error("Cancelled");
      const { done, value } = await reader.read();
      if (value && value.byteLength > 0) {
        pending.push(Buffer.from(value));
        pendingLen += value.byteLength;
      }
      while (pendingLen >= chunkSize || (done && pendingLen > 0)) {
        const merged = Buffer.concat(pending, pendingLen);
        const take = done && pendingLen < chunkSize ? pendingLen : chunkSize;
        const chunk = merged.subarray(0, take);
        const rest = merged.subarray(take);
        pending = rest.length > 0 ? [rest] : [];
        pendingLen = rest.length;

        const r = await putResumableChunk(destAccountId, sessionUri, {
          data: chunk,
          start: offset,
          total: totalSize,
          mimeType: contentType,
          signal,
        });
        offset += chunk.length;
        onBytes(chunk.length);
        if (r.done) return r.file;
      }
      if (done) break;
    }
    throw new Error("Drive-to-Drive transfer ended unexpectedly");
  } catch (err) {
    void reader.cancel().catch(() => {});
    await abortResumableUpload(destAccountId, sessionUri);
    throw err;
  }
}

async function streamDriveFileToLocal(
  user: SessionUser,
  scope: UserScope,
  srcAccountId: string,
  srcFile: DriveFile,
  destDirReal: string,
  conflictAction: "keep" | "replace" | "skip",
  signal: AbortSignal,
  onBytes: (b: number) => void
): Promise<{ skipped: boolean; finalReal?: string; size: number }> {
  const isDoc = isGoogleWorkspaceFile(srcFile.mimeType);
  const exp = isDoc ? defaultExportFor(srcFile.mimeType) : null;
  const exportMime = exp?.mimeType ?? null;
  const safeBase = sanitizeLocalFilename(exp ? ensureExportExtension(srcFile.name, exp.ext) : srcFile.name);

  const absDir = await resolveMediaPath(destDirReal, true);
  await fs.mkdir(absDir, { recursive: true });
  const existingNames = new Set(await fs.readdir(absDir));

  let targetName = safeBase;
  if (existingNames.has(safeBase)) {
    if (conflictAction === "skip") return { skipped: true, size: 0 };
    if (conflictAction === "keep") targetName = uniqueNameWithCounter(safeBase, existingNames);
  }

  const finalRel = joinRel(destDirReal, targetName);
  const finalAbs = await resolveMediaPath(finalRel, false);
  const tmpName = `.loom-tmp-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  const tmpAbs = path.join(absDir, tmpName);
  const releaseLock = await acquireMultiPathLock([finalAbs]);
  const journal = await beginTemp(tmpAbs);

  let written = 0;
  try {
    const upstream = await streamDriveMedia(srcAccountId, srcFile.id, { exportMime, signal });
    if (!upstream.ok || !upstream.body) throw new Error(`Failed to download from Google Drive (${upstream.status})`);

    const ws = createWriteStream(tmpAbs, { flags: "wx" });
    const wsError = new Promise<never>((_, reject) => ws.once("error", reject));
    const md5Hash = crypto.createHash("md5");
    const reader = upstream.body.getReader();
    try {
      while (true) {
        if (signal.aborted) throw new Error("Cancelled");
        const { done, value } = await Promise.race([reader.read(), wsError]);
        if (done) break;
        if (value && value.byteLength > 0) {
          const b = Buffer.from(value);
          written += b.byteLength;
          md5Hash.update(b);
          onBytes(b.byteLength);
          if (!ws.write(b)) {
            await Promise.race([new Promise<void>((r) => ws.once("drain", r)), wsError]);
          }
        }
      }
      await Promise.race([new Promise<void>((r) => ws.end(() => r())), wsError]);
    } catch (err) {
      void reader.cancel().catch(() => {});
      ws.destroy();
      throw err;
    }

    const fh = await fs.open(tmpAbs, "r");
    await fh.datasync().catch(() => {});
    await fh.close();

    // Verify expected size and MD5 checksum for binary files (exported Docs have dynamic size).
    if (!exportMime && srcFile.size && Number(srcFile.size) !== written) {
      throw new Error(`Size mismatch after download (expected ${srcFile.size}, got ${written})`);
    }
    if (!exportMime && srcFile.md5Checksum && md5Hash.digest("hex") !== srcFile.md5Checksum.toLowerCase()) {
      throw new Error(`MD5 checksum mismatch after download for ${srcFile.name}`);
    }

    if (existingNames.has(targetName) && conflictAction === "replace") {
      const existingStat = await fs.lstat(finalAbs).catch(() => null);
      if (existingStat?.isDirectory()) {
        throw new Error(`Cannot overwrite existing folder "${targetName}" with a file`);
      }
      const trashRes = await trashItem(user, scope.acl, finalRel);
      if (trashRes.status !== "ok") {
        throw new Error(trashRes.error || `Failed to move existing "${targetName}" to Trash before replace`);
      }
    }
    await fs.rename(tmpAbs, finalAbs);
    if (srcFile.modifiedTime) {
      const d = new Date(srcFile.modifiedTime);
      if (Number.isFinite(d.getTime())) await fs.utimes(finalAbs, d, d).catch(() => {});
    }
    await journal.done();
    const node = await upsertFileNodeFromDisk(finalRel);
    if (node && node.sourceVersion) {
      await queueProcessFile({ id: node.id, relativePath: node.relativePath, name: node.name, sourceVersion: node.sourceVersion }, user.id);
      await notifyScanner();
    }
    return { skipped: false, finalReal: finalRel, size: written };
  } catch (err) {
    await fs.rm(tmpAbs, { force: true }).catch(() => {});
    await journal.done();
    throw err;
  } finally {
    releaseLock();
  }
}

export async function startDriveTransferJob(user: SessionUser, scope: UserScope, req: DriveTransferRequest) {
  const conflictAction = req.conflictAction ?? "keep";
  const accountIds: string[] = [];

  let srcAccess: DriveAccess | null = null;
  let destAccess: DriveAccess | null = null;
  let realLocalSources: string[] = [];
  let destLocalReal = "";
  let totalBytes = 0;

  if (req.direction === "local_to_drive") {
    if (!req.localPaths?.length || !req.destDriveAccountId) throw badRequest("Missing source paths or destination Drive");
    destAccess = await requireDrivePerm(user, req.destDriveAccountId, "upload");
    await requireDrivePerm(user, req.destDriveAccountId, "transfer");
    const destFolderId = req.destFolderId || destAccess.rootFolderId || "root";
    await assertInsideDriveRoot(destAccess, destFolderId);
    accountIds.push(destAccess.account.id);

    if (req.direction === "local_to_drive" && req.mode === "move") {
      await assertMediaWriteAllowed();
    }
    realLocalSources = req.localPaths.map((p) => scope.toRealNonRoot(p, "transfer"));
    for (const r of realLocalSources) {
      if (req.mode === "move" ? !scope.canDeleteTree(r) : !scope.canReadTree(r)) {
        throw forbidden(req.mode === "move" ? "Delete permission is required on local files to move them to Google Drive" : "Access denied");
      }
      const items = await listLocalRecursive(r, baseName(r));
      for (const it of items) if (!it.isDir) totalBytes += it.size;
    }
  } else if (req.direction === "drive_to_local") {
    if (!req.srcDriveAccountId || !req.srcFileIds?.length) throw badRequest("Missing source Drive files");
    srcAccess = await requireDrivePerm(user, req.srcDriveAccountId, "download");
    await requireDrivePerm(user, req.srcDriveAccountId, "transfer");
    if (req.mode === "move") await requireDrivePerm(user, req.srcDriveAccountId, "delete");
    accountIds.push(srcAccess.account.id);

    if (req.direction === "drive_to_local" || (req.direction === "local_to_drive" && req.mode === "move")) {
      await assertMediaWriteAllowed();
    }
    destLocalReal = scope.toReal(req.destLocalDir ?? "");
    if (!scope.canWriteDir(destLocalReal)) throw forbidden("Write permission is disabled for the destination folder");
    if (conflictAction === "replace" && !scope.canDelete) throw forbidden("Delete permission is required to replace existing local files");

    for (const fid of req.srcFileIds) {
      await assertInsideDriveRoot(srcAccess, fid);
      if (req.mode === "move" && srcAccess.rootFolderId && fid === srcAccess.rootFolderId) {
        throw forbidden("Cannot move your assigned Google Drive root folder");
      }
    }
  } else if (req.direction === "drive_to_drive") {
    if (!req.srcDriveAccountId || !req.srcFileIds?.length || !req.destDriveAccountId) {
      throw badRequest("Missing source or destination Drive");
    }
    srcAccess = await requireDrivePerm(user, req.srcDriveAccountId, "download");
    await requireDrivePerm(user, req.srcDriveAccountId, "transfer");
    if (req.mode === "move") await requireDrivePerm(user, req.srcDriveAccountId, "delete");
    destAccess = await requireDrivePerm(user, req.destDriveAccountId, "upload");
    await requireDrivePerm(user, req.destDriveAccountId, "transfer");
    const destFolderId = req.destFolderId || destAccess.rootFolderId || "root";
    await assertInsideDriveRoot(destAccess, destFolderId);
    accountIds.push(srcAccess.account.id, destAccess.account.id);

    for (const fid of req.srcFileIds) {
      await assertInsideDriveRoot(srcAccess, fid);
      if (req.mode === "move" && srcAccess.rootFolderId && fid === srcAccess.rootFolderId) {
        throw forbidden("Cannot move your assigned Google Drive root folder");
      }
    }
  } else {
    throw badRequest("Invalid transfer direction");
  }

  let userRunning = 0;
  for (const t of runningTransfers.values()) if (t.userId === user.id) userRunning++;
  if (userRunning >= MAX_DRIVE_TRANSFERS_PER_USER) {
    throw new HttpError(429, "Too many Google Drive transfers running at once — wait for one to finish", { retryAfter: 5 });
  }

  const startedAtMs = Date.now();
  const lockKey = quotaLockKey(user);
  const job = await withQuotaLock(lockKey, async () => {
    if (req.direction === "drive_to_local" && totalBytes > 0) {
      await assertQuotaAvailable(user, totalBytes);
    }
    const created = await prisma.backgroundJob.create({
      data: {
        type: `GDRIVE_${req.direction.toUpperCase()}`,
        status: "RUNNING",
        userId: user.id,
        startedAt: new Date(startedAtMs),
        payload: { direction: req.direction, mode: req.mode, bytesTotal: totalBytes },
      },
    });
    if (req.direction === "drive_to_local" && totalBytes > 0) {
      reserveCopyQuota(lockKey, created.id, totalBytes);
    }
    return created;
  });

  const ctrl = new AbortController();
  runningTransfers.set(job.id, { userId: user.id, ctrl, accountIds, paused: false });

  void (async () => {
    const stats: TransferStats = { done: 0, skipped: 0, failed: 0, bytesDone: 0, bytesTotal: totalBytes, errors: [] };
    let lastEmit = 0;
    const elapsedMs = () => Math.max(0, Date.now() - startedAtMs);
    const emit = (status: string, error?: string) => {
      const progress = status === "COMPLETED" ? 100 : stats.bytesTotal > 0 ? Math.min(99, Math.floor((stats.bytesDone / stats.bytesTotal) * 100)) : 0;
      const activeMs = elapsedMs();
      void publish({
        type: "job",
        job: {
          id: job.id,
          kind: `GDRIVE_${req.direction.toUpperCase()}`,
          status,
          userId: user.id,
          progress,
          bytesDone: stats.bytesDone,
          bytesTotal: stats.bytesTotal,
          filesDone: stats.done,
          activeMs,
          durationMs: activeMs,
          summary: { done: stats.done, skipped: stats.skipped, failed: stats.failed, errors: stats.errors.slice(0, 20) },
          error,
        },
      });
    };
    const onBytes = (b: number) => {
      stats.bytesDone += b;
      const now = Date.now();
      if (now - lastEmit > 700) {
        lastEmit = now;
        const pct = stats.bytesTotal > 0 ? Math.min(99, Math.floor((stats.bytesDone / stats.bytesTotal) * 100)) : 0;
        void prisma.backgroundJob.update({ where: { id: job.id }, data: { progress: pct } }).catch(() => {});
        emit("RUNNING");
      }
    };

    try {
      if (req.direction === "local_to_drive" && destAccess) {
        const rootParentId = req.destFolderId || destAccess.rootFolderId || "root";
        const folderCache = new Map<string, string>([["", rootParentId]]);

        for (const rootReal of realLocalSources) {
          const items = await listLocalRecursive(rootReal, baseName(rootReal));
          let rootAllOk = true;
          for (const it of items) {
            await waitWhilePaused(job.id, ctrl.signal);
            if (ctrl.signal.aborted) break;
            if (it.isDir) {
              const parentRel = parentOf(it.rel);
              const parentId = folderCache.get(parentRel) ?? rootParentId;
              const { file } = await createDriveFolder(destAccess.account.id, parentId, baseName(it.rel), "reuse");
              folderCache.set(it.rel, file.id);
              continue;
            }
            try {
              const parentRel = parentOf(it.rel);
              const parentId = folderCache.get(parentRel) ?? rootParentId;
              const abs = await resolveMediaPath(it.real, true);
              const fileName = baseName(it.rel);
              const existing = await findChildByName(destAccess.account.id, parentId, fileName);
              if (existing && conflictAction === "skip") {
                stats.skipped++;
                rootAllOk = false; // never trash source on skipped conflict!
                continue;
              }
              const mimeType = mime.lookup(fileName) || "application/octet-stream";
              const uploaded = await streamLocalFileToDrive(
                abs,
                it.size,
                mimeType,
                destAccess.account.id,
                parentId,
                fileName,
                existing && conflictAction === "replace" && existing.mimeType !== DRIVE_FOLDER_MIME ? existing.id : undefined,
                new Date(it.mtimeMs),
                ctrl.signal,
                onBytes
              );
              if (uploaded.size && Number(uploaded.size) !== it.size) {
                throw new Error(`Uploaded size mismatch (expected ${it.size}, got ${uploaded.size})`);
              }
              stats.done++;
            } catch (err) {
              rootAllOk = false;
              stats.failed++;
              stats.errors.push({ path: it.rel, error: (err as Error).message });
            }
          }
          // Move semantics: ONLY move local source to Loom Trash after full verified upload!
          if (req.mode === "move" && rootAllOk && !ctrl.signal.aborted) {
            const trashRes = await trashItem(user, scope.acl, rootReal);
            if (trashRes.status !== "ok") {
              stats.errors.push({ path: rootReal, error: trashRes.error || "Uploaded, but could not move local source to Trash" });
            }
          }
        }
        await publishTreeChange(realLocalSources.map((r) => parentOf(r)));
      } else if (req.direction === "drive_to_local" && srcAccess) {
        const trees: { fid: string; items: { file: DriveFile; rel: string; isDir: boolean }[] }[] = [];
        for (const fid of req.srcFileIds ?? []) {
          const items = await listDriveRecursive(srcAccess, fid, "");
          trees.push({ fid, items });
          for (const it of items) if (!it.isDir && it.file.size) stats.bytesTotal += Number(it.file.size);
        }
        if (stats.bytesTotal > 0) {
          await withQuotaLock(lockKey, async () => {
            await assertQuotaAvailable(user, stats.bytesTotal);
            reserveCopyQuota(lockKey, job.id, stats.bytesTotal);
          });
        }
        for (const { fid, items } of trees) {
          if (ctrl.signal.aborted) break;
          let allOk = true;
          for (const it of items) {
            if (ctrl.signal.aborted) break;
            if (it.isDir) {
              const safeDir = it.rel.split("/").map(sanitizeLocalFilename).join("/");
              const dirRel = joinRel(destLocalReal, safeDir);
              await fs.mkdir(await resolveMediaPath(dirRel, false), { recursive: true });
              await upsertFileNodeFromDisk(dirRel).catch(() => {});
              continue;
            }
            try {
              await waitWhilePaused(job.id, ctrl.signal);
              if (ctrl.signal.aborted) break;
              const parentRel = parentOf(it.rel);
              const safeParent = parentRel ? parentRel.split("/").map(sanitizeLocalFilename).join("/") : "";
              const targetDir = safeParent ? joinRel(destLocalReal, safeParent) : destLocalReal;
              const r = await streamDriveFileToLocal(user, scope, srcAccess.account.id, it.file, targetDir, conflictAction, ctrl.signal, onBytes);
              if (r.skipped) {
                stats.skipped++;
                allOk = false; // never trash source on skipped conflict!
              } else stats.done++;
            } catch (err) {
              allOk = false;
              stats.failed++;
              stats.errors.push({ path: it.rel, error: (err as Error).message });
            }
          }
          if (req.mode === "move" && allOk && !ctrl.signal.aborted) {
            await updateDriveFileMeta(srcAccess.account.id, fid, { trashed: true });
          }
        }
        await publishTreeChange([destLocalReal]);
      } else if (req.direction === "drive_to_drive" && srcAccess && destAccess) {
        const rootParentId = req.destFolderId || destAccess.rootFolderId || "root";
        const trees: { fid: string; items: { file: DriveFile; rel: string; isDir: boolean }[] }[] = [];
        for (const fid of req.srcFileIds ?? []) {
          const items = await listDriveRecursive(srcAccess, fid, "");
          trees.push({ fid, items });
          for (const it of items) if (!it.isDir && it.file.size) stats.bytesTotal += Number(it.file.size);
        }
        for (const { fid, items } of trees) {
          if (ctrl.signal.aborted) break;
          const folderCache = new Map<string, string>([["", rootParentId]]);
          let allOk = true;
          for (const it of items) {
            if (ctrl.signal.aborted) break;
            if (it.isDir) {
              const parentId = folderCache.get(parentOf(it.rel)) ?? rootParentId;
              const { file } = await createDriveFolder(destAccess.account.id, parentId, baseName(it.rel), "reuse");
              folderCache.set(it.rel, file.id);
              continue;
            }
            try {
              await waitWhilePaused(job.id, ctrl.signal);
              if (ctrl.signal.aborted) break;
              const parentId = folderCache.get(parentOf(it.rel)) ?? rootParentId;
              const existing = await findChildByName(destAccess.account.id, parentId, it.file.name);
              if (existing && conflictAction === "skip") {
                stats.skipped++;
                allOk = false; // never trash source on skipped conflict!
                continue;
              }
              const uploaded = await streamDriveFileToDrive(
                srcAccess.account.id,
                it.file,
                destAccess.account.id,
                parentId,
                it.file.name,
                existing && conflictAction === "replace" && existing.mimeType !== DRIVE_FOLDER_MIME ? existing.id : undefined,
                ctrl.signal,
                onBytes
              );
              if (!isGoogleWorkspaceFile(it.file.mimeType) && it.file.size && uploaded.size && Number(uploaded.size) !== Number(it.file.size)) {
                throw new Error(`Size mismatch after Drive copy (expected ${it.file.size}, got ${uploaded.size})`);
              }
              stats.done++;
            } catch (err) {
              allOk = false;
              stats.failed++;
              stats.errors.push({ path: it.rel, error: (err as Error).message });
            }
          }
          if (req.mode === "move" && allOk && !ctrl.signal.aborted) {
            await updateDriveFileMeta(srcAccess.account.id, fid, { trashed: true });
          }
        }
      }

      const finalStatus = ctrl.signal.aborted ? "CANCELLED" : stats.done === 0 && stats.failed > 0 ? "FAILED" : "COMPLETED";
      const activeMs = elapsedMs();
      await prisma.backgroundJob.update({
        where: { id: job.id },
        data: {
          status: finalStatus,
          progress: finalStatus === "COMPLETED" ? 100 : stats.bytesTotal > 0 ? Math.min(99, Math.floor((stats.bytesDone / stats.bytesTotal) * 100)) : 0,
          activeMs,
          completedAt: new Date(),
          error: finalStatus === "FAILED" ? stats.errors[0]?.error ?? "Transfer failed" : null,
          payload: { direction: req.direction, mode: req.mode, durationMs: activeMs, summary: stats as object },
        },
      });
      emit(finalStatus, stats.errors[0]?.error);
    } catch (err) {
      const msg = (err as Error).message || "Transfer failed";
      const activeMs = elapsedMs();
      await prisma.backgroundJob.update({ where: { id: job.id }, data: { status: "FAILED", error: msg, activeMs, completedAt: new Date() } }).catch(() => {});
      emit("FAILED", msg);
    } finally {
      releaseCopyQuota(job.id);
      runningTransfers.delete(job.id);
    }
  })();

  return { jobId: job.id, bytesTotal: totalBytes };
}
