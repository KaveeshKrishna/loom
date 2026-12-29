/**
 * GET /api/gdrive/oauth/status?ref=<sha256hex> — authenticated polling endpoint
 * backed directly by `GDriveOAuthState.resultStatus` (no AuditLog coupling or
 * mid-exchange false failure race).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireBrowserUser, badRequest } from "@/lib/http";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  const user = await requireBrowserUser();
  const ref = (req.nextUrl.searchParams.get("ref") ?? "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(ref)) throw badRequest("Invalid ref");

  const row = await prisma.gDriveOAuthState.findUnique({ where: { stateHash: ref } });
  if (!row || row.userId !== user.id) {
    return NextResponse.json({ status: "expired" });
  }
  if (row.resultStatus === "CONNECTED") return NextResponse.json({ status: "connected" });
  if (row.resultStatus === "RECONNECTED") return NextResponse.json({ status: "reconnected" });
  if (row.resultStatus === "CANCELLED") return NextResponse.json({ status: "cancelled", error: row.resultError ?? "Google sign-in was cancelled." });
  if (row.resultStatus === "FAILED") return NextResponse.json({ status: "failed", error: row.resultError ?? "Google sign-in failed." });
  if (row.resultStatus === "PROCESSING") return NextResponse.json({ status: "pending" });
  if (row.expiresAt.getTime() < Date.now()) {
    return NextResponse.json({ status: "expired" });
  }
  return NextResponse.json({ status: "pending" });
});
