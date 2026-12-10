/**
 * GET /api/devices — paired apps and signed-in web browser sessions.
 * Your own; the Owner sees everyone's (unless ?scope=mine is passed),
 * with the user each belongs to. Browser sign-in only.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { route, requireBrowserUser } from "@/lib/http";
import { browserSessionJson, deviceJson } from "@/lib/devices";

export const GET = route(async (req) => {
  const user = await requireBrowserUser();
  const mineOnly = req.nextUrl.searchParams.get("scope") === "mine";
  const all = user.role === "OWNER" && !mineOnly;
  const current = await auth.api.getSession({ headers: req.headers }).catch(() => null);
  const currentSessionId = current?.session?.id ?? null;

  const [devices, sessions] = await Promise.all([
    prisma.device.findMany({
      where: all ? {} : { userId: user.id },
      include: { user: { select: { id: true, name: true, email: true } } },
      orderBy: [{ lastSeenAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    }),
    prisma.session.findMany({
      where: {
        ...(all ? {} : { userId: user.id }),
        deviceId: null,
        expiresAt: { gt: new Date() },
      },
      include: { user: { select: { id: true, name: true, email: true } } },
      orderBy: { updatedAt: "desc" },
    }),
  ]);

  return NextResponse.json(
    {
      devices: devices.map((d) => ({ ...deviceJson(d, user.deviceId), user: d.user, mine: d.userId === user.id })),
      sessions: sessions.map((s) => browserSessionJson(s, currentSessionId, user.id)),
    },
    { headers: { "Cache-Control": "no-store" } }
  );
});
