/**
 * scanner/src/backup/engine.ts — LoomVault Multi-Account Backup Engine.
 *
 * Claimed from `backup_runs` via `SELECT … FOR UPDATE SKIP LOCKED` inside
 * `loom-scanner` so multi-hour backups survive web restarts and defer cleanly
 * during user uploads. Handles:
 *   - BACKUP  (incremental size+mtime walk -> FastCDC -> smart zstd -> AES-256-GCM
 *              -> 64 MiB packs -> NONE / XOR k+1 / RS k+m / MIRROR_2X -> quorum manifest!)
 *   - RESTORE (single file, folder, or full snapshot -> bit-for-bit SHA-256 verified!)
 *   - VERIFY  (fast check: Drive pack exists, size + MD5 match)
 *   - SCRUB   (deep check: downloads packs, decrypts & verifies chunk integrity)
 *   - REPAIR  (reconstructs missing/corrupt packs via XOR / RS / Mirror to healthy drives)
 *   - GC      (GFS retention + safe mark-and-sweep deleting only unreferenced packs)
 *   - DRAIN   (migrates all packs off DRAINING pool member(s) before removal)
 */

import fs from "fs/promises";
import { createReadStream, createWriteStream } from "fs";
import path from "path";
import crypto from "crypto";
import type { BackupPack, BackupRepository, BackupRun } from "@prisma/client";
import { prisma, log, MEDIA_ROOT, TRASH_DIR, isIgnoredName, sourceVersionOf } from "../common.js";
import { streamFastCdcChunks, sha256Buf } from "./chunker.js";
import { compressChunk, decompressChunk, decryptChunk, deriveKeyFromPassphrase, encryptChunk, serverBackupKek, unwrapDek } from "./codec.js";
import { encodeReedSolomon, encodeXorParity, reconstructReedSolomon, reconstructXorStripe } from "./erasure.js";
import { computeAccountHeadroom, selectDistinctAccounts, type PoolAccountCandidate } from "./placer.js";
import { deleteDrivePack, downloadPackBuffer, ensureDriveFolder, refreshQuota, statDrivePack, uploadPackBuffer } from "./gdrive.js";

const PACK_MAGIC = Buffer.from("LMVP01");

function matchesExclude(relPath: string, patterns: string[]): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  for (const raw of patterns) {
    const pat = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!pat) continue;
    let re = "^";
    for (let i = 0; i < pat.length; i++) {
      const c = pat[i];
      if (c === "*" && pat[i + 1] === "*") {
        if (pat[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else if (c === "*") re += "[^/]*";
      else if (c === "?") re += "[^/]";
      else if (".+^${}()|[]\\".includes(c)) re += "\\" + c;
      else re += c;
    }
    re += "$";
    if (new RegExp(re, "i").test(norm)) return true;
  }
  return false;
}

async function resolveRepoDek(repo: BackupRepository, payload: Record<string, unknown>): Promise<Buffer | null> {
  if (!repo.encryptionEnabled) return null;
  if (repo.encryptionKeyMode === "SERVER_MANAGED_WRAPPED" && repo.wrappedDekServerEnc) {
    return unwrapDek(repo.wrappedDekServerEnc, serverBackupKek());
  }
  const passphrase = typeof payload.passphrase === "string" ? payload.passphrase : "";
  if (passphrase && repo.salt && repo.wrappedDekPassphraseEnc) {
    return unwrapDek(repo.wrappedDekPassphraseEnc, deriveKeyFromPassphrase(passphrase, repo.salt));
  }
  throw new Error("Backup repository is passphrase-locked. Provide the passphrase to run this operation.");
}

async function loadPoolCandidates(repositoryId: string, refreshLive = true): Promise<(PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null })[]> {
  const members = await prisma.backupPoolMember.findMany({
    where: { repositoryId },
    include: { driveAccount: true },
  });
  const out: (PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null })[] = [];
  for (const m of members) {
    let limit = m.driveAccount.quotaLimitBytes;
    let usage = m.driveAccount.quotaUsedBytes ?? BigInt(0);
    if (refreshLive && m.state === "ACTIVE" && m.driveAccount.status === "CONNECTED") {
      try {
        const q = await refreshQuota(m.driveAccountId);
        limit = q.limit;
        usage = q.usage;
      } catch (err) {
        log("WARN", `Backup quota refresh failed for ${m.driveAccount.label}`, { error: String(err) });
      }
    }
    out.push({
      memberId: m.id,
      driveAccountId: m.driveAccountId,
      label: m.driveAccount.label,
      state: m.state,
      status: m.driveAccount.status,
      quotaLimitBytes: limit,
      quotaUsedBytes: usage,
      usedByBackupBytes: m.usedByBackupBytes,
      keepFreeBytes: m.keepFreeBytes,
      maxBackupBytes: m.maxBackupBytes,
      maxBackupPercent: m.maxBackupPercent,
      uploadedBytes24h: m.driveAccount.uploadedBytes24h,
      uploadedWindowResetAt: m.driveAccount.uploadedWindowResetAt,
      priority: m.priority,
      driveBackupFolderId: m.driveBackupFolderId,
    });
  }
  return out;
}

async function ensureBackupFolderForMember(
  repo: BackupRepository,
  member: { memberId: string; driveAccountId: string; driveBackupFolderId: string | null }
): Promise<string> {
  if (member.driveBackupFolderId) return member.driveBackupFolderId;
  const rootId = await ensureDriveFolder(member.driveAccountId, "root", repo.manifestFolderName);
  const repoFolderId = await ensureDriveFolder(member.driveAccountId, rootId, `repo-${repo.id}`);
  await prisma.backupPoolMember.update({ where: { id: member.memberId }, data: { driveBackupFolderId: repoFolderId } });
  member.driveBackupFolderId = repoFolderId;
  return repoFolderId;
}

