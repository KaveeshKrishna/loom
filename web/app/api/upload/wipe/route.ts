/**
 * POST /api/upload/wipe  { batchId?, sessionIds? }
 * Aborts unfinished upload sessions and permanently deletes files and newly
 * created empty folders produced by that upload batch. Pre-existing folders
 * and untouched files are never modified.
 */
import { NextResponse } from "next/server";
import { route, requireUser, readJson } from "@/lib/http";
import { rateLimit } from "@/lib/devices";
import { wipeUploadBatch } from "@/lib/uploads";
import { assertMediaWriteAllowed } from "@/lib/storage-health";

export const POST = route(async (req) => {
  await assertMediaWriteAllowed();
  const user = await requireUser();
  rateLimit(`upload-wipe|${user.id}`, 30, 60_000);
  const body = await readJson<{ batchId?: unknown; sessionIds?: unknown }>(req);
  const result = await wipeUploadBatch(user, body);
  return NextResponse.json({ success: true, ...result }, { headers: { "Cache-Control": "no-store" } });
});
