/**
 * GET /api/gdrive/status — lightweight visibility/status summary for sidebar & UI.
 */
import { NextResponse } from "next/server";
import { route, requireUser } from "@/lib/http";
import { getRedirectUri, isGDriveEnabled, isOAuthConfigured } from "@/lib/gdrive/config";
import { canUserAddGoogleDrive, listAccessibleDriveAccess } from "@/lib/gdrive/permissions";

export const dynamic = "force-dynamic";

export const GET = route(async () => {
  const user = await requireUser();
  const [configured, enabled, accessible] = await Promise.all([
    isOAuthConfigured(),
    isGDriveEnabled(),
    listAccessibleDriveAccess(user),
  ]);
  const isOwner = user.role === "OWNER";
  const canAdd = await canUserAddGoogleDrive(user);
  return NextResponse.json({
    configured,
    enabled,
    isOwner,
    canAccess: isOwner || user.canAccessGoogleDrive || canAdd,
    canAdd,
    accessibleCount: accessible.length,
    redirectUri: isOwner ? getRedirectUri() : undefined,
    accounts: accessible.map((a) => ({
      id: a.account.id,
      label: a.account.label,
      color: a.account.color,
      status: a.account.status,
      canUpload: a.canUpload,
      canTransfer: a.canTransfer,
      scoped: Boolean(a.rootFolderId),
    })),
  });
});
