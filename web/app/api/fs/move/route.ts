/**
 * POST /api/fs/move  { sourcePaths: string[], destDir, decisions?, defaultAction? }
 *
 * Folders merge into same-named folders at the destination (a source folder
 * is removed once everything in it has moved). Files that already exist
 * follow `decisions` (conflict key → "skip" | "replace" | "keep_both", from
 * POST /api/fs/conflicts), else `defaultAction` (default "skip").
 *
 * → { results: [...], summary: { done, skipped, failed, errors } }
 */
import { NextResponse } from "next/server";
import { route, requireUser, readJson } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { validateTransfer, runTransfer, parseFileAction, parseDecisions } from "@/lib/transfer";
import { assertMediaWriteAllowed } from "@/lib/storage-health";

export const POST = route(async (req) => {
  const user = await requireUser();
  await assertMediaWriteAllowed();
  const scope = await getUserScope(user);
  const body = await readJson<{ sourcePaths?: unknown; destDir?: unknown; decisions?: unknown; defaultAction?: unknown; action?: unknown }>(req);
  const decisions = parseDecisions(body.decisions);
  const defaultAction = parseFileAction(body.defaultAction ?? body.action);
  const hasReplace = defaultAction === "replace" || Object.values(decisions).includes("replace");
  const { destDir, sources } = await validateTransfer(scope, body.sourcePaths, body.destDir, hasReplace);
  return NextResponse.json(
    await runTransfer(user, scope, {
      op: "move",
      sources,
      destDir,
      decisions,
      defaultAction,
    })
  );
});
