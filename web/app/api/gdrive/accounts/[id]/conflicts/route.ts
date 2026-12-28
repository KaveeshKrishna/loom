/**
 * POST /api/gdrive/accounts/:id/conflicts — dry-run check for duplicate filenames before upload.
 */
import { NextResponse } from "next/server";
import { route, requireUser, readJson, badRequest } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { findChildByName } from "@/lib/gdrive/client";
import { isValidDriveId } from "@/lib/gdrive/names";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "upload");
  const body = await readJson<{ parentId?: unknown; names?: unknown }>(req);
  const parentId = typeof body.parentId === "string" && isValidDriveId(body.parentId) ? body.parentId : access.rootFolderId ?? "root";
  await assertInsideDriveRoot(access, parentId);
  if (!Array.isArray(body.names)) throw badRequest("names must be an array");

  const conflicts: { name: string; existingId: string; existingSize: string | null; existingModified: string | null }[] = [];
  for (const n of body.names.slice(0, 200)) {
    if (typeof n !== "string" || !n.trim()) continue;
    const hit = await findChildByName(id, parentId, n.trim());
    if (hit) {
      conflicts.push({
        name: n.trim(),
        existingId: hit.id,
        existingSize: hit.size ?? null,
        existingModified: hit.modifiedTime ?? null,
      });
    }
  }
  return NextResponse.json({ conflicts });
});
