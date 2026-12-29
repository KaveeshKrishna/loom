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
import type { BackupPack, BackupRepository, BackupRun, Prisma } from "@prisma/client";
import { prisma, log, MEDIA_ROOT, TRASH_DIR, isIgnoredName, sourceVersionOf, publishChange } from "../common.js";
import { streamFastCdcChunks, sha256Buf } from "./chunker.js";
import { compressChunk, decompressChunk, decryptChunk, deriveKeyFromPassphrase, encryptChunk, serverBackupKek, unwrapDek } from "./codec.js";
import { encodeReedSolomon, encodeXorParity, reconstructReedSolomon, reconstructXorStripe } from "./erasure.js";
import { computeAccountHeadroom, selectDistinctAccounts, type PoolAccountCandidate } from "./placer.js";
import { decryptGDriveSecret, deleteDrivePack, downloadPackBuffer, ensureDriveFolder, putDriveResumableChunk, refreshQuota, startDriveResumableUpload, abortResumableUpload, statDrivePack, uploadPackBuffer } from "./gdrive.js";
import { buildAlignedLmencHeader, buildLmencStorageName, encryptLmencBlock, lmencCiphertextSize } from "./e2e-file.js";

const PACK_MAGIC = Buffer.from("LMVP01");

/** Linear-time wildcard matcher (ReDoS-immune). */
function globMatch(pat: string, str: string): boolean {
  type Tok = { k: "dir" | "any" | "star" | "q" } | { k: "ch"; c: string };
  const toks: Tok[] = [];
  for (let i = 0; i < pat.length; i++) {
    if (pat[i] === "*" && pat[i + 1] === "*") {
      if (pat[i + 2] === "/") {
        toks.push({ k: "dir" });
        i += 2;
      } else {
        toks.push({ k: "any" });
        i += 1;
      }
    } else if (pat[i] === "*") {
      toks.push({ k: "star" });
    } else if (pat[i] === "?") {
      toks.push({ k: "q" });
    } else {
      toks.push({ k: "ch", c: pat[i] });
    }
  }
  const n = str.length;
  const memo = new Map<number, boolean>();
  const dp = (ti: number, si: number): boolean => {
    if (ti === toks.length) return si === n;
    const key = ti * (n + 1) + si;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    const t = toks[ti];
    let ok = false;
    if (t.k === "any") {
      ok = dp(ti + 1, si) || (si < n && dp(ti, si + 1));
    } else if (t.k === "star") {
      ok = dp(ti + 1, si) || (si < n && str[si] !== "/" && dp(ti, si + 1));
    } else if (t.k === "dir") {
      if (dp(ti + 1, si)) ok = true;
      else {
        const slash = str.indexOf("/", si);
        if (slash !== -1) ok = dp(ti, slash + 1);
      }
    } else if (t.k === "q") {
      ok = si < n && str[si] !== "/" && dp(ti + 1, si + 1);
    } else if (t.k === "ch") {
      ok = si < n && str[si] === t.c && dp(ti + 1, si + 1);
    }
    memo.set(key, ok);
    return ok;
  };
  return dp(0, 0);
}

function matchesExclude(relPath: string, patterns: string[]): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  for (const raw of patterns) {
    const pat = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    if (!pat) continue;
    if (globMatch(pat, norm)) return true;
  }
  return false;
}

async function resolveRepoDek(repo: BackupRepository, payload: Record<string, unknown>, runId?: string): Promise<Buffer | null> {
  if (!repo.encryptionEnabled) return null;
  if (repo.encryptionKeyMode === "SERVER_MANAGED_WRAPPED" && repo.wrappedDekServerEnc) {
    return unwrapDek(repo.wrappedDekServerEnc, serverBackupKek());
  }
  let passphrase = "";
  if (typeof payload.passphraseEnc === "string" && payload.passphraseEnc) {
    passphrase = decryptGDriveSecret(payload.passphraseEnc, "backup-run-passphrase") ?? "";
  } else if (typeof payload.passphrase === "string") {
    passphrase = payload.passphrase;
  }
  if (runId && (payload.passphraseEnc || payload.passphrase)) {
    const cleaned = { ...payload };
    delete cleaned.passphrase;
    delete cleaned.passphraseEnc;
    await prisma.backupRun.update({ where: { id: runId }, data: { payload: cleaned as object } }).catch(() => {});
  }
  if (passphrase && repo.salt && repo.wrappedDekPassphraseEnc) {
    try {
      return unwrapDek(repo.wrappedDekPassphraseEnc, deriveKeyFromPassphrase(passphrase, repo.salt));
    } catch {
      throw new Error("Incorrect vault passphrase or recovery key. Please verify and try again.");
    }
  }
  throw new Error("Backup vault is passphrase-locked. Provide the passphrase to run this operation.");
}

async function decUsedBackupBytes(repoId: string, driveAccountId: string, amount: bigint): Promise<void> {
  if (amount <= BigInt(0)) return;
  await prisma.$executeRaw`
    UPDATE "backup_pool_members"
    SET "usedByBackupBytes" = GREATEST(0, "usedByBackupBytes" - ${amount})
    WHERE "repositoryId" = ${repoId} AND "driveAccountId" = ${driveAccountId}
  `.catch(() => {});
}

async function realpathInsideMedia(absPath: string, mediaResolved: string): Promise<void> {
  let probe = absPath;
  while (probe !== mediaResolved && probe !== path.dirname(probe)) {
    const real = await fs.realpath(probe).catch(() => null);
    if (real !== null) {
      if (real !== mediaResolved && !real.startsWith(mediaResolved + path.sep)) {
        throw new Error(`Unsafe restore path (symlink escapes media root): ${path.relative(mediaResolved, absPath)}`);
      }
      return;
    }
    probe = path.dirname(probe);
  }
}

async function indexRestoredFile(relPath: string, size: number, mtime: Date, isDir: boolean): Promise<string | null> {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!norm) return null;
  const parts = norm.split("/");
  let curRel = "";
  const limit = isDir ? parts.length : parts.length - 1;
  for (let i = 0; i < limit; i++) {
    const parentPath = curRel;
    curRel = curRel ? `${curRel}/${parts[i]}` : parts[i];
    const existing = await prisma.fileNode.findFirst({ where: { relativePath: curRel, inTrash: false }, select: { id: true } });
    if (!existing) {
      await prisma.fileNode.create({
        data: { name: parts[i], relativePath: curRel, parentPath, type: "DIRECTORY", inTrash: false },
      });
    }
  }
  if (isDir) {
    const dir = await prisma.fileNode.findFirst({ where: { relativePath: norm, inTrash: false }, select: { id: true } });
    return dir?.id ?? null;
  }
  const name = parts[parts.length - 1];
  const parentPath = norm.includes("/") ? norm.slice(0, norm.lastIndexOf("/")) : "";
  const sv = sourceVersionOf(size, Math.floor(mtime.getTime()));
  const existing = await prisma.fileNode.findFirst({ where: { relativePath: norm, inTrash: false }, select: { id: true } });
  if (existing) {
    const updated = await prisma.fileNode.update({
      where: { id: existing.id },
      data: { name, parentPath, type: "FILE", size: BigInt(size), modifiedAt: mtime, sourceVersion: sv, inTrash: false, contentIdentityId: null, browserCompatible: null },
      select: { id: true },
    });
    return updated.id;
  }
  const created = await prisma.fileNode.create({
    data: { name, relativePath: norm, parentPath, type: "FILE", size: BigInt(size), modifiedAt: mtime, sourceVersion: sv, inTrash: false },
    select: { id: true },
  });
  return created.id;
}

function commonParentDir(paths: string[]): string {
  if (paths.length === 0) return "";
  const split = paths.map((p) => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").split("/").filter(Boolean));
  if (split.length === 1) {
    return split[0].length > 1 ? split[0].slice(0, -1).join("/") : "";
  }
  const first = split[0];
  let idx = 0;
  while (idx < first.length - 1 && split.every((s) => idx < s.length - 1 && s[idx] === first[idx])) {
    idx++;
  }
  return first.slice(0, idx).join("/");
}

async function restoreDrainingMemberState(repoId: string, payload: Record<string, unknown>): Promise<void> {
  const drainAccountId = typeof payload.driveAccountId === "string" ? payload.driveAccountId : "";
  if (!drainAccountId) return;
  const prevState = payload.previousMemberState === "OFFLINE" ? "OFFLINE" : "ACTIVE";
  await prisma.backupPoolMember
    .updateMany({
      where: { repositoryId: repoId, driveAccountId: drainAccountId, state: "DRAINING" },
      data: { state: prevState },
    })
    .catch(() => {});
}

function guessMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const map: Record<string, string> = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif", ".heic": "image/heic", ".avif": "image/avif", ".svg": "image/svg+xml",
    ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska", ".avi": "video/x-msvideo",
    ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".flac": "audio/flac", ".ogg": "audio/ogg", ".opus": "audio/opus",
    ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json", ".csv": "text/csv", ".html": "text/html", ".xml": "application/xml",
    ".zip": "application/zip", ".gz": "application/gzip", ".7z": "application/x-7z-compressed",
    ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  };
  return map[ext] ?? "application/octet-stream";
}

