/**
 * gdrive/client.ts — polite, resilient Google Drive API v3 REST client.
 *
 * Key properties:
 *  - Pure `fetch` (zero bloated SDK dependency).
 *  - Per-account token-refresh mutex so concurrent thumbnail/listing loads share
 *    a single refresh request instead of hammering oauth2.googleapis.com.
 *  - Per-account concurrency semaphore + jittered exponential backoff on
 *    429 / 503 / userRateLimitExceeded, honoring `Retry-After`.
 *  - Strict HTTPS Google-domain allowlist on 307 redirects (SSRF defense).
 *  - Honest `User-Agent: Loom/<version>` and standard OAuth 2.0 protocol.
 *  - Automatic `supportsAllDrives=true` & `includeItemsFromAllDrives=true`.
 *  - Live `storageQuota` updates and 24-hour rolling upload byte accounting.
 *  - Safe best-effort token revocation on disconnect.
 */

import type { GoogleDriveAccount } from "@prisma/client";
import pkg from "@/package.json";
import { prisma } from "../prisma";
import { HttpError } from "../http-errors";
import { decryptSecret, encryptSecret } from "./crypto";
import { resolveOAuthClient } from "./config";
import {
  DRIVE_FOLDER_MIME,
  DRIVE_SHORTCUT_MIME,
  escapeDriveQuery,
  isAllowedGoogleHost,
  isValidDriveId,
  sanitizeLocalFilename,
} from "./names";

const DRIVE_API = process.env.LOOM_GDRIVE_API_BASE?.replace(/\/+$/, "") || "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = process.env.LOOM_GDRIVE_UPLOAD_BASE?.replace(/\/+$/, "") || "https://www.googleapis.com/upload/drive/v3";
const OAUTH_TOKEN_URL = process.env.LOOM_GDRIVE_TOKEN_URL || "https://oauth2.googleapis.com/token";
const OAUTH_REVOKE_URL = process.env.LOOM_GDRIVE_REVOKE_URL || "https://oauth2.googleapis.com/revoke";
const ALLOW_CUSTOM_LOCAL_TEST = process.env.LOOM_GDRIVE_ALLOW_TEST_HOSTS === "1";

const USER_AGENT = `Loom/${pkg.version}`;
const MAX_CONCURRENT_PER_ACCOUNT = Math.max(1, Math.min(6, parseInt(process.env.LOOM_GDRIVE_MAX_CONCURRENT ?? "3", 10) || 3));
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const DAY_MS = 86_400_000;

export const DRIVE_FILE_FIELDS =
  "id,name,mimeType,size,modifiedTime,createdTime,parents,trashed,explicitlyTrashed,starred,md5Checksum,sha256Checksum,thumbnailLink,iconLink,webViewLink,owners(displayName,emailAddress),shortcutDetails(targetId,targetMimeType,targetResourceKey),imageMediaMetadata(width,height,time,cameraMake,cameraModel,rotation),videoMediaMetadata(width,height,durationMillis),capabilities(canEdit,canDelete,canDownload,canAddChildren,canTrash,canRename,canCopy),driveId,description,shared";

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  createdTime?: string;
  parents?: string[];
  trashed?: boolean;
  explicitlyTrashed?: boolean;
  starred?: boolean;
  md5Checksum?: string;
  sha256Checksum?: string;
  thumbnailLink?: string;
  iconLink?: string;
  webViewLink?: string;
  owners?: { displayName?: string; emailAddress?: string }[];
  shortcutDetails?: { targetId: string; targetMimeType: string; targetResourceKey?: string };
  imageMediaMetadata?: { width?: number; height?: number; time?: string; cameraMake?: string; cameraModel?: string; rotation?: number };
  videoMediaMetadata?: { width?: number; height?: number; durationMillis?: string };
  capabilities?: { canEdit?: boolean; canDelete?: boolean; canDownload?: boolean; canAddChildren?: boolean; canTrash?: boolean; canRename?: boolean; canCopy?: boolean };
  driveId?: string;
  description?: string;
  shared?: boolean;
}

