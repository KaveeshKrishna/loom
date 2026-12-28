/**
 * GET    /api/gdrive/accounts/:id/permissions — list grants + eligible users (Owner OR creator)
 * PUT    /api/gdrive/accounts/:id/permissions — upsert per-user grant (including rootFolderId scoping)
 * DELETE /api/gdrive/accounts/:id/permissions — revoke a non-owner user's grant
 *
 * Immutable rules enforced here:
 *  - Every OWNER account ALWAYS has full access; NO user (not even another OWNER)
 *    can create, restrict, disable, or delete an OWNER's access.
 *  - A non-Owner creator (addedByUserId === user.id && canAddGoogleDrive) may
 *    share *their own* linked Drive ONLY with non-Owner users who have
 *    `canAccessGoogleDrive === true`.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireBrowserUser, readJson, badRequest, forbidden, notFound } from "@/lib/http";
import { invalidateDriveAncestorCache, requireDrivePerm } from "@/lib/gdrive/permissions";
import { isValidDriveId } from "@/lib/gdrive/names";
import { getDriveFile } from "@/lib/gdrive/client";
import { publish, publishScopeChange } from "@/lib/events";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (_req, { params }) => {
  const user = await requireBrowserUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "share");

  const [grants, users] = await Promise.all([
    prisma.googleDrivePermission.findMany({
      where: { driveAccountId: id },
      include: { user: { select: { id: true, name: true, email: true, role: true, canAccessGoogleDrive: true, category: { select: { name: true, color: true } } } } },
      orderBy: { createdAt: "asc" },
    }),
    prisma.user.findMany({
      where: {
        role: { not: "OWNER" },
        disabled: false,
        id: access.account.addedByUserId ? { not: access.account.addedByUserId } : undefined,
        ...(access.isOwner ? {} : { canAccessGoogleDrive: true }),
      },
      select: { id: true, name: true, email: true, canAccessGoogleDrive: true, category: { select: { name: true, color: true } } },
      orderBy: { name: "asc" },
    }),
  ]);

  return NextResponse.json({
    grants,
    eligibleUsers: users,
    canShareWithAnyUser: access.isOwner,
  });
});

export const PUT = route<Ctx>(async (req, { params }) => {
  const actor = await requireBrowserUser();
  const { id } = await params;
  const access = await requireDrivePerm(actor, id, "share");

  const body = await readJson<Record<string, unknown>>(req);
  const targetUserId = typeof body.userId === "string" ? body.userId : "";
  if (!targetUserId) throw badRequest("userId is required");

  const target = await prisma.user.findUnique({ where: { id: targetUserId } });
  if (!target) throw notFound("Target user not found");

  // Immutable oversight rule: NEVER restrict, disable, or override ANY Owner account.
  if (target.role === "OWNER") {
    throw forbidden("Owner accounts always have full irrevocable access to all Google Drive accounts.");
  }

  // Non-owner peer-sharing guard: target must explicitly have canAccessGoogleDrive enabled.
  if (!actor.role || actor.role !== "OWNER") {
    if (!target.canAccessGoogleDrive) {
      throw forbidden("You can only share your Google Drive with Loom users who have Google Drive access enabled by the Owner.");
    }
  } else if (!target.canAccessGoogleDrive && body.enableUserDriveAccess === true) {
    // Owner explicitly opted to also flip the user's master Drive switch on.
    await prisma.user.update({ where: { id: target.id }, data: { canAccessGoogleDrive: true } });
  }

  if (target.id === access.account.addedByUserId) {
    throw badRequest("The user who linked this Google Drive already has full access to it.");
  }

  const bool = (k: string) => (typeof body[k] === "boolean" ? (body[k] as boolean) : false);
  const canView = bool("canView");
  const canDownload = canView && bool("canDownload");
  const canUpload = canView && bool("canUpload");
  const canEdit = canView && bool("canEdit");
  const canDelete = canView && bool("canDelete");
  const canTransfer = canView && bool("canTransfer");

  let rootFolderId: string | null = null;
  let rootFolderName: string | null = null;
  if (body.rootFolderId !== undefined && body.rootFolderId !== null && body.rootFolderId !== "" && body.rootFolderId !== "root") {
    if (!isValidDriveId(body.rootFolderId)) throw badRequest("Invalid rootFolderId");
    const folder = await getDriveFile(id, body.rootFolderId, "id,name,mimeType");
    if (folder.mimeType !== "application/vnd.google-apps.folder") {
      throw badRequest("rootFolderId must refer to a Google Drive folder");
    }
    rootFolderId = folder.id;
    rootFolderName = folder.name;
  }

  const perm = await prisma.googleDrivePermission.upsert({
    where: { driveAccountId_userId: { driveAccountId: id, userId: target.id } },
    update: {
      grantedByUserId: actor.id,
      canView,
      canDownload,
      canUpload,
      canEdit,
      canDelete,
      canTransfer,
      rootFolderId,
      rootFolderName,
    },
    create: {
      driveAccountId: id,
      userId: target.id,
      grantedByUserId: actor.id,
      canView,
      canDownload,
      canUpload,
      canEdit,
      canDelete,
      canTransfer,
      rootFolderId,
      rootFolderName,
    },
  });

  await prisma.auditLog.create({
    data: {
      userId: actor.id,
      action: "GDRIVE_PERM_CHANGED",
      details: {
        driveAccountId: id,
        targetUserId: target.id,
        targetEmail: target.email,
        canView,
        canDownload,
        canUpload,
        canEdit,
        canDelete,
        canTransfer,
        rootFolderId,
      },
    },
  });

  invalidateDriveAncestorCache(id);
  void publishScopeChange(target.id);
  void publish({ type: "changed", dirs: ["__gdrive__"] });
  return NextResponse.json({ permission: perm });
});

export const DELETE = route<Ctx>(async (req, { params }) => {
  const actor = await requireBrowserUser();
  const { id } = await params;
  await requireDrivePerm(actor, id, "share");

  const body = await readJson<{ userId?: unknown }>(req);
  const targetUserId = typeof body.userId === "string" ? body.userId : "";
  if (!targetUserId) throw badRequest("userId is required");

  const target = await prisma.user.findUnique({ where: { id: targetUserId }, select: { role: true, email: true } });
  if (target?.role === "OWNER") {
    throw forbidden("Owner accounts always have irrevocable access to all Google Drive accounts.");
  }

  await prisma.googleDrivePermission.deleteMany({ where: { driveAccountId: id, userId: targetUserId } });
  await prisma.auditLog.create({
    data: {
      userId: actor.id,
      action: "GDRIVE_PERM_REVOKED",
      details: { driveAccountId: id, targetUserId, targetEmail: target?.email ?? null },
    },
  });
  invalidateDriveAncestorCache(id);
  void publishScopeChange(targetUserId);
  void publish({ type: "changed", dirs: ["__gdrive__"] });
  return NextResponse.json({ success: true });
});
