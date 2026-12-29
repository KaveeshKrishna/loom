/**
 * scanner/src/backup/gdrive.ts — lightweight, polite Google Drive v3 helper
 * for `loom-scanner` (mirrors web/lib/gdrive/crypto + client essentials so
 * scanner's Docker image stays 100% self-contained).
 */

import crypto from "crypto";
import { prisma } from "../common.js";

const DRIVE_API = process.env.LOOM_GDRIVE_API_BASE?.replace(/\/+$/, "") || "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = process.env.LOOM_GDRIVE_UPLOAD_BASE?.replace(/\/+$/, "") || "https://www.googleapis.com/upload/drive/v3";
const OAUTH_TOKEN_URL = process.env.LOOM_GDRIVE_TOKEN_URL || "https://oauth2.googleapis.com/token";
const ALLOW_TEST_HOSTS = process.env.LOOM_GDRIVE_ALLOW_TEST_HOSTS === "1";
const USER_AGENT = "LoomVault/3.4.0";
const DAY_MS = 86_400_000;
const CHUNK_ALIGN = 8 * 1024 * 1024; // 8 MiB (exact multiple of 256 KiB)

export async function isDriveGloballyEnabled(): Promise<boolean> {
  const row = await prisma.systemStatus.findUnique({ where: { key: "gdrive_enabled" } }).catch(() => null);
  return row?.value !== "false";
}

function deriveGDriveKey(purpose: string): Buffer {
  const dedicated = process.env.LOOM_GDRIVE_ENCRYPTION_KEY?.trim();
  if (dedicated && dedicated.length >= 16) {
    return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(dedicated, "utf8"), Buffer.from("loom-gdrive"), Buffer.from(purpose), 32));
  }
  const authSecret = process.env.BETTER_AUTH_SECRET;
  if (authSecret && authSecret !== "generate_a_long_random_secret_here") {
    return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(authSecret, "utf8"), Buffer.from("loom-gdrive"), Buffer.from(purpose), 32));
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("LOOM_GDRIVE_ENCRYPTION_KEY or BETTER_AUTH_SECRET must be set in production");
  }
  return Buffer.from(
    crypto.hkdfSync("sha256", Buffer.from("development-only-secret-do-not-use-in-production-000", "utf8"), Buffer.from("loom-gdrive"), Buffer.from(purpose), 32)
  );
}

export function encryptGDriveSecret(plain: string, purpose: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveGDriveKey(purpose), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc].map((b) => b.toString("base64url")).join(".");
}

export function decryptGDriveSecret(blob: string | null | undefined, purpose: string): string | null {
  if (!blob) return null;
  try {
    const parts = blob.split(".");
    if (parts.length !== 3) return null;
    const [iv, tag, enc] = parts.map((p) => Buffer.from(p, "base64url"));
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", deriveGDriveKey(purpose), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function isAllowedHost(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    if (ALLOW_TEST_HOSTS && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) return true;
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return h === "www.googleapis.com" || h === "oauth2.googleapis.com" || h.endsWith(".googleapis.com") || h.endsWith(".googleusercontent.com");
  } catch {
    return false;
  }
}

const refreshLocks = new Map<string, Promise<string>>();

