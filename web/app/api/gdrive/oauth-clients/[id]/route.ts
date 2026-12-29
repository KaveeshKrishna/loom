/**
 * PATCH  /api/gdrive/oauth-clients/:id — update name, secret (optional), or default flag (Owner only)
 * DELETE /api/gdrive/oauth-clients/:id — delete profile (blocked if accounts are still attached)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, conflict, notFound } from "@/lib/http";
import { encryptSecret } from "@/lib/gdrive/crypto";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const existing = await prisma.gDriveOAuthClient.findUnique({
    where: { id },
    include: { _count: { select: { accounts: true } } },
  });
  if (!existing) throw notFound("OAuth client not found");

  const body = await readJson<{ name?: unknown; clientId?: unknown; clientSecret?: unknown; isDefault?: unknown }>(req);
  const data: Record<string, unknown> = {};
  if (typeof body.name === "string" && body.name.trim()) data.name = body.name.trim().slice(0, 80);
  if (typeof body.clientId === "string" && body.clientId.trim().length >= 10) {
    const nextClientId = body.clientId.trim();
    if (nextClientId !== existing.clientId && existing._count.accounts > 0) {
      throw conflict(
        `Cannot change Client ID while ${existing._count.accounts} Google Drive account(s) use this OAuth profile (changing it would break token refresh). Create a new OAuth profile instead, or only update its name / secret.`
      );
    }
    data.clientId = nextClientId;
  }
  if (typeof body.clientSecret === "string" && body.clientSecret.trim().length >= 10) {
    data.clientSecretEnc = encryptSecret(body.clientSecret.trim(), "oauth-client-secret");
  }
  if (typeof body.isDefault === "boolean") data.isDefault = body.isDefault;

  const client = await prisma.$transaction(async (tx) => {
    if (body.isDefault === true) {
      await tx.gDriveOAuthClient.updateMany({ data: { isDefault: false } });
    }
    const updated = await tx.gDriveOAuthClient.update({
      where: { id },
      data,
      select: { id: true, name: true, clientId: true, isDefault: true, updatedAt: true },
    });
    await tx.auditLog.create({
      data: { userId: owner.id, action: "GDRIVE_CONFIG_UPDATED", details: { updatedOAuthClient: updated.id, changed: Object.keys(data).filter((k) => k !== "clientSecretEnc") } },
    });
    return updated;
  });

  return NextResponse.json({ client });
});

export const DELETE = route<Ctx>(async (_req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const existing = await prisma.gDriveOAuthClient.findUnique({
    where: { id },
    include: { _count: { select: { accounts: true } } },
  });
  if (!existing) throw notFound("OAuth client not found");
  if (existing._count.accounts > 0) {
    throw conflict(`Cannot delete this OAuth client while ${existing._count.accounts} Google Drive account(s) still use it.`);
  }
  await prisma.$transaction([
    prisma.gDriveOAuthClient.delete({ where: { id } }),
    prisma.auditLog.create({
      data: { userId: owner.id, action: "GDRIVE_CONFIG_UPDATED", details: { deletedOAuthClient: existing.name } },
    }),
  ]);
  return NextResponse.json({ success: true });
});
