/**
 * GET /api/gdrive/accounts/:id/files/:fileId/thumbnail?size=400|1920
 * Strict per-request auth + permission + rootFolderId check before serving cached bytes.
 */
import { NextResponse } from "next/server";
import { route, requireUser } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { getOrFetchDriveThumbnail } from "@/lib/gdrive/cache";

type Ctx = { params: Promise<{ id: string; fileId: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id, fileId } = await params;
  const access = await requireDrivePerm(user, id, "view");
  await assertInsideDriveRoot(access, fileId);

  const size = req.nextUrl.searchParams.get("size") === "1920" ? 1920 : 400;
  const cached = await getOrFetchDriveThumbnail(id, fileId, size);
  if (!cached) return new NextResponse(null, { status: 404 });

  return new NextResponse(new Uint8Array(cached.buffer), {
    status: 200,
    headers: {
      "Content-Type": cached.contentType,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
});
