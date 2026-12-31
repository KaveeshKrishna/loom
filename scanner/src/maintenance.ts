/**
 * Housekeeping that runs hourly (and at the end of a full rescan). None of it
 * walks the media folder, so it doesn't keep the drive awake: it only touches
 * Loom's own .LoomTrash / .tmp-upload folders and the cache.
 */
import { lstat, readdir, rm, stat, unlink } from "fs/promises";
import { join } from "path";
import {
  prisma,
  log,
  MEDIA_ROOT,
  CACHE_ROOT,
  THUMB_DIR,
  PREVIEW_DIR,
  VIDEO_CACHE_DIR,
  TEMP_DIR,
  TRASH_DIR,
  UPLOAD_TEMP_DIR,
  publishChange,
} from "./common.js";
import { abortResumableUpload, decryptGDriveSecret } from "./backup/gdrive.js";
import { pruneOldBackupRuns } from "./backup/scheduler.js";

const DAY = 86_400_000;
const AUDIT_RETENTION_DAYS = Math.max(1, parseInt(process.env.LOOM_AUDIT_RETENTION_DAYS ?? "180", 10) || 180);
const GDRIVE_CACHE_MAX_BYTES = Math.max(1, Number(process.env.LOOM_GDRIVE_CACHE_MAX_GB ?? "10") || 10) * 1024 ** 3;

async function canTouchMediaSafely(): Promise<boolean> {
  const maint = await prisma.systemStatus.findUnique({ where: { key: "storage_maintenance" } }).catch(() => null);
  if (maint?.value === "true") return false;
  const entries = await readdir(MEDIA_ROOT).catch(() => null);
  if (!entries) return false;
  const realCount = entries.filter((n) => n !== "." && n !== ".." && n !== ".tmp-upload" && n !== ".LoomTrash").length;
  if (realCount === 0) {
    const indexed = await prisma.fileNode.count({ where: { inTrash: false, type: "FILE" } }).catch(() => 0);
    if (indexed > 0) return false;
  }
  return true;
}

async function evictDriveCacheIfOverLimit(): Promise<void> {
  const base = join(CACHE_ROOT, "gdrive");
  const activeSince = new Date(Date.now() - 5 * 60_000);
  const metaRows = await prisma.gDriveMediaMeta
    .findMany({ select: { hlsCacheDir: true, lastAccessedAt: true } })
    .catch(() => []);
  const activeHlsDirs = new Set<string>();
  const lastAccessByDir = new Map<string, number>();
  for (const m of metaRows) {
    if (!m.hlsCacheDir) continue;
    const full = join(base, "videos", m.hlsCacheDir);
    lastAccessByDir.set(full, m.lastAccessedAt.getTime());
    if (m.lastAccessedAt >= activeSince) activeHlsDirs.add(full);
  }
  const files: { path: string; size: number; sortMs: number }[] = [];
  let total = 0;
  const walk = async (dir: string) => {
    if (activeHlsDirs.has(dir)) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        // Never evict cached account avatars under LRU pressure (tiny 96x96 WebP).
        if (dir === base && e.name === "avatars") continue;
        await walk(full);
      } else if (e.isFile()) {
        const st = await stat(full).catch(() => null);
        if (st) {
          total += st.size;
          const sortMs = lastAccessByDir.get(dir) ?? st.mtimeMs;
          files.push({ path: full, size: st.size, sortMs });
        }
      }
    }
  };
  await walk(base);
  if (total <= GDRIVE_CACHE_MAX_BYTES) return;
  files.sort((a, b) => a.sortMs - b.sortMs);
  for (const f of files) {
    if (total <= GDRIVE_CACHE_MAX_BYTES * 0.9) break;
    await unlink(f.path).catch(() => {});
    total -= f.size;
  }
}

