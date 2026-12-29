/**
 * GET /api/gdrive/oauth/status?ref=<stateHash> — authenticated polling endpoint
 * used by Loom for Windows & Android apps to auto-refresh right after the user
 * finishes Google OAuth in the system browser.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireBrowserUser, badRequest } from "@/lib/http";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  const user = await requireBrowserUser();
  const ref = (req.nextUrl.searchParams.get("ref") ?? "").trim();
  if (!ref || ref.length < 32) throw badRequest("ref is required");

  const row = await prisma.gDriveOAuthState.findUnique({ where: { stateHash: ref } });
  if (!row || row.userId !== user.id) {
    return NextResponse.json({ status: "expired" });
  }
  if (!row.consumedAt) {
    if (row.expiresAt.getTime() < Date.now()) {
      return NextResponse.json({ status: "expired" });
    }
    return NextResponse.json({ status: "pending" });
  }

  // Match exact stateRef in AuditLog to distinguish success vs. cancel/error cleanly.
  const logs = await prisma.auditLog.findMany({
    where: {
      userId: user.id,
      action: { in: ["GDRIVE_ACCOUNT_CONNECTED", "GDRIVE_ACCOUNT_RECONNECTED"] },
      timestamp: { gte: row.createdAt },
    },
    orderBy: { timestamp: "desc" },
    take: 10,
  });
  const hit = logs.find((l) => (l.details as Record<string, unknown> | null)?.stateRef === ref);
  if (hit) {
    return NextResponse.json({
      status: hit.action === "GDRIVE_ACCOUNT_RECONNECTED" ? "reconnected" : "connected",
    });
  }
  return NextResponse.json({ status: "failed" });
});
