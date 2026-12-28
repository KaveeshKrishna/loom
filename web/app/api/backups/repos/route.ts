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

  const safe = repos.map(({ wrappedDekPassphraseEnc, wrappedDekServerEnc, salt, recoveryKeyHash, ...rest }) => {
    void wrappedDekPassphraseEnc;
    void wrappedDekServerEnc;
    void salt;
    void recoveryKeyHash;
    return rest;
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
  const dataShards = Math.max(1, Math.min(16, Number(body.dataShards ?? (redundancyMode === "REED_SOLOMON" ? 4 : redundancyMode === "XOR_PARITY" ? 4 : 1))));
  const parityShards = redundancyMode === "NONE" ? 0 : redundancyMode === "MIRROR_2X" || redundancyMode === "XOR_PARITY" ? 1 : Math.max(1, Math.min(6, Number(body.parityShards ?? 2)));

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
    recoveryKey = generateRecoveryKey();
    const normalizedRecovery = normalizeRecoveryKey(recoveryKey);
    recoveryKeyHash = hashRecoveryKey(normalizedRecovery);

    const wrapSecret = encryptionKeyMode === "PASSPHRASE_ONLY" ? passphrase : normalizedRecovery;
    wrappedDekPassphraseEnc = wrapDek(dek, deriveKeyFromPassphrase(wrapSecret, salt));
    if (encryptionKeyMode === "SERVER_MANAGED_WRAPPED") {
      wrappedDekServerEnc = wrapDek(dek, serverBackupKek());
    }
  }

  const compressionCodec = body.compressionCodec === "none" ? "none" : "zstd";
  const packTargetMb = Math.max(8, Math.min(256, Number(body.packTargetMb ?? 64)));
  const memberIds = Array.isArray(body.driveAccountIds) ? body.driveAccountIds.filter((x): x is string => typeof x === "string") : [];
  const keepFreeBytes = BigInt(Math.max(0, Math.round(Number(body.keepFreeGb ?? 3) * 1024 ** 3)));
  const maxBackupBytes = body.maxBackupGb ? BigInt(Math.max(0, Math.round(Number(body.maxBackupGb) * 1024 ** 3))) : null;
  const maxBackupPercent =
    typeof body.maxBackupPercent === "number" && body.maxBackupPercent >= 1 && body.maxBackupPercent <= 100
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
