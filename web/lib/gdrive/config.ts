/**
 * gdrive/config.ts — Google Drive global toggle & multi-OAuth-client resolver.
 *
 * Users configure ONE Google Cloud OAuth Client ID/Secret once in Settings →
 * Google Drive (stored AES-256-GCM encrypted in Postgres) and can then link
 * multiple Google accounts via OAuth. Optional `.env` vars (`GOOGLE_CLIENT_ID`,
 * `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`) act as a fallback read-only
 * client profile when present.
 */

import { prisma } from "../prisma";
import { decryptSecret, encryptSecret } from "./crypto";
import { badRequest, notFound } from "../http-errors";

const GDRIVE_ENABLED_KEY = "gdrive_enabled";

export const GDRIVE_SCOPES_FULL = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/drive",
].join(" ");

export const GDRIVE_SCOPES_READONLY = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/drive.readonly",
].join(" ");

export interface ResolvedOAuthClient {
  id: string | null; // null = env fallback
  name: string;
  clientId: string;
  clientSecret: string;
  source: "db" | "env";
  isDefault: boolean;
}

export async function isGDriveEnabled(): Promise<boolean> {
  const row = await prisma.systemStatus.findUnique({ where: { key: GDRIVE_ENABLED_KEY } });
  // Enabled by default once an OAuth client is configured; Owner can pause instantly.
  return row ? row.value === "true" : true;
}

export async function setGDriveEnabled(enabled: boolean): Promise<void> {
  await prisma.systemStatus.upsert({
    where: { key: GDRIVE_ENABLED_KEY },
    update: { value: enabled ? "true" : "false" },
    create: { key: GDRIVE_ENABLED_KEY, value: enabled ? "true" : "false" },
  });
}

export function getRedirectUri(originOverride?: string): string {
  const envUri = process.env.GOOGLE_REDIRECT_URI?.trim();
  if (envUri) return envUri;
  const base = (process.env.BETTER_AUTH_URL || originOverride || "http://localhost:3000").replace(/\/+$/, "");
  return `${base}/api/gdrive/oauth/callback`;
}

export function envOAuthClient(): ResolvedOAuthClient | null {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  return {
    id: null,
    name: "Environment (.env)",
    clientId,
    clientSecret,
    source: "env",
    isDefault: true,
  };
}

/** Public-safe summary of configured OAuth clients (NEVER exposes client secrets). */
export async function listOAuthClientsPublic() {
  const rows = await prisma.gDriveOAuthClient.findMany({
    include: { _count: { select: { accounts: true } } },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
  });
  const list = rows.map((r) => ({
    id: r.id,
    name: r.name,
    clientId: r.clientId,
    isDefault: r.isDefault,
    source: "db" as const,
    accountCount: r._count.accounts,
    createdAt: r.createdAt.toISOString(),
  }));
  const env = envOAuthClient();
  if (env) {
    const envCount = await prisma.googleDriveAccount.count({ where: { oauthClientId: null } });
    list.unshift({
      id: "env",
      name: env.name,
      clientId: env.clientId,
      isDefault: !rows.some((r) => r.isDefault),
      source: "db" as const,
      accountCount: envCount,
      createdAt: new Date(0).toISOString(),
    });
    return list.map((item) => (item.id === "env" ? { ...item, source: "env" as const } : item));
  }
  return list;
}

export async function isOAuthConfigured(): Promise<boolean> {
  if (envOAuthClient()) return true;
  const count = await prisma.gDriveOAuthClient.count();
  return count > 0;
}

/** Resolve an OAuth client (with decrypted secret) for server-side token exchange/refresh. */
export async function resolveOAuthClient(oauthClientId?: string | null): Promise<ResolvedOAuthClient> {
  if (oauthClientId && oauthClientId !== "env") {
    const row = await prisma.gDriveOAuthClient.findUnique({ where: { id: oauthClientId } });
    if (!row) throw notFound("Google OAuth client configuration not found");
    const secret = decryptSecret(row.clientSecretEnc, "oauth-client-secret");
    if (!secret) throw badRequest("Stored Google OAuth client secret could not be decrypted. Re-enter it in Settings → Google Drive.");
    return { id: row.id, name: row.name, clientId: row.clientId, clientSecret: secret, source: "db", isDefault: row.isDefault };
  }
  if (oauthClientId === "env") {
    const env = envOAuthClient();
    if (!env) throw notFound("Environment Google OAuth credentials are not configured");
    return env;
  }
  const dbDefault =
    (await prisma.gDriveOAuthClient.findFirst({ where: { isDefault: true } })) ??
    (await prisma.gDriveOAuthClient.findFirst({ orderBy: { createdAt: "asc" } }));
  if (dbDefault) {
    const secret = decryptSecret(dbDefault.clientSecretEnc, "oauth-client-secret");
    if (secret) {
      return {
        id: dbDefault.id,
        name: dbDefault.name,
        clientId: dbDefault.clientId,
        clientSecret: secret,
        source: "db",
        isDefault: dbDefault.isDefault,
      };
    }
  }
  const env = envOAuthClient();
  if (env) return env;
  throw badRequest("Google OAuth is not configured yet. Add a Client ID and Secret in Settings → Google Drive.");
}

export async function createOAuthClient(opts: {
  name: string;
  clientId: string;
  clientSecret: string;
  isDefault?: boolean;
}) {
  const name = opts.name.trim().slice(0, 80);
  const clientId = opts.clientId.trim();
  const clientSecret = opts.clientSecret.trim();
  if (!name) throw badRequest("Profile name is required");
  if (!clientId || clientId.length < 10) throw badRequest("A valid Google OAuth Client ID is required");
  if (!clientSecret || clientSecret.length < 10) throw badRequest("A valid Google OAuth Client Secret is required");

  return prisma.$transaction(async (tx) => {
    const count = await tx.gDriveOAuthClient.count();
    const makeDefault = Boolean(opts.isDefault) || count === 0;
    if (makeDefault) {
      await tx.gDriveOAuthClient.updateMany({ data: { isDefault: false } });
    }
    return tx.gDriveOAuthClient.create({
      data: {
        name,
        clientId,
        clientSecretEnc: encryptSecret(clientSecret, "oauth-client-secret"),
        isDefault: makeDefault,
      },
      select: { id: true, name: true, clientId: true, isDefault: true, createdAt: true },
    });
  });
}

/** Upload chunk size rounded down to an exact multiple of 256 KiB (Google resumable rule). */
export function gdriveUploadChunkBytes(): number {
  const rawMb = parseInt(process.env.LOOM_GDRIVE_UPLOAD_CHUNK_MB ?? "8", 10) || 8;
  const clampedMb = Math.min(32, Math.max(1, rawMb));
  const unit = 256 * 1024;
  return Math.max(unit, Math.floor((clampedMb * 1024 * 1024) / unit) * unit);
}

/** Google Drive rolling 24-hour upload limit per account (750 GB). */
export const GOOGLE_DAILY_UPLOAD_LIMIT_BYTES = BigInt(750) * BigInt(1000) ** BigInt(3);

export function gdriveCacheMaxBytes(): bigint {
  const gb = parseFloat(process.env.LOOM_GDRIVE_CACHE_MAX_GB ?? "10");
  const safe = Number.isFinite(gb) && gb > 0 ? gb : 10;
  return BigInt(Math.round(safe * 1024 ** 3));
}
