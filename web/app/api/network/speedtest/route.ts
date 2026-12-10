/**
 * GET  /api/network/speedtest?bytes=... — streams N in-memory bytes (zero disk I/O)
 * POST /api/network/speedtest           — drains/discards N uploaded bytes in memory (zero disk I/O)
 *
 * Used by Settings → Network & Speed Test across Web, Desktop, and Android
 * to verify Direct Home Network throughput vs Internet without touching storage.
 */
import { NextResponse } from "next/server";
import { route, requireUser, intParam, HttpError } from "@/lib/http";
import { rateLimit } from "@/lib/devices";

export const dynamic = "force-dynamic";

const DEFAULT_BYTES = 8 * 1024 * 1024;
const MIN_BYTES = 64 * 1024;
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const CHUNK_SIZE = 64 * 1024;

// Pre-built pseudo-random-pattern chunk (non-all-zero so HTTP compression proxies don't fake 10x speed).
const PATTERN_CHUNK = (() => {
  const b = Buffer.allocUnsafe(CHUNK_SIZE);
  let x = 0x9e3779b9;
  for (let i = 0; i < b.length; i += 4) {
    x = (Math.imul(x ^ (x >>> 15), 0x85ebca6b) >>> 0);
    b.writeUInt32LE(x, i);
  }
  return b;
})();

export const GET = route(async (req) => {
  const user = await requireUser();
  rateLimit(`speedtest-get|${user.id}`, 40, 60_000);
  const total = intParam(req.nextUrl.searchParams.get("bytes"), DEFAULT_BYTES, MIN_BYTES, MAX_DOWNLOAD_BYTES);
  let sent = 0;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      const n = Math.min(CHUNK_SIZE, total - sent);
      controller.enqueue(n === CHUNK_SIZE ? PATTERN_CHUNK : PATTERN_CHUNK.subarray(0, n));
      sent += n;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(total),
      "Cache-Control": "no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
      "X-Loom-Via": req.headers.get("x-loom-via") === "lan" ? "lan" : "web",
    },
  });
});

export const POST = route(async (req) => {
  const user = await requireUser();
  rateLimit(`speedtest-post|${user.id}`, 40, 60_000);
  const viaLan = req.headers.get("x-loom-via") === "lan";
  const t0 = performance.now();
  let bytes = 0;

  if (req.body) {
    const reader = req.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_UPLOAD_BYTES) {
          await reader.cancel().catch(() => {});
          throw new HttpError(413, "Speed test payload exceeds limit");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  const durationMs = Math.max(1, Math.round(performance.now() - t0));
  const mbps = Number((((bytes * 8) / (durationMs / 1000)) / 1_000_000).toFixed(2));
  return NextResponse.json(
    { ok: true, viaLan, bytes, durationMs, mbps },
    { headers: { "Cache-Control": "no-store" } }
  );
});
