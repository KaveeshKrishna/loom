/**
 * GET /api/gdrive/accounts/:id/avatar — safe, cached proxy for a connected
 * Google account's profile photo (96×96 WebP). Never hotlinks Google URLs to the
 * browser, never sends Bearer tokens, and masks avatars for folder-scoped users.
 */
import { NextResponse } from "next/server";
import { route, requireUser } from "@/lib/http";
import { requireDrivePerm } from "@/lib/gdrive/permissions";
import { getOrFetchDriveAvatar } from "@/lib/gdrive/cache";

type Ctx = { params: Promise<{ id: string }> };

export const dynamic = "force-dynamic";

export const GET = route<Ctx>(async (_req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "view");
  const isScoped = !access.isOwner && !access.isCreator && Boolean(access.rootFolderId);
  if (isScoped || !access.account.avatarUrl) {
    return new NextResponse(null, { status: 404, headers: { "Cache-Control": "private, max-age=300" } });
  }
  const avatar = await getOrFetchDriveAvatar(id, access.account.avatarUrl);
  if (!avatar) {
    return new NextResponse(null, { status: 404, headers: { "Cache-Control": "private, max-age=300" } });
  }
  return new Response(new Uint8Array(avatar.buffer), {
    status: 200,
    headers: {
      "Content-Type": avatar.contentType,
      "Content-Length": String(avatar.buffer.length),
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cache-Control": "private, max-age=86400",
    },
  });
});
