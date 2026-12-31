/**
 * user-admin.ts — shared validation helpers for Owner user management
 * (POST /api/users, PATCH /api/users/:id).
 */

import fs from "fs/promises";
import { normalizeRelPath, validateName, resolveMediaPath } from "./fs-guard";
import { badRequest } from "./http-errors";

const MAX_QUOTA_BYTES = BigInt(100) * BigInt(1024) ** BigInt(4); // 100 TB
const MIN_QUOTA_BYTES = BigInt(1024 * 1024); // 1 MB

export const USER_ADMIN_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
  homeRootPath: true,
  storageQuotaBytes: true,
  canWrite: true,
  canDelete: true,
  canShare: true,
  canAccessGoogleDrive: true,
  canAddGoogleDrive: true,
  categoryId: true,
  category: { select: { id: true, name: true, slug: true, color: true } },
  disabled: true,
  scopeVersion: true,
  createdAt: true,
} as const;

/**
 * Validate and resolve an optional scoped home root directory under MEDIA_ROOT.
 * Empty string or null clears the scoped root (returning null = full `/` tree).
 */
export async function parseHomeRootPath(raw: unknown): Promise<string | null> {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw !== "string") throw badRequest("homeRootPath must be a string or null");
  const norm = normalizeRelPath(raw);
  if (!norm) return null;
  norm.split("/").forEach(validateName);
  const abs = await resolveMediaPath(norm, true, { touchActivity: false }).catch(() => {
    throw badRequest(`Workspace folder "${norm}" does not exist on disk`);
  });
  const st = await fs.lstat(abs).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw badRequest(`Workspace "${norm}" must be a real folder`);
  }
  return norm;
}

/** Validate an optional storage quota (in bytes). Null/empty means unlimited. */
export function parseStorageQuotaBytes(raw: unknown): bigint | null {
  if (raw === null || raw === undefined || raw === "") return null;
  let bytes: bigint;
  try {
    if (typeof raw === "bigint") bytes = raw;
    else if (typeof raw === "number") {
      if (!Number.isSafeInteger(raw)) throw new Error();
      bytes = BigInt(raw);
    } else if (typeof raw === "string") {
      const t = raw.trim();
      if (!/^\d+$/.test(t)) throw new Error();
      bytes = BigInt(t);
    } else {
      throw new Error();
    }
  } catch {
    throw badRequest("storageQuotaBytes must be a positive integer or null");
  }
  if (bytes < MIN_QUOTA_BYTES || bytes > MAX_QUOTA_BYTES) {
    throw badRequest("Storage quota must be between 1 MB and 100 TB");
  }
  return bytes;
}