/** Permanently delete trash items older than their expiry (15 days by default). */
export async function expireTrash(): Promise<number> {
  const expired = await prisma.trashItem.findMany({ where: { expiresAt: { lt: new Date() } } });
  let deleted = 0;
  for (const item of expired) {
    if (!/^[^/\\]+$/.test(item.trashPath) || item.trashPath === "." || item.trashPath === "..") continue;
    try {
      const targetAbs = join(TRASH_DIR, item.trashPath);
      const st = await lstat(targetAbs).catch(() => null);
      if (st && st.isSymbolicLink()) continue;
      // Delete disk payload FIRST so an EACCES/EROFS failure never orphans disk data behind deleted DB rows.
      if (st) await rm(targetAbs, { recursive: true, force: false });
      const root = `.LoomTrash/${item.trashPath}`;
      await prisma.$transaction([
        prisma.fileNode.deleteMany({ where: { relativePath: { startsWith: root + "/" } } }),
        prisma.fileNode.deleteMany({ where: { id: item.fileNodeId } }),
        prisma.auditLog.create({ data: { action: "EXPIRE_TRASH", details: { originalPath: item.originalPath, trashPath: item.trashPath } } }),
      ]);
      deleted++;
    } catch (err) {
      log("ERROR", `Failed to expire trash item ${item.trashPath}`, { error: String(err) });
    }
  }
  if (deleted) {
    log("INFO", `Expired ${deleted} trash item(s)`);
    await publishChange([".LoomTrash"]);
  }
  return deleted;
}

/**
 * Remove leftovers in .LoomTrash that no trash item points to (e.g. if a
 * permanent delete was interrupted). Only entries untouched for a day are
 * considered, so in-flight operations are never affected.
 */
export async function sweepOrphanTrash(): Promise<number> {
  let names: string[];
  try {
    names = await readdir(TRASH_DIR);
  } catch {
    return 0;
  }
  const known = new Set((await prisma.trashItem.findMany({ select: { trashPath: true } })).map((t) => t.trashPath));
  let removed = 0;
  for (const name of names) {
    if (known.has(name)) continue;
    const st = await lstat(join(TRASH_DIR, name)).catch(() => null);
    if (!st || st.isSymbolicLink() || Date.now() - st.ctimeMs < DAY) continue;
    try {
      await rm(join(TRASH_DIR, name), { recursive: true, force: false });
    } catch (err) {
      log("WARN", `Could not remove orphaned trash entry ${name}`, { error: String(err) });
      continue;
    }
    await prisma.fileNode.deleteMany({ where: { OR: [{ relativePath: `.LoomTrash/${name}` }, { relativePath: { startsWith: `.LoomTrash/${name}/` } }] } });
    removed++;
  }
  if (removed) log("INFO", `Removed ${removed} orphaned item(s) from .LoomTrash`);
  return removed;
}

/** Expired upload sessions and stray .partial files. */
export async function purgeUploads(): Promise<number> {
  let removed = 0;
  const expired = await prisma.uploadSession.findMany({ where: { expiresAt: { lt: new Date() } }, select: { id: true } });
  for (const s of expired) {
    await rm(join(UPLOAD_TEMP_DIR, `${s.id}.partial`), { force: true }).catch(() => {});
    await prisma.uploadSession.deleteMany({ where: { id: s.id } });
    removed++;
  }
  const live = new Set((await prisma.uploadSession.findMany({ select: { id: true } })).map((s) => s.id));
  await prisma.uploadBatchArtifact
    .deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 7 * DAY) } } })
    .catch(() => {});
  for (const f of await readdir(UPLOAD_TEMP_DIR).catch(() => [] as string[])) {
    if (live.has(f.replace(/\.partial$/, "")) || f === "journal" || f === ".volume-id") continue; // journal: fs-journal.ts; .volume-id: storage-health.ts
    const st = await stat(join(UPLOAD_TEMP_DIR, f)).catch(() => null);
    if (st && Date.now() - st.mtimeMs > DAY) {
      await rm(join(UPLOAD_TEMP_DIR, f), { recursive: true, force: true }).catch(() => {});
      removed++;
    }
  }
  if (removed) log("INFO", `Purged ${removed} abandoned upload(s)`);
  return removed;
}

