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
import { gdriveFetch, getDriveFile, streamDriveMedia } from "./client";
import { isValidDriveId } from "./names";

const CACHE_ROOT = process.env.CACHE_ROOT ?? "/cache";
export const GDRIVE_CACHE_ROOT = path.join(CACHE_ROOT, "gdrive");
export const GDRIVE_THUMBS_DIR = path.join(GDRIVE_CACHE_ROOT, "thumbs");
export const GDRIVE_VIDEOS_DIR = path.join(GDRIVE_CACHE_ROOT, "videos");

const MAX_FALLBACK_IMAGE_BYTES = 50 * 1024 * 1024;

function safeAccountSegment(accountId: string): string {
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(accountId)) throw new Error("Invalid account ID");
  return accountId;
}

export async function purgeDriveAccountCache(accountId: string): Promise<void> {
  const seg = safeAccountSegment(accountId);
  await Promise.all([
    fs.rm(path.join(GDRIVE_THUMBS_DIR, seg), { recursive: true, force: true }).catch(() => {}),
    fs.rm(path.join(GDRIVE_VIDEOS_DIR, seg), { recursive: true, force: true }).catch(() => {}),
  ]);
}

function versionKeyOf(file: { modifiedTime?: string; size?: string; md5Checksum?: string }): string {
  return `${file.modifiedTime ?? "0"}-${file.size ?? "0"}-${file.md5Checksum ?? ""}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
}

/**
 * Return cached JPEG thumbnail bytes for a Google Drive file, fetching from
 * Drive's `thumbnailLink` (with `=s{size}`) or generating via `sharp` for
 * standard images up to 50 MB when Google hasn't produced a thumbnail yet.
 */
export async function getOrFetchDriveThumbnail(
  accountId: string,
  fileId: string,
  size: 400 | 1920 = 400
): Promise<{ buffer: Buffer; contentType: string } | null> {
  if (!isValidDriveId(fileId)) return null;
  const seg = safeAccountSegment(accountId);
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
    // Request higher resolution variant if Drive returned a googleusercontent =s220 link.
    const resized = file.thumbnailLink.replace(/=s\d+($|&)/, `=s${size}$1`);
    const res = await gdriveFetch(accountId, resized, {}, { retry: false }).catch(() => null);
    if (res && res.ok) {
      rawBytes = Buffer.from(await res.arrayBuffer());
    }
  }

  if (!rawBytes && file.mimeType.startsWith("image/") && file.mimeType !== "image/svg+xml") {
    const fileSize = Number(file.size ?? "0");
    if (fileSize > 0 && fileSize <= MAX_FALLBACK_IMAGE_BYTES) {
      const res = await streamDriveMedia(accountId, fileId).catch(() => null);
      if (res && res.ok) {
        rawBytes = Buffer.from(await res.arrayBuffer());
      }
    }
  }

  if (!rawBytes || rawBytes.length === 0) return null;

  try {
    const out = await sharp(rawBytes)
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
}
