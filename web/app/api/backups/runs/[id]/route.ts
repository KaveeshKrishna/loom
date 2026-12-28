/**
 * GET   /api/backups/runs/:id — run details/progress (Owner only)
 * PATCH /api/backups/runs/:id { action: "pause"|"resume"|"cancel" }
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, notFound, toJson } from "@/lib/http";
import { notifyScanner } from "@/lib/jobs";

type Ctx = { params: Promise<{ id: string }> };

export const GET = route<Ctx>(async (_req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const run = await prisma.backupRun.findUnique({ where: { id } });
  if (!run) throw notFound("Backup run not found");
  return NextResponse.json(toJson({ run }));
});

export const PATCH = route<Ctx>(async (req, { params }) => {
  await requireOwner();
  const { id } = await params;
  const { action } = await readJson<{ action?: unknown }>(req);
  const nextStatus =
    action === "pause" ? "PAUSED" : action === "resume" ? "PENDING" : action === "cancel" ? "CANCELLED" : null;
  if (!nextStatus) throw badRequest("action must be pause, resume, or cancel");
  const updated = await prisma.backupRun.update({ where: { id }, data: { status: nextStatus } });
  if (nextStatus === "PENDING") await notifyScanner();
  return NextResponse.json(toJson({ run: updated }));
});
