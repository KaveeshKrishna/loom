/**
 * file-ops.ts — every change Loom makes to the user's files goes through here.
 *
 * Safety rules enforced for all operations:
 *   - Paths and names are validated and ACL-checked on their normalized form
 *     (fs-guard.ts). Operations on folders require access to the whole tree.
 *   - Nothing is ever overwritten in place. "Replace" moves the existing item
 *     to Trash first, so it can be restored.
 *   - The filesystem change happens first; if updating the index then fails,
 *     the filesystem change is rolled back so disk and database agree.
 *   - Descendant index rows are rewritten with a single SQL statement, so
 *     moving a folder with 50,000 files is one fast UPDATE, not 50,000.
 *   - Paths are locked hierarchically for the duration of each operation.
 */

import fs from "fs/promises";
import path from "path";
import { randomUUID } from "node:crypto";
import type { FileNode, Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { MEDIA_ROOT, TRASH_DIR, resolveAndValidate, PathSecurityError } from "./path-security";
import { acquireMultiPathLock } from "./fs-locks";
import { AclEvaluator, normalizeAclPath, rewriteAclPaths } from "./acl";
import { assertNoActiveHomeRootUnder, rewriteHomeRootPaths } from "./scope";
import { assertQuotaAvailable, quotaLockKey, releaseCopyQuota, reserveCopyQuota, withQuotaLock } from "./quota";
import {
  normalizeRelPath,
  validateName,
  resolveMediaPath,
  parentOf,
  baseName,
  joinRel,
  isSameOrDescendant,
  likeEscape,
  INTERNAL_NAMES,
} from "./fs-guard";
import {
  ensureDirectoryNodes,
  rewriteDescendantPaths,
  rewriteTrashOriginalPaths,
  sourceVersionOf,
  mimeTypeOf,
  upsertFileNodeFromDisk,
} from "./node-index";
import { publishChange, publishTreeChange } from "./events";
import { initFs } from "./fs-operations";
import { createReadStream, createWriteStream, constants as fsConstants } from "fs";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { beginTemp, fsyncDir, tempName, isLoomTempName } from "./fs-journal";
import { HttpError, badRequest, conflict, forbidden, notFound, type SessionUser } from "./http";

export type ConflictAction = "ask" | "skip" | "replace" | "keep_both";

export interface OpResult {
  path: string;
  status: "ok" | "skipped" | "conflict" | "queued" | "error";
  targetRel?: string;
  name?: string;
  error?: string;
  existing?: { name: string; type: "FILE" | "DIRECTORY" };
  jobId?: string;
  /** Legacy flags kept for older clients */
  success?: boolean;
  skipped?: boolean;
}

export const TRASH_RETENTION_DAYS = 15;
const TRASH_PREFIX = ".LoomTrash";

export function parseConflictAction(v: unknown, fallback: ConflictAction = "ask"): ConflictAction {
  return v === "skip" || v === "replace" || v === "keep_both" || v === "ask" ? v : fallback;
}

// ─── low-level helpers ───────────────────────────────────────────────────────

export async function lstatOrNull(abs: string) {
  try {
    return await fs.lstat(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Is `a` physically the same file as `b` (e.g. case-only rename on exFAT)? */
export async function sameFile(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([lstatOrNull(a), lstatOrNull(b)]);
  return !!sa && !!sb && sa.ino === sb.ino && sa.dev === sb.dev && sa.ino !== 0;
}

/** Windows-style unique name in a directory: "a.jpg" -> "a (1).jpg"; folders get no extension split. */
export async function uniqueName(dirAbs: string, name: string, isDir: boolean): Promise<string> {
  const ext = isDir ? "" : path.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  let candidate = name;
  for (let n = 1; ; n++) {
    if (!(await lstatOrNull(path.join(dirAbs, candidate)))) return candidate;
    candidate = `${base} (${n})${ext}`;
    if (n > 10_000) throw new Error("Could not find a free name");
  }
}

/** rename(2), falling back to a crash-safe copy + delete when crossing filesystems. */
async function moveOnDisk(srcAbs: string, destAbs: string): Promise<void> {
  try {
    await fs.rename(srcAbs, destAbs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    const st = await fs.lstat(srcAbs);
    await copyIntoPlace(srcAbs, path.dirname(destAbs), path.basename(destAbs), st.isDirectory());
    await fs.rm(srcAbs, { recursive: true, force: true });
  }
}

// ─── crash-safe copying ──────────────────────────────────────────────────────
//
// Copies are written to a hidden ".loom-tmp-…" name next to the destination
// (journaled, see fs-journal.ts) and only renamed to their real name once
// every byte is on disk. If the power goes out mid-copy, nothing half-copied
// ever appears in the library, and the temp file is removed on the next start.

export type ProgressFn = (bytes: number, files: number) => void;

/** Copy one file's data to `destAbs` (which must not exist), flush it, keep its times. */
async function copyFileData(srcAbs: string, destAbs: string, onProgress?: ProgressFn) {
  const st = await fs.stat(srcAbs);
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      onProgress?.(chunk.length, 0);
      cb(null, chunk);
    },
  });
  await pipeline(createReadStream(srcAbs), meter, createWriteStream(destAbs, { flags: "wx", mode: st.mode & 0o777 }));
  const fh = await fs.open(destAbs, "r+");
  try {
    await fh.datasync();
  } finally {
    await fh.close();
  }
  await fs.utimes(destAbs, st.atime, st.mtime);
  onProgress?.(0, 1);
}

/** Copy a folder tree into `destAbs` (created here). Symlinks and Loom temp files are skipped. */
async function copyTreeData(srcAbs: string, destAbs: string, onProgress?: ProgressFn) {
  const st = await fs.stat(srcAbs);
  await fs.mkdir(destAbs, { mode: st.mode & 0o777 });
  for (const e of await fs.readdir(srcAbs, { withFileTypes: true })) {
    if (isLoomTempName(e.name) || INTERNAL_NAMES.has(e.name)) continue;
    const s = path.join(srcAbs, e.name);
    const d = path.join(destAbs, e.name);
    if (e.isDirectory()) await copyTreeData(s, d, onProgress);
    else if (e.isFile()) await copyFileData(s, d, onProgress);
  }
  await fs.utimes(destAbs, st.atime, st.mtime).catch(() => {});
}

/**
 * Move a finished temp file/folder to `finalAbs` without ever overwriting
 * anything. Files use link()+unlink(), which fails atomically if the name is
 * taken; filesystems without hard links (exFAT) fall back to check-then-rename
 * under the caller's path lock.
 */
async function placeNoClobber(tempAbs: string, finalAbs: string, isDir: boolean) {
  const taken = () => Object.assign(new Error("Destination already exists"), { code: "EEXIST" });
  if (!isDir) {
    try {
      await fs.link(tempAbs, finalAbs);
      await fs.unlink(tempAbs);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") throw err;
      if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EXDEV", "EINVAL"].includes(code ?? "")) throw err;
    }
  }
  if (await lstatOrNull(finalAbs)) throw taken();
  await fs.rename(tempAbs, finalAbs);
}

/**
 * Crash-safe copy of a file or folder to `destDirAbs/name` (which must not
 * exist yet). Returns the final absolute path.
 */
export async function copyIntoPlace(srcAbs: string, destDirAbs: string, name: string, isDir: boolean, onProgress?: ProgressFn) {
  const tempAbs = path.join(destDirAbs, tempName());
  const finalAbs = path.join(destDirAbs, name);
  const journal = await beginTemp(tempAbs);
  try {
    if (isDir) await copyTreeData(srcAbs, tempAbs, onProgress);
    else await copyFileData(srcAbs, tempAbs, onProgress);
    await placeNoClobber(tempAbs, finalAbs, isDir);
    await fsyncDir(destDirAbs);
    return finalAbs;
  } catch (err) {
    await fs.rm(tempAbs, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    await journal.done();
  }
}

/** Case-only renames go through a temporary name so case-insensitive filesystems apply them. */
async function renameCaseOnly(srcAbs: string, destAbs: string): Promise<void> {
  const tmp = path.join(path.dirname(srcAbs), `.loom-rename-${randomUUID()}`);
  await fs.rename(srcAbs, tmp);
  try {
    await fs.rename(tmp, destAbs);
  } catch (err) {
    await fs.rename(tmp, srcAbs).catch(() => {});
    throw err;
  }
}

async function findLiveNode(rel: string) {
  return prisma.fileNode.findFirst({ where: { relativePath: rel, inTrash: false } });
}

/** Index an item that exists on disk but not in the DB (e.g. never scanned). */
async function findOrIndexNode(rel: string): Promise<FileNode> {
  const node = await findLiveNode(rel);
  if (node) return node;
  await ensureDirectoryNodes(parentOf(rel));
  return upsertFileNodeFromDisk(rel, { keepIdentity: true });
}

/** Remove index rows for a path that no longer exists on disk. */
async function deleteStaleSubtree(tx: Prisma.TransactionClient | typeof prisma, rel: string) {
  await tx.fileNode.deleteMany({
    where: {
      inTrash: false,
      OR: [{ relativePath: rel }, { relativePath: { startsWith: rel + "/" } }],
    },
  });
}

async function audit(userId: string | null, action: string, details: Record<string, unknown>) {
  await prisma.auditLog.create({ data: { userId, action, details: details as object } }).catch((err) =>
    console.error("[audit] failed to write log entry", err)
  );
}

interface Target {
  rel: string;
  abs: string;
  name: string;
}

/**
 * Work out the final target for an item landing in `destDirAbs` under
 * `wantedName`, applying the conflict policy. Returns null for "skip" and
 * a conflict result for "ask".
 */
async function resolveTarget(
  user: SessionUser,
  acl: AclEvaluator,
  srcAbs: string | null,
  destDirRel: string,
  destDirAbs: string,
  wantedName: string,
  isDir: boolean,
  onConflict: ConflictAction
): Promise<Target | OpResult | null> {
  let name = wantedName;
  let abs = path.join(destDirAbs, name);
  const existing = await lstatOrNull(abs);
  if (existing?.isSymbolicLink()) {
    throw badRequest("Symbolic links are not supported");
  }
  if (existing && !(srcAbs && (await sameFile(srcAbs, abs)))) {
    switch (onConflict) {
      case "skip":
        return null;
      case "keep_both":
        name = await uniqueName(destDirAbs, wantedName, isDir);
        abs = path.join(destDirAbs, name);
        break;
      case "replace": {
        if (user.role !== "OWNER" && !user.canDelete) {
          throw forbidden("Delete permission is required to replace existing items");
        }
        const existingRel = joinRel(destDirRel, name);
        if (srcAbs && srcAbs.startsWith(abs + path.sep)) {
          throw badRequest("Can't replace a folder with something inside it");
        }
        if (!acl.canAccessTree(existingRel)) throw forbidden("You can't replace that item");
        await trashLocked(user, existingRel, abs);
        break;
      }
      default:
        return {
          path: joinRel(destDirRel, name),
          status: "conflict",
          error: "An item with that name already exists",
          existing: { name, type: existing.isDirectory() ? "DIRECTORY" : "FILE" },
        };
    }
  }
  return { rel: joinRel(destDirRel, name), abs, name };
}

function isTarget(t: Target | OpResult | null): t is Target {
  return !!t && "abs" in t;
}

function ok(src: string, t: Target): OpResult {
  return { path: src, status: "ok", targetRel: t.rel, name: t.name, success: true };
}

function failed(src: string, err: unknown): OpResult {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "ECANCELED") return { path: src, status: "skipped", skipped: true, error: "Cancelled" };
  const message =
    err instanceof HttpError
      ? err.message
      : err instanceof PathSecurityError
        ? /does not exist/.test(err.message)
          ? "Item not found — it may have been moved or deleted"
          : "Invalid path"
        : code === "ENOSPC"
          ? "The disk is full"
          : code === "EACCES" || code === "EPERM"
            ? "Loom doesn't have permission to change this on disk"
            : code === "ENOTEMPTY" || code === "EEXIST"
              ? "Something already exists at the destination"
              : "Operation failed";
  if (!(err instanceof HttpError) && !(err instanceof PathSecurityError)) console.error("[file-ops]", src, err);
  return { path: src, status: "error", error: message };
}

// ─── move / rename ───────────────────────────────────────────────────────────

/**
 * Move `srcRel` into `destDirRel`, optionally renaming it. Rename is a move
 * within the same directory.
 */
export async function moveItem(
  user: SessionUser,
  acl: AclEvaluator,
  opts: { srcRel: string; destDirRel: string; newName?: string; onConflict: ConflictAction }
): Promise<OpResult> {
  const srcRel = normalizeRelPath(opts.srcRel);
  try {
    if (user.disabled || (user.role !== "OWNER" && !user.canWrite)) {
      throw forbidden("Write permission is disabled for your account");
    }
    if (opts.onConflict === "replace" && user.role !== "OWNER" && !user.canDelete) {
      throw forbidden("Delete permission is required to replace existing items");
    }
    if (!srcRel) throw badRequest("Can't move the root folder");
    if (user.role !== "OWNER" && acl.homeRootPath && normalizeAclPath(srcRel) === acl.homeRootPath) {
      throw forbidden("Can't move or rename your workspace root folder");
    }
    const destDirRel = normalizeRelPath(opts.destDirRel);
    const newName = validateName(opts.newName ?? baseName(srcRel));
    const targetRelWanted = joinRel(destDirRel, newName);

    if (!acl.canAccessTree(srcRel)) throw forbidden("Access denied to source");
    if (!acl.canTraverse(destDirRel) || !acl.canAccess(targetRelWanted)) {
      throw forbidden("Access denied to destination");
    }
    if (isSameOrDescendant(destDirRel, srcRel)) {
      throw badRequest("Can't move a folder into itself");
    }
    if (targetRelWanted === srcRel) return { path: srcRel, status: "ok", targetRel: srcRel, name: newName, success: true };

    const srcAbs = await resolveMediaPath(srcRel, true);
    const destDirAbs = await resolveMediaPath(destDirRel, true);
    if (!(await fs.stat(destDirAbs)).isDirectory()) throw badRequest("Destination is not a folder");

    const release = await acquireMultiPathLock([srcAbs, path.join(destDirAbs, newName)]);
    try {
      const srcStat = await fs.lstat(srcAbs);
      if (srcStat.isSymbolicLink()) throw badRequest("Symbolic links cannot be moved");
      const isDir = srcStat.isDirectory();
      const node = await findOrIndexNode(srcRel);

      const t = await resolveTarget(user, acl, srcAbs, destDirRel, destDirAbs, newName, isDir, opts.onConflict);
      if (!t) return { path: srcRel, status: "skipped", skipped: true };
      if (!isTarget(t)) return t;

      const caseOnly = await sameFile(srcAbs, t.abs);
      if (caseOnly) await renameCaseOnly(srcAbs, t.abs);
      else await moveOnDisk(srcAbs, t.abs);

      try {
        await prisma.$transaction(async (tx) => {
          if (!caseOnly) await deleteStaleSubtree(tx, t.rel);
          await tx.fileNode.update({
            where: { id: node.id },
            data: { relativePath: t.rel, parentPath: parentOf(t.rel), name: t.name },
          });
          if (isDir) {
            await rewriteDescendantPaths(tx, srcRel, t.rel, { fromTrash: false });
            await rewriteAclPaths(tx, srcRel, t.rel);
            await rewriteHomeRootPaths(tx, srcRel, t.rel);
            await rewriteTrashOriginalPaths(tx, srcRel, t.rel);
          }
        });
      } catch (dbErr) {
        // Put the item back so the index and the disk agree.
        await (caseOnly ? renameCaseOnly(t.abs, srcAbs) : moveOnDisk(t.abs, srcAbs)).catch((e) =>
          console.error("[file-ops] rollback of move failed", srcRel, e)
        );
        throw dbErr;
      }

      const renamed = parentOf(srcRel) === destDirRel;
      await audit(user.id, renamed ? "RENAME" : "MOVE", { source: srcRel, dest: t.rel });
      await publishTreeChange([parentOf(srcRel), destDirRel], [node.id]);
      return ok(srcRel, t);
    } finally {
      release();
    }
  } catch (err) {
    return failed(srcRel, err);
  }
}

// ─── copy ────────────────────────────────────────────────────────────────────

async function walkTree(rootAbs: string, onEntry: (abs: string, isDir: boolean) => void | Promise<void>) {
  const entries = await fs.readdir(rootAbs, { withFileTypes: true });
  for (const e of entries) {
    const abs = path.join(rootAbs, e.name);
    if (e.isDirectory()) {
      await onEntry(abs, true);
      await walkTree(abs, onEntry);
    } else if (e.isFile()) {
      await onEntry(abs, false);
    }
  }
}

/** Index a freshly copied tree, reusing the source's content identities (no re-hashing). */
async function indexCopiedTree(srcRel: string, targetRel: string) {
  const sourceNodes = await prisma.fileNode.findMany({
    where: { inTrash: false, relativePath: { startsWith: srcRel + "/" }, type: "FILE" },
    select: { relativePath: true, contentIdentityId: true, sourceVersion: true, browserCompatible: true },
  });
  const bySub = new Map(sourceNodes.map((n) => [n.relativePath.slice(srcRel.length), n]));
  const rows: Prisma.FileNodeCreateManyInput[] = [];
  const targetAbs = path.join(MEDIA_ROOT, targetRel);
  await walkTree(targetAbs, async (abs, isDir) => {
    const rel = path.relative(MEDIA_ROOT, abs).split(path.sep).join("/");
    const st = await fs.stat(abs);
    const sv = isDir ? null : sourceVersionOf(st);
    const src = bySub.get(rel.slice(targetRel.length));
    const inherit = src && src.sourceVersion === sv;
    rows.push({
      relativePath: rel,
      parentPath: parentOf(rel),
      name: baseName(rel),
      type: isDir ? "DIRECTORY" : "FILE",
      mimeType: isDir ? null : mimeTypeOf(rel),
      size: isDir ? null : BigInt(st.size),
      modifiedAt: st.mtime,
      sourceVersion: sv,
      contentIdentityId: inherit ? src!.contentIdentityId : null,
      browserCompatible: inherit ? src!.browserCompatible : null,
    });
  });
  for (let i = 0; i < rows.length; i += 1000) {
    await prisma.fileNode.createMany({ data: rows.slice(i, i + 1000), skipDuplicates: true });
  }
}

async function measureTreeBytes(abs: string): Promise<number> {
  let bytes = 0;
  for (const e of await fs.readdir(abs, { withFileTypes: true }).catch(() => [])) {
    if (INTERNAL_NAMES.has(e.name) || isLoomTempName(e.name) || e.isSymbolicLink()) continue;
    const p = path.join(abs, e.name);
    if (e.isDirectory()) bytes += await measureTreeBytes(p);
    else if (e.isFile()) bytes += (await fs.lstat(p).catch(() => null))?.size ?? 0;
  }
  return bytes;
}

export async function copyItem(
  user: SessionUser,
  acl: AclEvaluator,
  opts: { srcRel: string; destDirRel: string; onConflict: ConflictAction; onProgress?: ProgressFn }
): Promise<OpResult> {
  const srcRel = normalizeRelPath(opts.srcRel);
  try {
    if (user.disabled || (user.role !== "OWNER" && !user.canWrite)) {
      throw forbidden("Write permission is disabled for your account");
    }
    if (opts.onConflict === "replace" && user.role !== "OWNER" && !user.canDelete) {
      throw forbidden("Delete permission is required to replace existing items");
    }
    if (!srcRel) throw badRequest("Can't copy the root folder");
    const destDirRel = normalizeRelPath(opts.destDirRel);
    const name = baseName(srcRel);
    if (!acl.canAccessTree(srcRel)) throw forbidden("Access denied to source");
    if (!acl.canTraverse(destDirRel) || !acl.canAccess(joinRel(destDirRel, name))) {
      throw forbidden("Access denied to destination");
    }
    if (isSameOrDescendant(destDirRel, srcRel)) throw badRequest("Can't copy a folder into itself");

    const srcAbs = await resolveMediaPath(srcRel, true);
    const destDirAbs = await resolveMediaPath(destDirRel, true);
    if (!(await fs.stat(destDirAbs)).isDirectory()) throw badRequest("Destination is not a folder");

    const release = await acquireMultiPathLock([srcAbs, path.join(destDirAbs, name)]);
    try {
      const srcStat = await fs.lstat(srcAbs);
      if (srcStat.isSymbolicLink()) throw badRequest("Cannot copy symlink");
      const isDir = srcStat.isDirectory();
      // Copying onto itself (same folder) always keeps both.
      const policy = destDirRel === parentOf(srcRel) ? "keep_both" : opts.onConflict;
      const t = await resolveTarget(user, acl, null, destDirRel, destDirAbs, name, isDir, policy);
      if (!t) return { path: srcRel, status: "skipped", skipped: true };
      if (!isTarget(t)) return t;

      let quotaJobId: string | null = null;
      if (user.role !== "OWNER" && user.storageQuotaBytes != null) {
        const needed = isDir ? await measureTreeBytes(srcAbs) : srcStat.size;
        const lockKey = quotaLockKey(user);
        await withQuotaLock(lockKey, async () => {
          await assertQuotaAvailable(user, needed);
          quotaJobId = `copy-op:${randomUUID()}`;
          reserveCopyQuota(lockKey, quotaJobId, needed);
        });
      }

      try {
        await copyIntoPlace(srcAbs, destDirAbs, t.name, isDir, opts.onProgress);
      } finally {
        if (quotaJobId) releaseCopyQuota(quotaJobId);
      }

      try {
        await prisma.$transaction(async (tx) => {
          await deleteStaleSubtree(tx, t.rel);
        });
        const srcNode = await findLiveNode(srcRel);
        const st = await fs.stat(t.abs);
        const inherit = srcNode && (isDir || srcNode.sourceVersion === sourceVersionOf(st));
        await upsertFileNodeFromDisk(t.rel, {
          contentIdentityId: inherit ? srcNode!.contentIdentityId : null,
        });
        if (isDir) await indexCopiedTree(srcRel, t.rel);
      } catch (dbErr) {
        await fs.rm(t.abs, { recursive: true, force: true }).catch(() => {});
        throw dbErr;
      }

      await audit(user.id, "COPY", { source: srcRel, dest: t.rel });
      await publishTreeChange([destDirRel]);
      return ok(srcRel, t);
    } finally {
      release();
    }
  } catch (err) {
    return failed(srcRel, err);
  }
}

// ─── trash ───────────────────────────────────────────────────────────────────

/** Move an item into .LoomTrash. Caller must hold the lock for `abs`. */
async function trashLocked(user: SessionUser, rel: string, abs: string, kind = "DELETE") {
  const st = await fs.lstat(abs);
  if (st.isSymbolicLink()) throw badRequest("Symbolic links cannot be moved to Trash");
  if (kind !== "VERSION") {
    await assertNoActiveHomeRootUnder(rel);
  }
  await initFs();
  const node = await findOrIndexNode(rel);
  const trashName = `${randomUUID()}_${baseName(rel)}`;
  const trashAbs = path.join(TRASH_DIR, trashName);
  const newRoot = `${TRASH_PREFIX}/${trashName}`;
  const isDir = node.type === "DIRECTORY";

  await moveOnDisk(abs, trashAbs);
  try {
    await prisma.$transaction(async (tx) => {
      await tx.fileNode.update({
        where: { id: node.id },
        data: { inTrash: true, relativePath: newRoot, parentPath: TRASH_PREFIX },
      });
      if (isDir) await rewriteDescendantPaths(tx, rel, newRoot, { setInTrash: true, fromTrash: false });
      await tx.trashItem.create({
        data: {
          fileNodeId: node.id,
          originalPath: rel,
          trashPath: trashName,
          deletedByUserId: user.id,
          expiresAt: new Date(Date.now() + TRASH_RETENTION_DAYS * 86_400_000),
          kind,
        },
      });
    });
  } catch (dbErr) {
    await moveOnDisk(trashAbs, abs).catch((e) => console.error("[file-ops] rollback of trash failed", rel, e));
    throw dbErr;
  }
  await audit(user.id, "TRASH", { path: rel, trashPath: trashName });
  await publishTreeChange([parentOf(rel), TRASH_PREFIX], [node.id]);
  return node;
}

/**
 * Move the item at `rel` to Trash because something is replacing it. The
 * caller must hold the path lock for `abs`.
 */
export async function trashForReplace(user: SessionUser, rel: string, abs: string) {
  return trashLocked(user, rel, abs);
}

export async function trashItem(user: SessionUser, acl: AclEvaluator, relInput: string): Promise<OpResult> {
  const rel = normalizeRelPath(relInput);
  try {
    if (user.disabled || (user.role !== "OWNER" && !user.canDelete)) {
      throw forbidden("Delete permission is disabled for your account");
    }
    if (!rel) throw badRequest("Can't delete the root folder");
    if (user.role !== "OWNER" && acl.homeRootPath && normalizeAclPath(rel) === acl.homeRootPath) {
      throw forbidden("Can't delete your workspace root folder");
    }
    if (!acl.canAccessTree(rel)) throw forbidden();
    const abs = await resolveMediaPath(rel, true);
    const release = await acquireMultiPathLock([abs]);
    try {
      await trashLocked(user, rel, abs);
      return { path: rel, status: "ok", success: true };
    } finally {
      release();
    }
  } catch (err) {
    return failed(rel, err);
  }
}

/**
 * Save a copy of a file into the trash as a "previous version" before it is
 * overwritten (used by the text editor). The original stays in place.
 */
export async function saveVersionToTrash(user: SessionUser, rel: string, abs: string): Promise<void> {
  await initFs();
  const trashName = `${randomUUID()}_${baseName(rel)}`;
  const trashAbs = path.join(TRASH_DIR, trashName);
  const st = await fs.stat(abs);
  await fs.copyFile(abs, trashAbs, fsConstants.COPYFILE_EXCL);
  await fs.utimes(trashAbs, st.atime, st.mtime);
  try {
    const live = await findLiveNode(rel);
    await prisma.$transaction(async (tx) => {
      const node = await tx.fileNode.create({
        data: {
          relativePath: `${TRASH_PREFIX}/${trashName}`,
          parentPath: TRASH_PREFIX,
          name: baseName(rel),
          type: "FILE",
          mimeType: mimeTypeOf(rel),
          size: BigInt(st.size),
          modifiedAt: st.mtime,
          sourceVersion: sourceVersionOf(st),
          contentIdentityId: live?.contentIdentityId ?? null,
          inTrash: true,
        },
      });
      await tx.trashItem.create({
        data: {
          fileNodeId: node.id,
          originalPath: rel,
          trashPath: trashName,
          deletedByUserId: user.id,
          expiresAt: new Date(Date.now() + TRASH_RETENTION_DAYS * 86_400_000),
          kind: "VERSION",
        },
      });
    });
  } catch (err) {
    await fs.rm(trashAbs, { force: true }).catch(() => {});
    throw err;
  }
}

// ─── restore ─────────────────────────────────────────────────────────────────

export async function restoreItem(
  user: SessionUser,
  acl: AclEvaluator,
  opts: { fileNodeId: string; destDirRel?: string | null; onConflict: ConflictAction }
): Promise<OpResult & { id: string }> {
  const id = opts.fileNodeId;
  try {
    if (user.disabled || (user.role !== "OWNER" && !user.canWrite)) {
      throw forbidden("Write permission is disabled for your account");
    }
    if (opts.onConflict === "replace" && user.role !== "OWNER" && !user.canDelete) {
      throw forbidden("Delete permission is required to replace existing items");
    }
    await initFs();
    const item = await prisma.trashItem.findUnique({ where: { fileNodeId: id }, include: { fileNode: true } });
    if (!item) throw notFound("Trash item not found");
    if (!acl.isOwner) {
      const origNorm = normalizeAclPath(item.originalPath);
      const inHome = !acl.homeRootPath || origNorm.startsWith(acl.homeRootPath + "/");
      if (!inHome || !acl.canAccessTree(origNorm)) {
        throw forbidden("You don't have permission to restore this item");
      }
    }

    const name = baseName(item.originalPath);
    const destDirRel =
      opts.destDirRel != null ? normalizeRelPath(opts.destDirRel) : parentOf(item.originalPath);
    if (!acl.canAccess(joinRel(destDirRel, name)) || !acl.canTraverse(destDirRel)) {
      throw forbidden("Access denied to the restore location");
    }

    const trashAbs = path.join(TRASH_DIR, item.trashPath);
    await resolveAndValidate(item.trashPath, "trash", true).catch(() => {
      throw notFound("The item is missing from the trash folder on disk");
    });

    // Enforce quota on restore: items already counted inside the caller's quota
    // scope require zero net addition (still rejecting if already over quota);
    // items excluded from their own Trash footprint (e.g. another user's delete
    // for an unscoped Family quota) add their size.
    const isDir = item.fileNode.type === "DIRECTORY";
    if (user.role !== "OWNER" && user.storageQuotaBytes != null) {
      let restoreBytes = item.fileNode.size ?? BigInt(0);
      if (isDir) {
        const prefix = `${TRASH_PREFIX}/${item.trashPath}/`;
        const agg = await prisma.fileNode.aggregate({
          _sum: { size: true },
          where: { inTrash: true, type: "FILE", relativePath: { startsWith: prefix } },
        });
        restoreBytes = agg._sum.size ?? BigInt(0);
      }
      const alreadyCounted = Boolean(acl.homeRootPath) || acl.canAccessTree(item.originalPath);
      await withQuotaLock(quotaLockKey(user), () => assertQuotaAvailable(user, alreadyCounted ? 0 : restoreBytes));
    }

    // Recreate the parent folder if it was deleted or moved away meanwhile.
    const destDirAbs = await resolveMediaPath(destDirRel);
    await fs.mkdir(destDirAbs, { recursive: true });
    await ensureDirectoryNodes(destDirRel);

    const release = await acquireMultiPathLock([trashAbs, path.join(destDirAbs, name)]);
    try {
      const t = await resolveTarget(user, acl, null, destDirRel, destDirAbs, name, isDir, opts.onConflict);
      if (!t) return { id, path: item.originalPath, status: "skipped", skipped: true };
      if (!isTarget(t)) return { ...t, id, error: "Something already exists at the original location" };

      await moveOnDisk(trashAbs, t.abs);
      const trashRoot = `${TRASH_PREFIX}/${item.trashPath}`;
      try {
        await prisma.$transaction(async (tx) => {
          await deleteStaleSubtree(tx, t.rel);
          await tx.fileNode.update({
            where: { id: item.fileNodeId },
            data: { inTrash: false, relativePath: t.rel, parentPath: parentOf(t.rel), name: t.name },
          });
          if (isDir) await rewriteDescendantPaths(tx, trashRoot, t.rel, { setInTrash: false, fromTrash: true });
          await tx.trashItem.delete({ where: { id: item.id } });
        });
      } catch (dbErr) {
        await moveOnDisk(t.abs, trashAbs).catch((e) => console.error("[file-ops] rollback of restore failed", e));
        throw dbErr;
      }
      await audit(user.id, "RESTORE", { path: t.rel, trashPath: item.trashPath });
      await publishTreeChange([destDirRel, TRASH_PREFIX], [item.fileNodeId]);
      return { ...ok(item.originalPath, t), id };
    } finally {
      release();
    }
  } catch (err) {
    return { ...failed(id, err), id };
  }
}

// ─── permanent delete ────────────────────────────────────────────────────────

async function purgeTrashItem(item: { id: string; fileNodeId: string; trashPath: string }) {
  const trashAbs = path.join(TRASH_DIR, item.trashPath);
  await resolveAndValidate(item.trashPath, "trash").catch(() => {
    throw badRequest("Invalid trash path");
  });
  const release = await acquireMultiPathLock([trashAbs]);
  try {
    // Index first: if removing bytes then fails midway, the scanner's trash
    // sweep deletes the leftovers. The reverse order could leave rows
    // pointing at deleted files.
    await prisma.$transaction(async (tx) => {
      await tx.fileNode.deleteMany({
        where: { relativePath: { startsWith: `${TRASH_PREFIX}/${item.trashPath}/` } },
      });
      await tx.fileNode.delete({ where: { id: item.fileNodeId } });
    });
    await fs.rm(trashAbs, { recursive: true, force: true });
  } finally {
    release();
  }
}

export async function deleteTrashItemForever(user: SessionUser, trashItemId: string, acl?: AclEvaluator) {
  if (user.disabled || (user.role !== "OWNER" && !user.canDelete)) {
    throw forbidden("Delete permission is disabled for your account");
  }
  const item = await prisma.trashItem.findUnique({ where: { id: trashItemId } });
  if (!item) throw notFound("Trash item not found");
  const evalAcl = acl ?? (await (await import("./acl")).getAcl(user));
  if (!evalAcl.isOwner) {
    const origNorm = normalizeAclPath(item.originalPath);
    const inHome = !evalAcl.homeRootPath || origNorm.startsWith(evalAcl.homeRootPath + "/");
    if (!inHome || !evalAcl.canAccessTree(origNorm)) throw forbidden();
  }
  await purgeTrashItem(item);
  await audit(user.id, "PERMANENT_DELETE", { originalPath: item.originalPath, trashPath: item.trashPath });
  await publishChange([TRASH_PREFIX]);
}

/** Owner empties everything; non-Owners empty all Trash items within their accessible folder scope. */
export async function emptyTrash(user: SessionUser, acl?: AclEvaluator) {
  if (user.disabled || (user.role !== "OWNER" && !user.canDelete)) {
    throw forbidden("Delete permission is disabled for your account");
  }
  const evalAcl = acl ?? (await (await import("./acl")).getAcl(user));
  const candidates = await prisma.trashItem.findMany({
    where:
      !evalAcl.isOwner && evalAcl.homeRootPath
        ? { originalPath: { startsWith: evalAcl.homeRootPath + "/" } }
        : undefined,
  });
  const items = evalAcl.isOwner
    ? candidates
    : candidates.filter((it) => evalAcl.canAccessTree(normalizeAclPath(it.originalPath)));
  let deleted = 0;
  const errors: { id: string; error: string }[] = [];
  for (const item of items) {
    try {
      await purgeTrashItem(item);
      deleted++;
    } catch (err) {
      console.error("[file-ops] empty trash failed for", item.trashPath, err);
      errors.push({ id: item.id, error: "Could not delete" });
    }
  }
  await audit(user.id, "EMPTY_TRASH", { count: deleted, total: items.length });
  await publishChange([TRASH_PREFIX]);
  return { deletedCount: deleted, errors };
}

// ─── mkdir ───────────────────────────────────────────────────────────────────

export type MkdirIfExists = "rename" | "reuse" | "conflict";

export interface MkdirOptions {
  ifExists?: MkdirIfExists;
  batchId?: string | null;
}

export async function makeDirectory(
  user: SessionUser,
  acl: AclEvaluator,
  parentInput: string,
  nameInput: string,
  opts: MkdirOptions = {}
) {
  if (user.disabled || (user.role !== "OWNER" && !user.canWrite)) {
    throw forbidden("Write permission is disabled for your account");
  }
  const parentRel = normalizeRelPath(parentInput);
  const wanted = validateName(nameInput);
  const ifExists: MkdirIfExists = opts.ifExists === "reuse" || opts.ifExists === "conflict" ? opts.ifExists : "rename";
  const batchId = typeof opts.batchId === "string" && /^[\w-]{6,100}$/.test(opts.batchId) ? opts.batchId : null;

  if (!acl.canTraverse(parentRel)) throw forbidden();

  if (ifExists === "reuse") {
    const targetRel = joinRel(parentRel, wanted);
    const rootBase = !acl.isOwner && acl.homeRootPath ? acl.homeRootPath : "";
    if (rootBase) {
      // Ensure workspace root itself already exists cleanly before traversing below it.
      await resolveMediaPath(rootBase, true);
    }
    const tailRel = rootBase
      ? targetRel.startsWith(rootBase + "/")
        ? targetRel.slice(rootBase.length + 1)
        : ""
      : targetRel;
    const segments = tailRel ? tailRel.split("/") : [];
    const newlyCreatedDirs: string[] = [];
    let currentRel = rootBase;
    let created = false;

    for (const seg of segments) {
      validateName(seg);
      currentRel = joinRel(currentRel, seg);
      const isTarget = currentRel === targetRel;
      if (!(isTarget ? acl.canAccess(currentRel) : acl.canTraverse(currentRel))) throw forbidden();
      const segAbs = await resolveMediaPath(currentRel, false);
      const existing = await lstatOrNull(segAbs);
      if (existing) {
        if (existing.isSymbolicLink()) throw badRequest("Cannot traverse symlinked folder");
        if (!existing.isDirectory()) throw conflict(`"${seg}" already exists as a file`);
        continue;
      }
      if (!acl.canAccess(currentRel)) throw forbidden();
      try {
        await fs.mkdir(segAbs);
        newlyCreatedDirs.push(currentRel);
        if (currentRel === targetRel) created = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const raced = await lstatOrNull(segAbs);
        if (!raced || raced.isSymbolicLink() || !raced.isDirectory()) {
          throw conflict(`"${seg}" already exists as a file`);
        }
      }
    }

    const indexed = await ensureDirectoryNodes(targetRel);
    if (batchId && newlyCreatedDirs.length > 0) {
      await prisma.uploadBatchArtifact
        .createMany({
          data: newlyCreatedDirs.map((rel) => ({
            userId: user.id,
            batchId,
            kind: "DIR",
            relativePath: rel,
          })),
          skipDuplicates: true,
        })
        .catch(() => {});
    }
    if (created || indexed.length > 0) {
      const changedParents = [...new Set([parentRel, ...newlyCreatedDirs.map(parentOf), ...indexed.map(parentOf)])];
      if (created) await audit(user.id, "MKDIR", { path: targetRel });
      await publishTreeChange(changedParents);
    }
    return { path: targetRel, name: wanted, created };
  }

  const targetRel = joinRel(parentRel, wanted);
  if (!acl.canAccess(targetRel)) throw forbidden();
  const parentAbs = await resolveMediaPath(parentRel, true);
  if (!(await fs.stat(parentAbs)).isDirectory()) throw badRequest("Parent is not a folder");

  if (ifExists === "conflict") {
    const existing = await lstatOrNull(path.join(parentAbs, wanted));
    if (existing) throw conflict(`"${wanted}" already exists`);
  }

  // mkdir without {recursive} is atomic: EEXIST means the name is taken.
  let name = wanted;
  for (let n = 1; ; n++) {
    try {
      await fs.mkdir(path.join(parentAbs, name));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n > 1000) throw err;
      name = `${wanted} (${n})`;
    }
  }
  const rel = joinRel(parentRel, name);
  try {
    await ensureDirectoryNodes(parentRel);
    await prisma.fileNode.deleteMany({ where: { inTrash: false, relativePath: { startsWith: rel + "/" } } });
    await upsertFileNodeFromDisk(rel);
  } catch (err) {
    await fs.rmdir(path.join(parentAbs, name)).catch(() => {});
    throw err;
  }
  await audit(user.id, "MKDIR", { path: rel });
  await publishTreeChange([parentRel]);
  return { path: rel, name, created: true };
}

// ─── misc ────────────────────────────────────────────────────────────────────

/** Sum of sizes of all live files under a folder, strictly respecting `acl`. */
export async function folderStats(rel: string, acl?: AclEvaluator) {
  if (acl && !acl.isOwner) {
    if (!acl.canAccess(rel)) {
      return { size: BigInt(0), files: 0, dirs: 0, restricted: true };
    }
    if (!acl.canAccessTree(rel)) {
      const prefix = rel ? likeEscape(rel) + "/%" : "%";
      const rows = await prisma.$queryRaw<{ relativePath: string; type: string; size: bigint | null }[]>`
        SELECT "relativePath", "type", "size"
        FROM "file_nodes"
        WHERE "inTrash" = false AND "isVisible" = true AND "relativePath" LIKE ${prefix} ESCAPE '\\'`;
      let size = BigInt(0);
      let files = 0;
      let dirs = 0;
      for (const r of rows) {
        if (!acl.canAccess(r.relativePath)) continue;
        if (r.type === "DIRECTORY") dirs++;
        else {
          files++;
          if (r.size) size += r.size;
        }
      }
      return { size, files, dirs, restricted: false };
    }
  }
  const prefix = rel ? likeEscape(rel) + "/%" : "%";
  const rows = await prisma.$queryRaw<{ size: bigint | null; files: bigint; dirs: bigint }[]>`
    SELECT COALESCE(SUM("size") FILTER (WHERE type = 'FILE'), 0)::bigint AS size,
           COUNT(*) FILTER (WHERE type = 'FILE') AS files,
           COUNT(*) FILTER (WHERE type = 'DIRECTORY') AS dirs
    FROM "file_nodes"
    WHERE "inTrash" = false AND "isVisible" = true AND "relativePath" LIKE ${prefix} ESCAPE '\\'`;
  const r = rows[0];
  return { size: r?.size ?? BigInt(0), files: Number(r?.files ?? 0), dirs: Number(r?.dirs ?? 0), restricted: false };
}
