/**
 * GET /api/storage/mount-status — unprivileged mount health, maintenance state,
 * and active writer counts (for Owner UI and external host safe-unmount checks).
 */
import { NextResponse } from "next/server";
import { route, requireOwner } from "@/lib/http";
import { getStorageMountStatus, hasMaintenanceBearer } from "@/lib/storage-health";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  if (!hasMaintenanceBearer(req)) {
    await requireOwner();
  }
  const status = await getStorageMountStatus({ includeWriters: true });
  return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
});
