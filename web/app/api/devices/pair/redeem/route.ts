/**
 * POST /api/devices/pair/redeem { code, name, platform, appVersion?, tokenHash? }
 * — public. Redeem a code from the Devices page (QR) → { device, user } (+
 * `token` without tokenHash). Single use, 10 minutes, rate-limited. With a
 * tokenHash, retrying the same code returns the same device.
 */
import { NextResponse } from "next/server";
import { route, readJson, forbidden } from "@/lib/http";
import { redeemPairingCode, clientIp } from "@/lib/devices";

export const POST = route(async (req) => {
  if (req.headers.get("x-loom-via") === "lan") throw forbidden("Pair using your public Loom address");
  return NextResponse.json(await redeemPairingCode(await readJson(req), clientIp(req.headers)), { status: 201 });
});
