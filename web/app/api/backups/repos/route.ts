/**
 * GET  /api/backups/repos — list LoomVault backup repositories (Owner only)
 * POST /api/backups/repos — create a repository with pool members & Recovery Kit (Owner only)
 */
import crypto from "crypto";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { route, requireOwner, readJson, badRequest, toJson } from "@/lib/http";
import {
  deriveKeyFromPassphrase,
  generateDek,
  generateRecoveryKey,
  hashRecoveryKey,
  normalizeRecoveryKey,
  serverBackupKek,
  wrapDek,
} from "@/lib/backup/crypto";

export const dynamic = "force-dynamic";

export const GET = route(async () => {
  await requireOwner();
  const repos = await prisma.backupRepository.findMany({
    include: {
      poolMembers: {
        include: {
          driveAccount: {
            select: {
              id: true,
              label: true,
              email: true,
              color: true,
              status: true,
              quotaLimitBytes: true,
              quotaUsedBytes: true,
              uploadedBytes24h: true,
              uploadedWindowResetAt: true,
              lastSuccessAt: true,
            },
          },
        },
        orderBy: { createdAt: "asc" },
      },
      _count: { select: { snapshots: true, policies: true, packs: true, stripes: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  const [healthyCounts] = await Promise.all([
    prisma.backupSnapshot.groupBy({
      by: ["repositoryId"],
      where: { status: { in: ["COMPLETE", "DEGRADED"] } },
      _count: { _all: true },
    }),
  ]);
  const healthyMap = new Map(healthyCounts.map((r) => [r.repositoryId, r._count._all]));

  const safe = repos.map(({ wrappedDekPassphraseEnc, wrappedDekServerEnc, salt, recoveryKeyHash, ...rest }) => {
    void wrappedDekPassphraseEnc;
    void wrappedDekServerEnc;
    void salt;
    void recoveryKeyHash;
    return {
      ...rest,
      healthySnapshotCount: healthyMap.get(rest.id) ?? 0,
    };
  });
  return NextResponse.json(toJson({ repos: safe }));
});

export const POST = route(async (req) => {
  const owner = await requireOwner();
  const body = await readJson<Record<string, unknown>>(req);
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
  if (!name) throw badRequest("Repository name is required");

  const redundancyMode =
    body.redundancyMode === "NONE" || body.redundancyMode === "MIRROR_2X" || body.redundancyMode === "REED_SOLOMON" || body.redundancyMode === "XOR_PARITY"
      ? body.redundancyMode
      : "XOR_PARITY";
  const rawData = body.dataShards !== undefined ? Number(body.dataShards) : redundancyMode === "REED_SOLOMON" ? 4 : redundancyMode === "XOR_PARITY" ? 4 : 1;
  const rawParity = body.parityShards !== undefined ? Number(body.parityShards) : redundancyMode === "REED_SOLOMON" ? 2 : 1;
  if (!Number.isFinite(rawData) || !Number.isFinite(rawParity)) {
    throw badRequest("dataShards and parityShards must be valid numbers");
  }
  const dataShards = Math.max(1, Math.min(16, Math.round(rawData)));
  const parityShards = redundancyMode === "NONE" ? 0 : redundancyMode === "MIRROR_2X" || redundancyMode === "XOR_PARITY" ? 1 : Math.max(1, Math.min(6, Math.round(rawParity)));
  const minAccounts = redundancyMode === "NONE" ? 1 : redundancyMode === "MIRROR_2X" ? 2 : redundancyMode === "XOR_PARITY" ? 2 : 1 + parityShards;
  const recommendedAccounts = redundancyMode === "NONE" ? 1 : redundancyMode === "MIRROR_2X" ? 2 : dataShards + parityShards;

  const placementStrategy =
    body.placementStrategy === "BALANCED" || body.placementStrategy === "SEQUENTIAL" ? body.placementStrategy : "WEIGHTED_HEADROOM";
  const encryptionEnabled = body.encryptionEnabled !== false;
  const encryptionKeyMode = body.encryptionKeyMode === "PASSPHRASE_ONLY" ? "PASSPHRASE_ONLY" : "SERVER_MANAGED_WRAPPED";
  const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";

  if (encryptionEnabled && encryptionKeyMode === "PASSPHRASE_ONLY" && passphrase.length < 10) {
    throw badRequest("Passphrase-only backups require a passphrase of at least 10 characters.");
  }

  let salt: string | null = null;
  let wrappedDekPassphraseEnc: string | null = null;
  let wrappedDekServerEnc: string | null = null;
  let recoveryKey: string | null = null;
  let recoveryKeyHash: string | null = null;

  if (encryptionEnabled) {
    const dek = generateDek();
    salt = crypto.randomBytes(16).toString("hex");
    if (encryptionKeyMode === "PASSPHRASE_ONLY") {
      // In PASSPHRASE_ONLY mode the passphrase itself is the sole recovery secret (no decoy recovery key returned).
      wrappedDekPassphraseEnc = wrapDek(dek, deriveKeyFromPassphrase(passphrase, salt));
    } else {
      recoveryKey = generateRecoveryKey();
      const normalizedRecovery = normalizeRecoveryKey(recoveryKey);
      recoveryKeyHash = hashRecoveryKey(normalizedRecovery);
      wrappedDekPassphraseEnc = wrapDek(dek, deriveKeyFromPassphrase(normalizedRecovery, salt));
      wrappedDekServerEnc = wrapDek(dek, serverBackupKek());
    }
  }

  const compressionCodec = body.compressionCodec === "none" ? "none" : "zstd";
  const rawPackMb = Number(body.packTargetMb ?? 64);
  const packTargetMb = Number.isFinite(rawPackMb) ? Math.max(8, Math.min(256, Math.round(rawPackMb))) : 64;
  const memberIds = [...new Set(Array.isArray(body.driveAccountIds) ? body.driveAccountIds.filter((x): x is string => typeof x === "string") : [])];
  if (memberIds.length === 0) {
    throw badRequest("Select at least one Google Drive account for this vault's pool.");
  }
  if (memberIds.length < minAccounts) {
    throw badRequest(
      `${redundancyMode} (${dataShards}+${parityShards}) requires at least ${minAccounts} distinct Google Drive account(s) in the pool (recommended: ${recommendedAccounts} for full stripes). You selected ${memberIds.length}.`
    );
  }
  if (body.strictPoolCheck !== false && memberIds.length < recommendedAccounts) {
    throw badRequest(
      `${redundancyMode} ${dataShards}+${parityShards} needs ${recommendedAccounts} distinct Google Drive accounts for full stripes (you selected ${memberIds.length}). Choose fewer data shards, select Mirror 2× (for 2 drives) or None (for 1 drive), or add more Drive accounts.`
    );
  }
  const existingAccounts = await prisma.googleDriveAccount.findMany({
    where: { id: { in: memberIds } },
    select: { id: true, status: true },
  });
  if (existingAccounts.length !== memberIds.length) {
    throw badRequest("One or more selected Google Drive accounts do not exist.");
  }
  const unavailable = existingAccounts.filter((a) => a.status !== "CONNECTED");
  if (unavailable.length > 0) {
    throw badRequest(`${unavailable.length} selected Google Drive account(s) are not CONNECTED. Reconnect or enable them first.`);
  }
  const keepFreeNum = Number(body.keepFreeGb ?? 3);
  if (!Number.isFinite(keepFreeNum) || keepFreeNum < 0) throw badRequest("keepFreeGb must be a non-negative number");
  const keepFreeBytes = BigInt(Math.round(keepFreeNum * 1024 ** 3));
  const maxBackupNum = body.maxBackupGb !== undefined && body.maxBackupGb !== null && body.maxBackupGb !== "" ? Number(body.maxBackupGb) : null;
  if (maxBackupNum !== null && (!Number.isFinite(maxBackupNum) || maxBackupNum < 0)) throw badRequest("maxBackupGb must be a non-negative number");
  const maxBackupBytes = maxBackupNum !== null ? BigInt(Math.round(maxBackupNum * 1024 ** 3)) : null;
  const maxBackupPercent =
    typeof body.maxBackupPercent === "number" && Number.isFinite(body.maxBackupPercent) && body.maxBackupPercent >= 1 && body.maxBackupPercent <= 100
      ? Math.round(body.maxBackupPercent)
      : null;

  const repo = await prisma.$transaction(async (tx) => {
    const created = await tx.backupRepository.create({
      data: {
        name,
        description: typeof body.description === "string" ? body.description.trim().slice(0, 240) : null,
        encryptionEnabled,
        encryptionKeyMode,
        salt,
        wrappedDekPassphraseEnc,
        wrappedDekServerEnc,
        recoveryKeyHash,
        compressionCodec,
        packTargetBytes: packTargetMb * 1024 * 1024,
        redundancyMode,
        dataShards,
        parityShards,
        placementStrategy,
        manifestQuorum: Math.max(1, Math.min(5, Number(body.manifestQuorum ?? 3))),
      },
    });
    for (const driveAccountId of [...new Set(memberIds)]) {
      await tx.backupPoolMember.create({
        data: {
          repositoryId: created.id,
          driveAccountId,
          state: "ACTIVE",
          keepFreeBytes,
          maxBackupBytes,
          maxBackupPercent,
        },
      });
    }
    await tx.auditLog.create({
      data: {
        userId: owner.id,
        action: "BACKUP_REPO_CREATED",
        details: { repoId: created.id, name, redundancyMode, dataShards, parityShards, poolSize: memberIds.length },
      },
    });
    return created;
  });

  const { wrappedDekPassphraseEnc: _a, wrappedDekServerEnc: _b, salt: _c, recoveryKeyHash: _d, ...safeRepo } = repo;
  void _a;
  void _b;
  void _c;
  void _d;
  return NextResponse.json(
    toJson({ repo: safeRepo, recoveryKey }),
    { status: 201 }
  );
});
