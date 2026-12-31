/**
 * scope.ts — central Virtual Home Root, ACL, and capability confinement layer.
 *
 * Every authenticated request maps user-supplied paths through `UserScope`:
 *  - Owner: unrestricted access across the full media library (`homeRootPath` ignored).
 *  - Unscoped Family (`homeRootPath === null`): full tree paths filtered by ACL rules.
 *  - Scoped Account (`homeRootPath !== null`): that designated folder behaves
 *    transparently as `/` ("Home"). Every inbound path is translated under
 *    `homeRootPath`, every database query is restricted in SQL, and every
 *    outbound path has `homeRootPath` stripped fail-closed.
 *
 * Separate user-level capability toggles (`canWrite`, `canDelete`, `canShare`)
 * and `disabled` suspension are enforced consistently alongside folder ACLs.
 */

import { Prisma, type Role } from "@prisma/client";
import { buildAcl, normalizeAclPath, type AclEvaluator, type AclRuleLike } from "./acl";
import { baseName, isSameOrDescendant, joinRel, likeEscape, normalizeRelPath, parentOf, resolveMediaPath } from "./fs-guard";
import { forbidden, badRequest, notFound, conflict } from "./http-errors";
import { prisma } from "./prisma";
import type { SessionUser } from "./http";

export interface ScopedUserInput {
  id: string;
  role: Role;
  homeRootPath?: string | null;
  storageQuotaBytes?: bigint | null;
  canWrite?: boolean;
  canDelete?: boolean;
  canShare?: boolean;
  disabled?: boolean;
  scopeVersion?: number;
}

export interface Capabilities {
  canWrite: boolean;
  canDelete: boolean;
  canShare: boolean;
}

export class UserScope {
  readonly userId: string;
  readonly role: Role;
  readonly isOwner: boolean;
  /** Canonical path under MEDIA_ROOT when scoped, or null for full-tree accounts. */
  readonly homeRootPath: string | null;
  readonly storageQuotaBytes: bigint | null;
  readonly canWrite: boolean;
  readonly canDelete: boolean;
  readonly canShare: boolean;
  readonly disabled: boolean;
  readonly scopeVersion: number;
  readonly acl: AclEvaluator;

  constructor(user: ScopedUserInput, rules: AclRuleLike[]) {
    this.userId = user.id;
    this.role = user.role;
    this.isOwner = user.role === "OWNER";
    const normRoot = !this.isOwner && user.homeRootPath ? normalizeAclPath(user.homeRootPath) : null;
    this.homeRootPath = normRoot || null;
    this.storageQuotaBytes = !this.isOwner ? (user.storageQuotaBytes ?? null) : null;
    this.disabled = !!user.disabled;
    this.canWrite = this.isOwner || (!this.disabled && (user.canWrite ?? true));
    this.canDelete = this.isOwner || (!this.disabled && (user.canDelete ?? true));
    this.canShare = this.isOwner || (!this.disabled && (user.canShare ?? true));
    this.scopeVersion = user.scopeVersion ?? 1;
    this.acl = buildAcl(rules, user.role, this.homeRootPath);
  }

  get isScoped(): boolean {
    return this.homeRootPath !== null;
  }

  capabilities(): Capabilities {
    return {
      canWrite: this.canWrite,
      canDelete: this.canDelete,
      canShare: this.canShare,
    };
  }

  /**
   * Map a client/virtual relative path (`""` = caller's Home) into a canonical
   * MEDIA_ROOT-relative path. Confines strictly to `homeRootPath`.
   */
  toReal(virtualInput: unknown): string {
    const v = normalizeRelPath(virtualInput);
    if (!this.homeRootPath) return v;
    const real = v ? joinRel(this.homeRootPath, v) : this.homeRootPath;
    if (!isSameOrDescendant(real, this.homeRootPath)) {
      throw forbidden("Access denied");
    }
    return real;
  }

  /**
   * Same as `toReal`, except a non-empty item path is required (e.g. a file or
   * subfolder that is being renamed, trashed, copied, etc.). Never allows acting
   * on the virtual root itself.
   */
  toRealNonRoot(virtualInput: unknown, actionLabel = "this item"): string {
    const v = normalizeRelPath(virtualInput);
    if (!v) throw badRequest(`Cannot ${actionLabel} the root folder`);
    return this.toReal(v);
  }