async function loadPoolCandidates(repositoryId: string, refreshLive = true): Promise<(PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null })[]> {
  const members = await prisma.backupPoolMember.findMany({
    where: { repositoryId },
    include: { driveAccount: true },
  });
  // Aggregate usage AND strictest reserve/backup caps across ALL Vaults sharing each Drive account
  // so no single Vault can exceed a user's configured Gmail reserve or cap globally.
  const accountIds = members.map((m) => m.driveAccountId);
  const allMembersForAccounts =
    accountIds.length > 0
      ? await prisma.backupPoolMember.findMany({
          where: { driveAccountId: { in: accountIds } },
          select: { driveAccountId: true, usedByBackupBytes: true, keepFreeBytes: true, maxBackupBytes: true, maxBackupPercent: true },
        })
      : [];
  const globalUsedMap = new Map<string, bigint>();
  const globalKeepFreeMap = new Map<string, bigint>();
  const globalMaxBytesMap = new Map<string, bigint | null>();
  const globalMaxPctMap = new Map<string, number | null>();
  for (const gm of allMembersForAccounts) {
    globalUsedMap.set(gm.driveAccountId, (globalUsedMap.get(gm.driveAccountId) ?? BigInt(0)) + gm.usedByBackupBytes);
    const prevKeep = globalKeepFreeMap.get(gm.driveAccountId) ?? BigInt(0);
    if (gm.keepFreeBytes > prevKeep) globalKeepFreeMap.set(gm.driveAccountId, gm.keepFreeBytes);
    if (gm.maxBackupBytes !== null) {
      const prevMax = globalMaxBytesMap.get(gm.driveAccountId) ?? null;
      if (prevMax === null || gm.maxBackupBytes < prevMax) globalMaxBytesMap.set(gm.driveAccountId, gm.maxBackupBytes);
    }
    if (gm.maxBackupPercent !== null) {
      const prevPct = globalMaxPctMap.get(gm.driveAccountId) ?? null;
      if (prevPct === null || gm.maxBackupPercent < prevPct) globalMaxPctMap.set(gm.driveAccountId, gm.maxBackupPercent);
    }
  }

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
      globalUsedByBackupBytes: globalUsedMap.get(m.driveAccountId) ?? m.usedByBackupBytes,
      keepFreeBytes: globalKeepFreeMap.get(m.driveAccountId) ?? m.keepFreeBytes,
      maxBackupBytes: globalMaxBytesMap.get(m.driveAccountId) ?? m.maxBackupBytes,
      maxBackupPercent: globalMaxPctMap.get(m.driveAccountId) ?? m.maxBackupPercent,
      uploadedBytes24h: m.driveAccount.uploadedBytes24h,
      uploadedWindowResetAt: m.driveAccount.uploadedWindowResetAt,
      priority: m.priority,
      driveBackupFolderId: m.driveBackupFolderId,
    });
  }
  return out;
}

async function fetchChunksBySha(repositoryId: string, hashes: string[]) {
  const unique = [...new Set(hashes)];
  const map = new Map<string, Awaited<ReturnType<typeof prisma.backupChunk.findMany>>[number]>();
  for (let i = 0; i < unique.length; i += 1000) {
    const slice = unique.slice(i, i + 1000);
    const rows = await prisma.backupChunk.findMany({ where: { repositoryId, sha256: { in: slice } } });
    for (const r of rows) map.set(r.sha256, r);
  }
  return map;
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
  out: { rel: string; parent: string; name: string; isDir: boolean; size: number; mtimeMs: number; mode: number }[]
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
      out.push({ rel, parent: rootRel, name: e.name, isDir: true, size: 0, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 });
      await walkMedia(rel, excludePatterns, out);
    } else if (st.isFile()) {
      out.push({ rel, parent: rootRel, name: e.name, isDir: false, size: st.size, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 });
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
      dest.globalUsedByBackupBytes = (dest.globalUsedByBackupBytes ?? BigInt(0)) + BigInt(up.size);
      dest.quotaUsedBytes += BigInt(up.size);

      try {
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
        }, { timeout: 30_000 });
      } catch (err) {
        await deleteDrivePack(dest.driveAccountId, up.fileId).catch(() => {});
        throw err;
      }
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
      let up1: { fileId: string; size: number; md5?: string | null } | null = null;
      let up2: { fileId: string; size: number; md5?: string | null } | null = null;
      try {
        up1 = await uploadPackBuffer(d1.driveAccountId, f1, `${packName}.0`, pack.buffer, bandwidthBps);
        up2 = await uploadPackBuffer(d2.driveAccountId, f2, `${packName}.1`, pack.buffer, bandwidthBps);
        const u1 = up1;
        const u2 = up2;
        await prisma.$transaction(async (tx) => {
          const p1 = await tx.backupPack.create({
            data: { repositoryId: repo.id, stripeId: stripe.id, role: "DATA", shardIndex: 0, driveAccountId: d1.driveAccountId, driveFileId: u1.fileId, driveMd5: u1.md5 ?? null, rawSize: BigInt(pack.rawSize), storedSize: BigInt(u1.size), chunkCount: pack.chunks.length },
          });
          await tx.backupPack.create({
            data: { repositoryId: repo.id, stripeId: stripe.id, role: "MIRROR", shardIndex: 1, driveAccountId: d2.driveAccountId, driveFileId: u2.fileId, driveMd5: u2.md5 ?? null, rawSize: BigInt(pack.rawSize), storedSize: BigInt(u2.size), chunkCount: pack.chunks.length },
          });
          await tx.backupPoolMember.update({ where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: d1.driveAccountId } }, data: { usedByBackupBytes: { increment: BigInt(u1.size) } } });
          await tx.backupPoolMember.update({ where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: d2.driveAccountId } }, data: { usedByBackupBytes: { increment: BigInt(u2.size) } } });
          for (const ch of pack.chunks) {
            await tx.backupChunk.upsert({
              where: { repositoryId_sha256: { repositoryId: repo.id, sha256: ch.sha256 } },
              update: { packId: p1.id, packOffset: ch.offset, packLength: ch.length, nonce: ch.nonceHex },
              create: { repositoryId: repo.id, sha256: ch.sha256, rawSize: ch.rawSize, storedSize: ch.storedSize, compression: ch.compression, packId: p1.id, packOffset: ch.offset, packLength: ch.length, nonce: ch.nonceHex },
            });
          }
        }, { timeout: 30_000 });
        uploadedBytes += u1.size + u2.size;
        d1.usedByBackupBytes += BigInt(u1.size);
        d1.globalUsedByBackupBytes = (d1.globalUsedByBackupBytes ?? BigInt(0)) + BigInt(u1.size);
        d1.quotaUsedBytes += BigInt(u1.size);
        d2.usedByBackupBytes += BigInt(u2.size);
        d2.globalUsedByBackupBytes = (d2.globalUsedByBackupBytes ?? BigInt(0)) + BigInt(u2.size);
        d2.quotaUsedBytes += BigInt(u2.size);
      } catch (err) {
        if (up1) await deleteDrivePack(d1.driveAccountId, up1.fileId).catch(() => {});
        if (up2) await deleteDrivePack(d2.driveAccountId, up2.fileId).catch(() => {});
        await prisma.backupStripe.delete({ where: { id: stripe.id } }).catch(() => {});
        throw err;
      }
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

  const uploadedForRollback: { accountId: string; fileId: string }[] = [];
  const committedPackIds: string[] = [];
  const committedIncrements: { accountId: string; size: bigint }[] = [];
  const allStripeChunkHashes = [...new Set(packs.flatMap((p) => p.chunks.map((c) => c.sha256)))];
  const priorChunks =
    allStripeChunkHashes.length > 0
      ? await fetchChunksBySha(repo.id, allStripeChunkHashes)
      : new Map<string, Awaited<ReturnType<typeof prisma.backupChunk.findMany>>[number]>();
  try {
    // Upload data shards
    for (let i = 0; i < packs.length; i++) {
      const dest = targets[i];
      const pack = packs[i];
      const folderId = await ensureBackupFolderForMember(repo, dest as PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null });
      const up = await uploadPackBuffer(dest.driveAccountId, folderId, `stripe_${stripe.id}_d${i}.lmvp`, pack.buffer, bandwidthBps);
      uploadedForRollback.push({ accountId: dest.driveAccountId, fileId: up.fileId });

      const createdPack = await prisma.$transaction(async (tx) => {
        const cp = await tx.backupPack.create({
          data: { repositoryId: repo.id, stripeId: stripe.id, role: "DATA", shardIndex: i, driveAccountId: dest.driveAccountId, driveFileId: up.fileId, driveMd5: up.md5, rawSize: BigInt(pack.rawSize), storedSize: BigInt(up.size), chunkCount: pack.chunks.length },
        });
        await tx.backupPoolMember.update({ where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: dest.driveAccountId } }, data: { usedByBackupBytes: { increment: BigInt(up.size) } } });
        for (const ch of pack.chunks) {
          await tx.backupChunk.upsert({
            where: { repositoryId_sha256: { repositoryId: repo.id, sha256: ch.sha256 } },
            update: { packId: cp.id, packOffset: ch.offset, packLength: ch.length, nonce: ch.nonceHex },
            create: { repositoryId: repo.id, sha256: ch.sha256, rawSize: ch.rawSize, storedSize: ch.storedSize, compression: ch.compression, packId: cp.id, packOffset: ch.offset, packLength: ch.length, nonce: ch.nonceHex },
          });
        }
        return cp;
      }, { timeout: 30_000 });
      committedPackIds.push(createdPack.id);
      committedIncrements.push({ accountId: dest.driveAccountId, size: BigInt(up.size) });
      uploadedBytes += up.size;
      dest.usedByBackupBytes += BigInt(up.size);
      dest.globalUsedByBackupBytes = (dest.globalUsedByBackupBytes ?? BigInt(0)) + BigInt(up.size);
      dest.quotaUsedBytes += BigInt(up.size);
    }

    // Upload parity shards
    for (let p = 0; p < parityShards.length; p++) {
      const dest = targets[packs.length + p];
      const buf = parityShards[p];
      const folderId = await ensureBackupFolderForMember(repo, dest as PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null });
      const up = await uploadPackBuffer(dest.driveAccountId, folderId, `stripe_${stripe.id}_p${p}.lmvp`, buf, bandwidthBps);
      uploadedForRollback.push({ accountId: dest.driveAccountId, fileId: up.fileId });

      const createdParity = await prisma.$transaction(async (tx) => {
        const cp = await tx.backupPack.create({
          data: { repositoryId: repo.id, stripeId: stripe.id, role: "PARITY", shardIndex: packs.length + p, driveAccountId: dest.driveAccountId, driveFileId: up.fileId, driveMd5: up.md5, rawSize: BigInt(buf.length), storedSize: BigInt(up.size), chunkCount: 0 },
        });
        await tx.backupPoolMember.update({ where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: dest.driveAccountId } }, data: { usedByBackupBytes: { increment: BigInt(up.size) } } });
        return cp;
      }, { timeout: 30_000 });
      committedPackIds.push(createdParity.id);
      committedIncrements.push({ accountId: dest.driveAccountId, size: BigInt(up.size) });
      uploadedBytes += up.size;
      dest.usedByBackupBytes += BigInt(up.size);
      dest.globalUsedByBackupBytes = (dest.globalUsedByBackupBytes ?? BigInt(0)) + BigInt(up.size);
      dest.quotaUsedBytes += BigInt(up.size);
    }
  } catch (err) {
    for (const u of uploadedForRollback) {
      await deleteDrivePack(u.accountId, u.fileId).catch(() => {});
    }
    if (committedPackIds.length > 0) {
      // Restore any chunks that existed before this stripe rather than deleting them,
      // and delete only brand-new chunks pointing to the rolled-back packs.
      for (const prior of priorChunks.values()) {
        if (prior.packId && committedPackIds.includes(prior.packId)) continue;
        await prisma.backupChunk
          .updateMany({
            where: { id: prior.id, packId: { in: committedPackIds } },
            data: { packId: prior.packId, packOffset: prior.packOffset, packLength: prior.packLength, nonce: prior.nonce },
          })
          .catch(() => {});
      }
      await prisma.backupChunk.deleteMany({ where: { packId: { in: committedPackIds } } }).catch(() => {});
      await prisma.backupPack.deleteMany({ where: { id: { in: committedPackIds } } }).catch(() => {});
    }
    for (const inc of committedIncrements) {
      await decUsedBackupBytes(repo.id, inc.accountId, inc.size).catch(() => {});
    }
    await prisma.backupStripe.delete({ where: { id: stripe.id } }).catch(() => {});
    throw err;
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
  const [snap, packs] = await Promise.all([
    prisma.backupSnapshot.findUniqueOrThrow({ where: { id: snapshotId } }),
    prisma.backupPack.findMany({ where: { repositoryId: repo.id } }),
  ]);

  const jsonParts: string[] = [
    `{"format":"loomvault-manifest-v1","repository":${JSON.stringify({
      id: repo.id,
      name: repo.name,
      redundancyMode: repo.redundancyMode,
      dataShards: repo.dataShards,
      parityShards: repo.parityShards,
      encryptionEnabled: repo.encryptionEnabled,
      salt: repo.salt,
      wrappedDekPassphraseEnc: repo.wrappedDekPassphraseEnc,
    })},"snapshot":${JSON.stringify({
      id: snap.id,
      createdAt: snap.createdAt.toISOString(),
      fileCount: snap.fileCount,
      rawBytes: snap.rawBytes.toString(),
    })},"entries":[`,
  ];

  let entryCursor: string | undefined;
  let firstEntry = true;
  while (true) {
    const batch = await prisma.backupSnapshotEntry.findMany({
      where: { snapshotId },
      orderBy: { id: "asc" },
      take: 500,
      ...(entryCursor ? { cursor: { id: entryCursor }, skip: 1 } : {}),
    });
    if (batch.length === 0) break;
    for (const e of batch) {
      jsonParts.push(
        `${firstEntry ? "" : ","}${JSON.stringify({
          relativePath: e.relativePath,
          type: e.type,
          size: e.size.toString(),
          modifiedAt: e.modifiedAt?.toISOString() ?? null,
          sha256: e.sha256,
          chunkHashes: e.chunkHashes,
        })}`
      );
      firstEntry = false;
    }
    entryCursor = batch[batch.length - 1].id;
  }

  jsonParts.push(
    `],"packs":${JSON.stringify(
      packs.map((p) => ({
        id: p.id,
        stripeId: p.stripeId,
        role: p.role,
        shardIndex: p.shardIndex,
        driveAccountId: p.driveAccountId,
        driveFileId: p.driveFileId,
        storedSize: p.storedSize.toString(),
        rawSize: p.rawSize.toString(),
      }))
    )},"chunks":[`
  );

  let chunkCursor: string | undefined;
  let firstChunk = true;
  while (true) {
    const batch = await prisma.backupChunk.findMany({
      where: { repositoryId: repo.id },
      orderBy: { id: "asc" },
      take: 1000,
      ...(chunkCursor ? { cursor: { id: chunkCursor }, skip: 1 } : {}),
    });
    if (batch.length === 0) break;
    for (const c of batch) {
      jsonParts.push(
        `${firstChunk ? "" : ","}${JSON.stringify({
          sha256: c.sha256,
          rawSize: c.rawSize,
          storedSize: c.storedSize,
          compression: c.compression,
          packId: c.packId,
          packOffset: c.packOffset,
          packLength: c.packLength,
          nonce: c.nonce,
        })}`
      );
      firstChunk = false;
    }
    chunkCursor = batch[batch.length - 1].id;
  }
  jsonParts.push("]}");

  let payload = Buffer.from(jsonParts.join(""), "utf8");
  jsonParts.length = 0;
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
  const manifestFileIds: { accountId: string; fileId: string; size: number }[] = [];
  for (const m of eligible) {
    const hr = computeAccountHeadroom(m);
    if (hr.availableBytes < BigInt(payload.length)) continue;
    try {
      const folderId = await ensureBackupFolderForMember(repo, m);
      const up = await uploadPackBuffer(m.driveAccountId, folderId, `manifest_${snapshotId}.json${dek ? ".enc" : ""}`, payload);
      await prisma.backupPoolMember
        .update({
          where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: m.driveAccountId } },
          data: { usedByBackupBytes: { increment: BigInt(up.size) } },
        })
        .catch(() => {});
      m.usedByBackupBytes += BigInt(up.size);
      m.globalUsedByBackupBytes = (m.globalUsedByBackupBytes ?? BigInt(0)) + BigInt(up.size);
      m.quotaUsedBytes += BigInt(up.size);
      syncedAccountIds.push(m.driveAccountId);
      manifestFileIds.push({ accountId: m.driveAccountId, fileId: up.fileId, size: up.size });
    } catch (err) {
      log("WARN", `Manifest quorum sync failed on ${m.label}`, { error: String(err) });
    }
  }
  await prisma.backupSnapshot.update({
    where: { id: snapshotId },
    data: { manifestDriveIds: syncedAccountIds, manifestFileIds },
  });
  return syncedAccountIds;
}

