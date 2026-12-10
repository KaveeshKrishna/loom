/**
 * DELETE /api/devices/sessions/:id — sign out / revoke a web browser session.
 * Every user can remove their own sessions; the Owner can remove anyone's.
 */
import { NextResponse } from "next/server";
import { route, requireBrowserUser } from "@/lib/http";
import { removeSession } from "@/lib/devices";

type Ctx = { params: Promise<{ id: string }> };

export const DELETE = route<Ctx>(async (_req, { params }) => {
  const user = await requireBrowserUser();
  await removeSession(user, (await params).id);
  return NextResponse.json({ success: true });
});