async function getAccessToken(accountId: string, force = false): Promise<string> {
  const inflight = refreshLocks.get(accountId);
  if (inflight) return inflight;

  const acc = await prisma.googleDriveAccount.findUnique({ where: { id: accountId } });
  if (!acc) throw new Error(`Drive account ${accountId} not found`);
  if (acc.status === "DISABLED") throw new Error(`Drive account ${acc.label} is disabled`);

  const cur = decryptGDriveSecret(acc.accessTokenEnc, "oauth-tokens");
  if (!force && cur && acc.tokenExpiresAt && acc.tokenExpiresAt.getTime() > Date.now() + 5 * 60_000) {
    return cur;
  }

  const p = (async () => {
    const rt = decryptGDriveSecret(acc.refreshTokenEnc, "oauth-tokens");
    if (!rt) throw new Error(`Missing refresh token for ${acc.label}`);

    let clientId = process.env.GOOGLE_CLIENT_ID?.trim() ?? "";
    let clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() ?? "";
    if (acc.oauthClientId) {
      const oc = await prisma.gDriveOAuthClient.findUnique({ where: { id: acc.oauthClientId } });
      if (!oc) throw new Error("OAuth client profile not found");
      clientId = oc.clientId;
      clientSecret = decryptGDriveSecret(oc.clientSecretEnc, "oauth-client-secret") ?? "";
    }
    if (!clientId || !clientSecret) throw new Error("OAuth client credentials missing");

    if (!isAllowedHost(OAUTH_TOKEN_URL)) {
      throw new Error(`Blocked non-Google OAuth token URL: ${OAUTH_TOKEN_URL}`);
    }
    const res = await fetch(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: rt, grant_type: "refresh_token" }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !data.access_token) {
      const needsReauth = data.error === "invalid_grant" || res.status === 400 || res.status === 401;
      await prisma.googleDriveAccount.update({
        where: { id: accountId },
        data: { status: needsReauth ? "NEEDS_REAUTH" : "ERROR", lastError: data.error || `HTTP ${res.status}` },
      });
      throw new Error(`Token refresh failed for ${acc.label}: ${data.error || res.status}`);
    }
    await prisma.googleDriveAccount.update({
      where: { id: accountId },
      data: {
        accessTokenEnc: encryptGDriveSecret(data.access_token, "oauth-tokens"),
        tokenExpiresAt: new Date(Date.now() + (data.expires_in ?? 3600) * 1000),
        status: "CONNECTED",
        lastError: null,
        lastSuccessAt: new Date(),
      },
    });
    return data.access_token;
  })().finally(() => refreshLocks.delete(accountId));

  refreshLocks.set(accountId, p);
  return p;
}

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

async function gdFetch(accountId: string, url: string, init: RequestInit = {}, retry = true, timeoutMs = 45_000): Promise<Response> {
  if (!isAllowedHost(url)) throw new Error(`Blocked non-Google URL: ${url}`);
  let token = await getAccessToken(accountId);
  let refreshed = false;
  const maxAttempts = retry ? 5 : 1;

  let hasAuth = true;
  const curHeadersInit = init.headers;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const headers = new Headers(curHeadersInit);
    if (hasAuth) headers.set("Authorization", `Bearer ${token}`);
    headers.set("User-Agent", USER_AGENT);
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const sig = init.signal ? AbortSignal.any([init.signal, timeoutSig]) : timeoutSig;
    const res = await fetch(url, { ...init, headers, redirect: "manual", signal: sig });
    if (res.status >= 300 && res.status < 400 && res.status !== 308 && res.headers.get("location")) {
      const next = new URL(res.headers.get("location")!, url).toString();
      await res.body?.cancel().catch(() => {});
      if (!isAllowedHost(next)) throw new Error("Blocked non-Google redirect");
      if (new URL(next).origin !== new URL(url).origin) {
        hasAuth = false;
      }
      url = next;
      continue;
    }
    if (res.status === 401 && !refreshed) {
      await res.body?.cancel().catch(() => {});
      refreshed = true;
      token = await getAccessToken(accountId, true);
      continue;
    }
    if (attempt < maxAttempts - 1 && (res.status === 429 || res.status >= 500)) {
      await res.body?.cancel().catch(() => {});
      const ra = Number(res.headers.get("retry-after"));
      const delay = Number.isFinite(ra) && ra > 0 ? Math.min(30_000, ra * 1000) : Math.min(20_000, 600 * Math.pow(2, attempt) + Math.floor(Math.random() * 500));
      await sleep(delay);
      continue;
    }
    return res;
  }
  throw new Error("Drive API failed after retries");
}

function escQ(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/[\r\n\0]/g, " ");
}

