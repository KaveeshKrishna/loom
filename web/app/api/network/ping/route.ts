/**
 * GET /api/network/ping — lightweight latency & route check (LAN vs remote proxy).
 * Works with both browser cookies and app bearer tokens (including via loom-lan).
 */
import { NextResponse } from "next/server";
import { route, requireUser } from "@/lib/http";
import { clientIp } from "@/lib/devices";
import pkg from "@/package.json";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  await requireUser();
  const viaLan = req.headers.get("x-loom-via") === "lan";
  return NextResponse.json(
    {
      ok: true,
      viaLan,
      clientIp: clientIp(req.headers),
      serverVersion: pkg.version,
      ts: Date.now(),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
});
