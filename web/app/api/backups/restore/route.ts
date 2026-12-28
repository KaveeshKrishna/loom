/**
 * POST /api/backups/restore — queue a SHA-256-verified restore of a file, folder, or full snapshot.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict, notFound } from "@/lib/http";
import { encryptSecret } from "@/lib/gdrive/crypto";
import { assertMediaWriteAllowed } from "@/lib/storage-health";
import { notifyScanner } from "@/lib/jobs";

function hasDotDot(p: string): boolean {
  return p.replace(/\\/g, "/").split("/").some((seg) => seg === "..");
}

export const POST = route(async (req) => {
  await assertMediaWriteAllowed();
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
  if (snap.status !== "COMPLETE" && snap.status !== "DEGRADED") {
    throw conflict(`Cannot restore from a snapshot in status ${snap.status}.`);
  }

  const relativePath = typeof body.relativePath === "string" ? body.relativePath.replace(/^\/+|\/+$/g, "") : "";
  const destDir = typeof body.destDir === "string" ? body.destDir.replace(/^\/+|\/+$/g, "") : "";
  if (hasDotDot(relativePath) || hasDotDot(destDir)) {
    throw badRequest("Invalid path: '..' segments are not allowed.");
  }

  const run = await prisma.backupRun.create({
    data: {
      repositoryId: snap.repositoryId,
      policyId: snap.policyId,
      snapshotId: snap.id,
      kind: "RESTORE",
      status: "PENDING",
      requestedBy: owner.id,
      payload: {
        snapshotId: snap.id,
        relativePath,
        destDir,
        replaceExisting: Boolean(body.replaceExisting),
        ...(typeof body.passphrase === "string" && body.passphrase
          ? { passphraseEnc: encryptSecret(body.passphrase, "backup-run-passphrase") }
          : {}),
      },
    },
  });
  await prisma.auditLog.create({
    data: { userId: owner.id, action: "BACKUP_RESTORE_QUEUED", details: { snapshotId: snap.id, relativePath, destDir } },
  });
  await notifyScanner();
  return NextResponse.json({ runId: run.id }, { status: 202 });
});