/** Cache files with no DB record, identities no file uses, stale temp files. */
export async function runOrphanGC() {
  const result = { thumbsDeleted: 0, previewsDeleted: 0, videoCachesDeleted: 0, identitiesDeleted: 0 };

  // Identities no file (live or trashed) references — cascades their cache rows.
  // (Only ones older than an hour, so an identity a worker has just created
  // but not yet linked is never removed.)
  const orphaned = await prisma.contentIdentity.findMany({
    where: { nodes: { none: {} }, createdAt: { lt: new Date(Date.now() - 3_600_000) } },
    select: { id: true },
  });
  for (let i = 0; i < orphaned.length; i += 500) {
    const ids = orphaned.slice(i, i + 500).map((o) => o.id);
    const r = await prisma.contentIdentity.deleteMany({ where: { id: { in: ids } } });
    result.identitiesDeleted += r.count;
  }

  const valid = new Set<string>();
  for (const t of await prisma.thumbnail.findMany({ select: { cachePath: true } })) valid.add(join(CACHE_ROOT, t.cachePath));
  for (const p of await prisma.preview.findMany({ select: { cachePath: true } })) valid.add(join(CACHE_ROOT, p.cachePath));
  const validVideo = new Set((await prisma.videoCache.findMany({ select: { cacheDir: true } })).map((v) => join(CACHE_ROOT, v.cacheDir)));

  const graceCutoff = Date.now() - 3_600_000;
  for (const [dir, key] of [[THUMB_DIR, "thumbsDeleted"], [PREVIEW_DIR, "previewsDeleted"]] as const) {
    for (const f of await readdir(dir).catch(() => [] as string[])) {
      const abs = join(dir, f);
      if (!valid.has(abs)) {
        const st = await stat(abs).catch(() => null);
        if (!st || st.mtimeMs > graceCutoff) continue;
        await unlink(abs).catch(() => {});
        result[key]++;
      }
    }
  }

  for (const ci of await readdir(VIDEO_CACHE_DIR).catch(() => [] as string[])) {
    const ciDir = join(VIDEO_CACHE_DIR, ci);
    const versions = await readdir(ciDir).catch(() => [] as string[]);
    for (const v of versions) {
      const vDir = join(ciDir, v);
      if (!validVideo.has(vDir)) {
        const st = await stat(vDir).catch(() => null);
        if (!st || st.mtimeMs > graceCutoff) continue;
        await rm(vDir, { recursive: true, force: true }).catch(() => {});
        result.videoCachesDeleted++;
      }
    }
    if ((await readdir(ciDir).catch(() => ["x"])).length === 0) await rm(ciDir, { recursive: true, force: true }).catch(() => {});
  }

  for (const f of await readdir(TEMP_DIR).catch(() => [] as string[])) {
    const st = await stat(join(TEMP_DIR, f)).catch(() => null);
    if (st && Date.now() - st.mtimeMs > DAY) await rm(join(TEMP_DIR, f), { force: true, recursive: true }).catch(() => {});
  }
  return result;
}

