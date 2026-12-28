/**
 * POST /api/backups/policies/:id/run — trigger immediate manual backup run (Owner only)
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, notFound } from "@/lib/http";
import { notifyScanner } from "@/lib/jobs";

type Ctx = { params: Promise<{ id: string }> };

export const POST = route<Ctx>(async (req, { params }) => {
  const owner = await requireOwner();
  const { id } = await params;
  const policy = await prisma.backupPolicy.findUnique({ where: { id } });
  if (!policy) throw notFound("Backup policy not found");
  const body = await readJson<{ note?: unknown; passphrase?: unknown }>(req).catch(() => ({} as { note?: unknown; passphrase?: unknown }));

  const run = await prisma.backupRun.create({
    data: {
      repositoryId: policy.repositoryId,
      policyId: policy.id,
      kind: "BACKUP",
      status: "PENDING",
      requestedBy: owner.id,
      payload: {
        trigger: "manual",
        note: typeof body.note === "string" ? body.note.slice(0, 200) : undefined,
        ...(typeof body.passphrase === "string" && body.passphrase ? { passphrase: body.passphrase } : {}),
      },
    },
  });
  await notifyScanner();
  return NextResponse.json({ runId: run.id }, { status: 202 });
});
