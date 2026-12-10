/**
 * POST /api/devices/login { email, password, name, platform, appVersion?, tokenHash? }
 * Direct credential sign-in for native Loom apps (creates a linked Device row
 * for that account and returns { status: "approved", device, user } + token if no tokenHash).
 */
import { NextResponse } from "next/server";
import { route, readJson, forbidden } from "@/lib/http";
import { clientIp, loginDevice } from "@/lib/devices";

export const POST = route(async (req) => {
  if (req.headers.get("x-loom-via") === "lan") {
    throw forbidden("Sign in through the main Loom address");
  }
  const body = await readJson(req);
  return NextResponse.json(await loginDevice(body, clientIp(req.headers)), {
    status: 201,
    headers: { "Cache-Control": "no-store" },
  });
});