export async function refreshQuota(accountId: string): Promise<{ limit: bigint | null; usage: bigint }> {
  const res = await gdFetch(accountId, `${DRIVE_API}/about?fields=storageQuota,user(photoLink)`);
  if (!res.ok) throw new Error(`Quota refresh failed (${res.status})`);
  const data = (await res.json()) as {
    storageQuota?: { limit?: string; usage?: string; usageInDrive?: string; usageInDriveTrash?: string };
    user?: { photoLink?: string };
  };
  const q = data.storageQuota ?? {};
  const limit = q.limit ? BigInt(q.limit) : null;
  const usage = BigInt(q.usage ?? "0");
  const photo = typeof data.user?.photoLink === "string" && /^https:\/\/[a-z0-9.-]*googleusercontent\.com\//i.test(data.user.photoLink)
    ? data.user.photoLink
    : undefined;
  await prisma.googleDriveAccount.update({
    where: { id: accountId },
    data: {
      quotaLimitBytes: limit,
      quotaUsedBytes: usage,
      quotaDriveUsedBytes: BigInt(q.usageInDrive ?? "0"),
      quotaTrashBytes: BigInt(q.usageInDriveTrash ?? "0"),
      quotaUpdatedAt: new Date(),
      lastSuccessAt: new Date(),
      ...(photo ? { avatarUrl: photo } : {}),
    },
  });
  return { limit, usage };
}

