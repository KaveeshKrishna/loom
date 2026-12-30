/**
 * POST /api/account/password { currentPassword, newPassword, revokeOthers? }
 * Self-service password change for the signed-in user (Owner or Family).
 * Verifies the current password, updates both User and Better Auth Account
 * password hashes, and optionally (default: true) signs out all other browser
 * sessions and revokes all paired devices immediately.
 */
import { NextResponse } from "next/server";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { prisma } from "@/lib/prisma";
import { route, requireBrowserUser, getSessionId, readJson, badRequest, HttpError } from "@/lib/http";
import { clientIp, forgetDeviceCache, rateLimit } from "@/lib/devices";
import { publishScopeChange } from "@/lib/events";

export const POST = route(async (req) => {
  const user = await requireBrowserUser();
  rateLimit(`pw-change|${user.id}`, 8, 10 * 60_000);
  rateLimit(`pw-change-ip|${clientIp(req.headers)}`, 15, 10 * 60_000);

  const body = await readJson<Record<string, unknown>>(req);
  const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
  const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
  const revokeOthers = body.revokeOthers !== false;

  if (!currentPassword) throw badRequest("Current password is required");
  if (newPassword.length < 8) throw badRequest("New password must be at least 8 characters");
  if (newPassword === currentPassword) throw badRequest("New password must be different from your current password");

  const fullUser = await prisma.user.findUnique({
    where: { id: user.id },
    include: { accounts: { where: { providerId: "credential" }, take: 1 } },
  });
  const storedHash = fullUser?.accounts[0]?.password || fullUser?.password;
  if (!fullUser || !storedHash) {
    throw new HttpError(400, "Password sign-in is not configured for this account");
  }
  const ok = await verifyPassword({ hash: storedHash, password: currentPassword }).catch(() => false);
  if (!ok) {
    throw new HttpError(401, "Current password is incorrect");
  }

  const newHash = await hashPassword(newPassword);
  const currentSessionId = await getSessionId();

  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { password: newHash } });
    await tx.account.updateMany({
      where: { userId: user.id, providerId: "credential" },
      data: { password: newHash },
    });
    if (revokeOthers) {
      if (currentSessionId) {
        await tx.session.deleteMany({ where: { userId: user.id, id: { not: currentSessionId } } });
      } else {
        await tx.session.deleteMany({ where: { userId: user.id } });
      }
      await tx.device.deleteMany({ where: { userId: user.id } });
      await tx.devicePairing.deleteMany({ where: { userId: user.id, consumedAt: null } });
    }
    await tx.auditLog.create({
      data: {
        userId: user.id,
        action: "PASSWORD_CHANGED",
        details: { revokedOtherSessionsAndDevices: revokeOthers },
      },
    });
  });

  if (revokeOthers) {
    forgetDeviceCache();
    void publishScopeChange(user.id);
  }
  return NextResponse.json({ success: true, revokedOthers: revokeOthers });
});
