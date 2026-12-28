/**
 * POST /api/fs/restore  { fileNodeIds: string[], destDir?, action? }
 *
 * Restores items from Trash to where they were deleted from (or to destDir).
 * Scope-shared: anyone with folder tree access and `canWrite` can restore items
 * from folders they have permission to access.
 */
import { NextResponse } from "next/server";
import { route, requireUser, readJson, badRequest } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { restoreItem, parseConflictAction } from "@/lib/file-ops";
import { assertMediaWriteAllowed } from "@/lib/storage-health";

export const POST = route(async (req) => {
  await assertMediaWriteAllowed();
  const user = await requireUser();
  const body = await readJson<{ fileNodeIds?: unknown; destDir?: string | null; action?: string }>(req);
  if (!Array.isArray(body.fileNodeIds) || body.fileNodeIds.length === 0) {
    throw badRequest("No fileNodeIds provided");
  }
  const scope = await getUserScope(user);
  const onConflict = parseConflictAction(body.action);
  const destDirReal = body.destDir != null ? scope.toReal(body.destDir) : null;
  const results = [];
  for (const id of body.fileNodeIds.slice(0, 5000)) {
    const r = await restoreItem(user, scope.acl, { fileNodeId: String(id), destDirRel: destDirReal, onConflict });
    r.path = scope.rewriteOpPath(r.path);
    if (r.targetRel !== undefined) r.targetRel = scope.rewriteOpPath(r.targetRel);
    results.push(r.status === "conflict" ? { ...r, code: 409 } : r);
  }
  return NextResponse.json({ results });
});
