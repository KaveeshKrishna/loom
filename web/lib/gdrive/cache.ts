/**
 * gdrive/cache.ts — derived Google Drive thumbnail cache & media metadata cache.
 *
 * Everything lives under `/cache/gdrive/` (never in `/media`).
 * Every thumbnail served to a browser passes through a route handler that
 * checks `requireDrivePerm(user, accountId, "view")` + `assertInsideDriveRoot`.
 */

import fs from "fs/promises";
import path from "path";
import sharp from "sharp";
import { prisma } from "../prisma";
import { fetchGoogleImage, getDriveFile, streamDriveMedia } from "./client";
import { isValidDriveId } from "./names";

const CACHE_ROOT = process.env.CACHE_ROOT ?? "/cache";
export const GDRIVE_CACHE_ROOT = path.join(CACHE_ROOT, "gdrive");
export const GDRIVE_THUMBS_DIR = path.join(GDRIVE_CACHE_ROOT, "thumbs");
export const GDRIVE_VIDEOS_DIR = path.join(GDRIVE_CACHE_ROOT, "videos");
export const GDRIVE_AVATARS_DIR = path.join(GDRIVE_CACHE_ROOT, "avatars");

const MAX_FALLBACK_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_THUMB_FETCH_BYTES = 16 * 1024 * 1024;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const AVATAR_TTL_MS = 24 * 60 * 60 * 1000;

const gCache = globalThis as unknown as {
  __loomGdThumbInflight?: Map<string, Promise<{ buffer: Buffer; contentType: string } | null>>;
  __loomGdAvatarInflight?: Map<string, Promise<{ buffer: Buffer; contentType: string } | null>>;
};
const inflightThumbs = (gCache.__loomGdThumbInflight ??= new Map());
const inflightAvatars = (gCache.__loomGdAvatarInflight ??= new Map());

function safeAccountSegment(accountId: string): string {
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(accountId)) throw new Error("Invalid account ID");
  return accountId;
}

export async function purgeDriveAccountCache(accountId: string): Promise<void> {
  const seg = safeAccountSegment(accountId);
  await Promise.all([
    fs.rm(path.join(GDRIVE_THUMBS_DIR, seg), { recursive: true, force: true }).catch(() => {}),
    fs.rm(path.join(GDRIVE_VIDEOS_DIR, seg), { recursive: true, force: true }).catch(() => {}),
    fs.rm(path.join(GDRIVE_AVATARS_DIR, `${seg}.webp`), { force: true }).catch(() => {}),
  ]);
}