async function walkMedia(
  rootRel: string,
  excludePatterns: string[],
  out: { rel: string; parent: string; name: string; isDir: boolean; size: number; mtimeMs: number }[]
) {
  const abs = rootRel ? path.join(MEDIA_ROOT, rootRel) : MEDIA_ROOT;
  const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (isIgnoredName(e.name) || e.isSymbolicLink()) continue;
    const rel = rootRel ? `${rootRel}/${e.name}` : e.name;
    if (matchesExclude(rel, excludePatterns)) continue;
    const full = path.join(abs, e.name);
    const st = await fs.lstat(full).catch(() => null);
    if (!st || st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      out.push({ rel, parent: rootRel, name: e.name, isDir: true, size: 0, mtimeMs: st.mtimeMs });
      await walkMedia(rel, excludePatterns, out);
    } else if (st.isFile()) {
      out.push({ rel, parent: rootRel, name: e.name, isDir: false, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
}

interface PendingChunk {
  sha256: string;
  rawSize: number;
  storedSize: number;
  compression: "zstd" | "none";
  nonceHex: string | null;
  payload: Buffer;
}

interface PendingPack {
  buffer: Buffer;
  rawSize: number;
  chunks: { sha256: string; rawSize: number; storedSize: number; compression: "zstd" | "none"; nonceHex: string | null; offset: number; length: number }[];
}

function buildPack(chunks: PendingChunk[]): PendingPack {
  const parts: Buffer[] = [PACK_MAGIC];
  let offset = PACK_MAGIC.length;
  let rawSize = 0;
  const meta: PendingPack["chunks"] = [];
  for (const c of chunks) {
    parts.push(c.payload);
    meta.push({
      sha256: c.sha256,
      rawSize: c.rawSize,
      storedSize: c.storedSize,
      compression: c.compression,
      nonceHex: c.nonceHex,
      offset,
      length: c.payload.length,
    });
    offset += c.payload.length;
    rawSize += c.rawSize;
  }
  return { buffer: Buffer.concat(parts), rawSize, chunks: meta };
}

async function flushStripe(
  repo: BackupRepository,
  packs: PendingPack[],
  candidates: (PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null })[],
  bandwidthBps: number
): Promise<{ uploadedBytes: number }> {
  if (packs.length === 0) return { uploadedBytes: 0 };
  let uploadedBytes = 0;

  if (repo.redundancyMode === "NONE") {
    for (const pack of packs) {
      const [dest] = selectDistinctAccounts(candidates, 1, BigInt(pack.buffer.length), repo.placementStrategy);
      const folderId = await ensureBackupFolderForMember(repo, dest as PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null });
      const packName = `pack_${Date.now()}_${crypto.randomBytes(6).toString("hex")}.lmvp`;
      const up = await uploadPackBuffer(dest.driveAccountId, folderId, packName, pack.buffer, bandwidthBps);
      uploadedBytes += up.size;
      dest.usedByBackupBytes += BigInt(up.size);
      dest.quotaUsedBytes += BigInt(up.size);

      await prisma.$transaction(async (tx) => {
        const createdPack = await tx.backupPack.create({
          data: {
            repositoryId: repo.id,
            role: "DATA",
            shardIndex: 0,
            driveAccountId: dest.driveAccountId,
            driveFileId: up.fileId,
            driveMd5: up.md5,
            rawSize: BigInt(pack.rawSize),
            storedSize: BigInt(up.size),
            chunkCount: pack.chunks.length,
            status: "HEALTHY",
          },
        });
        await tx.backupPoolMember.update({
          where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: dest.driveAccountId } },
          data: { usedByBackupBytes: { increment: BigInt(up.size) } },
        });
        for (const ch of pack.chunks) {
          await tx.backupChunk.upsert({
            where: { repositoryId_sha256: { repositoryId: repo.id, sha256: ch.sha256 } },
            update: { packId: createdPack.id, packOffset: ch.offset, packLength: ch.length, nonce: ch.nonceHex },
            create: {
              repositoryId: repo.id,
              sha256: ch.sha256,
              rawSize: ch.rawSize,
              storedSize: ch.storedSize,
              compression: ch.compression,
              packId: createdPack.id,
              packOffset: ch.offset,
              packLength: ch.length,
              nonce: ch.nonceHex,
            },
          });
        }
      });
    }
    return { uploadedBytes };
  }

  if (repo.redundancyMode === "MIRROR_2X") {
    for (const pack of packs) {
      const [d1, d2] = selectDistinctAccounts(candidates, 2, BigInt(pack.buffer.length), repo.placementStrategy);
      const stripe = await prisma.backupStripe.create({
        data: { repositoryId: repo.id, redundancyMode: "MIRROR_2X", dataShards: 1, parityShards: 1, shardSizeBytes: BigInt(pack.buffer.length), status: "HEALTHY" },
      });
      const packName = `stripe_${stripe.id}_m.lmvp`;
      const f1 = await ensureBackupFolderForMember(repo, d1 as PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null });
      const f2 = await ensureBackupFolderForMember(repo, d2 as PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null });
      const up1 = await uploadPackBuffer(d1.driveAccountId, f1, `${packName}.0`, pack.buffer, bandwidthBps);
      const up2 = await uploadPackBuffer(d2.driveAccountId, f2, `${packName}.1`, pack.buffer, bandwidthBps);
      uploadedBytes += up1.size + up2.size;
      d1.usedByBackupBytes += BigInt(up1.size);
      d1.quotaUsedBytes += BigInt(up1.size);
      d2.usedByBackupBytes += BigInt(up2.size);
      d2.quotaUsedBytes += BigInt(up2.size);

      await prisma.$transaction(async (tx) => {
        const p1 = await tx.backupPack.create({
          data: { repositoryId: repo.id, stripeId: stripe.id, role: "DATA", shardIndex: 0, driveAccountId: d1.driveAccountId, driveFileId: up1.fileId, driveMd5: up1.md5, rawSize: BigInt(pack.rawSize), storedSize: BigInt(up1.size), chunkCount: pack.chunks.length },
        });
        await tx.backupPack.create({
          data: { repositoryId: repo.id, stripeId: stripe.id, role: "MIRROR", shardIndex: 1, driveAccountId: d2.driveAccountId, driveFileId: up2.fileId, driveMd5: up2.md5, rawSize: BigInt(pack.rawSize), storedSize: BigInt(up2.size), chunkCount: pack.chunks.length },
        });
        await tx.backupPoolMember.update({ where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: d1.driveAccountId } }, data: { usedByBackupBytes: { increment: BigInt(up1.size) } } });
        await tx.backupPoolMember.update({ where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: d2.driveAccountId } }, data: { usedByBackupBytes: { increment: BigInt(up2.size) } } });
        for (const ch of pack.chunks) {
          await tx.backupChunk.upsert({
            where: { repositoryId_sha256: { repositoryId: repo.id, sha256: ch.sha256 } },
            update: { packId: p1.id, packOffset: ch.offset, packLength: ch.length, nonce: ch.nonceHex },
            create: { repositoryId: repo.id, sha256: ch.sha256, rawSize: ch.rawSize, storedSize: ch.storedSize, compression: ch.compression, packId: p1.id, packOffset: ch.offset, packLength: ch.length, nonce: ch.nonceHex },
          });
        }
      });
    }
    return { uploadedBytes };
  }

  // XOR_PARITY (k+1) or REED_SOLOMON (k+m)
  const parityCount = repo.redundancyMode === "XOR_PARITY" ? 1 : Math.max(1, repo.parityShards);
  const dataBufs = packs.map((p) => p.buffer);
  const { parityShards, shardSize } =
    repo.redundancyMode === "XOR_PARITY"
      ? (() => {
          const r = encodeXorParity(dataBufs);
          return { parityShards: [r.parity], shardSize: r.shardSize };
        })()
      : encodeReedSolomon(dataBufs, parityCount);

  const totalShards = dataBufs.length + parityShards.length;
  const targets = selectDistinctAccounts(candidates, totalShards, BigInt(shardSize), repo.placementStrategy);
  const stripe = await prisma.backupStripe.create({
    data: {
      repositoryId: repo.id,
      redundancyMode: repo.redundancyMode,
      dataShards: dataBufs.length,
      parityShards: parityShards.length,
      shardSizeBytes: BigInt(shardSize),
      status: "HEALTHY",
    },
  });

  // Upload data shards
  for (let i = 0; i < packs.length; i++) {
    const dest = targets[i];
    const pack = packs[i];
    const folderId = await ensureBackupFolderForMember(repo, dest as PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null });
    const up = await uploadPackBuffer(dest.driveAccountId, folderId, `stripe_${stripe.id}_d${i}.lmvp`, pack.buffer, bandwidthBps);
    uploadedBytes += up.size;
    dest.usedByBackupBytes += BigInt(up.size);
    dest.quotaUsedBytes += BigInt(up.size);

    await prisma.$transaction(async (tx) => {
      const createdPack = await tx.backupPack.create({
        data: { repositoryId: repo.id, stripeId: stripe.id, role: "DATA", shardIndex: i, driveAccountId: dest.driveAccountId, driveFileId: up.fileId, driveMd5: up.md5, rawSize: BigInt(pack.rawSize), storedSize: BigInt(up.size), chunkCount: pack.chunks.length },
      });
      await tx.backupPoolMember.update({ where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: dest.driveAccountId } }, data: { usedByBackupBytes: { increment: BigInt(up.size) } } });
      for (const ch of pack.chunks) {
        await tx.backupChunk.upsert({
          where: { repositoryId_sha256: { repositoryId: repo.id, sha256: ch.sha256 } },
          update: { packId: createdPack.id, packOffset: ch.offset, packLength: ch.length, nonce: ch.nonceHex },
          create: { repositoryId: repo.id, sha256: ch.sha256, rawSize: ch.rawSize, storedSize: ch.storedSize, compression: ch.compression, packId: createdPack.id, packOffset: ch.offset, packLength: ch.length, nonce: ch.nonceHex },
        });
      }
    });
  }

  // Upload parity shards
  for (let p = 0; p < parityShards.length; p++) {
    const dest = targets[packs.length + p];
    const buf = parityShards[p];
    const folderId = await ensureBackupFolderForMember(repo, dest as PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null });
    const up = await uploadPackBuffer(dest.driveAccountId, folderId, `stripe_${stripe.id}_p${p}.lmvp`, buf, bandwidthBps);
    uploadedBytes += up.size;
    dest.usedByBackupBytes += BigInt(up.size);
    dest.quotaUsedBytes += BigInt(up.size);

    await prisma.$transaction(async (tx) => {
      await tx.backupPack.create({
        data: { repositoryId: repo.id, stripeId: stripe.id, role: "PARITY", shardIndex: packs.length + p, driveAccountId: dest.driveAccountId, driveFileId: up.fileId, driveMd5: up.md5, rawSize: BigInt(buf.length), storedSize: BigInt(up.size), chunkCount: 0 },
      });
      await tx.backupPoolMember.update({ where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: dest.driveAccountId } }, data: { usedByBackupBytes: { increment: BigInt(up.size) } } });
    });
  }

  return { uploadedBytes };
}