export async function ensureDriveFolder(accountId: string, parentId: string, name: string): Promise<string> {
  const q = encodeURIComponent(`'${escQ(parentId)}' in parents and name = '${escQ(name)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
  const list = await gdFetch(accountId, `${DRIVE_API}/files?q=${q}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name)&pageSize=5`);
  if (!list.ok) {
    throw new Error(`Failed to list folder ${name} (${list.status})`);
  }
  const d = (await list.json()) as { files?: { id: string }[] };
  if (d.files?.[0]?.id) return d.files[0].id;
  const create = await gdFetch(accountId, `${DRIVE_API}/files?supportsAllDrives=true&fields=id`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: [parentId] }),
  });
  if (!create.ok) throw new Error(`Failed to create folder ${name} (${create.status})`);
  return ((await create.json()) as { id: string }).id;
}

export async function uploadPackBuffer(
  accountId: string,
  parentId: string,
  name: string,
  data: Buffer,
  bandwidthBps = 0
): Promise<{ fileId: string; md5?: string; size: number }> {
  const initRes = await gdFetch(
    accountId,
    `${DRIVE_UPLOAD_API}/files?uploadType=resumable&supportsAllDrives=true&fields=id,md5Checksum,size`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/octet-stream",
        "X-Upload-Content-Length": String(data.length),
      },
      body: JSON.stringify({ name, parents: [parentId] }),
    }
  );
  if (!initRes.ok) throw new Error(`Resumable init failed (${initRes.status})`);
  const sessionUri = initRes.headers.get("location");
  if (!sessionUri || !isAllowedHost(sessionUri)) throw new Error("Invalid resumable upload URI");

  let offset = 0;
  let zeroProgressTries = 0;
  let uploadedFile: { id: string; md5Checksum?: string; size?: string } | null = null;
  try {
    while (offset < data.length || data.length === 0) {
      const t0 = Date.now();
      const take = data.length === 0 ? 0 : Math.min(CHUNK_ALIGN, data.length - offset);
      const chunk = data.subarray(offset, offset + take);
      const contentRange = data.length === 0 ? "bytes */0" : `bytes ${offset}-${offset + take - 1}/${data.length}`;
      const res = await gdFetch(accountId, sessionUri, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream", "Content-Range": contentRange, "Content-Length": String(chunk.length) },
        body: new Uint8Array(chunk),
      }, true, 120_000);
      if (res.status === 200 || res.status === 201) {
        uploadedFile = (await res.json()) as { id: string; md5Checksum?: string; size?: string };
        break;
      }
      if (res.status !== 308) throw new Error(`Pack upload failed (${res.status})`);
      const range = res.headers.get("range");
      const m = range ? /^bytes=0-(\d+)$/.exec(range.trim()) : null;
      const nextOffset = m ? Number(m[1]) + 1 : 0;
      if (nextOffset <= offset) {
        zeroProgressTries++;
        if (zeroProgressTries >= 5) throw new Error("Pack upload stalled (no forward progress after 5 retries)");
        offset = nextOffset;
        await sleep(500 * zeroProgressTries);
        continue;
      }
      zeroProgressTries = 0;
      offset = nextOffset;
      if (bandwidthBps > 0 && take > 0) {
        const expectedMs = (take / bandwidthBps) * 1000;
        const elapsed = Date.now() - t0;
        if (expectedMs > elapsed) await sleep(expectedMs - elapsed);
      }
    }
  } catch (err) {
    await abortResumableUpload(accountId, sessionUri);
    throw err;
  }
  if (!uploadedFile) {
    await abortResumableUpload(accountId, sessionUri);
    throw new Error("Pack upload finished without Drive file metadata");
  }
  const actualSize = Number(uploadedFile.size ?? data.length);
  if (actualSize !== data.length) {
    await deleteDrivePack(accountId, uploadedFile.id).catch(() => {});
    throw new Error(`Pack upload size mismatch (expected ${data.length}, got ${actualSize})`);
  }
  const localMd5 = crypto.createHash("md5").update(data).digest("hex");
  if (uploadedFile.md5Checksum && uploadedFile.md5Checksum.toLowerCase() !== localMd5) {
    await deleteDrivePack(accountId, uploadedFile.id).catch(() => {});
    throw new Error("Pack upload MD5 integrity mismatch");
  }

  // Record 24h upload bytes atomically and update live quota cache.
  const now = new Date();
  const nextReset = new Date(now.getTime() + DAY_MS);
  const delta = BigInt(data.length);
  await prisma.$executeRaw`
    UPDATE "google_drive_accounts"
    SET
      "uploadedBytes24h" = CASE WHEN "uploadedWindowResetAt" IS NULL OR "uploadedWindowResetAt" <= ${now} THEN ${delta} ELSE "uploadedBytes24h" + ${delta} END,
      "uploadedWindowResetAt" = CASE WHEN "uploadedWindowResetAt" IS NULL OR "uploadedWindowResetAt" <= ${now} THEN ${nextReset} ELSE "uploadedWindowResetAt" END,
      "quotaUsedBytes" = CASE WHEN "quotaUsedBytes" IS NULL THEN NULL ELSE "quotaUsedBytes" + ${delta} END,
      "lastSuccessAt" = ${now}
    WHERE "id" = ${accountId}
  `;

  return { fileId: uploadedFile.id, md5: uploadedFile.md5Checksum, size: Number(uploadedFile.size ?? data.length) };
}

export async function downloadPackBuffer(accountId: string, fileId: string): Promise<Buffer> {
  const res = await gdFetch(accountId, `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, {}, true, 180_000);
  if (!res.ok) throw new Error(`Failed to download pack ${fileId} (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

export async function statDrivePack(accountId: string, fileId: string): Promise<{ exists: boolean; size?: number; md5?: string; trashed?: boolean }> {
  const res = await gdFetch(accountId, `${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,size,md5Checksum,trashed`);
  if (res.status === 404) return { exists: false };
  if (!res.ok) throw new Error(`Stat failed (${res.status})`);
  const d = (await res.json()) as { size?: string; md5Checksum?: string; trashed?: boolean };
  return { exists: !d.trashed, size: d.size ? Number(d.size) : undefined, md5: d.md5Checksum, trashed: d.trashed };
}

export async function abortResumableUpload(accountId: string, sessionUri: string): Promise<void> {
  if (!isAllowedHost(sessionUri)) return;
  try {
    await gdFetch(accountId, sessionUri, { method: "DELETE", signal: AbortSignal.timeout(10_000) }, false);
  } catch {
    /* best-effort cleanup of Google's hidden upload buffer */
  }
}

export async function deleteDrivePack(accountId: string, fileId: string): Promise<void> {
  const res = await gdFetch(accountId, `${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, { method: "DELETE" });
  if (!res.ok && res.status !== 404) throw new Error(`Failed to delete Drive pack ${fileId} (${res.status})`);
}

export async function startDriveResumableUpload(
  accountId: string,
  parentId: string,
  name: string,
  totalSize: number,
  mimeType = "application/octet-stream"
): Promise<string> {
  const initRes = await gdFetch(
    accountId,
    `${DRIVE_UPLOAD_API}/files?uploadType=resumable&supportsAllDrives=true&fields=id,md5Checksum,size`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": mimeType,
        "X-Upload-Content-Length": String(totalSize),
      },
      body: JSON.stringify({ name, parents: [parentId] }),
    }
  );
  if (!initRes.ok) throw new Error(`Resumable init failed (${initRes.status})`);
  const sessionUri = initRes.headers.get("location");
  if (!sessionUri || !isAllowedHost(sessionUri)) throw new Error("Invalid resumable upload URI");
  return sessionUri;
}

