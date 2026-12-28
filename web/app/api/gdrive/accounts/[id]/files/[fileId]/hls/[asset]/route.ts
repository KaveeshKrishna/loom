/**
 * GET /api/gdrive/accounts/:id/files/:fileId/hls/[asset]
 * Serves `manifest.m3u8`, `init.mp4`, and `segment_NNN.m4s` via loopback bridge.
 */
import { createReadStream } from "fs";
import { Readable } from "stream";
import { NextResponse } from "next/server";
import { route, requireUser } from "@/lib/http";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { buildDriveManifest, getDriveHlsAsset, probeDriveVideo } from "@/lib/gdrive/hls-bridge";

type Ctx = { params: Promise<{ id: string; fileId: string; asset: string }> };

export const GET = route<Ctx>(async (_req, { params }) => {
  const user = await requireUser();
  const { id, fileId, asset } = await params;
  const access = await requireDrivePerm(user, id, "view");
  await assertInsideDriveRoot(access, fileId);

  if (asset === "manifest.m3u8") {
    const probe = await probeDriveVideo(id, fileId);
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

  const resolved = await getDriveHlsAsset(id, fileId, asset);
  if (!resolved) return NextResponse.json({ error: "Segment not ready" }, { status: 404 });

  const stream = createReadStream(resolved.filePath);
  return new Response(Readable.toWeb(stream) as ReadableStream, {
    status: 200,
    headers: {
      "Content-Type": resolved.contentType,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
});
