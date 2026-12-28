/**
 * GET /api/gdrive/oauth/callback — finish Google OAuth 2.0 + PKCE flow.
 * Verifies CSRF cookie, single-use DB state, initiating user identity, and
 * Google `sub` on reconnects. Never redirects to an external/arbitrary URL.
 */
import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { getSessionUser } from "@/lib/http";
import { getRedirectUri, resolveOAuthClient } from "@/lib/gdrive/config";
import { decryptSecret, encryptSecret, sha256Hex } from "@/lib/gdrive/crypto";
import { exchangeCodeForTokens, fetchGoogleUserInfo, refreshDriveQuota } from "@/lib/gdrive/client";
import { publish } from "@/lib/events";
import { getDriveAccess } from "@/lib/gdrive/permissions";

const STATE_COOKIE = "loom_gd_oauth_state";
const SAFE_TARGETS = new Set(["/drive", "/settings?tab=gdrive", "/backups"]);

function redirectTo(req: NextRequest, target: string, params: Record<string, string>) {
  const base = (process.env.BETTER_AUTH_URL || req.nextUrl.origin).replace(/\/+$/, "");
  const safePath = SAFE_TARGETS.has(target) ? target : "/drive";
  const url = new URL(`${base}${safePath}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = NextResponse.redirect(url);
  res.cookies.delete({ name: STATE_COOKIE, path: "/api/gdrive/oauth/callback" });
  return res;
}

export async function GET(req: NextRequest) {
  const user = await getSessionUser();
  if (!user || user.disabled || user.deviceId) {
    return redirectTo(req, "/drive", { gdError: "Sign in to Loom in a browser before connecting Google Drive." });
  }

  const oauthErr = req.nextUrl.searchParams.get("error");
  if (oauthErr) {
    return redirectTo(req, "/drive", { gdError: oauthErr === "access_denied" ? "Google sign-in was cancelled." : `Google returned: ${oauthErr}` });
  }

  const code = req.nextUrl.searchParams.get("code");
  const stateParam = req.nextUrl.searchParams.get("state");
  const cookieState = (await cookies()).get(STATE_COOKIE)?.value;

  if (!code || !stateParam || !cookieState || stateParam !== cookieState) {
    return redirectTo(req, "/drive", { gdError: "Invalid or expired Google sign-in session. Please try again." });
  }

  const stateHash = sha256Hex(stateParam);
  const stateRow = await prisma.gDriveOAuthState.findUnique({ where: { stateHash } });
  if (!stateRow || stateRow.consumedAt || stateRow.expiresAt.getTime() < Date.now() || stateRow.userId !== user.id) {
    return redirectTo(req, "/drive", { gdError: "OAuth session expired or does not match your account." });
  }

  // Consume atomically before exchanging code (single-use CSRF guard).
  const consumed = await prisma.gDriveOAuthState.updateMany({
    where: { id: stateRow.id, consumedAt: null },
    data: { consumedAt: new Date() },
  });
  if (consumed.count === 0) {
    return redirectTo(req, stateRow.returnTo, { gdError: "This sign-in request was already used." });
  }

  try {
    const codeVerifier = decryptSecret(stateRow.codeVerifierEnc, "oauth-pkce");
    if (!codeVerifier) throw new Error("Failed to decrypt PKCE verifier");

    const client = await resolveOAuthClient(stateRow.oauthClientId);
    const tokens = await exchangeCodeForTokens({
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      code,
      redirectUri: getRedirectUri(req.nextUrl.origin),
      codeVerifier,
    });
    const profile = await fetchGoogleUserInfo(tokens.access_token!);
    const safeAvatar =
      profile.picture && /^https:\/\/[a-z0-9.-]*googleusercontent\.com\//i.test(profile.picture)
        ? profile.picture
        : null;

    if (stateRow.reconnectAccountId) {
      const existing = await prisma.googleDriveAccount.findUnique({ where: { id: stateRow.reconnectAccountId } });
      if (!existing) throw new Error("Account to reconnect no longer exists.");
      const access = await getDriveAccess(user, existing.id);
      if (!access.canManage) {
        throw new Error("Your permission to reconnect this Google Drive account was revoked.");
      }
      if (existing.googleUserId !== profile.sub) {
        throw new Error(`Please sign in as ${existing.email} to reconnect this Drive (you signed in as ${profile.email}).`);
      }
      const nextRefresh = tokens.refresh_token
        ? encryptSecret(tokens.refresh_token, "oauth-tokens")
        : existing.refreshTokenEnc;
      await prisma.googleDriveAccount.update({
        where: { id: existing.id },
        data: {
          accessTokenEnc: encryptSecret(tokens.access_token!, "oauth-tokens"),
          refreshTokenEnc: nextRefresh,
          tokenExpiresAt: new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000),
          grantedScopes: tokens.scope || existing.grantedScopes,
          email: profile.email,
          avatarUrl: safeAvatar ?? existing.avatarUrl,
          status: "CONNECTED",
          lastError: null,
          lastSuccessAt: new Date(),
        },
      });
      await prisma.auditLog.create({
        data: { userId: user.id, action: "GDRIVE_ACCOUNT_RECONNECTED", details: { driveAccountId: existing.id, email: profile.email } },
      });
      void refreshDriveQuota(existing.id).catch(() => {});
      void publish({ type: "changed", dirs: ["__gdrive__"], userId: user.id });
      return redirectTo(req, stateRow.returnTo, { gdSuccess: "reconnected" });
    }

    if (!tokens.refresh_token) {
      throw new Error("Google did not return a refresh token. Remove Loom's previous access at myaccount.google.com/permissions and try again.");
    }
    if (user.role !== "OWNER" && !user.canAddGoogleDrive) {
      throw new Error("Your permission to connect Google Drive accounts was revoked.");
    }

    const created = await prisma.googleDriveAccount.create({
      data: {
        label: stateRow.label,
        color: stateRow.color,
        oauthClientId: client.id,
        googleUserId: profile.sub,
        email: profile.email,
        avatarUrl: safeAvatar,
        scopeMode: stateRow.scopeMode,
        grantedScopes: tokens.scope || "",
        accessTokenEnc: encryptSecret(tokens.access_token!, "oauth-tokens"),
        refreshTokenEnc: encryptSecret(tokens.refresh_token, "oauth-tokens"),
        tokenExpiresAt: new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000),
        status: "CONNECTED",
        lastSuccessAt: new Date(),
        addedByUserId: user.id,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: user.id,
        action: "GDRIVE_ACCOUNT_CONNECTED",
        details: { driveAccountId: created.id, label: created.label, email: created.email, scopeMode: created.scopeMode },
      },
    });
    void refreshDriveQuota(created.id).catch(() => {});
    void publish({ type: "changed", dirs: ["__gdrive__"], userId: user.id });
    return redirectTo(req, stateRow.returnTo, { gdSuccess: "connected" });
  } catch (err) {
    return redirectTo(req, stateRow.returnTo, { gdError: ((err as Error).message || "Failed to connect Google Drive").slice(0, 200) });
  }
}