export interface DriveQuota {
  limit: bigint | null;
  usage: bigint;
  usageInDrive: bigint;
  usageInDriveTrash: bigint;
}

function checkAllowedUrl(urlStr: string): boolean {
  if (isAllowedGoogleHost(urlStr)) return true;
  if (ALLOW_CUSTOM_LOCAL_TEST) {
    try {
      const u = new URL(urlStr);
      return u.hostname === "127.0.0.1" || u.hostname === "localhost";
    } catch {
      return false;
    }
  }
  return false;
}

// ─── Per-account refresh mutex & concurrency semaphore ───────────────────────

const g = globalThis as unknown as {
  __loomGdRefresh?: Map<string, Promise<string>>;
  __loomGdSem?: Map<string, { active: number; queue: (() => void)[] }>;
};
const refreshLocks = (g.__loomGdRefresh ??= new Map());
const semaphores = (g.__loomGdSem ??= new Map());

async function withAccountSlot<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
  let sem = semaphores.get(accountId);
  if (!sem) {
    sem = { active: 0, queue: [] };
    semaphores.set(accountId, sem);
  }
  if (sem.active >= MAX_CONCURRENT_PER_ACCOUNT) {
    await new Promise<void>((resolve) => sem!.queue.push(resolve));
  }
  sem.active++;
  try {
    return await fn();
  } finally {
    sem.active--;
    const next = sem.queue.shift();
    if (next) next();
  }
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(30_000, Math.round(secs * 1000));
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) return Math.min(30_000, Math.max(0, dateMs - Date.now()));
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function isRateLimitError(res: Response): Promise<boolean> {
  if (res.status === 429 || res.status === 503 || res.status === 502 || res.status === 500 || res.status === 504) {
    return true;
  }
  if (res.status === 403) {
    const text = await res.clone().text().catch(() => "");
    return /rateLimitExceeded|userRateLimitExceeded|sharingRateLimitExceeded/i.test(text);
  }
  return false;
}

// ─── Token exchange, refresh & revocation ────────────────────────────────────

export async function exchangeCodeForTokens(opts: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}) {
  const body = new URLSearchParams({
    client_id: opts.clientId,
    client_secret: opts.clientSecret,
    code: opts.code,
    redirect_uri: opts.redirectUri,
    grant_type: "authorization_code",
    code_verifier: opts.codeVerifier,
  });
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    id_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !data.access_token) {
    throw new HttpError(400, data.error_description || data.error || "Google OAuth token exchange failed");
  }
  return data;
}

