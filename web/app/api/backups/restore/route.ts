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
import { DRIVE_FOLDER_MIME, isValidDriveId } from "@/lib/gdrive/names";
import { getDriveFile, refreshDriveQuota } from "@/lib/gdrive/client";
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
    if (!isValidDriveId(folderId)) throw badRequest("Invalid destination Google Drive folder ID.");
    const access = await requireDrivePerm(owner, driveAccountId, "upload");
    if (access.account.status !== "CONNECTED") {
      throw conflict(`Destination Google Drive "${access.account.label}" is ${access.account.status}. Reconnect or enable it first.`);
    }
    if (folderId !== "root") {
      await assertInsideDriveRoot(access, folderId);
      const destMeta = await getDriveFile(driveAccountId, folderId).catch(() => null);
      if (!destMeta || destMeta.trashed || destMeta.mimeType !== DRIVE_FOLDER_MIME) {
        throw badRequest("Destination folder does not exist or is trashed on Google Drive.");
      }
    }

    // Block restoring directly into this repository's `.loom-backup/repo-<id>` folder.
    const repoMemberHere = await prisma.backupPoolMember.findUnique({
      where: { repositoryId_driveAccountId: { repositoryId: snap.repositoryId, driveAccountId } },
      select: { driveBackupFolderId: true, keepFreeBytes: true },
    });
    if (repoMemberHere?.driveBackupFolderId && folderId === repoMemberHere.driveBackupFolderId) {
      throw conflict("Cannot restore directly into the Vault's internal backup folder (.loom-backup/repo-*). Pick another folder.");
    }

    // Enforce global keepFreeBytes across ALL Vaults sharing this Drive account + refresh quota.
    const allMembersOnDrive = await prisma.backupPoolMember.findMany({
      where: { driveAccountId },
      select: { keepFreeBytes: true, driveBackupFolderId: true },
    });
    const blockedFolderIds = new Set(allMembersOnDrive.map((m) => m.driveBackupFolderId).filter((x): x is string => Boolean(x)));
    if (blockedFolderIds.has(folderId)) {
      throw conflict("Cannot restore directly into a Vault's internal backup folder (.loom-backup/repo-*). Pick another folder.");
    }
    if (folderId !== "root" && blockedFolderIds.size > 0) {
      let curId: string | undefined = folderId;
      for (let depth = 0; depth < 32 && curId && curId !== "root"; depth++) {
        if (blockedFolderIds.has(curId)) {
          throw conflict("Cannot restore inside a Vault's internal backup folder (.loom-backup/repo-*). Pick another folder.");
        }
        const meta: { id?: string; parents?: string[] } | null = await getDriveFile(driveAccountId, curId, "id,parents").catch(() => null);
        curId = meta?.parents?.[0];
      }
    }
    const maxKeepFree = allMembersOnDrive.reduce((mx, m) => (m.keepFreeBytes > mx ? m.keepFreeBytes : mx), BigInt(0));

    const liveQuota = await refreshDriveQuota(driveAccountId).catch(() => null);
    const quotaLimit = liveQuota ? liveQuota.limit : access.account.quotaLimitBytes;
    const quotaUsed = liveQuota ? liveQuota.usage : (access.account.quotaUsedBytes ?? BigInt(0));

    const entryAgg = await prisma.backupSnapshotEntry.aggregate({
      where: {
        snapshotId: snap.id,
        type: "FILE",
        ...(relativePath ? { OR: [{ relativePath }, { relativePath: { startsWith: relativePath + "/" } }] } : {}),
      },
      _sum: { size: true },
      _count: { _all: true },
    });
    const encrypt = body.encrypt === true;
    const lmencOverhead = encrypt ? BigInt(entryAgg._count._all) * BigInt(256 * 1024 + 4096) : BigInt(0);
    const SAFETY_MARGIN = BigInt(128) * BigInt(1024) ** BigInt(2);
    const DAILY_LIMIT = BigInt(750) * BigInt(1000) ** BigInt(3);
    const estimatedBytes = (entryAgg._sum.size ?? BigInt(0)) + lmencOverhead;
    const windowActive =
      access.account.uploadedWindowResetAt && access.account.uploadedWindowResetAt.getTime() > Date.now();
    const dailyUsed = windowActive ? access.account.uploadedBytes24h : BigInt(0);
    if (dailyUsed + estimatedBytes > DAILY_LIMIT) {
      throw conflict("This restore exceeds Google Drive's rolling 750 GB / 24h upload limit for the destination account.");
    }
    if (quotaLimit && quotaLimit > BigInt(0)) {
      const free = quotaLimit - quotaUsed - SAFETY_MARGIN;
      if (free < estimatedBytes) {
        throw conflict(`Destination Google Drive does not have enough free space above the 128 MiB safety margin (needs ~${Math.ceil(Number(estimatedBytes) / 1024 / 1024)} MiB, available ~${Math.max(0, Math.floor(Number(free) / 1024 / 1024))} MiB).`);
      }
      if (allMembersOnDrive.length > 0 && free - estimatedBytes < maxKeepFree) {
        throw conflict(`Restoring here would dip into this Drive's reserved Gmail free space (${Math.round((Number(maxKeepFree) / 1024 ** 3) * 10) / 10} GB). Pick another Drive or folder.`);
      }
    }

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
        warning: repoMemberHere ? "Note: destination Drive also stores Vault backups for this repository." : null,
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
