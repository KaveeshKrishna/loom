/**
 * gdrive/permissions.ts — strict default-deny access control for Google Drive.
 *
 * Rules:
 *  1. Every OWNER account ALWAYS has irrevocable full access to ALL connected
 *     Google Drive accounts (whether added by an Owner or by a non-Owner).
 *     NO user — neither a non-Owner creator nor another Owner — can disable,
 *     hide, or revoke an Owner's access.
 *  2. By default, non-Owner users have ZERO access (`canAccessGoogleDrive=false`,
 *     `canAddGoogleDrive=false`, no GoogleDrivePermission rows).
 *  3. A non-Owner with `canAddGoogleDrive=true` may connect their own Google
 *     Drive account(s) and automatically holds full item-level access on their
 *     own linked Drive(s). They may also share *their own* linked Drive with
 *     another non-Owner user ONLY IF that target user has
 *     `canAccessGoogleDrive=true`.
 *  4. Non-Owner users granted access to someone else's Drive require
 *     `canAccessGoogleDrive=true` AND an explicit `GoogleDrivePermission` row.
 *     Each capability flag (`canView`, `canDownload`, `canUpload`, `canEdit`,
 *     `canDelete`, `canTransfer`) defaults to `false`.
 *  5. Per-folder virtual-root scoping (`rootFolderId`): when set, every Drive
 *     file/folder request walks `parents` upward (with short TTL cache) and
 *     fails closed (403) if `rootFolderId` is not an ancestor. Parent/sibling
 *     names, email, and total Drive quota are masked for scoped non-Owners.
 */

import type { GoogleDriveAccount, GoogleDrivePermission } from "@prisma/client";
import { prisma } from "../prisma";
import { forbidden, notFound } from "../http-errors";
import type { SessionUser } from "../http";
import { isGDriveEnabled } from "./config";
import { getDriveFile } from "./client";
import { DRIVE_SHORTCUT_MIME } from "./names";

export type DrivePermKey = "view" | "download" | "upload" | "edit" | "delete" | "transfer" | "manage" | "share";

export interface DriveAccess {
  account: GoogleDriveAccount;
  isOwner: boolean;
  isCreator: boolean;
  canView: boolean;
  canDownload: boolean;
  canUpload: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canTransfer: boolean;
  /** Rename alias / color / disconnect account */
  canManage: boolean;
  /** Grant/revoke non-owner permissions (never Owner!) */
  canShare: boolean;
  /** Scoped Drive virtual root folder ID (null = full Drive) */
  rootFolderId: string | null;
  rootFolderName: string | null;
}

const g = globalThis as unknown as {
  __loomGdAncestorCache?: Map<string, { parents: string[]; shortcutTarget?: string; at: number }>;
};
const parentCache = (g.__loomGdAncestorCache ??= new Map());
const PARENT_CACHE_TTL_MS = 60_000;

export function invalidateDriveAncestorCache(accountId: string, fileId?: string): void {
  if (!fileId) {
    const prefix = `${accountId}:`;
    for (const k of parentCache.keys()) {
      if (k.startsWith(prefix)) parentCache.delete(k);
    }
    return;
  }
  parentCache.delete(`${accountId}:${fileId}`);
}

export async function canUserSeeGoogleDriveNav(user: SessionUser): Promise<boolean> {
  if (user.disabled) return false;
  if (user.role === "OWNER") return true;
  if (user.canAddGoogleDrive || user.canAccessGoogleDrive) return true;
  return false;
}

export async function canUserAddGoogleDrive(user: SessionUser): Promise<boolean> {
  if (user.disabled) return false;
  if (user.role === "OWNER") return true;
  return Boolean(user.canAddGoogleDrive);
}