/** Old job rows, audit entries, read notifications and expired app pairing requests. */
export async function pruneHistory() {
  const now = Date.now();
  await prisma.scanJob.deleteMany({ where: { type: "PROCESS_FILE", status: "COMPLETED", completedAt: { lt: new Date(now - DAY) } } });
  await prisma.scanJob.deleteMany({ where: { type: "PROCESS_FILE", status: { in: ["FAILED", "CANCELLED"] }, completedAt: { lt: new Date(now - 7 * DAY) } } });
  const oldRescans = await prisma.scanJob.findMany({
    where: { type: { in: ["FULL_RESCAN", "INDEX_FILE"] }, status: { in: ["COMPLETED", "FAILED", "CANCELLED"] } },
    orderBy: { requestedAt: "desc" },
    skip: 20,
    select: { id: true },
  });
  if (oldRescans.length) await prisma.scanJob.deleteMany({ where: { id: { in: oldRescans.map((j) => j.id) } } });
  await pruneOldBackupRuns().catch(() => {});
  await prisma.auditLog.deleteMany({ where: { timestamp: { lt: new Date(now - AUDIT_RETENTION_DAYS * DAY) } } });
  const readCutoff = new Date(now - DAY);
  await prisma.notification.deleteMany({
    where: {
      read: true,
      OR: [{ readAt: { lt: readCutoff } }, { readAt: null, createdAt: { lt: readCutoff } }],
    },
  });
  // App pairing requests are valid for minutes (web/lib/devices.ts).
  await prisma.devicePairing.deleteMany({ where: { expiresAt: { lt: new Date(now - 3_600_000) } } });
  // Google Drive OAuth states & expired/cancelled resumable upload sessions
  await prisma.gDriveOAuthState.deleteMany({ where: { expiresAt: { lt: new Date(now - 3_600_000) } } }).catch(() => {});
  const staleDriveSessions = await prisma.gDriveUploadSession
    .findMany({
      where: {
        OR: [
          { expiresAt: { lt: new Date(now) } },
          { status: "CANCELLED", updatedAt: { lt: new Date(now - 3_600_000) } },
        ],
      },
      select: { id: true, driveAccountId: true, status: true, encrypted: true, resumableUriEnc: true },
      take: 50,
    })
    .catch(() => []);
  for (const ds of staleDriveSessions) {
    if (ds.status !== "COMPLETED") {
      const raw = decryptGDriveSecret(ds.resumableUriEnc, "gdrive-resumable-uri");
      if (raw) {
        let uri: string | null = raw;
        if (ds.encrypted) {
          try {
            const parsed = JSON.parse(raw) as { uri?: string };
            uri = typeof parsed?.uri === "string" ? parsed.uri : null;
          } catch {
            uri = null;
          }
        }
        if (uri) await abortResumableUpload(ds.driveAccountId, uri).catch(() => {});
      }
    }
    await prisma.gDriveUploadSession.deleteMany({ where: { id: ds.id } }).catch(() => {});
  }
  await prisma.gDriveBatchArtifact.deleteMany({ where: { createdAt: { lt: new Date(now - 7 * DAY) } } }).catch(() => {});
  // Purge /cache/gdrive/{thumbs,videos,avatars}/ entries for deleted Drive accounts
  const validDriveIds = new Set((await prisma.googleDriveAccount.findMany({ select: { id: true } })).map((a) => a.id));
  for (const sub of ["thumbs", "videos"]) {
    const base = join(CACHE_ROOT, "gdrive", sub);
    for (const accDir of await readdir(base).catch(() => [] as string[])) {
      if (!validDriveIds.has(accDir)) {
        await rm(join(base, accDir), { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  const avatarBase = join(CACHE_ROOT, "gdrive", "avatars");
  for (const f of await readdir(avatarBase).catch(() => [] as string[])) {
    const accId = f.replace(/\.webp$/i, "");
    if (!validDriveIds.has(accId)) {
      await unlink(join(avatarBase, f)).catch(() => {});
    }
  }
  await evictDriveCacheIfOverLimit().catch(() => {});
}

export async function runMaintenance() {
  try {
    if (await canTouchMediaSafely()) {
      await expireTrash();
      await purgeUploads();
    } else {
      log("INFO", "Skipping SSD trash/upload maintenance while maintenance mode is active or media drive is unavailable");
    }
    for (const f of await readdir(TEMP_DIR).catch(() => [] as string[])) {
      const st = await stat(join(TEMP_DIR, f)).catch(() => null);
      if (st && Date.now() - st.mtimeMs > DAY) await rm(join(TEMP_DIR, f), { force: true, recursive: true }).catch(() => {});
    }
    await pruneHistory();
  } catch (err) {
    log("ERROR", "Maintenance failed", { error: String(err) });
  }
}