export async function fetchGoogleUserInfo(accessToken: string): Promise<{ sub: string; email: string; picture?: string }> {
  const url = process.env.LOOM_GDRIVE_USERINFO_URL || "https://openidconnect.googleapis.com/v1/userinfo";
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}`, "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new HttpError(400, "Could not fetch Google account identity");
  const data = (await res.json()) as { sub?: string; email?: string; picture?: string };
  if (!data.sub || !data.email) throw new HttpError(400, "Google account identity response missing sub or email");
  return { sub: data.sub, email: data.email, picture: data.picture };
}

export async function revokeGoogleToken(account: Pick<GoogleDriveAccount, "accessTokenEnc" | "refreshTokenEnc">): Promise<void> {
  const token = decryptSecret(account.refreshTokenEnc, "oauth-tokens") ?? decryptSecret(account.accessTokenEnc, "oauth-tokens");
  if (!token) return;
  try {
    await fetch(OAUTH_REVOKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    /* best-effort revocation */
  }
}

async function getValidAccessToken(accountId: string, forceRefresh = false): Promise<string> {
  const account = await prisma.googleDriveAccount.findUnique({ where: { id: accountId } });
  if (!account) throw new HttpError(404, "Google Drive account not found");
  if (account.status === "DISABLED") throw new HttpError(502, "This Google Drive account is currently paused", { code: "GDRIVE_DISABLED" });

  const currentAccess = decryptSecret(account.accessTokenEnc, "oauth-tokens");
  if (
    !forceRefresh &&
    currentAccess &&
    account.tokenExpiresAt &&
    account.tokenExpiresAt.getTime() > Date.now() + TOKEN_REFRESH_MARGIN_MS
  ) {
    return currentAccess;
  }

  // Re-check lock synchronously AFTER await so concurrent callers share one refresh HTTP request.
  const inflight = refreshLocks.get(accountId);
  if (inflight) return inflight;

  const promise = (async () => {
    const refreshToken = decryptSecret(account.refreshTokenEnc, "oauth-tokens");
    if (!refreshToken) {
      await prisma.googleDriveAccount.update({
        where: { id: accountId },
        data: { status: "NEEDS_REAUTH", lastError: "Refresh token missing or could not be decrypted. Please reconnect." },
      });
      throw new HttpError(424, "Google Drive account needs to be reconnected", { code: "GDRIVE_NEEDS_REAUTH" });
    }
    const client = await resolveOAuthClient(account.oauthClientId);
    const res = await fetch(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !data.access_token) {
      const msg = data.error_description || data.error || `Token refresh failed (${res.status})`;
      const isInvalidGrant = data.error === "invalid_grant" || res.status === 400 || res.status === 401;
      await prisma.googleDriveAccount.update({
        where: { id: accountId },
        data: {
          status: isInvalidGrant ? "NEEDS_REAUTH" : "ERROR",
          lastError: msg.slice(0, 500),
        },
      });
      throw new HttpError(isInvalidGrant ? 424 : 502, isInvalidGrant ? "Google Drive authorization expired. Please reconnect." : msg, isInvalidGrant ? { code: "GDRIVE_NEEDS_REAUTH" } : undefined);
    }
    const expiresAt = new Date(Date.now() + (data.expires_in ?? 3600) * 1000);
    await prisma.googleDriveAccount.update({
      where: { id: accountId },
      data: {
        accessTokenEnc: encryptSecret(data.access_token, "oauth-tokens"),
        tokenExpiresAt: expiresAt,
        status: "CONNECTED",
        lastError: null,
        lastSuccessAt: new Date(),
      },
    });
    return data.access_token;
  })().finally(() => {
    refreshLocks.delete(accountId);
  });

  refreshLocks.set(accountId, promise);
  return promise;
}

/** Record uploaded bytes atomically against this account's rolling 24-hour counter (Google's 750 GB/day limit). */
export async function recordAccountUploadedBytes(accountId: string, bytes: number): Promise<void> {
  if (bytes <= 0) return;
  const now = new Date();
  const nextReset = new Date(now.getTime() + DAY_MS);
  const delta = BigInt(bytes);
  await prisma.$executeRaw`
    UPDATE "google_drive_accounts"
    SET
      "uploadedBytes24h" = CASE WHEN "uploadedWindowResetAt" IS NULL OR "uploadedWindowResetAt" <= ${now} THEN ${delta} ELSE "uploadedBytes24h" + ${delta} END,
      "uploadedWindowResetAt" = CASE WHEN "uploadedWindowResetAt" IS NULL OR "uploadedWindowResetAt" <= ${now} THEN ${nextReset} ELSE "uploadedWindowResetAt" END,
      "lastSuccessAt" = ${now}
    WHERE "id" = ${accountId}
  `;
}

/** Safe unauthenticated fetch strictly for `*.googleusercontent.com` thumbnails & account avatars (never leaks Bearer token). */
export async function fetchGoogleImage(
  urlStr: string,
  maxBytes: number,
  signal?: AbortSignal
): Promise<{ buffer: Buffer; contentType: string } | null> {
  let current = urlStr;
  for (let i = 0; i < 4; i++) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      return null;
    }
    const isTest = ALLOW_CUSTOM_LOCAL_TEST && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
    const isGoogleImg = parsed.protocol === "https:" && /(^|\.)googleusercontent\.com$/i.test(parsed.hostname);
    if (!isGoogleImg && !isTest) return null;
    const res = await fetch(current, {
      redirect: "manual",
      headers: { "User-Agent": USER_AGENT },
      signal: signal ?? AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (!res) return null;
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return null;
      current = new URL(loc, current).toString();
      continue;
    }
    if (!res.ok) return null;
    const ct = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!ct.startsWith("image/") || ct === "image/svg+xml") return null;
    const cl = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(cl) && cl > maxBytes) return null;
    if (!res.body) return null;
    const reader = res.body.getReader();
    const parts: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > maxBytes) {
            void reader.cancel();
            return null;
          }
          parts.push(Buffer.from(value));
        }
      }
    } catch {
      return null;
    }
    return { buffer: Buffer.concat(parts, total), contentType: ct };
  }
  return null;
}

// ─── Core resilient fetch with safe 307 redirect handling ────────────────────

async function fetchWithRedirects(
  url: string,
  init: RequestInit,
  maxRedirects = 5
): Promise<Response> {
  let current = url;
  const origOrigin = (() => {
    try {
      return new URL(url).origin;
    } catch {
      return "";
    }
  })();
  for (let i = 0; i <= maxRedirects; i++) {
    if (!checkAllowedUrl(current)) {
      throw new HttpError(502, "Blocked unexpected redirect host from Google Drive");
    }
    const headers = new Headers(init.headers);
    if (origOrigin) {
      try {
        if (new URL(current).origin !== origOrigin) headers.delete("Authorization");
      } catch {
        headers.delete("Authorization");
      }
    }
    const res = await fetch(current, { ...init, headers, redirect: "manual" });
    if (res.status >= 300 && res.status < 400 && res.status !== 308) {
      const loc = res.headers.get("location");
      if (!loc) return res;
      const next = new URL(loc, current).toString();
      if (!checkAllowedUrl(next)) {
        throw new HttpError(502, "Blocked unexpected redirect host from Google Drive");
      }
      current = next;
      continue;
    }
    return res;
  }
  throw new HttpError(502, "Too many redirects from Google Drive");
}

export async function gdriveFetch(
  accountId: string,
  url: string,
  init: RequestInit = {},
  opts: { retry?: boolean; signal?: AbortSignal; skipSlot?: boolean } = {}
): Promise<Response> {
  const exec = async (): Promise<Response> => {
    let token = await getValidAccessToken(accountId);
    const maxAttempts = opts.retry === false ? 1 : 4;
    let refreshed = false;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);
      headers.set("User-Agent", USER_AGENT);

      const res = await fetchWithRedirects(url, { ...init, headers, signal: opts.signal ?? init.signal });
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        token = await getValidAccessToken(accountId, true);
        continue;
      }
      if (res.ok || res.status === 206 || res.status === 308 || res.status === 304) {
        void prisma.googleDriveAccount
          .updateMany({ where: { id: accountId, status: "CONNECTED" }, data: { lastSuccessAt: new Date() } })
          .catch(() => {});
        return res;
      }
      if (attempt < maxAttempts - 1 && (await isRateLimitError(res))) {
        const ra = parseRetryAfterMs(res.headers.get("retry-after"));
        const backoff = ra ?? Math.min(16_000, 500 * Math.pow(2, attempt) + Math.floor(Math.random() * 400));
        await sleep(backoff);
        continue;
      }
      return res;
    }
    throw new HttpError(502, "Google Drive request failed after retries");
  };

  return opts.skipSlot ? exec() : withAccountSlot(accountId, exec);
}

async function throwDriveError(res: Response, fallback: string): Promise<never> {
  const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  const msg = json?.error?.message || fallback;
  if (res.status === 401) throw new HttpError(424, msg, { code: "GDRIVE_NEEDS_REAUTH" });
  if (res.status === 403) throw new HttpError(502, msg, { code: "GDRIVE_FORBIDDEN" });
  const status = res.status === 404 ? 404 : res.status === 429 ? 429 : 502;
  throw new HttpError(status, msg);
}

// ─── Typed Drive v3 Operations ───────────────────────────────────────────────

export async function refreshDriveQuota(accountId: string): Promise<DriveQuota> {
  const res = await gdriveFetch(accountId, `${DRIVE_API}/about?fields=storageQuota,user(photoLink)`);
  if (!res.ok) await throwDriveError(res, "Failed to read Google Drive quota");
  const data = (await res.json()) as {
    storageQuota?: { limit?: string; usage?: string; usageInDrive?: string; usageInDriveTrash?: string };
    user?: { photoLink?: string };
  };
  const q = data.storageQuota ?? {};
  const quota: DriveQuota = {
    limit: q.limit ? BigInt(q.limit) : null,
    usage: BigInt(q.usage ?? "0"),
    usageInDrive: BigInt(q.usageInDrive ?? "0"),
    usageInDriveTrash: BigInt(q.usageInDriveTrash ?? "0"),
  };
  const photo =
    typeof data.user?.photoLink === "string" && /^https:\/\/[a-z0-9.-]*googleusercontent\.com\//i.test(data.user.photoLink)
      ? data.user.photoLink
      : undefined;
  await prisma.googleDriveAccount.update({
    where: { id: accountId },
    data: {
      quotaLimitBytes: quota.limit,
      quotaUsedBytes: quota.usage,
      quotaDriveUsedBytes: quota.usageInDrive,
      quotaTrashBytes: quota.usageInDriveTrash,
      quotaUpdatedAt: new Date(),
      ...(photo ? { avatarUrl: photo } : {}),
    },
  });
  return quota;
}

export async function listDriveFiles(
  accountId: string,
  params: {
    q: string;
    pageSize?: number;
    pageToken?: string;
    orderBy?: string;
    fields?: string;
    spaces?: string;
  }
): Promise<{ files: DriveFile[]; nextPageToken?: string }> {
  const url = new URL(`${DRIVE_API}/files`);
  url.searchParams.set("q", params.q);
  url.searchParams.set("pageSize", String(Math.min(1000, Math.max(1, params.pageSize ?? 100))));
  url.searchParams.set("supportsAllDrives", "true");
  url.searchParams.set("includeItemsFromAllDrives", "true");
  url.searchParams.set("fields", params.fields ?? `nextPageToken,files(${DRIVE_FILE_FIELDS})`);
  if (params.pageToken) url.searchParams.set("pageToken", params.pageToken);
  if (params.orderBy) url.searchParams.set("orderBy", params.orderBy);
  if (params.spaces) url.searchParams.set("spaces", params.spaces);

  const res = await gdriveFetch(accountId, url.toString());
  if (!res.ok) await throwDriveError(res, "Failed to list Google Drive files");
  return (await res.json()) as { files: DriveFile[]; nextPageToken?: string };
}

export async function listSharedDrives(accountId: string): Promise<{ id: string; name: string }[]> {
  const url = new URL(`${DRIVE_API}/drives`);
  url.searchParams.set("pageSize", "100");
  url.searchParams.set("fields", "drives(id,name)");
  const res = await gdriveFetch(accountId, url.toString());
  if (!res.ok) return []; // Personal Gmail accounts may return empty or 403 for team drives
  const data = (await res.json()) as { drives?: { id: string; name: string }[] };
  return data.drives ?? [];
}

export async function getDriveFile(accountId: string, fileId: string, fields = DRIVE_FILE_FIELDS): Promise<DriveFile> {
  if (!isValidDriveId(fileId)) throw new HttpError(400, "Invalid Google Drive file ID");
  const url = `${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=${encodeURIComponent(fields)}`;
  const res = await gdriveFetch(accountId, url);
  if (!res.ok) await throwDriveError(res, "File not found in Google Drive");
  return (await res.json()) as DriveFile;
}

/** Resolve shortcut target metadata if `file` is a Google Drive shortcut. */
export async function resolveShortcutIfNeeded(accountId: string, file: DriveFile): Promise<DriveFile> {
  if (file.mimeType !== DRIVE_SHORTCUT_MIME || !file.shortcutDetails?.targetId) return file;
  return getDriveFile(accountId, file.shortcutDetails.targetId);
}

export async function findChildByName(
  accountId: string,
  parentId: string,
  name: string,
  mimeType?: string
): Promise<DriveFile | null> {
  const clauses = [
    `'${escapeDriveQuery(parentId)}' in parents`,
    `name = '${escapeDriveQuery(name)}'`,
    `trashed = false`,
  ];
  if (mimeType) clauses.push(`mimeType = '${escapeDriveQuery(mimeType)}'`);
  const { files } = await listDriveFiles(accountId, { q: clauses.join(" and "), pageSize: 10 });
  return files[0] ?? null;
}

export async function createDriveFolder(
  accountId: string,
  parentId: string,
  name: string,
  ifExists: "reuse" | "create" = "create"
): Promise<{ file: DriveFile; reused: boolean }> {
  if (!isValidDriveId(parentId)) throw new HttpError(400, "Invalid parent folder ID");
  if (ifExists === "reuse") {
    const existing = await findChildByName(accountId, parentId, name, DRIVE_FOLDER_MIME);
    if (existing) return { file: existing, reused: true };
  }
  const res = await gdriveFetch(accountId, `${DRIVE_API}/files?supportsAllDrives=true&fields=${encodeURIComponent(DRIVE_FILE_FIELDS)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: DRIVE_FOLDER_MIME, parents: [parentId] }),
  });
  if (!res.ok) await throwDriveError(res, "Failed to create Google Drive folder");
  return { file: (await res.json()) as DriveFile, reused: false };
}