function buildAccess(
  user: SessionUser,
  account: GoogleDriveAccount,
  perm: GoogleDrivePermission | null
): DriveAccess {
  const isOwner = user.role === "OWNER";
  const isReadOnlyScope = account.scopeMode === "READONLY";
  const isCreator = !isOwner && Boolean(account.addedByUserId && account.addedByUserId === user.id);

  // Every OWNER always has full, irrevocable oversight on every Drive account.
  if (isOwner) {
    return {
      account,
      isOwner: true,
      isCreator: false,
      canView: true,
      canDownload: true,
      canUpload: !isReadOnlyScope,
      canEdit: !isReadOnlyScope,
      canDelete: !isReadOnlyScope,
      canTransfer: true,
      canManage: true,
      canShare: true,
      rootFolderId: null,
      rootFolderName: null,
    };
  }

  if (user.disabled) {
    return denyAccess(account);
  }

  // Non-owner who added their own Google Drive account (must still be allowed).
  if (isCreator && user.canAddGoogleDrive) {
    return {
      account,
      isOwner: false,
      isCreator: true,
      canView: true,
      canDownload: true,
      canUpload: !isReadOnlyScope,
      canEdit: !isReadOnlyScope,
      canDelete: !isReadOnlyScope,
      canTransfer: true,
      canManage: true,
      canShare: true, // may share *their own* Drive with users who have canAccessGoogleDrive=true
      rootFolderId: null,
      rootFolderName: null,
    };
  }

  // Explicit per-user grant requires global canAccessGoogleDrive kill-switch to be ON.
  if (!user.canAccessGoogleDrive || !perm || !perm.canView) {
    return denyAccess(account);
  }

  return {
    account,
    isOwner: false,
    isCreator: false,
    canView: true,
    canDownload: perm.canDownload,
    canUpload: !isReadOnlyScope && perm.canUpload,
    canEdit: !isReadOnlyScope && perm.canEdit,
    canDelete: !isReadOnlyScope && perm.canDelete,
    canTransfer: perm.canTransfer,
    canManage: false,
    canShare: false,
    rootFolderId: perm.rootFolderId || null,
    rootFolderName: perm.rootFolderName || null,
  };
}

function denyAccess(account: GoogleDriveAccount): DriveAccess {
  return {
    account,
    isOwner: false,
    isCreator: false,
    canView: false,
    canDownload: false,
    canUpload: false,
    canEdit: false,
    canDelete: false,
    canTransfer: false,
    canManage: false,
    canShare: false,
    rootFolderId: null,
    rootFolderName: null,
  };
}

export async function getDriveAccess(user: SessionUser, accountId: string): Promise<DriveAccess> {
  const account = await prisma.googleDriveAccount.findUnique({ where: { id: accountId } });
  if (!account) throw notFound("Google Drive account not found");

  if (user.role === "OWNER") {
    return buildAccess(user, account, null);
  }
  const perm = await prisma.googleDrivePermission.findUnique({
    where: { driveAccountId_userId: { driveAccountId: accountId, userId: user.id } },
  });
  return buildAccess(user, account, perm);
}

export async function requireDrivePerm(
  user: SessionUser,
  accountId: string,
  perm: DrivePermKey
): Promise<DriveAccess> {
  if (user.disabled) throw forbidden("Account disabled");
  if (user.role !== "OWNER" && !(await isGDriveEnabled())) {
    throw forbidden("Google Drive integration is currently paused by the Owner");
  }
  const access = await getDriveAccess(user, accountId);
  // Allow creators to manage (unpause/rename/disconnect) their own paused Drive account.
  if (user.role !== "OWNER" && access.account.status === "DISABLED" && !(perm === "manage" && access.isCreator)) {
    throw forbidden("This Google Drive account is currently paused");
  }
  const allowed =
    perm === "view"
      ? access.canView
      : perm === "download"
        ? access.canDownload
        : perm === "upload"
          ? access.canUpload
          : perm === "edit"
            ? access.canEdit
            : perm === "delete"
              ? access.canDelete
              : perm === "transfer"
                ? access.canTransfer
                : perm === "share"
                  ? access.canShare
                  : access.canManage;

  if (!allowed) {
    if (access.account.scopeMode === "READONLY" && (perm === "upload" || perm === "edit" || perm === "delete")) {
      throw forbidden("This Google Drive account is connected in read-only mode");
    }
    throw forbidden("You do not have permission for this Google Drive action");
  }
  return access;
}