/** Write encrypted disaster-recovery snapshot manifest to up to `manifestQuorum` distinct Drive accounts. */
async function syncManifestQuorum(
  repo: BackupRepository,
  snapshotId: string,
  dek: Buffer | null,
  candidates: (PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null })[]
): Promise<string[]> {
  const [snap, entries, packs, chunks] = await Promise.all([
    prisma.backupSnapshot.findUniqueOrThrow({ where: { id: snapshotId } }),
    prisma.backupSnapshotEntry.findMany({ where: { snapshotId } }),
    prisma.backupPack.findMany({ where: { repositoryId: repo.id } }),
    prisma.backupChunk.findMany({ where: { repositoryId: repo.id } }),
  ]);

  const manifestJson = JSON.stringify({
    format: "loomvault-manifest-v1",
    repository: {
      id: repo.id,
      name: repo.name,
      redundancyMode: repo.redundancyMode,
      dataShards: repo.dataShards,
      parityShards: repo.parityShards,
      encryptionEnabled: repo.encryptionEnabled,
      salt: repo.salt,
      wrappedDekPassphraseEnc: repo.wrappedDekPassphraseEnc,
    },
    snapshot: {
      id: snap.id,
      createdAt: snap.createdAt.toISOString(),
      fileCount: snap.fileCount,
      rawBytes: snap.rawBytes.toString(),
    },
    entries: entries.map((e) => ({
      relativePath: e.relativePath,
      type: e.type,
      size: e.size.toString(),
      modifiedAt: e.modifiedAt?.toISOString() ?? null,
      sha256: e.sha256,
      chunkHashes: e.chunkHashes,
    })),
    packs: packs.map((p) => ({
      id: p.id,
      stripeId: p.stripeId,
      role: p.role,
      shardIndex: p.shardIndex,
      driveAccountId: p.driveAccountId,
      driveFileId: p.driveFileId,
      storedSize: p.storedSize.toString(),
      rawSize: p.rawSize.toString(),
    })),
    chunks: chunks.map((c) => ({
      sha256: c.sha256,
      rawSize: c.rawSize,
      storedSize: c.storedSize,
      compression: c.compression,
      packId: c.packId,
      packOffset: c.packOffset,
      packLength: c.packLength,
      nonce: c.nonce,
    })),
  });

  let payload = Buffer.from(manifestJson, "utf8");
  if (dek) {
    const enc = encryptChunk(payload, dek);
    payload = Buffer.concat([
      Buffer.from(
        JSON.stringify({
          v: 1,
          enc: "aes-256-gcm",
          n: enc.nonceHex,
          salt: repo.salt,
          wrappedDekPassphraseEnc: repo.wrappedDekPassphraseEnc,
        }) + "\n"
      ),
      enc.ciphertext,
    ]);
  }

  const eligible = candidates
    .filter((c) => computeAccountHeadroom(c).eligible)
    .slice(0, Math.max(1, repo.manifestQuorum));
  const syncedAccountIds: string[] = [];
  for (const m of eligible) {
    try {
      const folderId = await ensureBackupFolderForMember(repo, m);
      await uploadPackBuffer(m.driveAccountId, folderId, `manifest_${snapshotId}.json${dek ? ".enc" : ""}`, payload);
      syncedAccountIds.push(m.driveAccountId);
    } catch (err) {
      log("WARN", `Manifest quorum sync failed on ${m.label}`, { error: String(err) });
    }
  }
  await prisma.backupSnapshot.update({
    where: { id: snapshotId },
    data: { manifestDriveIds: syncedAccountIds },
  });
  return syncedAccountIds;
}