export async function updateDriveFileMeta(
  accountId: string,
  fileId: string,
  patch: { name?: string; starred?: boolean; trashed?: boolean; description?: string },
  opts?: { addParents?: string[]; removeParents?: string[] }
): Promise<DriveFile> {
  if (!isValidDriveId(fileId)) throw new HttpError(400, "Invalid Google Drive file ID");
  const url = new URL(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`);
  url.searchParams.set("supportsAllDrives", "true");
  url.searchParams.set("fields", DRIVE_FILE_FIELDS);
  if (opts?.addParents?.length) url.searchParams.set("addParents", opts.addParents.join(","));
  if (opts?.removeParents?.length) url.searchParams.set("removeParents", opts.removeParents.join(","));

  const res = await gdriveFetch(accountId, url.toString(), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) await throwDriveError(res, "Failed to update Google Drive item");
  return (await res.json()) as DriveFile;
}

export async function copyDriveFile(
  accountId: string,
  fileId: string,
  opts: { name?: string; parentId?: string }
): Promise<DriveFile> {
  if (!isValidDriveId(fileId)) throw new HttpError(400, "Invalid Google Drive file ID");
  const body: Record<string, unknown> = {};
  if (opts.name) body.name = opts.name;
  if (opts.parentId) body.parents = [opts.parentId];
  const res = await gdriveFetch(
    accountId,
    `${DRIVE_API}/files/${encodeURIComponent(fileId)}/copy?supportsAllDrives=true&fields=${encodeURIComponent(DRIVE_FILE_FIELDS)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );
  if (!res.ok) await throwDriveError(res, "Failed to copy Google Drive file");
  return (await res.json()) as DriveFile;
}

export async function deleteDriveFilePermanent(accountId: string, fileId: string): Promise<void> {
  if (!isValidDriveId(fileId)) throw new HttpError(400, "Invalid Google Drive file ID");
  const res = await gdriveFetch(accountId, `${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, {
    method: "DELETE",
  });
  if (!res.ok && res.status !== 404) await throwDriveError(res, "Failed to permanently delete Google Drive file");
}

/** Permanently empty the entire personal Google Drive Trash in one atomic API call. */
export async function emptyDriveTrash(accountId: string): Promise<void> {
  const res = await gdriveFetch(accountId, `${DRIVE_API}/files/trash`, {
    method: "DELETE",
  });
  if (!res.ok) await throwDriveError(res, "Failed to empty Google Drive Trash");
}

export async function streamDriveMedia(
  accountId: string,
  fileId: string,
  opts: { range?: string | null; exportMime?: string | null; signal?: AbortSignal } = {}
): Promise<Response> {
  if (!isValidDriveId(fileId)) throw new HttpError(400, "Invalid Google Drive file ID");
  const headers: Record<string, string> = {};
  if (opts.range && !opts.exportMime) headers.Range = opts.range;
  const url = opts.exportMime
    ? `${DRIVE_API}/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(opts.exportMime)}`
    : `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  return gdriveFetch(accountId, url, { headers, signal: opts.signal }, { skipSlot: true });
}

export async function uploadDriveContentSimple(
  accountId: string,
  opts: { fileId?: string; parentId?: string; name: string; mimeType: string; content: Buffer }
): Promise<DriveFile> {
  const safeMime = (opts.mimeType || "application/octet-stream").replace(/[\r\n]+/g, " ").trim() || "application/octet-stream";
  if (opts.fileId) {
    if (!isValidDriveId(opts.fileId)) throw new HttpError(400, "Invalid Google Drive file ID");
    const res = await gdriveFetch(
      accountId,
      `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(opts.fileId)}?uploadType=media&supportsAllDrives=true&fields=${encodeURIComponent(DRIVE_FILE_FIELDS)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": safeMime },
        body: new Uint8Array(opts.content),
      }
    );
    if (!res.ok) await throwDriveError(res, "Failed to update file content on Google Drive");
    await recordAccountUploadedBytes(accountId, opts.content.length);
    return (await res.json()) as DriveFile;
  }

  const boundary = `loom_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const meta = JSON.stringify({ name: opts.name, mimeType: safeMime, ...(opts.parentId ? { parents: [opts.parentId] } : {}) });
  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${safeMime}\r\n\r\n`
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--`);
  const body = Buffer.concat([preamble, opts.content, epilogue]);
  const res = await gdriveFetch(
    accountId,
    `${DRIVE_UPLOAD_API}/files?uploadType=multipart&supportsAllDrives=true&fields=${encodeURIComponent(DRIVE_FILE_FIELDS)}`,
    {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body: new Uint8Array(body),
    }
  );
  if (!res.ok) await throwDriveError(res, "Failed to create file on Google Drive");
  await recordAccountUploadedBytes(accountId, opts.content.length);
  return (await res.json()) as DriveFile;
}

/** Initiate a Google Drive resumable upload session. Returns the secret Google Session URI (keep server-side!). */
export async function initiateResumableUpload(
  accountId: string,
  opts: { parentId?: string; existingFileId?: string; name: string; mimeType: string; size: number; modifiedTime?: string }
): Promise<string> {
  const isUpdate = Boolean(opts.existingFileId);
  const url = isUpdate
    ? `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(opts.existingFileId!)}?uploadType=resumable&supportsAllDrives=true&fields=${encodeURIComponent(DRIVE_FILE_FIELDS)}`
    : `${DRIVE_UPLOAD_API}/files?uploadType=resumable&supportsAllDrives=true&fields=${encodeURIComponent(DRIVE_FILE_FIELDS)}`;

  const meta: Record<string, unknown> = { name: opts.name };
  if (!isUpdate && opts.parentId) meta.parents = [opts.parentId];
  if (opts.modifiedTime) meta.modifiedTime = opts.modifiedTime;

  const res = await gdriveFetch(accountId, url, {
    method: isUpdate ? "PATCH" : "POST",
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": opts.mimeType || "application/octet-stream",
      "X-Upload-Content-Length": String(opts.size),
    },
    body: JSON.stringify(meta),
  });
  if (!res.ok) await throwDriveError(res, "Failed to start resumable upload on Google Drive");
  const sessionUri = res.headers.get("location");
  if (!sessionUri || !checkAllowedUrl(sessionUri)) {
    throw new HttpError(502, "Google Drive returned an invalid upload session URL");
  }
  return sessionUri;
}

/** Upload one chunk to a Google Drive resumable session URI. */
export async function putResumableChunk(
  accountId: string,
  sessionUri: string,
  opts: { data: Buffer; start: number; total: number; mimeType: string; signal?: AbortSignal }
): Promise<{ done: true; file: DriveFile } | { done: false; committedEnd: number }> {
  if (!checkAllowedUrl(sessionUri)) throw new HttpError(502, "Invalid resumable upload URI");
  const end = opts.start + opts.data.length - 1;
  const contentRange = opts.total === 0 ? "bytes */0" : `bytes ${opts.start}-${end}/${opts.total}`;
  const res = await gdriveFetch(
    accountId,
    sessionUri,
    {
      method: "PUT",
      headers: {
        "Content-Type": opts.mimeType || "application/octet-stream",
        "Content-Range": contentRange,
        "Content-Length": String(opts.data.length),
      },
      body: new Uint8Array(opts.data),
      signal: opts.signal,
    }
  );
  if (res.status === 200 || res.status === 201) {
    const file = (await res.json()) as DriveFile;
    await recordAccountUploadedBytes(accountId, opts.data.length);
    return { done: true, file };
  }
  if (res.status === 308) {
    const range = res.headers.get("range");
    const m = range ? /^bytes=0-(\d+)$/.exec(range.trim()) : null;
    const committedEnd = m ? Number(m[1]) + 1 : opts.start + opts.data.length;
    await recordAccountUploadedBytes(accountId, Math.max(0, committedEnd - opts.start));
    return { done: false, committedEnd };
  }
  return await throwDriveError(res, `Upload chunk failed (HTTP ${res.status})`);
}

/** Query the last committed byte offset of a Google Drive resumable upload session (308 recovery). */
export async function queryResumableOffset(accountId: string, sessionUri: string, total: number): Promise<number> {
  if (!checkAllowedUrl(sessionUri)) throw new HttpError(502, "Invalid resumable upload URI");
  const res = await gdriveFetch(
    accountId,
    sessionUri,
    {
      method: "PUT",
      headers: { "Content-Range": `bytes */${total}`, "Content-Length": "0" },
    },
    { skipSlot: true }
  );
  if (res.status === 200 || res.status === 201) return total;
  if (res.status === 308) {
    const range = res.headers.get("range");
    const m = range ? /^bytes=0-(\d+)$/.exec(range.trim()) : null;
    return m ? Number(m[1]) + 1 : 0;
  }
  throw new HttpError(res.status === 404 || res.status === 410 ? 404 : 502, "Google upload session expired");
}

/** Best-effort abort of a Google Drive resumable upload session (deletes Google's hidden upload buffer). */
export async function abortResumableUpload(accountId: string, sessionUri: string): Promise<void> {
  if (!checkAllowedUrl(sessionUri)) return;
  try {
    await gdriveFetch(
      accountId,
      sessionUri,
      { method: "DELETE", signal: AbortSignal.timeout(10_000) },
      { retry: false, skipSlot: true }
    );
  } catch {
    /* best-effort cleanup */
  }
}

export function buildDriveFileUrl(file: DriveFile): string {
  return file.webViewLink ?? `https://drive.google.com/file/d/${encodeURIComponent(file.id)}/view`;
}

/** Build a sanitized display name map for listing deduplication on local copies. */
export function localNameForDriveFile(file: DriveFile): string {
  return sanitizeLocalFilename(file.name);
}
