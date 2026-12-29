/**
 * POST /api/gdrive/oauth/start — begin Google OAuth 2.0 + PKCE (S256) flow.
 * Strictly requires a browser/app session (device API tokens cannot link cloud accounts).
 * Supports `nativeHandoff: true` for Windows/Android desktop/mobile apps where Google
 * sign-in runs in the system browser (no shared WebView cookie jar).
 */
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { route, requireBrowserUser, readJson, badRequest, forbidden } from "@/lib/http";
import {
  GDRIVE_SCOPES_FULL,
  GDRIVE_SCOPES_READONLY,
  getRedirectUri,
  isGDriveEnabled,
  resolveOAuthClient,
} from "@/lib/gdrive/config";
import { createPkcePair, encryptSecret, randomToken, sha256Hex } from "@/lib/gdrive/crypto";
import { DRIVE_COLORS, type DriveColor } from "@/lib/gdrive/names";
import { getDriveAccess } from "@/lib/gdrive/permissions";

const STATE_COOKIE = "loom_gd_oauth_state";
const STATE_TTL_MS = 10 * 60 * 1000;
const ALLOWED_RETURN_PATHS = new Set(["/drive", "/settings?tab=gdrive", "/backups"]);

export const POST = route(async (req) => {
  const user = await requireBrowserUser();
  if (user.role !== "OWNER" && !(await isGDriveEnabled())) {
    throw forbidden("Google Drive integration is currently paused by the Owner");
  }

  const body = await readJson<{
    label?: unknown;
    color?: unknown;
    scopeMode?: unknown;
    oauthClientId?: unknown;
    reconnectAccountId?: unknown;
    returnTo?: unknown;
    nativeHandoff?: unknown;
  }>(req);

  const reconnectAccountId = typeof body.reconnectAccountId === "string" && body.reconnectAccountId ? body.reconnectAccountId : null;
  let effectiveOAuthClientId = typeof body.oauthClientId === "string" && body.oauthClientId ? body.oauthClientId : null;
  let label = typeof body.label === "string" ? body.label.trim().slice(0, 60) : "";
  let color: DriveColor = typeof body.color === "string" && (DRIVE_COLORS as readonly string[]).includes(body.color)
    ? (body.color as DriveColor)
    : "sky";
  let scopeMode: "FULL" | "READONLY" = body.scopeMode === "READONLY" ? "READONLY" : "FULL";

  if (reconnectAccountId) {
    const access = await getDriveAccess(user, reconnectAccountId);
    if (!access.canManage) throw forbidden("You cannot reconnect this Google Drive account");
    effectiveOAuthClientId = access.account.oauthClientId ?? (effectiveOAuthClientId || null);
    if (!label) label = access.account.label;
    color = ((DRIVE_COLORS as readonly string[]).includes(access.account.color) ? access.account.color : "sky") as DriveColor;
    scopeMode = access.account.scopeMode;
  } else {
    if (user.role !== "OWNER" && !user.canAddGoogleDrive) {
      throw forbidden("You do not have permission to connect Google Drive accounts");
    }
    if (!label) throw badRequest("Give this Google Drive account a friendly name (e.g. Personal Gmail)");
  }

  const safePath = typeof body.returnTo === "string" && ALLOWED_RETURN_PATHS.has(body.returnTo) ? body.returnTo : "/drive";
  const nativeHandoff = body.nativeHandoff === true;
  const returnTo = nativeHandoff ? `native:${safePath}` : safePath;
  const client = await resolveOAuthClient(effectiveOAuthClientId);
  const state = randomToken(32);
  const stateHash = sha256Hex(state);
  const { verifier, challenge } = createPkcePair();

  await prisma.gDriveOAuthState.create({
    data: {
      stateHash,
      codeVerifierEnc: encryptSecret(verifier, "oauth-pkce"),
      userId: user.id,
      oauthClientId: client.id,
      label,
      color,
      scopeMode,
      reconnectAccountId,
      returnTo,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    },
  });

  if (!nativeHandoff) {
    const secure = process.env.NODE_ENV === "production" && (process.env.BETTER_AUTH_URL ?? "").startsWith("https://");
    (await cookies()).set(STATE_COOKIE, state, {
      httpOnly: true,
      sameSite: "lax",
      secure,
      path: "/api/gdrive/oauth/callback",
      maxAge: STATE_TTL_MS / 1000,
    });
  }

  const authBase = process.env.LOOM_GDRIVE_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth";
  const authUrl = new URL(authBase);
  authUrl.searchParams.set("client_id", client.clientId);
  authUrl.searchParams.set("redirect_uri", getRedirectUri(req.nextUrl.origin));
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", scopeMode === "READONLY" ? GDRIVE_SCOPES_READONLY : GDRIVE_SCOPES_FULL);
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "consent select_account");
  authUrl.searchParams.set("include_granted_scopes", "true");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  return NextResponse.json({
    url: authUrl.toString(),
    ...(nativeHandoff ? { nativeHandoff: true, ref: stateHash } : {}),
  });
});
