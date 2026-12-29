/**
 * POST /api/fs/copy  { sourcePaths: string[], destDir, decisions?, defaultAction? }
 *
 * Starts a background copy and returns { jobId, bytesTotal, filesTotal } at
 * once; progress arrives as live "job" events (and GET /api/fs/jobs/:id).
 *
 * Folders merge into same-named folders at the destination. Files that
 * already exist follow `decisions` (conflict key → "skip" | "replace" |
 * "keep_both", from POST /api/fs/conflicts), else `defaultAction` (default
 * "skip"). Copies are crash-safe and keep modification times.
 */
import { NextResponse } from "next/server";
import { route, requireUser, readJson } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { validateTransfer, parseFileAction, parseDecisions } from "@/lib/transfer";
import { startCopyJob } from "@/lib/copy-jobs";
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
  const job = await startCopyJob(user, scope, {
    sources,
    destDir,
    decisions,
    defaultAction,
  });
  return NextResponse.json(job, { status: 202 });
});

