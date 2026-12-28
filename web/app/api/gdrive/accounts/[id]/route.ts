/**
 * PATCH  /api/gdrive/accounts/:id — rename label, change color, pause/enable (Owner or creator)
 * DELETE /api/gdrive/accounts/:id — revoke token, purge caches, delete account (blocked if backup packs exist unless force=true!)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireBrowserUser, readJson, badRequest, conflict, toJson } from "@/lib/http";
import { requireDrivePerm, serializeDriveAccount } from "@/lib/gdrive/permissions";
import { revokeGoogleToken } from "@/lib/gdrive/client";
import { purgeDriveAccountCache } from "@/lib/gdrive/cache";
import { stopDriveHlsForAccount } from "@/lib/gdrive/hls-bridge";
import { abortDriveTransfersForAccount } from "@/lib/gdrive/transfers";
import { DRIVE_COLORS } from "@/lib/gdrive/names";
import { publish } from "@/lib/events";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = route<Ctx>(async (req, { params }) => {
  const user = await requireBrowserUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "manage");
  const body = await readJson<{ label?: unknown; color?: unknown; disabled?: unknown }>(req);

  const data: Record<string, unknown> = {};
  if (body.label !== undefined) {
    if (typeof body.label !== "string" || !body.label.trim() || body.label.trim().length > 60) {
      throw badRequest("Label must be 1–60 characters");
    }
    data.label = body.label.trim();
  }
  if (body.color !== undefined) {
    if (typeof body.color !== "string" || !(DRIVE_COLORS as readonly string[]).includes(body.color)) {
      throw badRequest("Invalid color");
    }
    data.color = body.color;
  }
  if (body.disabled !== undefined) {
    if (typeof body.disabled !== "boolean") throw badRequest("disabled must be boolean");
    if (body.disabled && access.account.status !== "DISABLED") {
      data.status = "DISABLED";
    } else if (!body.disabled && access.account.status === "DISABLED") {
      data.status = "CONNECTED";
    }
  }

  const updated = await prisma.googleDriveAccount.update({ where: { id }, data });
  await prisma.auditLog.create({
    data: { userId: user.id, action: "GDRIVE_ACCOUNT_UPDATED", details: { driveAccountId: id, changed: Object.keys(data) } },
  });
  void publish({ type: "changed", dirs: ["__gdrive__"] });
  return NextResponse.json(toJson({ account: serializeDriveAccount({ ...access, account: updated }) }));
});

export const DELETE = route<Ctx>(async (req, { params }) => {
  const user = await requireBrowserUser();
  const { id } = await params;
  const access = await requireDrivePerm(user, id, "manage");
  const force = req.nextUrl.searchParams.get("force") === "1";

  const [packCount, poolCount] = await Promise.all([
    prisma.backupPack.count({ where: { driveAccountId: id } }),
    prisma.backupPoolMember.count({ where: { driveAccountId: id } }),
  ]);
  if ((packCount > 0 || poolCount > 0) && !force) {
    throw conflict(
      `This Google Drive account still belongs to ${poolCount} backup pool(s) and holds ${packCount} backup pack(s). Drain and migrate packs off this account in Backups before disconnecting it.`,
      { packCount, poolCount }
    );
  }
  if (packCount > 0 && force && user.role !== "OWNER") {
    throw conflict("Only the Owner can force-remove a Drive account holding backup packs.");
  }

  stopDriveHlsForAccount(id);
  abortDriveTransfersForAccount(id);
  await revokeGoogleToken(access.account);

  await prisma.$transaction(async (tx) => {
    if (packCount > 0 && force) {
      await tx.backupPack.deleteMany({ where: { driveAccountId: id } });
    }
    if (poolCount > 0 && force) {
      await tx.backupPoolMember.deleteMany({ where: { driveAccountId: id } });
    }
    await tx.googleDriveAccount.delete({ where: { id } });
    await tx.auditLog.create({
      data: {
        userId: user.id,
        action: "GDRIVE_ACCOUNT_DISCONNECTED",
        details: { driveAccountId: id, label: access.account.label, email: access.account.email, forced: force },
      },
    });
  });

  await purgeDriveAccountCache(id);
  void publish({ type: "changed", dirs: ["__gdrive__"] });
  return NextResponse.json({ success: true });
});
