/**
 * POST /api/upload/wipe  { batchId?, sessionIds? }
 * Aborts unfinished upload sessions and permanently deletes files and newly
 * created empty folders produced by that upload batch. Pre-existing folders
 * and untouched files are never modified.
 */
import { NextResponse } from "next/server";
import { route, requireUser, readJson } from "@/lib/http";
import { wipeUploadBatch } from "@/lib/uploads";

export const POST = route(async (req) => {
  const user = await requireUser();
  const body = await readJson<{ batchId?: unknown; sessionIds?: unknown }>(req);
  const result = await wipeUploadBatch(user, body);
  return NextResponse.json({ success: true, ...result }, { headers: { "Cache-Control": "no-store" } });
});
