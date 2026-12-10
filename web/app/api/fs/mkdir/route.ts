/**
 * POST /api/fs/mkdir  { parentPath, name, ifExists?, batchId? }
 * Creates a folder.
 *   - ifExists = "rename" (default): if the name is taken, a free "name (1)" variant is used.
 *   - ifExists = "reuse": reuses an existing directory (409 if a file is in the way), creating missing ancestors safely.
 *   - ifExists = "conflict": returns 409 if the folder already exists.
 */
import { NextResponse } from "next/server";
import { route, requireUser, readJson } from "@/lib/http";
import { getAcl } from "@/lib/acl";
import { makeDirectory, type MkdirIfExists } from "@/lib/file-ops";

export const POST = route(async (req) => {
  const user = await requireUser();
  const { parentPath, name, ifExists, batchId } = await readJson<{
    parentPath?: string;
    name?: string;
    ifExists?: MkdirIfExists;
    batchId?: string;
  }>(req);
  const acl = await getAcl(user);
  const result = await makeDirectory(user, acl, parentPath ?? "", name ?? "", { ifExists, batchId });
  return NextResponse.json({ success: true, ...result });
});
