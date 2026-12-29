/**
 * GET /api/gdrive/accounts/:id/files/:fileId/hls/[asset]
 * Serves `manifest.m3u8`, `init.mp4`, and `segment_NNN.m4s` via loopback bridge.
 */
import { createReadStream } from "fs";
import { Readable } from "stream";
import { NextResponse } from "next/server";
import { route, requireUser, HttpError } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { getDriveFile, resolveShortcutIfNeeded } from "@/lib/gdrive/client";
import { buildDriveManifest, getDriveHlsAsset, probeDriveVideo } from "@/lib/gdrive/hls-bridge";

type Ctx = { params: Promise<{ id: string; fileId: string; asset: string }> };

export const GET = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  const { id, fileId, asset } = await params;
  const access = await requireDrivePerm(user, id, "view");
  await assertInsideDriveRoot(access, fileId);
  const raw = await getDriveFile(id, fileId, "id,name,mimeType,shortcutDetails(targetId,targetMimeType)");
  const resolvedFile = await resolveShortcutIfNeeded(id, raw);
  if (resolvedFile.id !== fileId) {
    await assertInsideDriveRoot(access, resolvedFile.id);
  }

  if (asset === "manifest.m3u8") {
    const probe = await probeDriveVideo(id, resolvedFile.id);
    const body = buildDriveManifest(probe.durationSeconds ?? 60);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  let resolved;
  try {
    resolved = await getDriveHlsAsset(id, resolvedFile.id, asset);
  } catch (err) {
    if (err instanceof HttpError && err.status === 503) {
      return NextResponse.json(
        { error: err.message },
        { status: 503, headers: { "Retry-After": "2" } }
      );
    }
    throw err;
  }
  if (!resolved) return NextResponse.json({ error: "Segment not ready" }, { status: 404 });

  const stream = createReadStream(resolved.filePath);
  req.signal.addEventListener("abort", () => stream.destroy(), { once: true });
  return new Response(Readable.toWeb(stream) as ReadableStream, {
    status: 200,
    headers: {
      "Content-Type": resolved.contentType,
      "Content-Length": String(resolved.size),
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
});
