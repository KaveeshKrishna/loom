/**
 * POST /api/fs/mkdir  { parentPath, name, ifExists?, batchId? }
 * Creates a folder.
 *   - ifExists = "rename" (default): if the name is taken, a free "name (1)" variant is used.
 *   - ifExists = "reuse": reuses an existing directory (409 if a file is in the way), creating missing ancestors safely.
 *   - ifExists = "conflict": returns 409 if the folder already exists.
 */
import { NextResponse } from "next/server";
import { route, requireUser, readJson } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { makeDirectory, type MkdirIfExists } from "@/lib/file-ops";
import { assertMediaWriteAllowed } from "@/lib/storage-health";

export const POST = route(async (req) => {
  await assertMediaWriteAllowed();
  const user = await requireUser();
  const scope = await getUserScope(user);
  const { parentPath, name, ifExists, batchId } = await readJson<{
    parentPath?: string;
    name?: string;
    ifExists?: MkdirIfExists;
    batchId?: string;
  }>(req);
  const realParent = scope.toReal(parentPath ?? "");
  const result = await makeDirectory(user, scope.acl, realParent, name ?? "", { ifExists, batchId });
  return NextResponse.json({
    success: true,
    ...result,
    path: scope.toVirtual(result.path) ?? result.path,
  });
});
