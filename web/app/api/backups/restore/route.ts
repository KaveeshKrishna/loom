/**
 * POST /api/backups/restore — queue a SHA-256-verified restore of a file, folder, or full snapshot.
 * Supports target `"SSD"` (default, original or chosen path on local SSD) or `"GDRIVE"`
 * (streams decrypted files directly to a chosen Google Drive account & folder, optionally re-encrypted as `.lmenc`).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, conflict, notFound } from "@/lib/http";
import { encryptSecret } from "@/lib/gdrive/crypto";
import { assertInsideDriveRoot, requireDrivePerm } from "@/lib/gdrive/permissions";
import { assertMediaWriteAllowed } from "@/lib/storage-health";
import { notifyScanner } from "@/lib/jobs";

function hasDotDot(p: string): boolean {
  return p.replace(/\\/g, "/").split("/").some((seg) => seg === "..");
}

export const POST = route(async (req) => {
  const owner = await requireOwner();
  const body = await readJson<{
    snapshotId?: unknown;
    relativePath?: unknown;
    target?: unknown;
    destDir?: unknown;
    replaceExisting?: unknown;
    passphrase?: unknown;
    driveAccountId?: unknown;
    folderId?: unknown;
    encrypt?: unknown;
  }>(req);

  const snapshotId = typeof body.snapshotId === "string" ? body.snapshotId : "";
  if (!snapshotId) throw badRequest("snapshotId is required");
  const snap = await prisma.backupSnapshot.findUnique({ where: { id: snapshotId } });
  if (!snap) throw notFound("Snapshot not found");
  if (snap.status !== "COMPLETE" && snap.status !== "DEGRADED") {
    throw conflict(`Cannot restore from a snapshot in status ${snap.status}.`);
  }

  const target = body.target === "GDRIVE" ? "GDRIVE" : "SSD";
  const relativePath = typeof body.relativePath === "string" ? body.relativePath.replace(/^\/+|\/+$/g, "") : "";
  if (hasDotDot(relativePath)) {
    throw badRequest("Invalid path: '..' segments are not allowed.");
  }

  if (target === "GDRIVE") {
    const driveAccountId = typeof body.driveAccountId === "string" ? body.driveAccountId : "";
    const folderId = typeof body.folderId === "string" && body.folderId.trim() ? body.folderId.trim() : "root";
    if (!driveAccountId) throw badRequest("Select a destination Google Drive account.");
    const access = await requireDrivePerm(owner, driveAccountId, "upload");
    if (access.account.status !== "CONNECTED") {
      throw conflict(`Destination Google Drive "${access.account.label}" is ${access.account.status}. Reconnect or enable it first.`);
    }
    if (folderId !== "root") await assertInsideDriveRoot(access, folderId);

    // Check whether destination Drive also belongs to this Vault (warn user via response metadata).
    const sameVaultMember = await prisma.backupPoolMember.findUnique({
      where: { repositoryId_driveAccountId: { repositoryId: snap.repositoryId, driveAccountId } },
      select: { keepFreeBytes: true },
    });

    const entryAgg = await prisma.backupSnapshotEntry.aggregate({
      where: {
        snapshotId: snap.id,
        type: "FILE",
        ...(relativePath ? { OR: [{ relativePath }, { relativePath: { startsWith: relativePath + "/" } }] } : {}),
      },
      _sum: { size: true },
      _count: { _all: true },
    });
    const estimatedBytes = entryAgg._sum.size ?? BigInt(0);
    const keepFree = sameVaultMember?.keepFreeBytes ?? BigInt(0);
    if (access.account.quotaLimitBytes && access.account.quotaLimitBytes > BigInt(0)) {
      const free = access.account.quotaLimitBytes - (access.account.quotaUsedBytes ?? BigInt(0));
      if (free < estimatedBytes) {
        throw conflict(`Destination Google Drive does not have enough free space (needs ~${Math.ceil(Number(estimatedBytes) / 1024 / 1024)} MiB, free ~${Math.max(0, Math.floor(Number(free) / 1024 / 1024))} MiB).`);
      }
      if (sameVaultMember && free - estimatedBytes < keepFree) {
        throw conflict(`Restoring here would dip into this Drive's reserved Gmail free space (${Math.round(Number(keepFree) / 1024 ** 3 * 10) / 10} GB). Pick another Drive or folder.`);
      }
    }

    const encrypt = body.encrypt === true;
    const run = await prisma.backupRun.create({
      data: {
        repositoryId: snap.repositoryId,
        policyId: snap.policyId,
        snapshotId: snap.id,
        kind: "RESTORE_TO_DRIVE",
        status: "PENDING",
        requestedBy: owner.id,
        payload: {
          snapshotId: snap.id,
          relativePath,
          targetDriveAccountId: driveAccountId,
          targetFolderId: folderId,
          encrypt,
          ...(typeof body.passphrase === "string" && body.passphrase
            ? { passphraseEnc: encryptSecret(body.passphrase, "backup-run-passphrase") }
            : {}),
        },
      },
    });
    await prisma.auditLog.create({
      data: {
        userId: owner.id,
        action: "BACKUP_RESTORE_TO_DRIVE_QUEUED",
        details: { snapshotId: snap.id, relativePath, driveAccountId, folderId, encrypt },
      },
    });
    await notifyScanner();
    return NextResponse.json(
      {
        runId: run.id,
        target: "GDRIVE",
        warning: sameVaultMember ? "Note: destination Drive also stores Vault backups for this repository." : null,
      },
      { status: 202 }
    );
  }

  // Default: restore to Local SSD.
  await assertMediaWriteAllowed();
  const destDir = typeof body.destDir === "string" ? body.destDir.replace(/^\/+|\/+$/g, "") : "";
  if (hasDotDot(destDir)) {
    throw badRequest("Invalid destination path: '..' segments are not allowed.");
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
  return NextResponse.json({ runId: run.id, target: "SSD" }, { status: 202 });
});
