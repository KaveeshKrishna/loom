/**
 * GET  /api/gdrive/oauth-clients — list configured Google OAuth Client profiles (Owner only)
 * POST /api/gdrive/oauth-clients — add an OAuth Client profile (secret encrypted at rest)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict } from "@/lib/http";
import { createOAuthClient, listOAuthClientsPublic } from "@/lib/gdrive/config";

export const GET = route(async () => {
  await requireOwner();
  return NextResponse.json({ clients: await listOAuthClientsPublic() });
});

export const POST = route(async (req) => {
  const owner = await requireOwner();
  const body = await readJson<{ name?: unknown; clientId?: unknown; clientSecret?: unknown; isDefault?: unknown }>(req);
  if (typeof body.name !== "string" || typeof body.clientId !== "string" || typeof body.clientSecret !== "string") {
    throw badRequest("name, clientId, and clientSecret are required");
  }
  const existing = await prisma.gDriveOAuthClient.findUnique({ where: { clientId: body.clientId.trim() } });
  if (existing) throw conflict("An OAuth profile with this Client ID already exists");

  const client = await createOAuthClient({
    name: body.name,
    clientId: body.clientId,
    clientSecret: body.clientSecret,
    isDefault: Boolean(body.isDefault),
  });
  await prisma.auditLog.create({
    data: { userId: owner.id, action: "GDRIVE_CONFIG_UPDATED", details: { addedOAuthClient: client.name, clientId: client.clientId } },
  });
  return NextResponse.json({ client: { ...client, source: "db", accountCount: 0 } }, { status: 201 });
});
