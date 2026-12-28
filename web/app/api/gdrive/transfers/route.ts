/**
 * POST /api/gdrive/transfers — start background SSD <-> Drive or Drive <-> Drive copy/move job.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireUser, readJson } from "@/lib/http";
import { getUserScope } from "@/lib/scope";
import { startDriveTransferJob, type DriveTransferRequest } from "@/lib/gdrive/transfers";

export const POST = route(async (req) => {
  const user = await requireUser();
  const scope = await getUserScope(user);
  const body = await readJson<DriveTransferRequest>(req);
  const result = await startDriveTransferJob(user, scope, body);
  await prisma.auditLog.create({
    data: {
      userId: user.id,
      action: `GDRIVE_TRANSFER_${String(body.direction ?? "").toUpperCase()}`,
      details: { mode: body.mode, jobId: result.jobId, bytesTotal: result.bytesTotal },
    },
  });
  return NextResponse.json(result, { status: 202 });
});