export async function listAccessibleDriveAccess(user: SessionUser): Promise<DriveAccess[]> {
  if (user.disabled) return [];
  if (user.role !== "OWNER" && !(await isGDriveEnabled())) return [];

  if (user.role === "OWNER") {
    const accounts = await prisma.googleDriveAccount.findMany({
      orderBy: [{ createdAt: "asc" }],
    });
    return accounts.map((acc) => buildAccess(user, acc, null));
  }

  if (!user.canAccessGoogleDrive && !user.canAddGoogleDrive) return [];

  const [ownAccounts, perms] = await Promise.all([
    user.canAddGoogleDrive
      ? prisma.googleDriveAccount.findMany({ where: { addedByUserId: user.id }, orderBy: { createdAt: "asc" } })
      : Promise.resolve([]),
    user.canAccessGoogleDrive
      ? prisma.googleDrivePermission.findMany({
          where: { userId: user.id, canView: true },
          include: { driveAccount: true },
        })
      : Promise.resolve([]),
  ]);

  const map = new Map<string, DriveAccess>();
  for (const acc of ownAccounts) {
    map.set(acc.id, buildAccess(user, acc, null));
  }
  for (const p of perms) {
    if (!map.has(p.driveAccountId)) {
      const access = buildAccess(user, p.driveAccount, p);
      if (access.canView) map.set(p.driveAccountId, access);
    }
  }
  return [...map.values()];
}

/**
 * Serialize a Google Drive account safely for API responses.
 * NEVER exposes OAuth tokens or secrets. Masks email & total quota when a
 * non-owner user is restricted to a scoped subfolder (`rootFolderId`).
 */
export function serializeDriveAccount(
  access: DriveAccess,
  extra?: { addedByName?: string | null; sharedCount?: number; backupPoolCount?: number; oauthClientName?: string | null }
) {
  const a = access.account;
  const isScoped = !access.isOwner && !access.isCreator && Boolean(access.rootFolderId);
  const now = Date.now();
  const windowActive = a.uploadedWindowResetAt && a.uploadedWindowResetAt.getTime() > now;
  return {
    id: a.id,
    label: a.label,
    color: a.color,
    email: isScoped ? null : a.email,
    avatarUrl: isScoped ? null : a.avatarUrl,
    scopeMode: a.scopeMode,
    status: a.status,
    lastError: access.isOwner || access.isCreator ? a.lastError : null,
    lastSuccessAt: access.isOwner || access.isCreator ? a.lastSuccessAt?.toISOString() ?? null : null,
    quotaLimitBytes: isScoped ? null : a.quotaLimitBytes?.toString() ?? null,
    quotaUsedBytes: isScoped ? null : a.quotaUsedBytes?.toString() ?? null,
    quotaDriveUsedBytes: isScoped ? null : a.quotaDriveUsedBytes?.toString() ?? null,
    quotaTrashBytes: isScoped ? null : a.quotaTrashBytes?.toString() ?? null,
    quotaUpdatedAt: isScoped ? null : a.quotaUpdatedAt?.toISOString() ?? null,
    uploadedBytes24h: access.isOwner ? (windowActive ? a.uploadedBytes24h.toString() : "0") : undefined,
    addedByUserId: access.isOwner || access.isCreator ? a.addedByUserId : null,
    addedByName: access.isOwner || access.isCreator ? extra?.addedByName ?? null : null,
    oauthClientName: access.isOwner ? extra?.oauthClientName ?? "Environment (.env)" : undefined,
    sharedCount: access.isOwner || access.isCreator ? extra?.sharedCount ?? 0 : undefined,
    backupPoolCount: access.isOwner ? extra?.backupPoolCount ?? 0 : undefined,
    scopedFolder: isScoped ? { id: access.rootFolderId!, name: access.rootFolderName || "Folder" } : null,
    permissions: {
      isOwner: access.isOwner,
      isCreator: access.isCreator,
      canView: access.canView,
      canDownload: access.canDownload,
      canUpload: access.canUpload,
      canEdit: access.canEdit,
      canDelete: access.canDelete,
      canTransfer: access.canTransfer,
      canManage: access.canManage,
      canShare: access.canShare,
    },
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}

/**
 * Verify that `targetId` equals `rootFolderId` OR descends from it via Google
 * Drive `parents` chain. Fails closed (403) if outside, inaccessible, or cyclic.
 */
export async function isInsideDriveRoot(
  accountId: string,
  rootFolderId: string,
  targetId: string,
  maxDepth = 30
): Promise<boolean> {
  if (targetId === rootFolderId) return true;
  if (!targetId || targetId === "root") return false;

  const visited = new Set<string>();
  const queue: { id: string; depth: number }[] = [{ id: targetId, depth: 0 }];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.id === rootFolderId) return true;
    if (cur.depth >= maxDepth || visited.has(cur.id)) continue;
    visited.add(cur.id);

    const key = `${accountId}:${cur.id}`;
    const cached = parentCache.get(key);
    let parents: string[];
    let shortcutTarget: string | undefined;
    if (cached && Date.now() - cached.at < PARENT_CACHE_TTL_MS) {
      parents = cached.parents;
      shortcutTarget = cached.shortcutTarget;
    } else {
      try {
        const meta = await getDriveFile(accountId, cur.id, "id,parents,mimeType,shortcutDetails(targetId)");
        parents = meta.parents ?? [];
        shortcutTarget = meta.mimeType === DRIVE_SHORTCUT_MIME ? meta.shortcutDetails?.targetId : undefined;
        if (parentCache.size > 10_000) {
          let evicted = 0;
          for (const k of parentCache.keys()) {
            parentCache.delete(k);
            if (++evicted >= 2_000) break;
          }
        }
        parentCache.set(key, { parents, shortcutTarget, at: Date.now() });
      } catch {
        return false; // fail closed
      }
    }

    if (shortcutTarget && !visited.has(shortcutTarget)) {
      // Check whether the shortcut target itself also descends from rootFolderId.
      if (cur.depth === 0) {
        const targetOk = await isInsideDriveRoot(accountId, rootFolderId, shortcutTarget, Math.max(1, maxDepth - 1));
        if (!targetOk) return false;
      }
    }
    for (const p of parents) {
      if (p === rootFolderId) return true;
      if (!visited.has(p)) queue.push({ id: p, depth: cur.depth + 1 });
    }
  }
  return false;
}

