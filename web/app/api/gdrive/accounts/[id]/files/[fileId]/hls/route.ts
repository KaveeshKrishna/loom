/**
 * GET /api/gdrive/accounts/:id/files/:fileId/hls — probe browser compatibility
 */
import { NextResponse } from "next/server";
import { route, requireUser } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { probeDriveVideo } from "@/lib/gdrive/hls-bridge";

type Ctx = { params: Promise<{ id: string; fileId: string }> };

export const GET = route<Ctx>(async (_req, { params }) => {
  const user = await requireUser();
  const { id, fileId } = await params;
  const access = await requireDrivePerm(user, id, "view");
  await assertInsideDriveRoot(access, fileId);
  const probe = await probeDriveVideo(id, fileId);
  return NextResponse.json(probe);
});
