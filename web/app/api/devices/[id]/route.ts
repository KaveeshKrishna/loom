/**
 * PATCH  /api/devices/:id { name?, blocked?, blockedReason? } — rename, block, or unblock a paired app
 * DELETE /api/devices/:id                                     — remove it; it is signed out at once
 *
 * Your own devices; the Owner can also manage anyone's.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireBrowserUser, readJson, badRequest, notFound } from "@/lib/http";
import { cleanDeviceName, deviceJson, removeDevice, setDeviceBlocked } from "@/lib/devices";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = route<Ctx>(async (req, { params }) => {
  const user = await requireBrowserUser();
  const { id } = await params;
  const body = await readJson<Record<string, unknown>>(req);
  const d = await prisma.device.findUnique({ where: { id } });
  if (!d || (d.userId !== user.id && user.role !== "OWNER")) throw notFound("Device not found");

  let updated = d;
  if (body.name !== undefined) {
    if (d.userId !== user.id && user.role !== "OWNER") throw notFound("Device not found");
    updated = await prisma.device.update({ where: { id }, data: { name: cleanDeviceName(body.name) } });
  }
  if (body.blocked !== undefined) {
    if (typeof body.blocked !== "boolean") throw badRequest("blocked must be a boolean");
    updated = await setDeviceBlocked(
      user,
      id,
      body.blocked,
      typeof body.blockedReason === "string" ? body.blockedReason : null
    );
  }
  return NextResponse.json({ device: deviceJson(updated, user.deviceId) });
});

export const DELETE = route<Ctx>(async (_req, { params }) => {
  const user = await requireBrowserUser();
  await removeDevice(user, (await params).id);
  return NextResponse.json({ success: true });
});