async function readPackWithRecovery(packId: string): Promise<Buffer> {
  const pack = await prisma.backupPack.findUniqueOrThrow({ where: { id: packId } });
  try {
    return await downloadPackBuffer(pack.driveAccountId, pack.driveFileId);
  } catch (primaryErr) {
    if (!pack.stripeId) throw primaryErr;
    const stripe = await prisma.backupStripe.findUnique({ where: { id: pack.stripeId }, include: { packs: true } });
    if (!stripe) throw primaryErr;

    if (stripe.redundancyMode === "MIRROR_2X") {
      const peer = stripe.packs.find((p) => p.id !== pack.id);
      if (!peer) throw primaryErr;
      return downloadPackBuffer(peer.driveAccountId, peer.driveFileId);
    }

    const dataPacks = stripe.packs.filter((p) => p.role === "DATA").sort((a, b) => a.shardIndex - b.shardIndex);
    const parityPacks = stripe.packs.filter((p) => p.role === "PARITY").sort((a, b) => a.shardIndex - b.shardIndex);
    const dataBufs: (Buffer | null)[] = [];
    for (const dp of dataPacks) {
      dataBufs.push(dp.id === pack.id ? null : await downloadPackBuffer(dp.driveAccountId, dp.driveFileId).catch(() => null));
    }
    const parityBufs: (Buffer | null)[] = [];
    for (const pp of parityPacks) {
      parityBufs.push(pp.id === pack.id ? null : await downloadPackBuffer(pp.driveAccountId, pp.driveFileId).catch(() => null));
    }
    const origLens = dataPacks.map((dp) => Number(dp.storedSize));
    const shardSize = Number(stripe.shardSizeBytes);

    if (stripe.redundancyMode === "XOR_PARITY") {
      const rec = reconstructXorStripe(dataBufs, parityBufs[0] ?? null, origLens, shardSize);
      return rec[pack.shardIndex];
    }
    const rec = reconstructReedSolomon([...dataBufs, ...parityBufs], stripe.dataShards, stripe.parityShards, origLens, shardSize);
    return rec.dataShards[pack.shardIndex];
  }
}

async function assertMediaMounted(): Promise<void> {
  const entries = await fs.readdir(MEDIA_ROOT).catch((err) => {
    throw new Error(`Media storage (${MEDIA_ROOT}) is unreadable (${(err as NodeJS.ErrnoException).code ?? "error"}). Drive may be detached.`);
  });
  const liveCount = entries.filter((n) => n !== "." && n !== "..").length;
  if (liveCount === 0) {
    const indexed = await prisma.fileNode.count({ where: { inTrash: false, type: "FILE" } });
    if (indexed > 0) {
      throw new Error(
        `Media storage appears unmounted or empty (0 entries on disk, ${indexed.toLocaleString()} indexed files). Remount the drive on the host (or via Sentinel) before running backups or restores.`
      );
    }
  }
}

async function waitIfPausedOrCancelled(runId: string): Promise<"continue" | "cancelled"> {
  while (true) {
    const r = await prisma.backupRun.findUnique({ where: { id: runId }, select: { status: true } });
    if (!r || r.status === "CANCELLED") return "cancelled";
    if (r.status !== "PAUSED") return "continue";
    await new Promise((res) => setTimeout(res, 2000));
  }
}

function gfsKeepSet(
  snapshots: { id: string; createdAt: Date; isLocked: boolean; status: string }[],
  cfg: { retainLast?: number | null; retainDaily?: number | null; retainWeekly?: number | null; retainMonthly?: number | null; retainYearly?: number | null }
): Set<string> {
  const keep = new Set<string>();
  const eligible = snapshots
    .filter((s) => s.status === "COMPLETE" || s.status === "DEGRADED")
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  for (const s of snapshots) if (s.isLocked) keep.add(s.id);
  if (eligible.length > 0) keep.add(eligible[0].id);
  const lastN = Math.max(0, cfg.retainLast ?? 0);
  for (let i = 0; i < Math.min(lastN, eligible.length); i++) keep.add(eligible[i].id);
  const keyOf = (d: Date, k: "day" | "week" | "month" | "year") => {
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    if (k === "year") return `${y}`;
    if (k === "month") return `${y}-${m}`;
    if (k === "day") return `${y}-${m}-${day}`;
    const tmp = new Date(Date.UTC(y, d.getUTCMonth(), d.getUTCDate()));
    tmp.setUTCDate(tmp.getUTCDate() + 4 - (tmp.getUTCDay() || 7));
    const yrStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
    return `${tmp.getUTCFullYear()}-W${String(Math.ceil(((tmp.getTime() - yrStart.getTime()) / 86_400_000 + 1) / 7)).padStart(2, "0")}`;
  };
  for (const [kind, lim] of [
    ["day", cfg.retainDaily],
    ["week", cfg.retainWeekly],
    ["month", cfg.retainMonthly],
    ["year", cfg.retainYearly],
  ] as const) {
    const n = Math.max(0, lim ?? 0);
    if (!n) continue;
    const seen = new Set<string>();
    for (const s of eligible) {
      const k = keyOf(s.createdAt, kind);
      if (seen.has(k)) continue;
      if (seen.size >= n) break;
      seen.add(k);
      keep.add(s.id);
    }
  }
  return keep;
}

