/**
 * path-security.ts
 *
 * Central path resolution and validation layer for all server-side filesystem
 * operations. Every mutative API route MUST call resolveAndValidate() before
 * touching the filesystem.
 *
 * Security guarantees:
 *   - No path can escape MEDIA_ROOT via ../, symlinks, or encoded traversals.
 *   - .LoomTrash and .tmp-upload are sandboxed — only Trash/upload APIs may
 *     resolve paths inside them.
 *   - All resolved paths are absolute and verified to be real (not symlinks
 *     to outside the root).
 */

import { realpath, access, lstat } from "fs/promises";
import { constants } from "fs";
import path from "path";

export const MEDIA_ROOT = path.resolve(process.env.MEDIA_ROOT || "/media");
export const TRASH_DIR = path.join(MEDIA_ROOT, ".LoomTrash");
export const UPLOAD_TEMP_DIR = path.join(MEDIA_ROOT, ".tmp-upload");

export type PathContext = "media" | "trash" | "upload-temp";

export class PathSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSecurityError";
  }
}

/**
 * Resolve a relative path against MEDIA_ROOT and validate it is safe.
 *
 * @param relativePath - User-supplied relative path (e.g. "Pics/Vacation/photo.jpg")
 * @param context - Which sandbox zone is allowed ("media", "trash", "upload-temp")
 * @param mustExist - If true, the resolved path must already exist on disk
 * @returns Absolute path guaranteed to be within the allowed root
 */
export async function resolveAndValidate(
  relativePath: string,
  context: PathContext = "media",
  mustExist = false
): Promise<string> {
  // Treat empty string or "." as the root of the allowed context
  if (relativePath === "" || relativePath === "." || relativePath == null) {
    // Return the allowedRoot — determine it inline here
    let allowedRoot: string;
    if (context === "trash") allowedRoot = TRASH_DIR;
    else if (context === "upload-temp") allowedRoot = UPLOAD_TEMP_DIR;
    else allowedRoot = MEDIA_ROOT;

    if (mustExist) {
      try {
        await access(allowedRoot, constants.F_OK);
      } catch {
        throw new PathSecurityError(`Path does not exist: root`);
      }
    }
    return allowedRoot;
  }

  // Reject obvious traversal patterns before any filesystem call
  if (typeof relativePath !== "string" || relativePath.includes("\0") || relativePath.includes("\\")) {
    throw new PathSecurityError(`Path traversal attempt blocked: ${String(relativePath)}`);
  }
  const normalized = path.posix.normalize(relativePath);
  if (
    normalized.startsWith("..") ||
    normalized.includes("/../") ||
    normalized === ".." ||
    path.isAbsolute(normalized)
  ) {
    throw new PathSecurityError(
      `Path traversal attempt blocked: ${relativePath}`
    );
  }

  // Determine the allowed root for this context
  let allowedRoot: string;
  switch (context) {
    case "trash":
      allowedRoot = TRASH_DIR;
      break;
    case "upload-temp":
      allowedRoot = UPLOAD_TEMP_DIR;
      break;
    default:
      allowedRoot = MEDIA_ROOT;
  }

  const allowedRootReal = await realpath(allowedRoot).catch(() => path.resolve(allowedRoot));
  const candidate = path.resolve(allowedRoot, normalized);
  if (!candidate.startsWith(allowedRoot + path.sep) && candidate !== allowedRoot) {
    throw new PathSecurityError(`Candidate path escapes root: ${relativePath}`);
  }

  // Walk every relative segment with lstat so neither internal symlinks
  // (/media/A/link -> /media/Secret), external symlinks, nor dangling symlinks
  // can ever be traversed, read, overwritten, or removed.
  const segments = normalized.split("/").filter(Boolean);
  let walkCur = allowedRootReal;
  for (const seg of segments) {
    walkCur = path.join(walkCur, seg);
    const st = await lstat(walkCur).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new PathSecurityError(`Symbolic link blocked inside storage: ${relativePath}`);
    }
  }

  // Resolve symlinks: if candidate doesn't exist yet, resolve the deepest
  // existing ancestor directory so an ancestor symlink can never escape.
  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch {
    if (mustExist) {
      throw new PathSecurityError(`Path does not exist: ${relativePath}`);
    }
    const trailing: string[] = [];
    let cur = candidate;
    while (cur !== allowedRoot && cur !== path.dirname(cur)) {
      trailing.unshift(path.basename(cur));
      cur = path.dirname(cur);
      try {
        const realParent = await realpath(cur);
        if (!realParent.startsWith(allowedRootReal + path.sep) && realParent !== allowedRootReal) {
          throw new PathSecurityError(`Ancestor escapes allowed root: ${relativePath}`);
        }
        resolved = path.join(allowedRoot, path.relative(allowedRootReal, realParent), ...trailing);
        break;
      } catch (err) {
        if (err instanceof PathSecurityError) throw err;
      }
    }
    // If cur walked up to allowedRoot itself, check allowedRoot and keep candidate
    resolved ??= candidate;
  }

  if (
    (!resolved.startsWith(allowedRootReal + path.sep) && resolved !== allowedRootReal) &&
    (!resolved.startsWith(allowedRoot + path.sep) && resolved !== allowedRoot)
  ) {
    throw new PathSecurityError(
      `Resolved path escapes allowed root. Candidate: ${candidate}, Resolved: ${resolved}, Root: ${allowedRoot}`
    );
  }

  if (mustExist) {
    try {
      await access(resolved, constants.F_OK);
    } catch {
      throw new PathSecurityError(
        `Path does not exist: ${relativePath}`
      );
    }
  }

  return resolved;
}

/**
 * Convert an absolute path back to a relative path under MEDIA_ROOT.
 * Used when writing to FileNode.relativePath.
 */
export function toRelativePath(absolutePath: string): string {
  const rel = path.relative(MEDIA_ROOT, absolutePath);
  if (rel.startsWith("..")) {
    throw new PathSecurityError(
      `Cannot make relative path: ${absolutePath} is outside MEDIA_ROOT`
    );
  }
  return rel;
}

/**
 * Validate that a resolved path is inside the standard media tree
 * (not inside .LoomTrash or .tmp-upload) — useful for operation targets
 * that must only affect user-visible files.
 */
export function assertNotInternalPath(absolutePath: string): void {
  const norm = path.normalize(absolutePath);
  if (
    norm === TRASH_DIR ||
    norm.startsWith(TRASH_DIR + path.sep) ||
    norm === UPLOAD_TEMP_DIR ||
    norm.startsWith(UPLOAD_TEMP_DIR + path.sep)
  ) {
    throw new PathSecurityError(
      `Operation target is in a sandboxed internal directory: ${absolutePath}`
    );
  }
}

/**
 * Hard guard to ensure an absolute path is strictly under MEDIA_ROOT.
 */
export function ensureUnderMediaRoot(absolutePath: string): void {
  const normalized = path.normalize(absolutePath);
  if (!normalized.startsWith(MEDIA_ROOT + path.sep) && normalized !== MEDIA_ROOT) {
    throw new PathSecurityError(
      `Path escapes MEDIA_ROOT: ${absolutePath}`
    );
  }
}
