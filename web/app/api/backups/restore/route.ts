/**
 * POST /api/backups/restore — queue a SHA-256-verified restore of a file, folder, or full snapshot.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, notFound } from "@/lib/http";
import { notifyScanner } from "@/lib/jobs";

export const POST = route(async (req) => {
  const owner = await requireOwner();
  const body = await readJson<{
    snapshotId?: unknown;
    relativePath?: unknown;
    destDir?: unknown;
    replaceExisting?: unknown;
    passphrase?: unknown;
  }>(req);

  const snapshotId = typeof body.snapshotId === "string" ? body.snapshotId : "";
  if (!snapshotId) throw badRequest("snapshotId is required");
  const snap = await prisma.backupSnapshot.findUnique({ where: { id: snapshotId } });
  if (!snap) throw notFound("Snapshot not found");

  const run = await prisma.backupRun.create({
    data: {
      repositoryId: snap.repositoryId,
      snapshotId: snap.id,
      kind: "RESTORE",
      status: "PENDING",
      requestedBy: owner.id,
      payload: {
        snapshotId: snap.id,
        relativePath: typeof body.relativePath === "string" ? body.relativePath : "",
        destDir: typeof body.destDir === "string" ? body.destDir : "",
        replaceExisting: Boolean(body.replaceExisting),
        ...(typeof body.passphrase === "string" && body.passphrase ? { passphrase: body.passphrase } : {}),
      },
    },
  });
  await prisma.auditLog.create({
    data: { userId: owner.id, action: "BACKUP_RESTORE_QUEUED", details: { snapshotId: snap.id, relativePath: body.relativePath ?? "", destDir: body.destDir ?? "" } },
  });
  await notifyScanner();
  return NextResponse.json({ runId: run.id }, { status: 202 });
});
