/**
 * POST /api/fs/rename  { sourcePath, newName, action? }
 * action: "ask" (default — returns 409 with the conflicting item), "skip",
 * "replace" (the existing item goes to Trash first) or "keep_both".
 */
import { NextResponse } from "next/server";
import { route, requireUser, readJson } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { moveItem, parseConflictAction } from "@/lib/file-ops";
import { parentOf } from "@/lib/fs-guard";
import { assertMediaWriteAllowed } from "@/lib/storage-health";

export const POST = route(async (req) => {
  const user = await requireUser();
  await assertMediaWriteAllowed();
  const scope = await getUserScope(user);
  const body = await readJson<{ sourcePath?: string; newName?: string; action?: string }>(req);
  const src = scope.toRealNonRoot(body.sourcePath, "rename");
  const result = await moveItem(user, scope.acl, {
    srcRel: src,
    destDirRel: parentOf(src),
    newName: body.newName,
    onConflict: parseConflictAction(body.action),
  });
  result.path = scope.rewriteOpPath(result.path);
  if (result.targetRel !== undefined) result.targetRel = scope.rewriteOpPath(result.targetRel);
  const status =
    result.status === "error"
      ? /Home Root/i.test(result.error ?? "")
        ? 409
        : /Access denied|disabled|required|workspace root/i.test(result.error ?? "")
          ? 403
          : 400
      : result.status === "conflict"
        ? 409
        : 200;
  return NextResponse.json(result, { status });
});