function versionKeyOf(file: { modifiedTime?: string; size?: string; md5Checksum?: string }): string {
  return `${file.modifiedTime ?? "0"}-${file.size ?? "0"}-${file.md5Checksum ?? ""}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
}

/**
 * Safely proxy and cache a Google account's profile photo (`96×96` WebP) under
 * `/cache/gdrive/avatars/{accountId}.webp`. Never sends Bearer tokens or
 * hotlinks Google URLs to browsers.
 */
export async function getOrFetchDriveAvatar(
  accountId: string,
  avatarUrl: string | null | undefined
): Promise<{ buffer: Buffer; contentType: string } | null> {
  const seg = safeAccountSegment(accountId);
  if (!avatarUrl || !/^https:\/\/[a-z0-9.-]*googleusercontent\.com\//i.test(avatarUrl)) return null;
  const cacheFile = path.join(GDRIVE_AVATARS_DIR, `${seg}.webp`);
  try {
    const st = await fs.stat(cacheFile);
    if (Date.now() - st.mtimeMs < AVATAR_TTL_MS && st.size > 0) {
      return { buffer: await fs.readFile(cacheFile), contentType: "image/webp" };
    }
  } catch {
    /* cache miss or stale */
  }
  const existing = inflightAvatars.get(seg);
  if (existing) return existing;

  const p = (async () => {
    const fetched = await fetchGoogleImage(avatarUrl, MAX_AVATAR_BYTES);
    if (!fetched) {
      // Serve stale cached copy if Google is temporarily unreachable.
      return fs.readFile(cacheFile).then((b) => ({ buffer: b, contentType: "image/webp" }), () => null);
    }
    try {
      const out = await sharp(fetched.buffer, { limitInputPixels: 25_000_000 })
        .rotate()
        .resize({ width: 96, height: 96, fit: "cover" })
        .webp({ quality: 82 })
        .toBuffer();
      await fs.mkdir(GDRIVE_AVATARS_DIR, { recursive: true });
      const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, out);
      await fs.rename(tmp, cacheFile);
      return { buffer: out, contentType: "image/webp" };
    } catch {
      return null;
    }
  })().finally(() => inflightAvatars.delete(seg));
  inflightAvatars.set(seg, p);
  return p;
}

/**
 * Return cached WebP thumbnail bytes for a Google Drive file, fetching from
 * Drive's `thumbnailLink` (unauthenticated, byte-capped) or generating via `sharp`
 * for standard images up to 50 MB. Uses single-flight deduplication to avoid
 * CPU/RAM spikes on low-spec hosts.
 */
export async function getOrFetchDriveThumbnail(
  accountId: string,
  fileId: string,
  size: 400 | 1920 = 400
): Promise<{ buffer: Buffer; contentType: string } | null> {
  if (!isValidDriveId(fileId)) return null;
  const seg = safeAccountSegment(accountId);
  const flightKey = `${seg}:${fileId}:${size}`;
  const inflight = inflightThumbs.get(flightKey);
  if (inflight) return inflight;

  const job = (async (): Promise<{ buffer: Buffer; contentType: string } | null> => {
    const file = await getDriveFile(accountId, fileId, "id,name,mimeType,size,modifiedTime,md5Checksum,thumbnailLink");
    const ver = versionKeyOf(file);
    const dir = path.join(GDRIVE_THUMBS_DIR, seg);
    const cacheFile = path.join(dir, `${fileId}_${ver}_s${size}.webp`);

    try {
      const existing = await fs.readFile(cacheFile);
      void prisma.gDriveMediaMeta
        .upsert({
          where: { driveAccountId_fileId: { driveAccountId: accountId, fileId } },
          update: { lastAccessedAt: new Date() },
          create: {
            driveAccountId: accountId,
            fileId,
            versionKey: ver,
            thumbCachePath: `${seg}/${fileId}_${ver}_s${size}.webp`,
          },
        })
        .catch(() => {});
      return { buffer: existing, contentType: "image/webp" };
    } catch {
      /* cache miss */
    }

    let rawBytes: Buffer | null = null;
    if (file.thumbnailLink) {
      const resized = file.thumbnailLink.replace(/=s\d+($|&)/, `=s${size}$1`);
      const fetched = await fetchGoogleImage(resized, MAX_THUMB_FETCH_BYTES).catch(() => null);
      if (fetched) rawBytes = fetched.buffer;
    }

    if (!rawBytes && file.mimeType.startsWith("image/") && file.mimeType !== "image/svg+xml") {
      const fileSize = Number(file.size ?? "0");
      if (fileSize > 0 && fileSize <= MAX_FALLBACK_IMAGE_BYTES) {
        const res = await streamDriveMedia(accountId, fileId).catch(() => null);
        if (res && res.ok && res.body) {
          const reader = res.body.getReader();
          const parts: Buffer[] = [];
          let total = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                total += value.byteLength;
                if (total > MAX_FALLBACK_IMAGE_BYTES) {
                  void reader.cancel();
                  parts.length = 0;
                  break;
                }
                parts.push(Buffer.from(value));
              }
            }
            if (parts.length > 0) rawBytes = Buffer.concat(parts, total);
          } catch {
            /* ignore stream read failure */
          }
        }
      }
    }

    if (!rawBytes || rawBytes.length === 0) return null;

    try {
      const out = await sharp(rawBytes, { limitInputPixels: 100_000_000 })
        .rotate()
        .resize(size === 400 ? { width: 400, height: 400, fit: "cover" } : { width: 1920, height: 1920, fit: "inside", withoutEnlargement: true })
        .webp({ quality: size === 400 ? 78 : 84 })
        .toBuffer();

      await fs.mkdir(dir, { recursive: true });
      const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, out);
      await fs.rename(tmp, cacheFile);

      await prisma.gDriveMediaMeta
        .upsert({
          where: { driveAccountId_fileId: { driveAccountId: accountId, fileId } },
          update: { versionKey: ver, thumbCachePath: `${seg}/${fileId}_${ver}_s${size}.webp`, lastAccessedAt: new Date() },
          create: { driveAccountId: accountId, fileId, versionKey: ver, thumbCachePath: `${seg}/${fileId}_${ver}_s${size}.webp` },
        })
        .catch(() => {});

      return { buffer: out, contentType: "image/webp" };
    } catch {
      return null;
    }
  })().finally(() => inflightThumbs.delete(flightKey));

  inflightThumbs.set(flightKey, job);
  return job;
}