  /**
   * Convert a canonical MEDIA_ROOT-relative path back to the client's virtual
   * space (`homeRootPath` becomes `""`).
   *
   * FAIL-CLOSED: returns null if `realInput` lies outside `homeRootPath`, so
   * callers can filter out or reject unexpected rows instead of leaking paths.
   */
  toVirtual(realInput: string | null | undefined): string | null {
    const real = normalizeAclPath(realInput ?? "");
    if (!this.homeRootPath) return real;
    if (real === this.homeRootPath) return "";
    if (real.startsWith(this.homeRootPath + "/")) {
      return real.slice(this.homeRootPath.length + 1);
    }
    return null;
  }

  /**
   * Convert a MEDIA_ROOT-relative path *inside* `homeRootPath` for collection
   * items / trash original paths (never returns `""` as an item itself).
   */
  toVirtualChild(realInput: string | null | undefined): string | null {
    const v = this.toVirtual(realInput);
    if (v === null) return null;
    if (this.homeRootPath && v === "") return null;
    return v;
  }

  /** Ensure scoped users' workspace root actually exists on disk before browsing. */
  async ensureHomeRootExists(): Promise<void> {
    if (!this.homeRootPath) return;
    try {
      await resolveMediaPath(this.homeRootPath, true, { touchActivity: false });
    } catch {
      throw notFound("Your workspace folder was not found. Contact the server owner.");
    }
  }

  /** SQL LIKE prefix matching only descendants strictly beneath `homeRootPath`. */
  sqlDescendantPattern(): string | null {
    return this.homeRootPath ? `${likeEscape(this.homeRootPath)}/%` : null;
  }

  /**
   * Prisma `FileNodeWhereInput` restricting queries strictly inside
   * `homeRootPath` (never including the root folder itself as a searchable item).
   */
  prismaChildWhere(): Prisma.FileNodeWhereInput {
    if (!this.homeRootPath) return {};
    return { relativePath: { startsWith: this.homeRootPath + "/" } };
  }

  // ─── Permission helpers (real MEDIA_ROOT-relative paths) ─────────────────

  canRead(realRel: string): boolean {
    if (this.disabled) return false;
    return this.acl.canAccess(realRel);
  }

  canBrowse(realRel: string): boolean {
    if (this.disabled) return false;
    return this.acl.canTraverse(realRel);
  }

  canReadTree(realRel: string): boolean {
    if (this.disabled) return false;
    return this.acl.canAccessTree(realRel);
  }

  canWriteFileOrChild(realRel: string): boolean {
    if (!this.canWrite) return false;
    return this.acl.canAccess(realRel);
  }

  canWriteDir(realDirRel: string): boolean {
    if (!this.canWrite) return false;
    return this.acl.canAccess(realDirRel);
  }

  canModifyTree(realRel: string): boolean {
    if (!this.canWrite) return false;
    if (this.homeRootPath && realRel === this.homeRootPath) return false;
    return this.acl.canAccessTree(realRel);
  }

  canDeleteTree(realRel: string): boolean {
    if (!this.canDelete) return false;
    if (this.homeRootPath && realRel === this.homeRootPath) return false;
    return this.acl.canAccessTree(realRel);
  }

  canShareTree(realRel: string): boolean {
    if (!this.canShare) return false;
    if (this.homeRootPath && realRel === this.homeRootPath) return false;
    return this.acl.canAccessTree(realRel);
  }

  /**
   * Scope-shared Trash visibility:
   *  - Owner sees everything.
   *  - Non-Owners see any Trash item whose original path falls inside a folder
   *    they currently have tree access to (`homeRootPath` + `canAccessTree`),
   *    including deletions performed by the Owner or other authorized users.
   */
  canViewTrash(originalPath: string): boolean {
    if (this.disabled) return false;
    if (this.isOwner) return true;
    const norm = normalizeAclPath(originalPath);
    if (!norm) return false;
    if (this.homeRootPath && !norm.startsWith(this.homeRootPath + "/")) return false;
    return this.acl.canAccessTree(norm);
  }

  canRestoreTrash(originalPath: string, destDirReal: string, replaceExisting: boolean): boolean {
    if (!this.canWrite) return false;
    if (replaceExisting && !this.canDelete) return false;
    if (!this.canViewTrash(originalPath)) return false;
    const target = joinRel(destDirReal, baseName(originalPath));
    return this.acl.canTraverse(destDirReal) && this.acl.canAccess(target);
  }