export async function putDriveResumableChunk(
  accountId: string,
  sessionUri: string,
  data: Buffer,
  offset: number,
  totalSize: number,
  mimeType = "application/octet-stream"
): Promise<{ done: true; fileId: string; size: number } | { done: false; nextOffset: number }> {
  if (!isAllowedHost(sessionUri)) throw new Error("Invalid resumable upload URI");
  const contentRange = totalSize === 0 ? "bytes */0" : `bytes ${offset}-${offset + data.length - 1}/${totalSize}`;
  const res = await gdFetch(accountId, sessionUri, {
    method: "PUT",
    headers: {
      "Content-Type": mimeType,
      "Content-Range": contentRange,
      "Content-Length": String(data.length),
    },
    body: new Uint8Array(data),
  }, true, 120_000);
  if (res.status === 200 || res.status === 201) {
    const file = (await res.json()) as { id: string; size?: string };
    const now = new Date();
    const nextReset = new Date(now.getTime() + DAY_MS);
    const delta = BigInt(data.length);
    await prisma.$executeRaw`
      UPDATE "google_drive_accounts"
      SET
        "uploadedBytes24h" = CASE WHEN "uploadedWindowResetAt" IS NULL OR "uploadedWindowResetAt" <= ${now} THEN ${delta} ELSE "uploadedBytes24h" + ${delta} END,
        "uploadedWindowResetAt" = CASE WHEN "uploadedWindowResetAt" IS NULL OR "uploadedWindowResetAt" <= ${now} THEN ${nextReset} ELSE "uploadedWindowResetAt" END,
        "quotaUsedBytes" = CASE WHEN "quotaUsedBytes" IS NULL THEN NULL ELSE "quotaUsedBytes" + ${delta} END,
        "lastSuccessAt" = ${now}
      WHERE "id" = ${accountId}
    `;
    return { done: true, fileId: file.id, size: Number(file.size ?? totalSize) };
  }
  if (res.status === 308) {
    const range = res.headers.get("range");
    const m = range ? /^bytes=0-(\d+)$/.exec(range.trim()) : null;
    // Per Google Drive resumable upload protocol, a 308 without Range means 0 bytes committed.
    const nextOffset = m ? Number(m[1]) + 1 : 0;
    const delta = BigInt(Math.max(0, nextOffset - offset));
    if (delta > BigInt(0)) {
      const now = new Date();
      const nextReset = new Date(now.getTime() + DAY_MS);
      await prisma.$executeRaw`
        UPDATE "google_drive_accounts"
        SET
          "uploadedBytes24h" = CASE WHEN "uploadedWindowResetAt" IS NULL OR "uploadedWindowResetAt" <= ${now} THEN ${delta} ELSE "uploadedBytes24h" + ${delta} END,
          "uploadedWindowResetAt" = CASE WHEN "uploadedWindowResetAt" IS NULL OR "uploadedWindowResetAt" <= ${now} THEN ${nextReset} ELSE "uploadedWindowResetAt" END,
          "quotaUsedBytes" = CASE WHEN "quotaUsedBytes" IS NULL THEN NULL ELSE "quotaUsedBytes" + ${delta} END,
          "lastSuccessAt" = ${now}
        WHERE "id" = ${accountId}
      `;
    }
    return { done: false, nextOffset };
  }
  throw new Error(`Resumable chunk upload failed (${res.status})`);
}

export async function listFilesInFolder(accountId: string, folderId: string): Promise<{ id: string; name: string; size?: string }[]> {
  const q = encodeURIComponent(`'${escQ(folderId)}' in parents and trashed = false`);
  const res = await gdFetch(accountId, `${DRIVE_API}/files?q=${q}&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,size)&pageSize=1000`);
  if (!res.ok) return [];
  const d = (await res.json()) as { files?: { id: string; name: string; size?: string }[] };
  return d.files ?? [];
}