export async function assertInsideDriveRoot(access: DriveAccess, targetId: string): Promise<void> {
  if (!access.rootFolderId) return;
  const ok = await isInsideDriveRoot(access.account.id, access.rootFolderId, targetId);
  if (!ok) throw forbidden("Access denied outside your assigned Google Drive folder");
}

/** Build a scoped breadcrumb chain stopping cleanly at `access.rootFolderId` (never leaks parents above it). */
export async function buildDriveBreadcrumbs(
  access: DriveAccess,
  folderId: string
): Promise<{ id: string; name: string }[]> {
  if (folderId === "root" || folderId === access.rootFolderId) {
    return [{ id: access.rootFolderId ?? "root", name: access.rootFolderName ?? access.account.label }];
  }
  const crumbs: { id: string; name: string }[] = [];
  const seen = new Set<string>();
  let cur = folderId;
  for (let i = 0; i < 20; i++) {
    if (seen.has(cur)) break;
    seen.add(cur);
    if (access.rootFolderId && cur === access.rootFolderId) {
      crumbs.unshift({ id: cur, name: access.rootFolderName ?? access.account.label });
      break;
    }
    if (!access.rootFolderId && cur === "root") {
      crumbs.unshift({ id: "root", name: "My Drive" });
      break;
    }
    try {
      const meta = await getDriveFile(access.account.id, cur, "id,name,parents");
      crumbs.unshift({ id: meta.id, name: meta.name });
      const parent = meta.parents?.[0];
      if (!parent) {
        if (!access.rootFolderId) crumbs.unshift({ id: "root", name: "My Drive" });
        break;
      }
      cur = parent;
    } catch {
      break;
    }
  }
  return crumbs;
}
