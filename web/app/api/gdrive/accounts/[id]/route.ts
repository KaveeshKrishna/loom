/**
 * PATCH  /api/gdrive/accounts/:id — rename label, change color, pause/enable (Owner or creator)
 * DELETE /api/gdrive/accounts/:id — revoke token, purge caches, delete account (blocked if backup packs exist unless force=true!)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireBrowserUser, readJson, badRequest, conflict, toJson } from "@/lib/http";
import { requireDrivePerm, serializeDriveAccount } from "@/lib/gdrive/permissions";
import { decryptSecret } from "@/lib/gdrive/crypto";
import { abortResumableUpload, revokeGoogleToken } from "@/lib/gdrive/client";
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
  let warning: string | null = null;
  if (body.disabled !== undefined) {
    if (typeof body.disabled !== "boolean") throw badRequest("disabled must be boolean");
    if (body.disabled && access.account.status !== "DISABLED") {
      const memberships = await prisma.backupPoolMember.findMany({
        where: { driveAccountId: id },
        select: { repository: { select: { name: true } } },
      });
      if (memberships.length > 0) {
        if (user.role !== "OWNER") {
          throw conflict("This Google Drive is currently part of an Owner backup vault pool and cannot be paused.");
        }
        const names = memberships.map((m) => m.repository.name).join(", ");
        warning = `This Google Drive belongs to backup vault(s): ${names}. Scheduled backups and restores touching its packs will pause until re-enabled.`;
      }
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
  return NextResponse.json(toJson({ account: serializeDriveAccount({ ...access, account: updated }), warning }));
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
  // Check pool force-detach authorization BEFORE stopping active streams/transfers/sessions!
  if (poolCount > 0 && force && user.role !== "OWNER") {
    throw conflict("Only the Owner can remove a Drive account from a backup pool.");
  }

  stopDriveHlsForAccount(id);
  abortDriveTransfersForAccount(id);

  // Abort open Google resumable upload sessions so hidden upload buffers don't linger on Google.
  const openSessions = await prisma.gDriveUploadSession
    .findMany({
      where: { driveAccountId: id, status: "ACTIVE" },
      select: { resumableUriEnc: true, encrypted: true },
    })
    .catch(() => []);
  for (const s of openSessions) {
    const raw = decryptSecret(s.resumableUriEnc, "gdrive-resumable-uri");
    if (!raw) continue;
    let uri = raw;
    if (s.encrypted) {
      try {
        uri = (JSON.parse(raw) as { uri?: string }).uri ?? "";
      } catch {
        uri = "";
      }
    }
    if (uri) await abortResumableUpload(id, uri).catch(() => {});
  }

  await prisma.$transaction(async (tx) => {
    if (packCount > 0 && force) {
      const affectedStripes = await tx.backupPack.findMany({
        where: { driveAccountId: id, stripeId: { not: null } },
        select: { stripeId: true },
      });
      await tx.backupPack.deleteMany({ where: { driveAccountId: id } });
      const stripeIds = [...new Set(affectedStripes.map((s) => s.stripeId).filter((x): x is string => Boolean(x)))];
      if (stripeIds.length > 0) {
        const stripes = await tx.backupStripe.findMany({ where: { id: { in: stripeIds } }, include: { packs: true } });
        for (const st of stripes) {
          const healthyCount = st.packs.filter((p) => p.status === "HEALTHY").length;
          const needed = st.redundancyMode === "MIRROR_2X" ? 1 : st.dataShards;
          await tx.backupStripe.update({
            where: { id: st.id },
            data: { status: healthyCount >= needed ? "DEGRADED" : "UNRECOVERABLE" },
          });
        }
      }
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

  // Revoke token AFTER DB transaction commits so a failed delete never breaks live access.
  await revokeGoogleToken(access.account).catch(() => {});
  await purgeDriveAccountCache(id);
  void publish({ type: "changed", dirs: ["__gdrive__"] });
  return NextResponse.json({ success: true });
});
