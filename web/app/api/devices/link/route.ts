/**
 * POST /api/devices/link { name, platform, appVersion?, tokenHash? }
 * Links an already browser-authenticated WebView/user directly as a native Device.
 */
import { NextResponse } from "next/server";
import { route, requireBrowserUser, readJson, forbidden } from "@/lib/http";
import { clientIp, linkDeviceForUser } from "@/lib/devices";

export const POST = route(async (req) => {
  if (req.headers.get("x-loom-via") === "lan") {
    throw forbidden("Pair through the main Loom address");
  }
  const user = await requireBrowserUser();
  const body = await readJson(req);
  return NextResponse.json(await linkDeviceForUser(user, body, clientIp(req.headers)), {
    status: 201,
    headers: { "Cache-Control": "no-store" },
  });
});