async function downloadVerifiedPack(pack: { driveAccountId: string; driveFileId: string; storedSize: bigint; driveMd5: string | null }): Promise<Buffer> {
  const buf = await downloadPackBuffer(pack.driveAccountId, pack.driveFileId);
  if (BigInt(buf.length) !== pack.storedSize) {
    throw new Error(`Pack size mismatch for ${pack.driveFileId} (expected ${pack.storedSize}, got ${buf.length})`);
  }
  if (pack.driveMd5) {
    const md5 = crypto.createHash("md5").update(buf).digest("hex");
    if (md5 !== pack.driveMd5.toLowerCase()) {
      throw new Error(`Pack MD5 mismatch for ${pack.driveFileId}`);
    }
  }
  return buf;
}

async function readPackWithRecovery(packId: string): Promise<Buffer> {
  const pack = await prisma.backupPack.findUniqueOrThrow({ where: { id: packId } });
  let primaryErr: unknown = new Error(`Pack ${pack.id} is marked ${pack.status}`);
  if (pack.status === "HEALTHY") {
    try {
      return await downloadVerifiedPack(pack);
    } catch (err) {
      primaryErr = err;
    }
  }
  if (!pack.stripeId) throw primaryErr;
  const stripe = await prisma.backupStripe.findUnique({ where: { id: pack.stripeId }, include: { packs: true } });
  if (!stripe) throw primaryErr;

  if (stripe.redundancyMode === "MIRROR_2X") {
    const peers = stripe.packs.filter((p) => p.id !== pack.id).sort((a, b) => (a.status === "HEALTHY" ? -1 : 1) - (b.status === "HEALTHY" ? -1 : 1));
    for (const peer of peers) {
      try {
        return await downloadVerifiedPack(peer);
      } catch (err) {
        primaryErr = err;
      }
    }
    throw primaryErr;
  }

  const dataPacks = stripe.packs.filter((p) => p.role === "DATA").sort((a, b) => a.shardIndex - b.shardIndex);
  const parityPacks = stripe.packs.filter((p) => p.role === "PARITY").sort((a, b) => a.shardIndex - b.shardIndex);
  const tryRead = async (p: typeof pack): Promise<Buffer | null> => {
    if (p.id === pack.id || p.status !== "HEALTHY") return null;
    return downloadVerifiedPack(p).catch(() => null);
  };
  const dataBufs: (Buffer | null)[] = [];
  for (const dp of dataPacks) dataBufs.push(await tryRead(dp));
  const parityBufs: (Buffer | null)[] = [];
  for (const pp of parityPacks) parityBufs.push(await tryRead(pp));
  const origLens = dataPacks.map((dp) => Number(dp.storedSize));
  const shardSize = Number(stripe.shardSizeBytes);

  if (stripe.redundancyMode === "XOR_PARITY") {
    const rec = reconstructXorStripe(dataBufs, parityBufs[0] ?? null, origLens, shardSize);
    if (pack.role === "PARITY") return encodeXorParity(rec).parity;
    const idx = dataPacks.findIndex((p) => p.id === pack.id);
    if (idx < 0) throw new Error(`Pack ${pack.id} missing from XOR stripe data shards`);
    return rec[idx];
  }
  const rec = reconstructReedSolomon([...dataBufs, ...parityBufs], stripe.dataShards, stripe.parityShards, origLens, shardSize);
  if (pack.role === "PARITY") {
    const pIdx = parityPacks.findIndex((p) => p.id === pack.id);
    if (pIdx < 0) throw new Error(`Pack ${pack.id} missing from Reed-Solomon stripe parity shards`);
    return rec.parityShards[pIdx];
  }
  const idx = dataPacks.findIndex((p) => p.id === pack.id);
  if (idx < 0) throw new Error(`Pack ${pack.id} missing from Reed-Solomon stripe data shards`);
  return rec.dataShards[idx];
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
        `Media storage appears unmounted or empty (0 entries on disk, ${indexed.toLocaleString()} indexed files). Remount the drive on the host before running backups or restores.`
      );
    }
  }
}