async function runGcSweep(repoId: string): Promise<{ chunksDeleted: number; packsDeleted: number; reclaimedBytes: bigint }> {
  const liveSnaps = await prisma.backupSnapshot.findMany({ where: { repositoryId: repoId, status: { in: ["COMPLETE", "DEGRADED"] } }, select: { id: true } });
  const liveHashes = new Set<string>();
  for (const s of liveSnaps) {
    const entries = await prisma.backupSnapshotEntry.findMany({ where: { snapshotId: s.id, type: "FILE" }, select: { chunkHashes: true } });
    for (const e of entries) {
      for (const ref of (e.chunkHashes as { h: string }[]) ?? []) liveHashes.add(ref.h);
    }
  }
  const allChunks = await prisma.backupChunk.findMany({ where: { repositoryId: repoId }, select: { id: true, sha256: true } });
  const deadChunkIds = allChunks.filter((c) => !liveHashes.has(c.sha256)).map((c) => c.id);
  if (deadChunkIds.length) await prisma.backupChunk.deleteMany({ where: { id: { in: deadChunkIds } } });
  const emptyPacks: BackupPack[] = await prisma.backupPack.findMany({ where: { repositoryId: repoId, role: "DATA", chunks: { none: {} } } });
  let reclaimedBytes = BigInt(0);
  for (const ep of emptyPacks) {
    await deleteDrivePack(ep.driveAccountId, ep.driveFileId).catch(() => {});
    await prisma.backupPoolMember.updateMany({ where: { repositoryId: repoId, driveAccountId: ep.driveAccountId }, data: { usedByBackupBytes: { decrement: ep.storedSize } } });
    await prisma.backupPack.delete({ where: { id: ep.id } });
    reclaimedBytes += ep.storedSize;
  }
  return { chunksDeleted: deadChunkIds.length, packsDeleted: emptyPacks.length, reclaimedBytes };
}

