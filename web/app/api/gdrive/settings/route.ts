/**
 * GET /api/gdrive/settings — Owner-only global Google Drive config status
 * PUT /api/gdrive/settings { enabled } — pause/enable Google Drive globally
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest } from "@/lib/http";
import { getRedirectUri, isGDriveEnabled, listOAuthClientsPublic, setGDriveEnabled } from "@/lib/gdrive/config";

export const GET = route(async () => {
  await requireOwner();
  const [enabled, oauthClients] = await Promise.all([isGDriveEnabled(), listOAuthClientsPublic()]);
  return NextResponse.json({
    enabled,
    redirectUri: getRedirectUri(),
    oauthClients,
    hasDedicatedEncryptionKey: Boolean(process.env.LOOM_GDRIVE_ENCRYPTION_KEY?.trim()),
  });
});

export const PUT = route(async (req) => {
  const owner = await requireOwner();
  const body = await readJson<{ enabled?: unknown }>(req);
  if (typeof body.enabled !== "boolean") throw badRequest("enabled must be a boolean");
  await setGDriveEnabled(body.enabled);
  await prisma.auditLog.create({
    data: { userId: owner.id, action: "GDRIVE_CONFIG_UPDATED", details: { enabled: body.enabled } },
  });
  return NextResponse.json({ enabled: body.enabled });
});
