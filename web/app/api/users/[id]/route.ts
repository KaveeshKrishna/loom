/**
 * PATCH  /api/users/:id { name?, password?, role?, homeRootPath?, storageQuotaBytes?, canWrite?, canDelete?, canShare?, disabled? } — Owner only
 * DELETE /api/users/:id — Owner only
 *
 * Guards: the last Owner can't be demoted, scoped, disabled, or deleted;
 * disabling or changing a password signs that user out everywhere.
 */
import { NextResponse } from "next/server";
import { hashPassword } from "better-auth/crypto";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, getSessionId, readJson, badRequest, notFound, toJson } from "@/lib/http";
import { forgetDeviceCache } from "@/lib/devices";
import { publishScopeChange } from "@/lib/events";
import { parseHomeRootPath, parseStorageQuotaBytes, USER_ADMIN_SELECT } from "@/lib/user-admin";
import { normalizeAclPath } from "@/lib/acl";
import { isSameOrDescendant } from "@/lib/fs-guard";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const body = await readJson<Record<string, unknown>>(req);
  const { name, password, role } = body;

  const target = await prisma.user.findUnique({ where: { id } });
  if (!target) throw notFound("User not found");

  const data: {
    name?: string;
    role?: "OWNER" | "FAMILY";
    password?: string;
    homeRootPath?: string | null;
    storageQuotaBytes?: bigint | null;
    canWrite?: boolean;
    canDelete?: boolean;
    canShare?: boolean;
    canAccessGoogleDrive?: boolean;
    canAddGoogleDrive?: boolean;
    categoryId?: string | null;
    disabled?: boolean;
    scopeVersion?: { increment: number };
  } = {};

  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim() || name.length > 100) throw badRequest("Invalid name");
    data.name = name.trim();
  }
  const nextRole = role === undefined ? target.role : role === "OWNER" || role === "FAMILY" ? role : (() => { throw badRequest("Role must be OWNER or FAMILY"); })();
  if (role !== undefined) {
    if (target.role === "OWNER" && nextRole === "FAMILY") {
      if (id === owner.id) throw badRequest("You can't demote your own Owner account");
      const owners = await prisma.user.count({ where: { role: "OWNER" } });
      if (owners <= 1) throw badRequest("There must always be at least one Owner");
    }
    data.role = nextRole;
  }

  let scopeChanged = role !== undefined && role !== target.role;
  if (body.homeRootPath !== undefined) {
    const parsedRoot = await parseHomeRootPath(body.homeRootPath);
    if (nextRole === "OWNER" && parsedRoot !== null) {
      throw badRequest("Owner accounts cannot be locked to a scoped home folder");
    }
    if (parsedRoot !== target.homeRootPath) scopeChanged = true;
    data.homeRootPath = nextRole === "OWNER" ? null : parsedRoot;
  }
  if (body.storageQuotaBytes !== undefined) {
    const parsedQuota = parseStorageQuotaBytes(body.storageQuotaBytes);
    if (nextRole === "OWNER" && parsedQuota !== null) {
      throw badRequest("Owner accounts cannot have a storage quota");
    }
    if (parsedQuota !== target.storageQuotaBytes) scopeChanged = true;
    data.storageQuotaBytes = nextRole === "OWNER" ? null : parsedQuota;
  }
  if (body.canWrite !== undefined) {
    if (typeof body.canWrite !== "boolean") throw badRequest("canWrite must be boolean");
    if (nextRole === "OWNER" && !body.canWrite) throw badRequest("Owner accounts always have write permission");
    if (body.canWrite !== target.canWrite) scopeChanged = true;
    data.canWrite = nextRole === "OWNER" ? true : body.canWrite;
  }
  if (body.canDelete !== undefined) {
    if (typeof body.canDelete !== "boolean") throw badRequest("canDelete must be boolean");
    if (nextRole === "OWNER" && !body.canDelete) throw badRequest("Owner accounts always have delete permission");
    if (body.canDelete !== target.canDelete) scopeChanged = true;
    data.canDelete = nextRole === "OWNER" ? true : body.canDelete;
  }
  if (body.canShare !== undefined) {
    if (typeof body.canShare !== "boolean") throw badRequest("canShare must be boolean");
    if (nextRole === "OWNER" && !body.canShare) throw badRequest("Owner accounts always have share permission");
    if (body.canShare !== target.canShare) scopeChanged = true;
    data.canShare = nextRole === "OWNER" ? true : body.canShare;
  }
  if (body.canAccessGoogleDrive !== undefined) {
    if (typeof body.canAccessGoogleDrive !== "boolean") throw badRequest("canAccessGoogleDrive must be boolean");
    if (nextRole === "OWNER" && !body.canAccessGoogleDrive) throw badRequest("Owner accounts always have Google Drive access");
    if (body.canAccessGoogleDrive !== target.canAccessGoogleDrive) scopeChanged = true;
    data.canAccessGoogleDrive = nextRole === "OWNER" ? true : body.canAccessGoogleDrive;
  }
  if (body.canAddGoogleDrive !== undefined) {
    if (typeof body.canAddGoogleDrive !== "boolean") throw badRequest("canAddGoogleDrive must be boolean");
    if (nextRole === "OWNER" && !body.canAddGoogleDrive) throw badRequest("Owner accounts always have permission to add Google Drives");
    if (body.canAddGoogleDrive !== target.canAddGoogleDrive) scopeChanged = true;
    data.canAddGoogleDrive = nextRole === "OWNER" ? true : body.canAddGoogleDrive;
    if (body.canAddGoogleDrive && nextRole !== "OWNER" && data.canAccessGoogleDrive === undefined) {
      data.canAccessGoogleDrive = true;
    }
  }
  if (data.canAccessGoogleDrive === false && body.canAddGoogleDrive !== true && nextRole !== "OWNER") {
    data.canAddGoogleDrive = false;
  }
  if (body.categoryId !== undefined) {
    if (body.categoryId === null || body.categoryId === "") {
      data.categoryId = null;
    } else if (typeof body.categoryId === "string") {
      const cat = await prisma.userCategory.findUnique({ where: { id: body.categoryId }, select: { id: true } });
      if (!cat) throw badRequest("Selected category does not exist");
      data.categoryId = nextRole === "OWNER" ? null : cat.id;
    } else {
      throw badRequest("categoryId must be a string or null");
    }
  }
  if (body.disabled !== undefined) {
    if (typeof body.disabled !== "boolean") throw badRequest("disabled must be boolean");
    if (nextRole === "OWNER" && body.disabled) throw badRequest("Owner accounts cannot be disabled");
    if (id === owner.id && body.disabled) throw badRequest("You can't disable your own account");
    if (body.disabled !== target.disabled) scopeChanged = true;
    data.disabled = nextRole === "OWNER" ? false : body.disabled;
  }

  if (nextRole === "OWNER") {
    data.homeRootPath = null;
    data.storageQuotaBytes = null;
    data.canWrite = true;
    data.canDelete = true;
    data.canShare = true;
    data.canAccessGoogleDrive = true;
    data.canAddGoogleDrive = true;
    data.categoryId = null;
    data.disabled = false;
  }
  if (scopeChanged) data.scopeVersion = { increment: 1 };

  let newHash: string | undefined;
  if (password !== undefined && password !== "") {
    if (typeof password !== "string" || password.length < 8) throw badRequest("Password must be at least 8 characters");
    newHash = await hashPassword(password);
    data.password = newHash;
  }

  const currentSessionId = newHash && id === owner.id ? await getSessionId() : null;
  const user = await prisma.$transaction(async (tx) => {
    if (target.role === "OWNER" && nextRole === "FAMILY") {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(7200101)`;
      const owners = await tx.user.count({ where: { role: "OWNER" } });
      if (owners <= 1) throw badRequest("There must always be at least one Owner");
    }
    const u = await tx.user.update({ where: { id }, data, select: USER_ADMIN_SELECT });
    // Prune ACL rules outside a newly assigned homeRootPath so ACL tab stays tidy.
    if (data.homeRootPath) {
      const rules = await tx.aclRule.findMany({ where: { userId: id }, select: { id: true, path: true } });
      const outside = rules.filter((r) => !isSameOrDescendant(normalizeAclPath(r.path), data.homeRootPath!)).map((r) => r.id);
      if (outside.length > 0) await tx.aclRule.deleteMany({ where: { id: { in: outside } } });
    }
    if (newHash && id !== owner.id) {
      await tx.account.updateMany({ where: { userId: id, providerId: "credential" }, data: { password: newHash } });
      await tx.session.deleteMany({ where: { userId: id } });
      await tx.device.deleteMany({ where: { userId: id } });
      await tx.devicePairing.deleteMany({ where: { userId: id, consumedAt: null } });
    } else if (newHash) {
      await tx.account.updateMany({ where: { userId: id, providerId: "credential" }, data: { password: newHash } });
      if (currentSessionId) {
        await tx.session.deleteMany({ where: { userId: id, id: { not: currentSessionId } } });
      }
      await tx.device.deleteMany({ where: { userId: id } });
      await tx.devicePairing.deleteMany({ where: { userId: id, consumedAt: null } });
    } else if (data.disabled === true && id !== owner.id) {
      await tx.session.deleteMany({ where: { userId: id } });
      await tx.device.deleteMany({ where: { userId: id } });
      await tx.devicePairing.deleteMany({ where: { userId: id, consumedAt: null } });
    }
    await tx.auditLog.create({
      data: {
        userId: owner.id,
        action: "USER_UPDATED",
        details: {
          targetId: id,
          targetEmail: target.email,
          changed: Object.keys(data).filter((k) => k !== "scopeVersion"),
        },
      },
    });
    return u;
  });
  if (newHash || scopeChanged) {
    forgetDeviceCache();
    void publishScopeChange(id);
  }
  return NextResponse.json(toJson({ user }));
});

export const DELETE = route<Ctx>(async (_req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  if (id === owner.id) throw badRequest("You can't delete your own account");
  const target = await prisma.user.findUnique({ where: { id } });
  if (!target) throw notFound("User not found");
  if (target.role === "OWNER") {
    const owners = await prisma.user.count({ where: { role: "OWNER" } });
    if (owners <= 1) throw badRequest("There must always be at least one Owner");
  }
  // Sessions, accounts, devices, ACL rules, favorites, uploads and
  // notifications cascade; trash items they deleted stay (deletedByUserId -> null).
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(7200101)`;
    const fresh = await tx.user.findUnique({ where: { id }, select: { role: true, email: true } });
    if (!fresh) throw notFound("User not found");
    if (fresh.role === "OWNER") {
      const owners = await tx.user.count({ where: { role: "OWNER" } });
      if (owners <= 1) throw badRequest("There must always be at least one Owner");
    }
    await tx.user.delete({ where: { id } });
    await tx.auditLog.create({
      data: { userId: owner.id, action: "USER_DELETED", details: { targetId: id, targetEmail: fresh.email } },
    });
  });
  forgetDeviceCache(); // their paired apps (cascaded) stop working right away
  void publishScopeChange(id);
  return NextResponse.json({ success: true });
});
