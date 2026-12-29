/**
 * GET /api/gdrive/oauth/callback — finish Google OAuth 2.0 + PKCE flow.
 *
 * - Standard web flows verify CSRF cookie, single-use DB state, initiating user
 *   session, and Google `sub` on reconnects, then redirect back into Loom.
 * - Native Windows/Android handoff flows (`returnTo` starts with `"native:"`)
 *   run OAuth in the system browser (which does not share the app WebView's
 *   cookies), verify the single-use 256-bit DB state + PKCE verifier + live
 *   initiating user permissions, notify the running app via SSE/status polling,
 *   and return a clean standalone confirmation page telling the user to return
 *   to the Loom app.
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

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function nativeResultHtml(ok: boolean, title: string, detail: string): NextResponse {
  const accent = ok ? "#10b981" : "#f43f5e";
  const glyph = ok ? "✓" : "!";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)} — Loom</title>
<style>
  :root { color-scheme: light dark; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:24px; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:#0f172a; color:#f8fafc; }
  @media (prefers-color-scheme: light) { body { background:#f8fafc; color:#0f172a; } .card { background:#ffffff; border-color:#e2e8f0; } .sub { color:#475569; } }
  .card { width:100%; max-width:440px; border:1px solid #334155; background:#1e293b; border-radius:18px; padding:28px; text-align:center; box-shadow:0 20px 45px rgba(0,0,0,.25); }
  .icon { width:52px; height:52px; border-radius:999px; margin:0 auto 14px; display:flex; align-items:center; justify-content:center; font-size:26px; font-weight:700; color:#fff; background:${accent}; }
  h1 { margin:0 0 8px; font-size:20px; }
  .sub { margin:0; font-size:14px; line-height:1.5; color:#cbd5e1; }
  .hint { margin:18px 0 0; font-size:12px; opacity:.72; }
</style>
</head>
<body>
  <div class="card">
    <div class="icon">${glyph}</div>
    <h1>${escapeHtml(title)}</h1>
    <p class="sub">${escapeHtml(detail)}</p>
    <p class="hint">You can close this browser tab and return to the Loom app — it refreshes automatically.</p>
  </div>
  ${ok ? `<script>setTimeout(function(){try{window.close();}catch(e){}},1200);</script>` : ""}
</body>
</html>`;
  return new NextResponse(html, {
    status: ok ? 200 : 400,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'",
    },
  });
}

function redirectTo(req: NextRequest, target: string, params: Record<string, string>) {
  const base = (process.env.BETTER_AUTH_URL || req.nextUrl.origin).replace(/\/+$/, "");
  const cleanTarget = target.startsWith("native:") ? target.slice("native:".length) : target;
  const safePath = SAFE_TARGETS.has(cleanTarget) ? cleanTarget : "/drive";
  const url = new URL(`${base}${safePath}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = NextResponse.redirect(url);
  res.cookies.delete({ name: STATE_COOKIE, path: "/api/gdrive/oauth/callback" });
  return res;
}

export async function GET(req: NextRequest) {
  const oauthErr = req.nextUrl.searchParams.get("error");
  const code = req.nextUrl.searchParams.get("code");
  const stateParam = req.nextUrl.searchParams.get("state");

  // Peek DB state first so native handoff flows can complete cleanly from the system browser.
  const stateHash = stateParam ? sha256Hex(stateParam) : "";
  const stateRow = stateHash ? await prisma.gDriveOAuthState.findUnique({ where: { stateHash } }) : null;
  const isNativeHandoff = Boolean(stateRow?.returnTo.startsWith("native:"));

  if (isNativeHandoff && stateRow) {
    if (oauthErr) {
      await prisma.gDriveOAuthState.updateMany({ where: { id: stateRow.id, consumedAt: null }, data: { consumedAt: new Date() } }).catch(() => {});
      return nativeResultHtml(
        false,
        "Google sign-in cancelled",
        oauthErr === "access_denied" ? "You cancelled Google sign-in." : `Google returned: ${oauthErr}`
      );
    }
    if (!code || stateRow.consumedAt || stateRow.expiresAt.getTime() < Date.now()) {
      return nativeResultHtml(false, "Sign-in link expired", "Please start Connect Google Drive again inside the Loom app.");
    }
    const initiatingUser = await prisma.user.findUnique({ where: { id: stateRow.userId } });
    if (!initiatingUser || initiatingUser.disabled) {
      return nativeResultHtml(false, "Account unavailable", "The Loom account that started this sign-in is disabled or missing.");
    }
    const consumed = await prisma.gDriveOAuthState.updateMany({
      where: { id: stateRow.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (consumed.count === 0) {
      return nativeResultHtml(false, "Already used", "This sign-in session was already completed.");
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
        const access = await getDriveAccess(initiatingUser, existing.id);
        if (!access.canManage) throw new Error("Permission to reconnect this Google Drive account was revoked.");
        if (existing.googleUserId !== profile.sub) {
          throw new Error(`Please sign in as ${existing.email} to reconnect this Drive (you signed in as ${profile.email}).`);
        }
        const nextRefresh = tokens.refresh_token ? encryptSecret(tokens.refresh_token, "oauth-tokens") : existing.refreshTokenEnc;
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
          data: { userId: initiatingUser.id, action: "GDRIVE_ACCOUNT_RECONNECTED", details: { driveAccountId: existing.id, email: profile.email, stateRef: stateRow.stateHash } },
        });
        void refreshDriveQuota(existing.id).catch(() => {});
        void publish({ type: "changed", dirs: ["__gdrive__"], userId: initiatingUser.id });
        return nativeResultHtml(true, "Google Drive reconnected", `${profile.email} has been reconnected to Loom (${initiatingUser.name}).`);
      }

      if (!tokens.refresh_token) {
        throw new Error("Google did not return a refresh token. Remove Loom's previous access at myaccount.google.com/permissions and try again.");
      }
      if (initiatingUser.role !== "OWNER" && !initiatingUser.canAddGoogleDrive) {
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
          addedByUserId: initiatingUser.id,
        },
      });
      await prisma.auditLog.create({
        data: {
          userId: initiatingUser.id,
          action: "GDRIVE_ACCOUNT_CONNECTED",
          details: { driveAccountId: created.id, label: created.label, email: created.email, scopeMode: created.scopeMode, stateRef: stateRow.stateHash },
        },
      });
      void refreshDriveQuota(created.id).catch(() => {});
      void publish({ type: "changed", dirs: ["__gdrive__"], userId: initiatingUser.id });
      return nativeResultHtml(true, "Google Drive connected!", `"${created.label}" (${profile.email}) is now linked to Loom (${initiatingUser.name}).`);
    } catch (err) {
      return nativeResultHtml(false, "Could not connect Google Drive", ((err as Error).message || "Failed to connect Google Drive").slice(0, 240));
    }
  }

  // Standard web browser OAuth flow (strict session + HttpOnly CSRF cookie).
  const user = await getSessionUser();
  if (!user || user.disabled || user.deviceId) {
    return redirectTo(req, "/drive", { gdError: "Sign in to Loom in a browser before connecting Google Drive." });
  }

  if (oauthErr) {
    return redirectTo(req, "/drive", { gdError: oauthErr === "access_denied" ? "Google sign-in was cancelled." : `Google returned: ${oauthErr}` });
  }

  const cookieState = (await cookies()).get(STATE_COOKIE)?.value;
  if (!code || !stateParam || !cookieState || stateParam !== cookieState) {
    return redirectTo(req, "/drive", { gdError: "Invalid or expired Google sign-in session. Please try again." });
  }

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