  canPurgeTrash(originalPath: string): boolean {
    if (!this.canDelete) return false;
    return this.canViewTrash(originalPath);
  }

  /** Per-item flags exposed to UI clients (hides impossible/forbidden menu actions). */
  nodePermissions(realRel: string, type: "FILE" | "DIRECTORY") {
    const canTree = this.acl.canAccessTree(realRel);
    const canNode = this.acl.canAccess(realRel);
    const notWorkspaceRoot = !(this.homeRootPath && normalizeAclPath(realRel) === this.homeRootPath);
    const writable = this.canWrite && notWorkspaceRoot && (type === "DIRECTORY" ? canTree : canNode);
    const deletable = this.canDelete && notWorkspaceRoot && canTree;
    const shareable = this.canShare && notWorkspaceRoot && canTree;
    const downloadAllowed = type === "DIRECTORY" ? canTree : canNode;
    return {
      canEdit: writable,
      canDelete: deletable,
      canShare: shareable,
      canDownload: downloadAllowed,
      canInspect: canNode,
    };
  }

  /** Rewrite paths inside an OpResult back to client-virtual space. */
  rewriteOpPath(realRel: string): string {
    const v = this.toVirtual(realRel);
    return v !== null ? v : baseName(realRel);
  }
}

export async function getUserScope(user: SessionUser | ScopedUserInput): Promise<UserScope> {
  if (user.role === "OWNER") {
    return new UserScope(user, []);
  }
  const rules = await prisma.aclRule.findMany({
    where: { userId: user.id },
    select: { path: true, allow: true },
  });
  return new UserScope(user, rules);
}

/** Rewrite any user's `homeRootPath` when the Owner moves or renames an ancestor folder. */
export async function rewriteHomeRootPaths(
  tx: Pick<typeof prisma, "user">,
  oldPath: string,
  newPath: string
): Promise<void> {
  const oldP = normalizeAclPath(oldPath);
  const newP = normalizeAclPath(newPath);
  if (!oldP || !newP || oldP === newP) return;
  const users = await tx.user.findMany({
    where: {
      role: { not: "OWNER" },
      OR: [{ homeRootPath: oldP }, { homeRootPath: { startsWith: oldP + "/" } }],
    },
    select: { id: true, homeRootPath: true },
  });
  for (const u of users) {
    if (!u.homeRootPath) continue;
    const norm = normalizeAclPath(u.homeRootPath);
    const updated = newP + norm.slice(oldP.length);
    await tx.user.update({
      where: { id: u.id },
      data: { homeRootPath: updated, scopeVersion: { increment: 1 } },
    });
  }
}

/** Prevent trashing/deleting a folder that anchors an active user's scoped home root. */
export async function assertNoActiveHomeRootUnder(realPath: string): Promise<void> {
  const p = normalizeAclPath(realPath);
  if (!p) return;
  const anchored = await prisma.user.findMany({
    where: {
      role: { not: "OWNER" },
      OR: [{ homeRootPath: p }, { homeRootPath: { startsWith: p + "/" } }],
    },
    select: { name: true, email: true, homeRootPath: true },
    take: 5,
  });
  if (anchored.length > 0) {
    const names = anchored.map((u) => u.name || u.email).join(", ");
    throw conflict(
      `This folder is currently assigned as a workspace Home Root (${names}). Reassign or clear their Home Root in Settings → Users before deleting it.`
    );
  }
}

/**
 * Prevent merging a directory that directly anchors a user's scoped home root
 * into an already existing destination directory (which could orphan the root or
 * expose pre-existing destination files).
 */
export async function assertNoExactHomeRoot(realPath: string): Promise<void> {
  const p = normalizeAclPath(realPath);
  if (!p) return;
  const anchored = await prisma.user.findMany({
    where: { role: { not: "OWNER" }, homeRootPath: p },
    select: { name: true, email: true },
    take: 5,
  });
  if (anchored.length > 0) {
    const names = anchored.map((u) => u.name || u.email).join(", ");
    throw conflict(
      `Cannot merge into an existing folder while "${p}" is assigned as a workspace Home Root (${names}). Rename or move to a new location instead.`
    );
  }
}

/** Rewrite `parentPath` cleanly when constructing virtual node payloads. */
export function virtualParentOf(virtualRel: string): string {
  return parentOf(virtualRel);
}