export async function runBackupJob(run: BackupRun): Promise<void> {
  const repo = await prisma.backupRepository.findUniqueOrThrow({ where: { id: run.repositoryId } });
  const payload = (run.payload ?? {}) as Record<string, unknown>;
  const startedAt = Date.now();
  const beat = async (progress: number, stats: Record<string, unknown>) => {
    await prisma.backupRun.update({ where: { id: run.id }, data: { progress, stats: stats as object, heartbeatAt: new Date() } }).catch(() => {});
  };

  if (run.kind === "BACKUP") {
    await assertMediaMounted();
    const dek = await resolveRepoDek(repo, payload);
    const policy = run.policyId ? await prisma.backupPolicy.findUnique({ where: { id: run.policyId } }) : null;
    const includePaths = (policy?.includePaths as string[] | undefined) ?? (payload.includePaths as string[] | undefined) ?? [];
    const excludePatterns = (policy?.excludePatterns as string[] | undefined) ?? [".LoomTrash/**", ".tmp-upload/**", "**/.loom-tmp-*"];
    const bandwidthBps = policy?.bandwidthLimitMbps ? policy.bandwidthLimitMbps * 1024 * 1024 : 0;

    const candidates = await loadPoolCandidates(repo.id, true);
    if (candidates.filter((c) => c.state === "ACTIVE" && c.status === "CONNECTED").length === 0) {
      throw new Error("No active, connected Google Drive accounts remain in this vault pool.");
    }
    const prevSnap = await prisma.backupSnapshot.findFirst({
      where: { repositoryId: repo.id, ...(policy ? { policyId: policy.id } : {}), status: { in: ["COMPLETE", "DEGRADED"] } },
      orderBy: { createdAt: "desc" },
    });
    const prevMap = new Map<string, { sourceVersion: string | null; sha256: string | null; chunkHashes: unknown }>();
    if (prevSnap) {
      const prevEntries = await prisma.backupSnapshotEntry.findMany({ where: { snapshotId: prevSnap.id } });
      for (const e of prevEntries) prevMap.set(e.relativePath, { sourceVersion: e.sourceVersion, sha256: e.sha256, chunkHashes: e.chunkHashes });
    }

    const items: { rel: string; parent: string; name: string; isDir: boolean; size: number; mtimeMs: number }[] = [];
    const missingPaths: string[] = [];
    if (policy?.scopeMode === "SELECTED_FOLDERS") {
      if (includePaths.length === 0) {
        throw new Error("Policy scope is Specific folders, but no folders are selected.");
      }
      for (const p of includePaths) {
        const clean = p.trim().replace(/^\/+|\/+$/g, "");
        if (!clean) continue;
        const resolved = path.resolve(MEDIA_ROOT, clean);
        if (!resolved.startsWith(path.resolve(MEDIA_ROOT) + path.sep)) {
          missingPaths.push(clean);
          continue;
        }
        const st = await fs.lstat(resolved).catch(() => null);
        if (!st || st.isSymbolicLink()) {
          missingPaths.push(clean);
          continue;
        }
        if (st.isDirectory()) {
          items.push({ rel: clean, parent: path.posix.dirname(clean) === "." ? "" : path.posix.dirname(clean), name: path.posix.basename(clean), isDir: true, size: 0, mtimeMs: st.mtimeMs });
          await walkMedia(clean, excludePatterns, items);
        } else if (st.isFile()) {
          items.push({ rel: clean, parent: path.posix.dirname(clean) === "." ? "" : path.posix.dirname(clean), name: path.posix.basename(clean), isDir: false, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
      if (missingPaths.length > 0) {
        throw new Error(`Missing folder(s) on disk — backup aborted to avoid creating an empty snapshot: ${missingPaths.join(", ")}`);
      }
    } else {
      await walkMedia("", excludePatterns, items);
    }

    if (items.filter((i) => !i.isDir).length === 0 && (prevSnap?.fileCount ?? 0) > 0) {
      throw new Error("Backup walk found 0 files, whereas the previous snapshot had files — aborting to protect existing snapshots.");
    }

    const snapshot = await prisma.backupSnapshot.create({
      data: {
        repositoryId: repo.id,
        policyId: policy?.id ?? null,
        parentSnapshotId: prevSnap?.id ?? null,
        status: "BUILDING",
        note: typeof payload.note === "string" ? payload.note.slice(0, 200) : null,
      },
    });
    await prisma.backupRun.update({ where: { id: run.id }, data: { snapshotId: snapshot.id } });

    const seenPaths = new Set<string>();
    let fileCount = 0;
    let dirCount = 0;
    let rawBytes = BigInt(0);
    let dedupedBytes = BigInt(0);
    let compressedBytes = BigInt(0);
    let uploadedBytes = 0;
    let addedCount = 0;
    let modifiedCount = 0;
    let unchangedCount = 0;

    let currentChunks: PendingChunk[] = [];
    let currentPackLen = PACK_MAGIC.length;
    const readyPacks: PendingPack[] = [];
    const stripeWidth = repo.redundancyMode === "NONE" || repo.redundancyMode === "MIRROR_2X" ? 1 : Math.max(1, repo.dataShards);

    const flushReady = async (force = false) => {
      while (readyPacks.length >= stripeWidth || (force && readyPacks.length > 0)) {
        const batch = readyPacks.splice(0, Math.min(stripeWidth, readyPacks.length));
        const res = await flushStripe(repo, batch, candidates, bandwidthBps);
        uploadedBytes += res.uploadedBytes;
      }
    };

    const sealCurrentPack = async (forceStripe = false) => {
      if (currentChunks.length > 0) {
        readyPacks.push(buildPack(currentChunks));
        currentChunks = [];
        currentPackLen = PACK_MAGIC.length;
      }
      await flushReady(forceStripe);
    };

    const totalFiles = items.filter((i) => !i.isDir).length;
    let processedFiles = 0;

    for (const it of items) {
      if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") {
        await prisma.backupSnapshot.update({ where: { id: snapshot.id }, data: { status: "FAILED" } });
        return;
      }
      seenPaths.add(it.rel);
      if (it.isDir) {
        dirCount++;
        await prisma.backupSnapshotEntry.create({
          data: { snapshotId: snapshot.id, relativePath: it.rel, parentPath: it.parent, name: it.name, type: "DIRECTORY", size: BigInt(0), modifiedAt: new Date(it.mtimeMs), changeKind: prevMap.has(it.rel) ? "UNCHANGED" : "ADDED" },
        });
        continue;
      }

      fileCount++;
      processedFiles++;
      rawBytes += BigInt(it.size);
      const sv = sourceVersionOf(it.size, Math.floor(it.mtimeMs));
      const prev = prevMap.get(it.rel);

      // Idle-drive safe incremental check: unchanged files are NOT re-read!
      if (prev && prev.sourceVersion === sv) {
        unchangedCount++;
        dedupedBytes += BigInt(it.size);
        await prisma.backupSnapshotEntry.create({
          data: {
            snapshotId: snapshot.id,
            relativePath: it.rel,
            parentPath: it.parent,
            name: it.name,
            type: "FILE",
            size: BigInt(it.size),
            modifiedAt: new Date(it.mtimeMs),
            sourceVersion: sv,
            sha256: prev.sha256,
            chunkHashes: (prev.chunkHashes as object) ?? [],
            changeKind: "UNCHANGED",
          },
        });
        continue;
      }

      if (prev) modifiedCount++;
      else addedCount++;

      const fileHash = crypto.createHash("sha256");
      const chunkRefs: { h: string; s: number }[] = [];
      const stream = createReadStream(path.join(MEDIA_ROOT, it.rel));
      for await (const chunk of streamFastCdcChunks(stream, { minBytes: repo.chunkMinBytes, avgBytes: repo.chunkAvgBytes, maxBytes: repo.chunkMaxBytes })) {
        fileHash.update(chunk.data);
        chunkRefs.push({ h: chunk.sha256, s: chunk.rawSize });

        const known = await prisma.backupChunk.findUnique({ where: { repositoryId_sha256: { repositoryId: repo.id, sha256: chunk.sha256 } }, select: { id: true } });
        const buffered = currentChunks.some((c) => c.sha256 === chunk.sha256) || readyPacks.some((p) => p.chunks.some((c) => c.sha256 === chunk.sha256));
        if (known || buffered) {
          dedupedBytes += BigInt(chunk.rawSize);
          continue;
        }

        const comp = compressChunk(chunk.data, { codec: repo.compressionCodec, level: repo.compressionLevel, filename: it.name });
        compressedBytes += BigInt(comp.data.length);
        let finalPayload = comp.data;
        let nonceHex: string | null = null;
        if (dek) {
          const enc = encryptChunk(comp.data, dek);
          finalPayload = enc.ciphertext;
          nonceHex = enc.nonceHex;
        }

        if (currentPackLen + finalPayload.length > repo.packTargetBytes && currentChunks.length > 0) {
          await sealCurrentPack(false);
        }
        currentChunks.push({
          sha256: chunk.sha256,
          rawSize: chunk.rawSize,
          storedSize: comp.data.length,
          compression: comp.compression,
          nonceHex,
          payload: finalPayload,
        });
        currentPackLen += finalPayload.length;
      }

      await prisma.backupSnapshotEntry.create({
        data: {
          snapshotId: snapshot.id,
          relativePath: it.rel,
          parentPath: it.parent,
          name: it.name,
          type: "FILE",
          size: BigInt(it.size),
          modifiedAt: new Date(it.mtimeMs),
          sourceVersion: sv,
          sha256: fileHash.digest("hex"),
          chunkHashes: chunkRefs,
          changeKind: prev ? "MODIFIED" : "ADDED",
        },
      });

      const pct = totalFiles > 0 ? Math.min(92, Math.floor((processedFiles / totalFiles) * 90)) : 50;
      await beat(pct, { currentFile: it.rel, filesDone: processedFiles, filesTotal: totalFiles, rawBytes: rawBytes.toString(), dedupedBytes: dedupedBytes.toString(), uploadedBytes });
    }

    await sealCurrentPack(true);

    let deletedCount = 0;
    for (const k of prevMap.keys()) {
      if (!seenPaths.has(k)) deletedCount++;
    }

    const durationMs = Date.now() - startedAt;
    await prisma.backupSnapshot.update({
      where: { id: snapshot.id },
      data: {
        status: "COMPLETE",
        fileCount,
        dirCount,
        rawBytes,
        dedupedBytes,
        compressedBytes,
        uploadedBytes: BigInt(uploadedBytes),
        addedCount,
        modifiedCount,
        unchangedCount,
        deletedCount,
        durationMs,
        completedAt: new Date(),
      },
    });
    await syncManifestQuorum(repo, snapshot.id, dek, candidates);
    let prunedCount = 0;
    if (policy?.autoPruneAfterBackup && fileCount > 0) {
      const snaps = await prisma.backupSnapshot.findMany({ where: { policyId: policy.id } });
      const keep = gfsKeepSet(snaps, policy);
      const toPrune = snaps.filter((s) => !keep.has(s.id) && s.status !== "PRUNED" && s.status !== "BUILDING").map((s) => s.id);
      if (toPrune.length > 0) {
        await prisma.backupSnapshot.updateMany({ where: { id: { in: toPrune } }, data: { status: "PRUNED" } });
        prunedCount = toPrune.length;
        await runGcSweep(repo.id).catch(() => {});
      }
    }
    await prisma.backupRun.update({
      where: { id: run.id },
      data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { snapshotId: snapshot.id, fileCount, addedCount, modifiedCount, unchangedCount, deletedCount, prunedCount, rawBytes: rawBytes.toString(), dedupedBytes: dedupedBytes.toString(), compressedBytes: compressedBytes.toString(), uploadedBytes, durationMs } },
    });
    return;
  }

  if (run.kind === "RESTORE") {
    await assertMediaMounted();
    const dek = await resolveRepoDek(repo, payload);
    const snapshotId = String(payload.snapshotId ?? run.snapshotId ?? "");
    const targetSub = typeof payload.relativePath === "string" ? payload.relativePath.replace(/^\/+|\/+$/g, "") : "";
    const destRoot = typeof payload.destDir === "string" ? payload.destDir.replace(/^\/+|\/+$/g, "") : "";
    const replaceExisting = Boolean(payload.replaceExisting);
    const mediaResolved = path.resolve(MEDIA_ROOT);

    const entries = await prisma.backupSnapshotEntry.findMany({
      where: {
        snapshotId,
        ...(targetSub ? { OR: [{ relativePath: targetSub }, { relativePath: { startsWith: targetSub + "/" } }] } : {}),
      },
      orderBy: { relativePath: "asc" },
    });

    const packCache = new Map<string, Buffer>();
    let restored = 0;
    for (const e of entries) {
      if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") return;
      const relTarget = destRoot ? `${destRoot}/${targetSub ? e.relativePath.slice(targetSub.length).replace(/^\/+/, "") || path.posix.basename(e.relativePath) : e.relativePath}` : e.relativePath;
      const absTarget = path.resolve(MEDIA_ROOT, relTarget);
      if (!absTarget.startsWith(mediaResolved + path.sep)) {
        throw new Error(`Unsafe restore path rejected: ${relTarget}`);
      }
      if (e.type === "DIRECTORY") {
        await fs.mkdir(absTarget, { recursive: true });
        continue;
      }
      await fs.mkdir(path.dirname(absTarget), { recursive: true });
      const existingStat = await fs.lstat(absTarget).catch(() => null);
      if (existingStat?.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlink at ${relTarget}`);
      }
      if (existingStat && replaceExisting) {
        const trashName = `restore-${Date.now()}-${path.basename(absTarget)}`;
        await fs.mkdir(TRASH_DIR, { recursive: true });
        await fs.rename(absTarget, path.join(TRASH_DIR, trashName));
      } else if (existingStat) {
        continue;
      }

      const tmpAbs = path.join(path.dirname(absTarget), `.loom-tmp-restore-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      const ws = createWriteStream(tmpAbs, { flags: "wx" });
      const hasher = crypto.createHash("sha256");
      const refs = (e.chunkHashes as { h: string; s: number }[]) ?? [];
      try {
        for (const ref of refs) {
          const chunkMeta = await prisma.backupChunk.findUniqueOrThrow({ where: { repositoryId_sha256: { repositoryId: repo.id, sha256: ref.h } } });
          if (!chunkMeta.packId) throw new Error(`Chunk ${ref.h} has no pack assigned`);
          let packBuf = packCache.get(chunkMeta.packId);
          if (!packBuf) {
            packBuf = await readPackWithRecovery(chunkMeta.packId);
            if (packCache.size > 4) packCache.clear();
            packCache.set(chunkMeta.packId, packBuf);
          }
          let chunkData = packBuf.subarray(chunkMeta.packOffset, chunkMeta.packOffset + chunkMeta.packLength);
          if (dek && chunkMeta.nonce) chunkData = decryptChunk(chunkData, dek, chunkMeta.nonce);
          const raw = decompressChunk(chunkData, chunkMeta.compression);
          if (sha256Buf(raw) !== ref.h) throw new Error(`Chunk integrity check failed for ${ref.h}`);
          hasher.update(raw);
          if (!ws.write(raw)) await new Promise<void>((r) => ws.once("drain", r));
        }
        await new Promise<void>((resolve, reject) => {
          ws.on("error", reject);
          ws.end(() => resolve());
        });
        const digest = hasher.digest("hex");
        if (e.sha256 && digest !== e.sha256) {
          throw new Error(`Restored file SHA-256 mismatch for ${e.relativePath}`);
        }
        await fs.rename(tmpAbs, absTarget);
        if (e.modifiedAt) await fs.utimes(absTarget, e.modifiedAt, e.modifiedAt).catch(() => {});
      } catch (err) {
        ws.destroy();
        await fs.rm(tmpAbs, { force: true }).catch(() => {});
        throw err;
      }
      restored++;
      await beat(Math.min(99, Math.floor((restored / Math.max(1, entries.length)) * 100)), { restored, currentFile: e.relativePath });
    }
    await prisma.backupRun.update({ where: { id: run.id }, data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { restored } } });
    return;
  }

  if (run.kind === "VERIFY" || run.kind === "SCRUB") {
    const dek = run.kind === "SCRUB" && repo.encryptionEnabled ? await resolveRepoDek(repo, payload).catch(() => null) : null;
    const packs = await prisma.backupPack.findMany({ where: { repositoryId: repo.id } });
    let checked = 0;
    let healthy = 0;
    let bad = 0;
    for (const p of packs) {
      if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") return;
      checked++;
      try {
        const st = await statDrivePack(p.driveAccountId, p.driveFileId);
        if (!st.exists || (st.size !== undefined && BigInt(st.size) !== p.storedSize) || (p.driveMd5 && st.md5 && st.md5 !== p.driveMd5)) {
          bad++;
          await prisma.backupPack.update({ where: { id: p.id }, data: { status: st.exists ? "CORRUPT" : "MISSING" } });
        } else {
          if (run.kind === "SCRUB") {
            const buf = await downloadPackBuffer(p.driveAccountId, p.driveFileId);
            if (BigInt(buf.length) !== p.storedSize) throw new Error("Size mismatch");
            if (p.driveMd5) {
              const md5 = crypto.createHash("md5").update(buf).digest("hex");
              if (md5 !== p.driveMd5.toLowerCase()) throw new Error("MD5 mismatch");
            }
            if (p.role === "DATA") {
              const chunks = await prisma.backupChunk.findMany({ where: { packId: p.id } });
              for (const ch of chunks) {
                let d = buf.subarray(ch.packOffset, ch.packOffset + ch.packLength);
                if (dek && ch.nonce) d = decryptChunk(d, dek, ch.nonce);
                else if (repo.encryptionEnabled && ch.nonce && !dek) throw new Error("Repository locked; cannot decrypt chunks during scrub");
                const raw = decompressChunk(d, ch.compression);
                if (sha256Buf(raw) !== ch.sha256) throw new Error(`Chunk SHA-256 mismatch: ${ch.sha256}`);
              }
            }
          }
          healthy++;
          await prisma.backupPack.update({ where: { id: p.id }, data: { status: "HEALTHY", lastVerifiedAt: new Date() } });
        }
      } catch {
        bad++;
        await prisma.backupPack.update({ where: { id: p.id }, data: { status: "CORRUPT" } });
      }
      await beat(Math.floor((checked / Math.max(1, packs.length)) * 100), { checked, healthy, bad });
    }
    // Update stripe health statuses
    const stripes = await prisma.backupStripe.findMany({ where: { repositoryId: repo.id }, include: { packs: true } });
    for (const s of stripes) {
      const intact = s.packs.filter((p) => p.status === "HEALTHY").length;
      const needed = s.redundancyMode === "MIRROR_2X" ? 1 : s.dataShards;
      const status = intact === s.packs.length ? "HEALTHY" : intact >= needed ? "DEGRADED" : "UNRECOVERABLE";
      await prisma.backupStripe.update({ where: { id: s.id }, data: { status } });
    }
    await prisma.backupRun.update({ where: { id: run.id }, data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { checked, healthy, bad } } });
    return;
  }

  if (run.kind === "REPAIR") {
    const candidates = await loadPoolCandidates(repo.id, true);
    const degraded = await prisma.backupStripe.findMany({ where: { repositoryId: repo.id, status: "DEGRADED" }, include: { packs: true } });
    let repaired = 0;
    for (const s of degraded) {
      if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") return;
      const intactIds = new Set(s.packs.filter((p) => p.status === "HEALTHY").map((p) => p.driveAccountId));
      const badPacks = s.packs.filter((p) => p.status !== "HEALTHY");
      for (const bp of badPacks) {
        const buf = await readPackWithRecovery(bp.id);
        const [dest] = selectDistinctAccounts(candidates, 1, BigInt(buf.length), repo.placementStrategy, intactIds);
        const folderId = await ensureBackupFolderForMember(repo, dest as PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null });
        const up = await uploadPackBuffer(dest.driveAccountId, folderId, `repaired_${s.id}_${bp.shardIndex}.lmvp`, buf);
        await prisma.backupPack.update({
          where: { id: bp.id },
          data: { driveAccountId: dest.driveAccountId, driveFileId: up.fileId, driveMd5: up.md5, status: "HEALTHY", lastVerifiedAt: new Date() },
        });
        await prisma.backupPoolMember.update({
          where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: dest.driveAccountId } },
          data: { usedByBackupBytes: { increment: BigInt(up.size) } },
        });
        intactIds.add(dest.driveAccountId);
        repaired++;
      }
      await prisma.backupStripe.update({ where: { id: s.id }, data: { status: "HEALTHY" } });
    }
    await prisma.backupRun.update({ where: { id: run.id }, data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { repaired } } });
    return;
  }

  if (run.kind === "DRAIN") {
    const drainAccountId = String(payload.driveAccountId ?? "");
    if (!drainAccountId) throw new Error("driveAccountId required for DRAIN");
    const candidates = await loadPoolCandidates(repo.id, true);
    const packs = await prisma.backupPack.findMany({ where: { repositoryId: repo.id, driveAccountId: drainAccountId } });
    let moved = 0;
    for (const p of packs) {
      if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") return;
      const siblingAccounts = new Set<string>([drainAccountId]);
      if (p.stripeId) {
        const peers = await prisma.backupPack.findMany({ where: { stripeId: p.stripeId }, select: { driveAccountId: true } });
        peers.forEach((peer) => siblingAccounts.add(peer.driveAccountId));
      }
      const buf = await readPackWithRecovery(p.id);
      const [dest] = selectDistinctAccounts(candidates, 1, BigInt(buf.length), repo.placementStrategy, siblingAccounts);
      const folderId = await ensureBackupFolderForMember(repo, dest as PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null });
      const up = await uploadPackBuffer(dest.driveAccountId, folderId, `migrated_${p.id}.lmvp`, buf);
      if (BigInt(up.size) !== p.storedSize) throw new Error(`Migration size mismatch for pack ${p.id}`);

      await prisma.$transaction([
        prisma.backupPack.update({ where: { id: p.id }, data: { driveAccountId: dest.driveAccountId, driveFileId: up.fileId, driveMd5: up.md5, status: "HEALTHY" } }),
        prisma.backupPoolMember.update({ where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: dest.driveAccountId } }, data: { usedByBackupBytes: { increment: BigInt(up.size) } } }),
        prisma.backupPoolMember.update({ where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: drainAccountId } }, data: { usedByBackupBytes: { decrement: p.storedSize } } }),
      ]);
      await deleteDrivePack(drainAccountId, p.driveFileId).catch(() => {});
      moved++;
      await beat(Math.floor((moved / Math.max(1, packs.length)) * 100), { moved, total: packs.length });
    }
    await prisma.backupRun.update({ where: { id: run.id }, data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { moved } } });
    return;
  }

  if (run.kind === "GC") {
    const { chunksDeleted, packsDeleted, reclaimedBytes } = await runGcSweep(repo.id);
    await prisma.backupRun.update({ where: { id: run.id }, data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { chunksDeleted, packsDeleted, reclaimedBytes: reclaimedBytes.toString() } } });
    return;
  }

  throw new Error(`Unsupported backup run kind: ${run.kind}`);
}