async function waitIfPausedOrCancelled(runId: string): Promise<"continue" | "cancelled"> {
  let wasPaused = false;
  while (true) {
    const r = await prisma.backupRun.findUnique({ where: { id: runId }, select: { status: true } });
    if (!r || r.status === "CANCELLED") return "cancelled";
    if (r.status !== "PAUSED") {
      if (wasPaused || r.status === "PENDING") {
        await prisma.backupRun
          .updateMany({ where: { id: runId, status: { in: ["PENDING", "PAUSED"] } }, data: { status: "RUNNING", heartbeatAt: new Date() } })
          .catch(() => {});
      }
      return "continue";
    }
    wasPaused = true;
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
  const liveSnaps = await prisma.backupSnapshot.findMany({
    where: { repositoryId: repoId, status: { in: ["COMPLETE", "DEGRADED", "BUILDING"] } },
    select: { id: true },
  });
  const liveHashes = new Set<string>();
  for (const s of liveSnaps) {
    let cursor: string | undefined;
    while (true) {
      const entries = await prisma.backupSnapshotEntry.findMany({
        where: { snapshotId: s.id, type: "FILE" },
        select: { id: true, chunkHashes: true },
        orderBy: { id: "asc" },
        take: 500,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (entries.length === 0) break;
      for (const e of entries) {
        for (const ref of (e.chunkHashes as { h: string }[]) ?? []) liveHashes.add(ref.h);
      }
      cursor = entries[entries.length - 1].id;
    }
  }

  // Delete unreferenced chunks in bounded batches (avoid PG parameter limits).
  let chunksDeleted = 0;
  let chunkCursor: string | undefined;
  const deadChunkIds: string[] = [];
  while (true) {
    const batch = await prisma.backupChunk.findMany({
      where: { repositoryId: repoId },
      select: { id: true, sha256: true },
      orderBy: { id: "asc" },
      take: 1000,
      ...(chunkCursor ? { cursor: { id: chunkCursor }, skip: 1 } : {}),
    });
    if (batch.length === 0) break;
    for (const c of batch) if (!liveHashes.has(c.sha256)) deadChunkIds.push(c.id);
    chunkCursor = batch[batch.length - 1].id;
  }
  for (let i = 0; i < deadChunkIds.length; i += 500) {
    const slice = deadChunkIds.slice(i, i + 500);
    const res = await prisma.backupChunk.deleteMany({ where: { id: { in: slice } } });
    chunksDeleted += res.count;
  }

  // Stripe-aware pack sweep:
  //  - Standalone (no stripeId) DATA packs with 0 chunks are deleted directly.
  //  - Striped packs (DATA + PARITY + MIRROR) are deleted together ONLY when ALL DATA packs in that stripe have 0 chunks.
  let packsDeleted = 0;
  let reclaimedBytes = BigInt(0);
  const standaloneEmpty: BackupPack[] = await prisma.backupPack.findMany({
    where: { repositoryId: repoId, stripeId: null, chunks: { none: {} } },
  });
  for (const ep of standaloneEmpty) {
    await deleteDrivePack(ep.driveAccountId, ep.driveFileId).catch(() => {});
    await decUsedBackupBytes(repoId, ep.driveAccountId, ep.storedSize);
    await prisma.backupPack.delete({ where: { id: ep.id } });
    reclaimedBytes += ep.storedSize;
    packsDeleted++;
  }

  const stripes = await prisma.backupStripe.findMany({
    where: { repositoryId: repoId },
    include: { packs: { include: { _count: { select: { chunks: true } } } } },
  });
  for (const st of stripes) {
    const dataPacks = st.packs.filter((p) => p.role === "DATA");
    const allDataEmpty = dataPacks.every((p) => p._count.chunks === 0);
    if (!allDataEmpty) continue;
    for (const p of st.packs) {
      await deleteDrivePack(p.driveAccountId, p.driveFileId).catch(() => {});
      await decUsedBackupBytes(repoId, p.driveAccountId, p.storedSize);
      await prisma.backupPack.delete({ where: { id: p.id } });
      reclaimedBytes += p.storedSize;
      packsDeleted++;
    }
    await prisma.backupStripe.delete({ where: { id: st.id } }).catch(() => {});
  }

  // Delete tracked manifest files for PRUNED snapshots and decrement member usage cleanly.
  const prunedSnaps = await prisma.backupSnapshot.findMany({
    where: { repositoryId: repoId, status: "PRUNED" },
    select: { id: true, manifestFileIds: true },
  });
  for (const ps of prunedSnaps) {
    const files = Array.isArray(ps.manifestFileIds) ? (ps.manifestFileIds as { accountId: string; fileId: string; size?: number }[]) : [];
    if (files.length === 0) continue;
    for (const mf of files) {
      if (!mf?.accountId || !mf?.fileId) continue;
      let sz = typeof mf.size === "number" && mf.size > 0 ? BigInt(mf.size) : BigInt(0);
      if (sz === BigInt(0)) {
        const st = await statDrivePack(mf.accountId, mf.fileId).catch(() => null);
        if (st?.size) sz = BigInt(st.size);
      }
      const deleted = await deleteDrivePack(mf.accountId, mf.fileId).then(() => true, () => false);
      if (deleted && sz > BigInt(0)) {
        await decUsedBackupBytes(repoId, mf.accountId, sz);
        reclaimedBytes += sz;
      }
    }
    await prisma.backupSnapshot.update({ where: { id: ps.id }, data: { manifestFileIds: [] } }).catch(() => {});
  }

  return { chunksDeleted, packsDeleted, reclaimedBytes };
}

export async function runBackupJob(run: BackupRun): Promise<{ skippedNoChanges?: boolean } | void> {
  const repo = await prisma.backupRepository.findUniqueOrThrow({ where: { id: run.repositoryId } });
  const payload = (run.payload ?? {}) as Record<string, unknown>;
  const startedAt = Date.now();
  const beat = async (progress: number, stats: Record<string, unknown>) => {
    await prisma.backupRun.update({ where: { id: run.id }, data: { progress, stats: stats as object, heartbeatAt: new Date() } }).catch(() => {});
  };

  if (run.kind === "BACKUP") {
    await assertMediaMounted();
    const dek = await resolveRepoDek(repo, payload, run.id);
    const policy = run.policyId ? await prisma.backupPolicy.findUnique({ where: { id: run.policyId } }) : null;
    const includePaths = (policy?.includePaths as string[] | undefined) ?? (payload.includePaths as string[] | undefined) ?? [];
    const excludePatterns = (policy?.excludePatterns as string[] | undefined) ?? [".LoomTrash/**", ".tmp-upload/**", "**/.loom-tmp-*"];
    const bandwidthBps = policy?.bandwidthLimitMbps ? policy.bandwidthLimitMbps * 1024 * 1024 : 0;

    const candidates = await loadPoolCandidates(repo.id, true);
    const activeEligible = candidates.filter((c) => computeAccountHeadroom(c).eligible);
    const minRequired =
      repo.redundancyMode === "NONE" ? 1 : repo.redundancyMode === "MIRROR_2X" ? 2 : repo.redundancyMode === "XOR_PARITY" ? 2 : 1 + Math.max(1, repo.parityShards);
    const fullWidth =
      repo.redundancyMode === "NONE"
        ? 1
        : repo.redundancyMode === "MIRROR_2X"
          ? 2
          : Math.max(1, repo.dataShards) + (repo.redundancyMode === "XOR_PARITY" ? 1 : Math.max(1, repo.parityShards));
    if (activeEligible.length < minRequired) {
      const reasons = candidates
        .map((c) => {
          const hr = computeAccountHeadroom(c);
          return `${c.label}: ${hr.eligible ? `${Math.round(Number(hr.availableBytes) / 1024 / 1024)} MiB free` : hr.reason}`;
        })
        .join("; ");
      throw new Error(
        `Vault "${repo.name}" (${repo.redundancyMode} ${repo.dataShards}+${repo.parityShards}) requires at least ${minRequired} active eligible Google Drive account(s), but only ${activeEligible.length} available.${reasons ? ` (${reasons})` : ""} Add another Drive in Vaults → Manage Pool, or downgrade redundancy.`
      );
    }
    const degradedPlacementWarning =
      activeEligible.length < fullWidth
        ? `Only ${activeEligible.length} of ${fullWidth} full-stripe Drive(s) are currently eligible; smaller stripes may be written or pause if more packs are needed.`
        : null;
    if (degradedPlacementWarning) {
      log("WARN", degradedPlacementWarning, { repoId: repo.id });
    }
    const prevSnap = await prisma.backupSnapshot.findFirst({
      where: { repositoryId: repo.id, ...(policy ? { policyId: policy.id } : {}), status: { in: ["COMPLETE", "DEGRADED"] } },
      orderBy: { createdAt: "desc" },
    });
    const prevMap = new Map<string, { type: "FILE" | "DIRECTORY"; sourceVersion: string | null; sha256: string | null; chunkHashes: unknown; fileMode: number | null }>();
    if (prevSnap) {
      let prevCursor: string | undefined;
      while (true) {
        const prevEntries = await prisma.backupSnapshotEntry.findMany({
          where: { snapshotId: prevSnap.id },
          orderBy: { id: "asc" },
          take: 500,
          ...(prevCursor ? { cursor: { id: prevCursor }, skip: 1 } : {}),
        });
        if (prevEntries.length === 0) break;
        for (const e of prevEntries) {
          prevMap.set(e.relativePath, {
            type: e.type === "DIRECTORY" ? "DIRECTORY" : "FILE",
            sourceVersion: e.sourceVersion,
            sha256: e.sha256,
            chunkHashes: e.chunkHashes,
            fileMode: e.fileMode,
          });
        }
        prevCursor = prevEntries[prevEntries.length - 1].id;
      }
    }

    const items: { rel: string; parent: string; name: string; isDir: boolean; size: number; mtimeMs: number; mode: number }[] = [];
    const missingPaths: string[] = [];
    const mediaResolved = path.resolve(MEDIA_ROOT);
    if (policy?.scopeMode === "SELECTED_FOLDERS") {
      if (includePaths.length === 0) {
        throw new Error("Policy scope is Specific folders, but no folders are selected.");
      }
      for (const p of includePaths) {
        const clean = p.trim().replace(/^\/+|\/+$/g, "");
        if (!clean) continue;
        const resolved = path.resolve(MEDIA_ROOT, clean);
        if (!resolved.startsWith(mediaResolved + path.sep)) {
          missingPaths.push(clean);
          continue;
        }
        await realpathInsideMedia(resolved, mediaResolved);
        const st = await fs.lstat(resolved).catch(() => null);
        if (!st || st.isSymbolicLink()) {
          missingPaths.push(clean);
          continue;
        }
        if (st.isDirectory()) {
          items.push({ rel: clean, parent: path.posix.dirname(clean) === "." ? "" : path.posix.dirname(clean), name: path.posix.basename(clean), isDir: true, size: 0, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 });
          await walkMedia(clean, excludePatterns, items);
        } else if (st.isFile()) {
          items.push({ rel: clean, parent: path.posix.dirname(clean) === "." ? "" : path.posix.dirname(clean), name: path.posix.basename(clean), isDir: false, size: st.size, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 });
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

    // Skip creating empty/duplicate snapshot & run entries when nothing changed since the previous snapshot.
    if (prevSnap) {
      let hasChanges = false;
      let matchedPrev = 0;
      const seenCur = new Set<string>();
      for (const it of items) {
        seenCur.add(it.rel);
        const prev = prevMap.get(it.rel);
        if (!prev) {
          hasChanges = true;
          break;
        }
        matchedPrev++;
        if (it.isDir) {
          if (prev.type !== "DIRECTORY") {
            hasChanges = true;
            break;
          }
        } else {
          const sv = sourceVersionOf(it.size, Math.floor(it.mtimeMs));
          if (prev.type !== "FILE" || prev.sourceVersion !== sv) {
            hasChanges = true;
            break;
          }
        }
      }
      if (!hasChanges && matchedPrev === prevMap.size && seenCur.size === prevMap.size) {
        const owners = await prisma.user.findMany({ where: { role: "OWNER", disabled: false }, select: { id: true } });
        const policyLabel = policy ? `policy "${policy.name}"` : "manual backup";
        const trigger = typeof payload.trigger === "string" ? payload.trigger : "manual";
        await prisma.$transaction([
          ...owners.map((o) =>
            prisma.notification.create({
              data: {
                userId: o.id,
                type: "BACKUP_NO_CHANGES",
                title: `No changes to back up: ${policy?.name ?? repo.name}`,
                message: `The ${trigger} backup for ${policyLabel} in vault "${repo.name}" found no added, modified, or deleted files since the last snapshot. No new snapshot or run entry was created.`,
              },
            })
          ),
          prisma.auditLog.create({
            data: {
              userId: run.requestedBy ?? owners[0]?.id ?? null,
              action: "BACKUP_SKIPPED_NO_CHANGES",
              details: { repositoryId: repo.id, policyId: policy?.id ?? null, trigger, previousSnapshotId: prevSnap.id },
            },
          }),
          prisma.backupRun.delete({ where: { id: run.id } }),
        ]);
        log("INFO", `Skipped no-change backup for ${policyLabel} in vault "${repo.name}"`);
        return { skippedNoChanges: true };
      }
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

    try {
      const seenPaths = new Set<string>();
      const knownChunkHashes = new Set<string>(
        (await prisma.backupChunk.findMany({ where: { repositoryId: repo.id }, select: { sha256: true } })).map((c) => c.sha256)
      );
      const pendingChunkHashes = new Set<string>();
      const entryBatch: Prisma.BackupSnapshotEntryCreateManyInput[] = [];
      const flushEntries = async () => {
        if (entryBatch.length === 0) return;
        await prisma.backupSnapshotEntry.createMany({ data: entryBatch.splice(0, entryBatch.length) });
      };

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
      const parityCount = repo.redundancyMode === "XOR_PARITY" ? 1 : repo.redundancyMode === "REED_SOLOMON" ? Math.max(1, repo.parityShards) : 0;

      const flushReady = async (force = false) => {
        while (readyPacks.length > 0) {
          const eligibleNow = candidates.filter((c) => computeAccountHeadroom(c).eligible).length;
          const effWidth =
            repo.redundancyMode === "NONE" || repo.redundancyMode === "MIRROR_2X"
              ? 1
              : Math.min(stripeWidth, Math.max(1, eligibleNow - parityCount));
          if (!force && readyPacks.length < effWidth) break;
          const batch = readyPacks.splice(0, Math.min(effWidth, readyPacks.length));
          const res = await flushStripe(repo, batch, candidates, bandwidthBps);
          uploadedBytes += res.uploadedBytes;
          for (const p of batch) for (const c of p.chunks) { knownChunkHashes.add(c.sha256); pendingChunkHashes.delete(c.sha256); }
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
      let lastCancelCheck = 0;

      for (const it of items) {
        if (Date.now() - lastCancelCheck > 1000) {
          lastCancelCheck = Date.now();
          if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") {
            await prisma.backupSnapshot.update({ where: { id: snapshot.id }, data: { status: "FAILED", completedAt: new Date() } });
            return;
          }
        }
        seenPaths.add(it.rel);
        if (it.isDir) {
          dirCount++;
          entryBatch.push({ snapshotId: snapshot.id, relativePath: it.rel, parentPath: it.parent, name: it.name, type: "DIRECTORY", size: BigInt(0), modifiedAt: new Date(it.mtimeMs), changeKind: prevMap.has(it.rel) ? "UNCHANGED" : "ADDED", fileMode: it.mode });
          if (entryBatch.length >= 200) await flushEntries();
          continue;
        }

        fileCount++;
        processedFiles++;
        rawBytes += BigInt(it.size);
        const sv = sourceVersionOf(it.size, Math.floor(it.mtimeMs));
        const prev = prevMap.get(it.rel);

        if (prev && prev.sourceVersion === sv) {
          unchangedCount++;
          dedupedBytes += BigInt(it.size);
          entryBatch.push({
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
            fileMode: it.mode,
          });
          if (entryBatch.length >= 200) await flushEntries();
          continue;
        }

        const fileHash = crypto.createHash("sha256");
        const chunkRefs: { h: string; s: number }[] = [];
        const fileChunksToCommit: PendingChunk[] = [];
        const filePendingHashes: string[] = [];
        let fileCompressedDelta = BigInt(0);
        let fileDedupedDelta = BigInt(0);
        let vanished = false;
        const stream = createReadStream(path.join(MEDIA_ROOT, it.rel));
        try {
          for await (const chunk of streamFastCdcChunks(stream, { minBytes: repo.chunkMinBytes, avgBytes: repo.chunkAvgBytes, maxBytes: repo.chunkMaxBytes })) {
            if (Date.now() - lastCancelCheck > 1000) {
              lastCancelCheck = Date.now();
              if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") {
                stream.destroy();
                await prisma.backupSnapshot.update({ where: { id: snapshot.id }, data: { status: "FAILED", completedAt: new Date() } });
                return;
              }
            }
            fileHash.update(chunk.data);
            chunkRefs.push({ h: chunk.sha256, s: chunk.rawSize });

            if (knownChunkHashes.has(chunk.sha256) || pendingChunkHashes.has(chunk.sha256) || filePendingHashes.includes(chunk.sha256)) {
              fileDedupedDelta += BigInt(chunk.rawSize);
              continue;
            }

            const comp = compressChunk(chunk.data, { codec: repo.compressionCodec, level: repo.compressionLevel, filename: it.name });
            fileCompressedDelta += BigInt(comp.data.length);
            let finalPayload = comp.data;
            let nonceHex: string | null = null;
            if (dek) {
              const enc = encryptChunk(comp.data, dek);
              finalPayload = enc.ciphertext;
              nonceHex = enc.nonceHex;
            }

            filePendingHashes.push(chunk.sha256);
            fileChunksToCommit.push({
              sha256: chunk.sha256,
              rawSize: chunk.rawSize,
              storedSize: comp.data.length,
              compression: comp.compression,
              nonceHex,
              payload: finalPayload,
            });
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            log("WARN", `File vanished during backup walk, skipping: ${it.rel}`);
            vanished = true;
          } else {
            throw err;
          }
        }
        if (vanished) {
          fileCount--;
          rawBytes -= BigInt(it.size);
          continue;
        }
        if (prev) modifiedCount++;
        else addedCount++;
        dedupedBytes += fileDedupedDelta;
        compressedBytes += fileCompressedDelta;
        for (const pc of fileChunksToCommit) {
          if (currentPackLen + pc.payload.length > repo.packTargetBytes && currentChunks.length > 0) {
            await sealCurrentPack(false);
          }
          pendingChunkHashes.add(pc.sha256);
          currentChunks.push(pc);
          currentPackLen += pc.payload.length;
        }

        entryBatch.push({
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
          fileMode: it.mode,
        });
        if (entryBatch.length >= 200) await flushEntries();

        const pct = totalFiles > 0 ? Math.min(92, Math.floor((processedFiles / totalFiles) * 90)) : 50;
        await beat(pct, { currentFile: it.rel, filesDone: processedFiles, filesTotal: totalFiles, rawBytes: rawBytes.toString(), dedupedBytes: dedupedBytes.toString(), uploadedBytes });
      }

      await flushEntries();
      await sealCurrentPack(true);

      let deletedCount = 0;
      for (const [k, v] of prevMap.entries()) {
        if (v.type === "FILE" && !seenPaths.has(k)) deletedCount++;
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
        data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { snapshotId: snapshot.id, fileCount, addedCount, modifiedCount, unchangedCount, deletedCount, prunedCount, rawBytes: rawBytes.toString(), dedupedBytes: dedupedBytes.toString(), compressedBytes: compressedBytes.toString(), uploadedBytes, durationMs, ...(degradedPlacementWarning ? { degradedPlacementWarning } : {}) } },
      });
      return;
    } catch (err) {
      await prisma.backupSnapshot.updateMany({ where: { id: snapshot.id, status: "BUILDING" }, data: { status: "FAILED", completedAt: new Date() } }).catch(() => {});
      throw err;
    }
  }

  if (run.kind === "RESTORE") {
    await assertMediaMounted();
    const dek = await resolveRepoDek(repo, payload, run.id);
    const snapshotId = String(payload.snapshotId ?? run.snapshotId ?? "");
    const targetSub = typeof payload.relativePath === "string" ? payload.relativePath.replace(/^\/+|\/+$/g, "") : "";
    const destRoot = typeof payload.destDir === "string" ? payload.destDir.replace(/^\/+|\/+$/g, "") : "";
    const replaceExisting = Boolean(payload.replaceExisting);
    const mediaResolved = path.resolve(MEDIA_ROOT);
    const targetBaseName = targetSub ? path.posix.basename(targetSub) : "";

    const entryWhere = {
      snapshotId,
      ...(targetSub ? { OR: [{ relativePath: targetSub }, { relativePath: { startsWith: targetSub + "/" } }] } : {}),
    };
    const totalEntries = await prisma.backupSnapshotEntry.count({ where: entryWhere });

    const packCache = new Map<string, Buffer>();
    const restoredPaths: string[] = [];
    const dirsToTouch: { abs: string; mtime: Date }[] = [];
    let restored = 0;
    let dirsRestored = 0;
    let skipped = 0;
    let lastCancelCheck = 0;
    let entryCursor: string | undefined;

    while (true) {
      const entries = await prisma.backupSnapshotEntry.findMany({
        where: entryWhere,
        orderBy: [{ relativePath: "asc" }, { id: "asc" }],
        take: 500,
        ...(entryCursor ? { cursor: { id: entryCursor }, skip: 1 } : {}),
      });
      if (entries.length === 0) break;
      entryCursor = entries[entries.length - 1].id;

      for (const e of entries) {
        if (Date.now() - lastCancelCheck > 1000) {
          lastCancelCheck = Date.now();
          if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") return;
        }
        // Fix destDir nesting: restoring folder `Photos` into `Restored` produces `Restored/Photos/...`.
        let relTarget = e.relativePath;
        if (destRoot) {
          if (targetSub) {
            const suffix = e.relativePath === targetSub ? "" : e.relativePath.slice(targetSub.length + 1);
            relTarget = suffix ? `${destRoot}/${targetBaseName}/${suffix}` : `${destRoot}/${targetBaseName}`;
          } else {
            relTarget = `${destRoot}/${e.relativePath}`;
          }
        }
        const absTarget = path.resolve(MEDIA_ROOT, relTarget);
        if (!absTarget.startsWith(mediaResolved + path.sep)) {
          throw new Error(`Unsafe restore path rejected: ${relTarget}`);
        }
        await realpathInsideMedia(absTarget, mediaResolved);

        if (e.type === "DIRECTORY") {
          await fs.mkdir(absTarget, { recursive: true });
          await indexRestoredFile(relTarget, 0, e.modifiedAt ?? new Date(), true);
          if (e.modifiedAt) dirsToTouch.push({ abs: absTarget, mtime: e.modifiedAt });
          restoredPaths.push(relTarget);
          dirsRestored++;
          continue;
        }
        await fs.mkdir(path.dirname(absTarget), { recursive: true });
        await realpathInsideMedia(path.dirname(absTarget), mediaResolved);

        const existingStat = await fs.lstat(absTarget).catch(() => null);
        if (existingStat?.isSymbolicLink()) {
          throw new Error(`Refusing to overwrite symlink at ${relTarget}`);
        }
        if (existingStat && replaceExisting) {
          const trashName = `restore-${Date.now()}-${crypto.randomBytes(3).toString("hex")}-${path.basename(absTarget)}`;
          await fs.mkdir(TRASH_DIR, { recursive: true });
          await fs.rename(absTarget, path.join(TRASH_DIR, trashName));
          // Create a real TrashItem record so replaced files appear cleanly in Loom's Trash UI.
          const oldNode = await prisma.fileNode.findFirst({ where: { relativePath: relTarget, inTrash: false } });
          if (oldNode) {
            const trashRel = `.LoomTrash/${trashName}`;
            const trashNode = await prisma.fileNode.update({
              where: { id: oldNode.id },
              data: { inTrash: true, relativePath: trashRel, parentPath: ".LoomTrash" },
            });
            await prisma.trashItem.create({
              data: {
                fileNodeId: trashNode.id,
                originalPath: relTarget,
                trashPath: trashName,
                deletedByUserId: run.requestedBy,
                expiresAt: new Date(Date.now() + 15 * 86_400_000),
              },
            });
          }
        } else if (existingStat) {
          skipped++;
          continue;
        }

        const tmpAbs = path.join(path.dirname(absTarget), `.loom-tmp-restore-${Date.now()}-${Math.random().toString(16).slice(2)}`);
        const ws = createWriteStream(tmpAbs, { flags: "wx" });
        const hasher = crypto.createHash("sha256");
        const refs = (e.chunkHashes as { h: string; s: number }[]) ?? [];
        const chunkMap = await fetchChunksBySha(repo.id, refs.map((r) => r.h));
        try {
          for (const ref of refs) {
            if (Date.now() - lastCancelCheck > 1000) {
              lastCancelCheck = Date.now();
              if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") {
                ws.destroy();
                await fs.rm(tmpAbs, { force: true }).catch(() => {});
                return;
              }
            }
            const chunkMeta = chunkMap.get(ref.h);
            if (!chunkMeta?.packId) throw new Error(`Chunk ${ref.h} has no pack assigned`);
            let packBuf = packCache.get(chunkMeta.packId);
            if (!packBuf) {
              packBuf = await readPackWithRecovery(chunkMeta.packId);
              if (packCache.size >= 2) packCache.clear();
              packCache.set(chunkMeta.packId, packBuf);
            }
            let chunkData = packBuf.subarray(chunkMeta.packOffset, chunkMeta.packOffset + chunkMeta.packLength);
            if (dek) {
              if (!chunkMeta.nonce) throw new Error(`Encrypted chunk ${ref.h} is missing nonce metadata`);
              chunkData = decryptChunk(chunkData, dek, chunkMeta.nonce);
            }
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
          if (typeof e.fileMode === "number" && e.fileMode > 0) {
            await fs.chmod(absTarget, e.fileMode).catch(() => {});
          }
          const mtime = e.modifiedAt ?? new Date();
          await fs.utimes(absTarget, mtime, mtime).catch(() => {});
          const nodeId = await indexRestoredFile(relTarget, Number(e.size), mtime, false);
          if (nodeId) {
            const sv = sourceVersionOf(Number(e.size), Math.floor(mtime.getTime()));
            await prisma.scanJob
              .create({ data: { type: "PROCESS_FILE", status: "PENDING", targetPath: relTarget, fileNodeId: nodeId, sourceVersion: sv } })
              .catch(() => {});
          }
        } catch (err) {
          ws.destroy();
          await fs.rm(tmpAbs, { force: true }).catch(() => {});
          throw err;
        }
        restoredPaths.push(relTarget);
        restored++;
        await beat(Math.min(99, Math.floor(((restored + dirsRestored + skipped) / Math.max(1, totalEntries)) * 100)), { restored, dirsRestored, skipped, currentFile: relTarget });
      }
    }

    // Restore directory modification times deepest-first.
    dirsToTouch.sort((a, b) => b.abs.length - a.abs.length);
    for (const d of dirsToTouch) {
      await fs.utimes(d.abs, d.mtime, d.mtime).catch(() => {});
    }

    const commonParent = commonParentDir(restoredPaths);
    const focusNames = [...new Set(restoredPaths.map((p) => {
      const rel = commonParent && p.startsWith(commonParent + "/") ? p.slice(commonParent.length + 1) : p;
      return rel.split("/")[0];
    }).filter(Boolean))].slice(0, 20);

    // Notify live browsers & scanner workers so restored files appear immediately in Loom!
    const changedDirs = [...new Set([commonParent, ...restoredPaths.map((p) => path.posix.dirname(p) === "." ? "" : path.posix.dirname(p))])];
    await publishChange(changedDirs);
    await prisma.$executeRaw`NOTIFY loom_jobs`.catch(() => {});

    await prisma.backupRun.update({
      where: { id: run.id },
      data: {
        status: "COMPLETED",
        progress: 100,
        completedAt: new Date(),
        stats: { restored, dirsRestored, skipped, commonParent, focusNames },
      },
    });
    return;
  }

  if (run.kind === "VERIFY" || run.kind === "SCRUB") {
    // Do NOT swallow passphrase-locked errors — fail cleanly without marking healthy packs CORRUPT!
    const dek = run.kind === "SCRUB" && repo.encryptionEnabled ? await resolveRepoDek(repo, payload, run.id) : null;
    const packs = await prisma.backupPack.findMany({ where: { repositoryId: repo.id } });
    let checked = 0;
    let healthy = 0;
    let bad = 0;
    let inconclusive = 0;
    for (const p of packs) {
      if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") return;
      checked++;
      try {
        const st = await statDrivePack(p.driveAccountId, p.driveFileId);
        const md5Mismatch = Boolean(p.driveMd5 && st.md5 && st.md5.toLowerCase() !== p.driveMd5.toLowerCase());
        if (!st.exists || (st.size !== undefined && BigInt(st.size) !== p.storedSize) || md5Mismatch) {
          bad++;
          await prisma.backupPack.update({ where: { id: p.id }, data: { status: st.exists ? "CORRUPT" : "MISSING" } });
        } else {
          if (run.kind === "SCRUB") {
            const buf = await downloadPackBuffer(p.driveAccountId, p.driveFileId);
            if (BigInt(buf.length) !== p.storedSize) throw new Error("CORRUPT:Size mismatch");
            if (p.driveMd5) {
              const md5 = crypto.createHash("md5").update(buf).digest("hex");
              if (md5 !== p.driveMd5.toLowerCase()) throw new Error("CORRUPT:MD5 mismatch");
            }
            if (p.role === "DATA" || p.role === "MIRROR") {
              const targetPackId = p.role === "DATA" ? p.id : (await prisma.backupPack.findFirst({ where: { stripeId: p.stripeId, role: "DATA" }, select: { id: true } }))?.id;
              if (targetPackId) {
                const chunks = await prisma.backupChunk.findMany({ where: { packId: targetPackId } });
                for (const ch of chunks) {
                  let d = buf.subarray(ch.packOffset, ch.packOffset + ch.packLength);
                  if (dek) {
                    if (!ch.nonce) throw new Error(`CORRUPT:Chunk missing nonce: ${ch.sha256}`);
                    d = decryptChunk(d, dek, ch.nonce);
                  }
                  const raw = decompressChunk(d, ch.compression);
                  if (sha256Buf(raw) !== ch.sha256) throw new Error(`CORRUPT:Chunk SHA-256 mismatch: ${ch.sha256}`);
                }
              }
            }
          }
          healthy++;
          await prisma.backupPack.update({ where: { id: p.id }, data: { status: "HEALTHY", lastVerifiedAt: new Date() } });
        }
      } catch (err) {
        const msg = String((err as Error)?.message ?? err);
        if (msg.startsWith("CORRUPT:")) {
          bad++;
          await prisma.backupPack.update({ where: { id: p.id }, data: { status: "CORRUPT" } });
        } else {
          // Transient network / 429 / 5xx / NEEDS_REAUTH — do NOT falsely corrupt healthy data!
          inconclusive++;
          log("WARN", `Pack verify inconclusive for ${p.id}`, { error: msg });
        }
      }
      await beat(Math.floor((checked / Math.max(1, packs.length)) * 100), { checked, healthy, bad, inconclusive });
    }
    const stripes = await prisma.backupStripe.findMany({ where: { repositoryId: repo.id }, include: { packs: true } });
    let hasDegraded = false;
    for (const s of stripes) {
      const expectedTotal = s.redundancyMode === "MIRROR_2X" ? 2 : s.dataShards + s.parityShards;
      const intact = s.packs.filter((p) => p.status === "HEALTHY").length;
      const needed = s.redundancyMode === "MIRROR_2X" ? 1 : s.dataShards;
      const status = intact >= expectedTotal && s.packs.length >= expectedTotal ? "HEALTHY" : intact >= needed ? "DEGRADED" : "UNRECOVERABLE";
      if (status !== "HEALTHY") hasDegraded = true;
      await prisma.backupStripe.update({ where: { id: s.id }, data: { status } });
    }
    if (hasDegraded) {
      await prisma.backupSnapshot.updateMany({ where: { repositoryId: repo.id, status: "COMPLETE" }, data: { status: "DEGRADED" } });
    }
    await prisma.backupRun.update({ where: { id: run.id }, data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { checked, healthy, bad, inconclusive } } });
    return;
  }

  if (run.kind === "REPAIR") {
    const candidates = await loadPoolCandidates(repo.id, true);
    const degraded = await prisma.backupStripe.findMany({ where: { repositoryId: repo.id, status: "DEGRADED" }, include: { packs: true } });
    let repaired = 0;
    let failed = 0;
    for (const s of degraded) {
      if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") return;
      const intactIds = new Set(s.packs.filter((p) => p.status === "HEALTHY").map((p) => p.driveAccountId));
      const badPacks = s.packs.filter((p) => p.status !== "HEALTHY");
      let stripeAllOk = true;
      for (const bp of badPacks) {
        try {
          const buf = await readPackWithRecovery(bp.id);
          const exclude = new Set([...intactIds, bp.driveAccountId]);
          const [dest] = selectDistinctAccounts(candidates, 1, BigInt(buf.length), repo.placementStrategy, exclude);
          const folderId = await ensureBackupFolderForMember(repo, dest as PoolAccountCandidate & { memberId: string; driveBackupFolderId: string | null });
          const up = await uploadPackBuffer(dest.driveAccountId, folderId, `repaired_${s.id}_${bp.shardIndex}.lmvp`, buf);
          await prisma.$transaction([
            prisma.backupPack.update({
              where: { id: bp.id },
              data: { driveAccountId: dest.driveAccountId, driveFileId: up.fileId, driveMd5: up.md5, status: "HEALTHY", lastVerifiedAt: new Date() },
            }),
            prisma.backupPoolMember.update({
              where: { repositoryId_driveAccountId: { repositoryId: repo.id, driveAccountId: dest.driveAccountId } },
              data: { usedByBackupBytes: { increment: BigInt(up.size) } },
            }),
          ]);
          const deleted = await deleteDrivePack(bp.driveAccountId, bp.driveFileId).then(() => true, () => false);
          if (deleted) await decUsedBackupBytes(repo.id, bp.driveAccountId, bp.storedSize);
          dest.usedByBackupBytes += BigInt(up.size);
          dest.globalUsedByBackupBytes = (dest.globalUsedByBackupBytes ?? BigInt(0)) + BigInt(up.size);
          dest.quotaUsedBytes += BigInt(up.size);
          intactIds.add(dest.driveAccountId);
          repaired++;
        } catch (err) {
          stripeAllOk = false;
          failed++;
          log("WARN", `Repair failed for pack ${bp.id}`, { error: String(err) });
        }
      }
      if (stripeAllOk) {
        await prisma.backupStripe.update({ where: { id: s.id }, data: { status: "HEALTHY" } });
      }
    }
    const remainingBadStripes = await prisma.backupStripe.count({
      where: { repositoryId: repo.id, status: { in: ["DEGRADED", "UNRECOVERABLE"] } },
    });
    if (failed === 0 && remainingBadStripes === 0) {
      await prisma.backupSnapshot.updateMany({ where: { repositoryId: repo.id, status: "DEGRADED" }, data: { status: "COMPLETE" } });
    }
    await prisma.backupRun.update({ where: { id: run.id }, data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { repaired, failed, remainingBadStripes } } });
    return;
  }

  if (run.kind === "RESTORE_TO_DRIVE") {
    const dek = await resolveRepoDek(repo, payload, run.id);
    const snapshotId = String(payload.snapshotId ?? run.snapshotId ?? "");
    const targetSub = typeof payload.relativePath === "string" ? payload.relativePath.replace(/^\/+|\/+$/g, "") : "";
    const targetDriveAccountId = typeof payload.targetDriveAccountId === "string" ? payload.targetDriveAccountId : "";
    const targetFolderId = typeof payload.targetFolderId === "string" && payload.targetFolderId.trim() ? payload.targetFolderId.trim() : "root";
    const encryptLmenc = payload.encrypt === true;
    if (!targetDriveAccountId) throw new Error("targetDriveAccountId is required for RESTORE_TO_DRIVE");

    const policy = run.policyId ? await prisma.backupPolicy.findUnique({ where: { id: run.policyId } }) : null;
    const bandwidthBps = policy?.bandwidthLimitMbps ? policy.bandwidthLimitMbps * 1024 * 1024 : 0;
    await refreshQuota(targetDriveAccountId).catch(() => {});

    const entryWhere = {
      snapshotId,
      ...(targetSub ? { OR: [{ relativePath: targetSub }, { relativePath: { startsWith: targetSub + "/" } }] } : {}),
    };
    const totalEntries = await prisma.backupSnapshotEntry.count({ where: entryWhere });

    const folderCache = new Map<string, string>([["", targetFolderId]]);
    const ensureRelFolder = async (relDir: string): Promise<string> => {
      const clean = relDir.replace(/^\/+|\/+$/g, "");
      const hit = folderCache.get(clean);
      if (hit) return hit;
      const parts = clean.split("/");
      let curPath = "";
      let parentId = targetFolderId;
      for (const seg of parts) {
        curPath = curPath ? `${curPath}/${seg}` : seg;
        const cached = folderCache.get(curPath);
        if (cached) {
          parentId = cached;
          continue;
        }
        parentId = await ensureDriveFolder(targetDriveAccountId, parentId, seg);
        folderCache.set(curPath, parentId);
      }
      return parentId;
    };

    const packCache = new Map<string, Buffer>();
    const targetBaseName = targetSub ? path.posix.basename(targetSub) : "";
    let restored = 0;
    let dirsRestored = 0;
    let bytesUploaded = 0;
    let lastCancelCheck = 0;
    const UPLOAD_CHUNK = 8 * 1024 * 1024; // 256 KiB-aligned 8 MiB chunk
    let entryCursor: string | undefined;

    while (true) {
      const entries = await prisma.backupSnapshotEntry.findMany({
        where: entryWhere,
        orderBy: [{ relativePath: "asc" }, { id: "asc" }],
        take: 500,
        ...(entryCursor ? { cursor: { id: entryCursor }, skip: 1 } : {}),
      });
      if (entries.length === 0) break;
      entryCursor = entries[entries.length - 1].id;

      for (const e of entries) {
        if (Date.now() - lastCancelCheck > 1000) {
          lastCancelCheck = Date.now();
          if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") return;
        }
        let relTarget = e.relativePath;
        if (targetSub) {
          const suffix = e.relativePath === targetSub ? "" : e.relativePath.slice(targetSub.length + 1);
          relTarget = suffix ? `${targetBaseName}/${suffix}` : targetBaseName;
        }
        if (e.type === "DIRECTORY") {
          await ensureRelFolder(relTarget);
          dirsRestored++;
          continue;
        }

        const parentRel = relTarget.includes("/") ? relTarget.slice(0, relTarget.lastIndexOf("/")) : "";
        const fileName = relTarget.includes("/") ? relTarget.slice(relTarget.lastIndexOf("/") + 1) : relTarget;
        const parentId = await ensureRelFolder(parentRel);
        const rawSize = Number(e.size);
        const mimeType = guessMimeType(fileName);

        const encMeta = encryptLmenc ? buildAlignedLmencHeader({ name: fileName, mimeType, rawSize }) : null;
        const uploadName = encMeta ? buildLmencStorageName() : fileName;
        const uploadTotal = encMeta ? lmencCiphertextSize(encMeta.prefix.length, rawSize, encMeta.blockSize) : rawSize;
        const uploadMime = encMeta ? "application/octet-stream" : mimeType;

        const sessionUri = await startDriveResumableUpload(targetDriveAccountId, parentId, uploadName, uploadTotal, uploadMime);
        const hasher = crypto.createHash("sha256");
        const refs = (e.chunkHashes as { h: string; s: number }[]) ?? [];
        const chunkMap = await fetchChunksBySha(repo.id, refs.map((r) => r.h));

        let uploadOffset = 0;
        let plainCarry = Buffer.alloc(0);
        let wireCarry = Buffer.alloc(0);
        let blockIndex = 0;
        let finishedFileId = "";

        const flushWire = async (force: boolean) => {
          let zeroProgressTries = 0;
          while (wireCarry.length >= UPLOAD_CHUNK || (force && wireCarry.length > 0)) {
            const t0 = Date.now();
            const take = force && wireCarry.length < UPLOAD_CHUNK ? wireCarry.length : UPLOAD_CHUNK;
            const piece = wireCarry.subarray(0, take);
            wireCarry = wireCarry.subarray(take);
            const res = await putDriveResumableChunk(targetDriveAccountId, sessionUri, piece, uploadOffset, uploadTotal, uploadMime);
            if (res.done) {
              finishedFileId = res.fileId;
              bytesUploaded += piece.length;
              uploadOffset = uploadTotal;
              zeroProgressTries = 0;
            } else {
              const accepted = Math.max(0, Math.min(piece.length, res.nextOffset - uploadOffset));
              if (accepted < piece.length) {
                wireCarry = Buffer.concat([piece.subarray(accepted), wireCarry]);
              }
              if (accepted === 0) {
                zeroProgressTries++;
                if (zeroProgressTries >= 5) {
                  throw new Error(`Google Drive upload stalled for ${relTarget} (no forward progress after 5 retries)`);
                }
                await new Promise((r) => setTimeout(r, 500 * zeroProgressTries));
                continue;
              }
              zeroProgressTries = 0;
              bytesUploaded += accepted;
              uploadOffset += accepted;
              if (bandwidthBps > 0 && accepted > 0) {
                const expectedMs = (accepted / bandwidthBps) * 1000;
                const elapsed = Date.now() - t0;
                if (expectedMs > elapsed) await new Promise((r) => setTimeout(r, expectedMs - elapsed));
              }
            }
          }
        };

        try {
          if (encMeta) {
            wireCarry = Buffer.concat([wireCarry, encMeta.prefix]);
          }
          if (rawSize === 0) {
            if (encMeta) {
              await flushWire(true);
            } else {
              const res = await putDriveResumableChunk(targetDriveAccountId, sessionUri, Buffer.alloc(0), 0, 0, uploadMime);
              if (res.done) finishedFileId = res.fileId;
            }
          } else {
            for (const ref of refs) {
              if (Date.now() - lastCancelCheck > 1000) {
                lastCancelCheck = Date.now();
                if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") {
                  await abortResumableUpload(targetDriveAccountId, sessionUri);
                  return;
                }
              }
              const chunkMeta = chunkMap.get(ref.h);
              if (!chunkMeta?.packId) throw new Error(`Chunk ${ref.h} has no pack assigned`);
              let packBuf = packCache.get(chunkMeta.packId);
              if (!packBuf) {
                packBuf = await readPackWithRecovery(chunkMeta.packId);
                if (packCache.size >= 2) packCache.clear();
                packCache.set(chunkMeta.packId, packBuf);
              }
              let chunkData = packBuf.subarray(chunkMeta.packOffset, chunkMeta.packOffset + chunkMeta.packLength);
              if (dek) {
                if (!chunkMeta.nonce) throw new Error(`Encrypted chunk ${ref.h} is missing nonce metadata`);
                chunkData = decryptChunk(chunkData, dek, chunkMeta.nonce);
              }
              const raw = decompressChunk(chunkData, chunkMeta.compression);
              if (sha256Buf(raw) !== ref.h) throw new Error(`Chunk integrity check failed for ${ref.h}`);
              hasher.update(raw);
              if (encMeta) {
                plainCarry = Buffer.concat([plainCarry, raw]);
                while (plainCarry.length >= encMeta.blockSize) {
                  const block = plainCarry.subarray(0, encMeta.blockSize);
                  plainCarry = plainCarry.subarray(encMeta.blockSize);
                  wireCarry = Buffer.concat([wireCarry, encryptLmencBlock(encMeta.key, blockIndex++, block)]);
                  await flushWire(false);
                }
              } else {
                wireCarry = Buffer.concat([wireCarry, raw]);
                await flushWire(false);
              }
            }
            if (encMeta && plainCarry.length > 0) {
              wireCarry = Buffer.concat([wireCarry, encryptLmencBlock(encMeta.key, blockIndex++, plainCarry)]);
              plainCarry = Buffer.alloc(0);
            }
            await flushWire(true);
          }
          const digest = hasher.digest("hex");
          if (e.sha256 && digest !== e.sha256) {
            if (finishedFileId) await deleteDrivePack(targetDriveAccountId, finishedFileId).catch(() => {});
            throw new Error(`Restored file SHA-256 mismatch for ${e.relativePath}`);
          }
        } catch (err) {
          await abortResumableUpload(targetDriveAccountId, sessionUri);
          throw err;
        }

        restored++;
        await beat(Math.min(99, Math.floor(((restored + dirsRestored) / Math.max(1, totalEntries)) * 100)), {
          restored,
          dirsRestored,
          bytesUploaded,
          currentFile: relTarget,
        });
      }
    }

    await publishChange(["__gdrive__"]);
    await prisma.backupRun.update({
      where: { id: run.id },
      data: {
        status: "COMPLETED",
        progress: 100,
        completedAt: new Date(),
        stats: { restored, dirsRestored, bytesUploaded, targetDriveAccountId, targetFolderId, encrypted: encryptLmenc },
      },
    });
    return;
  }

  if (run.kind === "DRAIN") {
    const drainAccountId = String(payload.driveAccountId ?? "");
    if (!drainAccountId) throw new Error("driveAccountId required for DRAIN");
    try {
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
        ]);
        const deleted = await deleteDrivePack(drainAccountId, p.driveFileId).then(() => true, () => false);
        if (deleted) await decUsedBackupBytes(repo.id, drainAccountId, p.storedSize);
        dest.usedByBackupBytes += BigInt(up.size);
        dest.globalUsedByBackupBytes = (dest.globalUsedByBackupBytes ?? BigInt(0)) + BigInt(up.size);
        dest.quotaUsedBytes += BigInt(up.size);
        moved++;
        await beat(Math.floor((moved / Math.max(1, packs.length)) * 100), { moved, total: packs.length });
      }
      await prisma.backupRun.update({ where: { id: run.id }, data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { moved } } });
    } finally {
      await restoreDrainingMemberState(repo.id, payload);
    }
    return;
  }

  if (run.kind === "CONVERT") {
    const targetMode = String(payload.targetRedundancyMode ?? "NONE") as "NONE" | "MIRROR_2X" | "XOR_PARITY" | "REED_SOLOMON";
    const targetData = Math.max(1, Math.min(16, Number(payload.targetDataShards ?? (targetMode === "NONE" || targetMode === "MIRROR_2X" ? 1 : 4))));
    const targetParity = targetMode === "NONE" ? 0 : targetMode === "MIRROR_2X" || targetMode === "XOR_PARITY" ? 1 : Math.max(1, Math.min(6, Number(payload.targetParityShards ?? 2)));

    if (targetMode === "NONE") {
      // Safe downgrade to single-copy NONE: verify/recover every DATA pack FIRST before dropping parity/mirror copies.
      const stripes = await prisma.backupStripe.findMany({ where: { repositoryId: repo.id }, include: { packs: true } });
      let verified = 0;
      for (const s of stripes) {
        if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") return;
        const dataPacks = s.packs.filter((p) => p.role === "DATA");
        for (const dp of dataPacks) {
          await readPackWithRecovery(dp.id);
          if (dp.status !== "HEALTHY") {
            throw new Error(`Cannot safely downgrade to NONE: DATA pack ${dp.id} is ${dp.status}. Run Repair first so all DATA packs are healthy.`);
          }
          verified++;
        }
      }
      let dropped = 0;
      for (const s of stripes) {
        if ((await waitIfPausedOrCancelled(run.id)) === "cancelled") return;
        const redundant = s.packs.filter((p) => p.role !== "DATA");
        const droppedIds: string[] = [];
        for (const rp of redundant) {
          const deleted = await deleteDrivePack(rp.driveAccountId, rp.driveFileId).then(() => true, () => false);
          if (deleted) await decUsedBackupBytes(repo.id, rp.driveAccountId, rp.storedSize);
          droppedIds.push(rp.id);
          dropped++;
        }
        await prisma.$transaction([
          ...(droppedIds.length > 0 ? [prisma.backupPack.deleteMany({ where: { id: { in: droppedIds } } })] : []),
          prisma.backupPack.updateMany({ where: { stripeId: s.id }, data: { stripeId: null } }),
          prisma.backupStripe.delete({ where: { id: s.id } }),
        ]);
      }
      await prisma.$transaction([
        prisma.backupRepository.update({ where: { id: repo.id }, data: { redundancyMode: "NONE", dataShards: 1, parityShards: 0 } }),
        prisma.backupRun.update({ where: { id: run.id }, data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { targetMode, verified, dropped } } }),
      ]);
      return;
    }

    // Update vault parameters for future stripes (if downgrading e.g. XOR 4+1 -> MIRROR_2X or smaller stripe width).
    await prisma.backupRepository.update({ where: { id: repo.id }, data: { redundancyMode: targetMode, dataShards: targetData, parityShards: targetParity } });
    await prisma.backupRun.update({ where: { id: run.id }, data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { targetMode, targetData, targetParity } } });
    return;
  }

  if (run.kind === "GC") {
    const { chunksDeleted, packsDeleted, reclaimedBytes } = await runGcSweep(repo.id);
    await prisma.backupRun.update({ where: { id: run.id }, data: { status: "COMPLETED", progress: 100, completedAt: new Date(), stats: { chunksDeleted, packsDeleted, reclaimedBytes: reclaimedBytes.toString() } } });
    return;
  }

  throw new Error(`Unsupported backup run kind: ${run.kind}`);
}
