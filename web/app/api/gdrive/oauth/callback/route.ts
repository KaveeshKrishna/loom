/**
 * GET  /api/gdrive/oauth/callback — finish web OAuth (strict cookie + session)
 *   or show explicit POST confirmation screen for native Windows/Android handoff
 *   (blocks Drive-linking CSRF by displaying the target Loom account before
 *   exchanging the Google authorization code).
 * POST /api/gdrive/oauth/callback — complete or cancel a confirmed native handoff.
 */
import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { getSessionUser, type SessionUser } from "@/lib/http";
import { getRedirectUri, isGDriveEnabled, resolveOAuthClient } from "@/lib/gdrive/config";
import { decryptSecret, encryptSecret, sha256Hex } from "@/lib/gdrive/crypto";
import { exchangeCodeForTokens, fetchGoogleUserInfo, refreshDriveQuota, revokeGoogleToken } from "@/lib/gdrive/client";
import { publish } from "@/lib/events";
import { getDriveAccess } from "@/lib/gdrive/permissions";
import type { GDriveOAuthState, User } from "@prisma/client";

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

function htmlPage(status: number, bodyInner: string, title: string, allowSelfForm = false): NextResponse {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)} — Loom</title>
<style>
  :root { color-scheme: light dark; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:24px; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:#0f172a; color:#f8fafc; }
  @media (prefers-color-scheme: light) { body { background:#f8fafc; color:#0f172a; } .card { background:#ffffff; border-color:#e2e8f0; } .sub { color:#475569; } .meta { background:#f1f5f9; border-color:#e2e8f0; } .btn-sec { background:#e2e8f0; color:#0f172a; } }
  .card { width:100%; max-width:440px; border:1px solid #334155; background:#1e293b; border-radius:18px; padding:28px; text-align:center; box-shadow:0 20px 45px rgba(0,0,0,.25); }
  .icon { width:52px; height:52px; border-radius:999px; margin:0 auto 14px; display:flex; align-items:center; justify-content:center; font-size:24px; font-weight:700; color:#fff; }
  h1 { margin:0 0 8px; font-size:20px; }
  .sub { margin:0; font-size:14px; line-height:1.5; color:#cbd5e1; }
  .meta { margin:16px 0; padding:12px 14px; border-radius:12px; border:1px solid #334155; background:#0f172a; text-align:left; font-size:13px; line-height:1.5; }
  .row { display:flex; gap:10px; margin-top:18px; }
  button { flex:1; padding:11px 14px; border-radius:10px; border:0; font-size:14px; font-weight:600; cursor:pointer; }
  .btn-pri { background:#3b82f6; color:#fff; }
  .btn-sec { background:#334155; color:#f8fafc; }
  .hint { margin:18px 0 0; font-size:12px; opacity:.72; }
</style>
</head>
<body>
  <div class="card">${bodyInner}</div>
</body>
</html>`;
  const csp = allowSelfForm
    ? "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    : "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  return new NextResponse(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": csp,
    },
  });
}

function nativeResultHtml(ok: boolean, title: string, detail: string): NextResponse {
  const accent = ok ? "#10b981" : "#f43f5e";
  const glyph = ok ? "✓" : "!";
  return htmlPage(
    ok ? 200 : 400,
    `<div class="icon" style="background:${accent}">${glyph}</div>
     <h1>${escapeHtml(title)}</h1>
     <p class="sub">${escapeHtml(detail)}</p>
     <p class="hint">You can close this browser tab and return to the Loom app — it refreshes automatically.</p>`,
    title
  );
}

function nativeConfirmHtml(stateParam: string, code: string, stateRow: GDriveOAuthState, user: User): NextResponse {
  const actionLabel = stateRow.reconnectAccountId ? "Reconnect Google Drive" : "Connect Google Drive";
  return htmlPage(
    200,
    `<div class="icon" style="background:#3b82f6">?</div>
     <h1>Confirm ${escapeHtml(actionLabel)}</h1>
     <p class="sub">Only continue if you just started this sign-in inside your Loom app.</p>
     <div class="meta">
       <div><strong>Loom user:</strong> ${escapeHtml(user.name)} (${escapeHtml(user.email)})</div>
       <div><strong>Drive label:</strong> ${escapeHtml(stateRow.label)}</div>
       <div><strong>Mode:</strong> ${escapeHtml(stateRow.scopeMode)}</div>
     </div>
     <form method="POST" action="/api/gdrive/oauth/callback">
       <input type="hidden" name="state" value="${escapeHtml(stateParam)}" />
       <input type="hidden" name="code" value="${escapeHtml(code)}" />
       <div class="row">
         <button type="submit" name="decision" value="cancel" class="btn-sec">Cancel</button>
         <button type="submit" name="decision" value="confirm" class="btn-pri">Link to ${escapeHtml(user.name)}</button>
       </div>
     </form>
     <p class="hint">If you didn't request this, click Cancel — no Google Drive access will be stored.</p>`,
    `Confirm ${actionLabel}`,
    true
  );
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

async function completeOAuthExchange(opts: {
  req: NextRequest;
  stateRow: GDriveOAuthState;
  user: SessionUser;
  code: string;
}): Promise<{ kind: "connected" | "reconnected"; label: string; email: string }> {
  const { req, stateRow, user, code } = opts;

  if (user.role !== "OWNER" && !(await isGDriveEnabled())) {
    throw new Error("Google Drive integration is currently paused by the Owner.");
  }

  // Pre-validate permissions & DISABLED state BEFORE exchanging the Google auth code.
  if (stateRow.reconnectAccountId) {
    const existing = await prisma.googleDriveAccount.findUnique({ where: { id: stateRow.reconnectAccountId } });
    if (!existing) throw new Error("Account to reconnect no longer exists.");
    if (user.role !== "OWNER" && existing.status === "DISABLED") {
      throw new Error("This Google Drive account is paused by the Owner and cannot be reconnected right now.");
    }
    const access = await getDriveAccess(user, existing.id);
    if (!access.canManage) throw new Error("Permission to reconnect this Google Drive account was revoked.");
  } else if (user.role !== "OWNER" && !user.canAddGoogleDrive) {
    throw new Error("Your permission to connect Google Drive accounts was revoked.");
  }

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

  const revokeOrphan = async () => {
    await revokeGoogleToken({
      accessTokenEnc: tokens.access_token ? encryptSecret(tokens.access_token, "oauth-tokens") : "",
      refreshTokenEnc: tokens.refresh_token ? encryptSecret(tokens.refresh_token, "oauth-tokens") : "",
    }).catch(() => {});
  };

  let profile: { sub: string; email: string; picture?: string };
  try {
    profile = await fetchGoogleUserInfo(tokens.access_token!);
  } catch (err) {
    await revokeOrphan();
    throw err;
  }

  const safeAvatar =
    profile.picture && /^https:\/\/[a-z0-9.-]*googleusercontent\.com\//i.test(profile.picture)
      ? profile.picture
      : null;

  if (stateRow.reconnectAccountId) {
    const existing = await prisma.googleDriveAccount.findUnique({ where: { id: stateRow.reconnectAccountId } });
    if (!existing) {
      await revokeOrphan();
      throw new Error("Account to reconnect no longer exists.");
    }
    if (existing.googleUserId !== profile.sub) {
      await revokeOrphan();
      throw new Error(`Please sign in as ${existing.email} to reconnect this Drive (you signed in as ${profile.email}).`);
    }
    const nextRefresh = tokens.refresh_token ? encryptSecret(tokens.refresh_token, "oauth-tokens") : existing.refreshTokenEnc;
    try {
      await prisma.googleDriveAccount.update({
        where: { id: existing.id },
        data: {
          accessTokenEnc: encryptSecret(tokens.access_token!, "oauth-tokens"),
          refreshTokenEnc: nextRefresh,
          tokenExpiresAt: new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000),
          grantedScopes: tokens.scope || existing.grantedScopes,
          email: profile.email,
          avatarUrl: safeAvatar ?? existing.avatarUrl,
          status: existing.status === "DISABLED" && user.role !== "OWNER" ? "DISABLED" : "CONNECTED",
          lastError: null,
          lastSuccessAt: new Date(),
        },
      });
    } catch (err) {
      await revokeOrphan();
      throw err;
    }
    await prisma.auditLog.create({
      data: { userId: user.id, action: "GDRIVE_ACCOUNT_RECONNECTED", details: { driveAccountId: existing.id, email: profile.email } },
    });
    void refreshDriveQuota(existing.id).catch(() => {});
    void publish({ type: "changed", dirs: ["__gdrive__"], userId: user.id });
    return { kind: "reconnected", label: existing.label, email: profile.email };
  }

  if (!tokens.refresh_token) {
    await revokeOrphan();
    throw new Error("Google did not return a refresh token. Remove Loom's previous access at myaccount.google.com/permissions and try again.");
  }

  let created;
  try {
    created = await prisma.googleDriveAccount.create({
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
  } catch (err) {
    await revokeOrphan();
    throw err;
  }

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      action: "GDRIVE_ACCOUNT_CONNECTED",
      details: { driveAccountId: created.id, label: created.label, email: created.email, scopeMode: created.scopeMode },
    },
  });
  void refreshDriveQuota(created.id).catch(() => {});
  void publish({ type: "changed", dirs: ["__gdrive__"], userId: user.id });
  return { kind: "connected", label: created.label, email: profile.email };
}

export async function GET(req: NextRequest) {
  const oauthErr = req.nextUrl.searchParams.get("error");
  const code = req.nextUrl.searchParams.get("code");
  const stateParam = req.nextUrl.searchParams.get("state");

  const stateHash = stateParam ? sha256Hex(stateParam) : "";
  const stateRow = stateHash ? await prisma.gDriveOAuthState.findUnique({ where: { stateHash } }) : null;
  const isNativeHandoff = Boolean(stateRow?.returnTo.startsWith("native:"));

  // Native handoff GET: NEVER exchange code or mutate GoogleDriveAccount without explicit POST confirmation!
  if (isNativeHandoff && stateRow) {
    if (stateRow.consumedAt || stateRow.resultStatus !== "PENDING") {
      return nativeResultHtml(false, "Already used", "This sign-in session was already completed or cancelled.");
    }
    if (stateRow.expiresAt.getTime() < Date.now()) {
      await prisma.gDriveOAuthState.updateMany({
        where: { id: stateRow.id, consumedAt: null },
        data: { consumedAt: new Date(), resultStatus: "FAILED", resultError: "Sign-in expired." },
      });
      return nativeResultHtml(false, "Sign-in link expired", "Please start Connect Google Drive again inside the Loom app.");
    }
    if (oauthErr) {
      const msg = oauthErr === "access_denied" ? "Google sign-in was cancelled." : `Google returned: ${oauthErr.slice(0, 120)}`;
      await prisma.gDriveOAuthState.updateMany({
        where: { id: stateRow.id, consumedAt: null },
        data: { consumedAt: new Date(), resultStatus: oauthErr === "access_denied" ? "CANCELLED" : "FAILED", resultError: msg },
      });
      return nativeResultHtml(false, "Google sign-in cancelled", msg);
    }
    if (!code) {
      return nativeResultHtml(false, "Missing authorization code", "Please start Connect Google Drive again inside the Loom app.");
    }
    const initiatingUser = await prisma.user.findUnique({ where: { id: stateRow.userId } });
    if (!initiatingUser || initiatingUser.disabled) {
      return nativeResultHtml(false, "Account unavailable", "The Loom account that started this sign-in is disabled or missing.");
    }
    return nativeConfirmHtml(stateParam!, code, stateRow, initiatingUser);
  }

  // Standard web browser OAuth flow (strict session + HttpOnly CSRF cookie).
  const user = await getSessionUser();
  if (!user || user.disabled || user.deviceId) {
    return redirectTo(req, "/drive", { gdError: "Sign in to Loom in a browser before connecting Google Drive." });
  }

  if (oauthErr) {
    if (stateRow && !stateRow.consumedAt && stateRow.userId === user.id) {
      await prisma.gDriveOAuthState
        .updateMany({ where: { id: stateRow.id, consumedAt: null }, data: { consumedAt: new Date(), resultStatus: "CANCELLED" } })
        .catch(() => {});
    }
    return redirectTo(req, stateRow?.returnTo ?? "/drive", {
      gdError: oauthErr === "access_denied" ? "Google sign-in was cancelled." : `Google returned: ${oauthErr.slice(0, 120)}`,
    });
  }

  const cookieState = (await cookies()).get(STATE_COOKIE)?.value;
  if (!code || !stateParam || !cookieState || stateParam !== cookieState) {
    return redirectTo(req, "/drive", { gdError: "Invalid or expired Google sign-in session. Please try again." });
  }

  if (!stateRow || stateRow.consumedAt || stateRow.resultStatus !== "PENDING" || stateRow.expiresAt.getTime() < Date.now() || stateRow.userId !== user.id) {
    return redirectTo(req, "/drive", { gdError: "OAuth session expired or does not match your account." });
  }

  const claimed = await prisma.gDriveOAuthState.updateMany({
    where: { id: stateRow.id, consumedAt: null, resultStatus: "PENDING" },
    data: { resultStatus: "PROCESSING" },
  });
  if (claimed.count === 0) {
    return redirectTo(req, stateRow.returnTo, { gdError: "This sign-in request was already used." });
  }

  try {
    const out = await completeOAuthExchange({ req, stateRow, user, code });
    await prisma.gDriveOAuthState.update({
      where: { id: stateRow.id },
      data: { consumedAt: new Date(), resultStatus: out.kind === "reconnected" ? "RECONNECTED" : "CONNECTED", resultError: null },
    });
    return redirectTo(req, stateRow.returnTo, { gdSuccess: out.kind });
  } catch (err) {
    const msg = ((err as Error).message || "Failed to connect Google Drive").slice(0, 200);
    await prisma.gDriveOAuthState
      .update({ where: { id: stateRow.id }, data: { consumedAt: new Date(), resultStatus: "FAILED", resultError: msg } })
      .catch(() => {});
    return redirectTo(req, stateRow.returnTo, { gdError: msg });
  }
}

export async function POST(req: NextRequest) {
  const fd = await req.formData().catch(() => null);
  const stateParam = String(fd?.get("state") ?? "");
  const code = String(fd?.get("code") ?? "");
  const decision = String(fd?.get("decision") ?? "");

  if (!stateParam) return nativeResultHtml(false, "Invalid request", "Missing OAuth state.");
  const stateHash = sha256Hex(stateParam);
  const stateRow = await prisma.gDriveOAuthState.findUnique({ where: { stateHash } });
  if (!stateRow || !stateRow.returnTo.startsWith("native:")) {
    return nativeResultHtml(false, "Invalid session", "Sign-in session not found.");
  }
  if (stateRow.consumedAt || stateRow.resultStatus !== "PENDING") {
    return nativeResultHtml(false, "Already used", "This sign-in session was already completed or cancelled.");
  }
  if (stateRow.expiresAt.getTime() < Date.now()) {
    await prisma.gDriveOAuthState.updateMany({
      where: { id: stateRow.id, consumedAt: null },
      data: { consumedAt: new Date(), resultStatus: "FAILED", resultError: "Sign-in expired." },
    });
    return nativeResultHtml(false, "Sign-in expired", "Please start Connect Google Drive again inside the Loom app.");
  }

  if (decision !== "confirm") {
    await prisma.gDriveOAuthState.updateMany({
      where: { id: stateRow.id, consumedAt: null, resultStatus: "PENDING" },
      data: { consumedAt: new Date(), resultStatus: "CANCELLED", resultError: "Cancelled by user." },
    });
    return nativeResultHtml(false, "Connection cancelled", "No Google Drive account was linked to Loom.");
  }

  if (!code) return nativeResultHtml(false, "Missing authorization code", "Please try connecting again.");

  const initiatingUser = await prisma.user.findUnique({ where: { id: stateRow.userId } });
  if (!initiatingUser || initiatingUser.disabled) {
    return nativeResultHtml(false, "Account unavailable", "The Loom account that started this sign-in is disabled or missing.");
  }

  // Flip to PROCESSING atomically while leaving consumedAt NULL until terminal state (eliminates mid-exchange false failure!).
  const claimed = await prisma.gDriveOAuthState.updateMany({
    where: { id: stateRow.id, consumedAt: null, resultStatus: "PENDING" },
    data: { resultStatus: "PROCESSING" },
  });
  if (claimed.count === 0) {
    return nativeResultHtml(false, "Already processing", "This sign-in session is already being completed.");
  }

  try {
    const out = await completeOAuthExchange({ req, stateRow, user: initiatingUser, code });
    await prisma.gDriveOAuthState.update({
      where: { id: stateRow.id },
      data: { consumedAt: new Date(), resultStatus: out.kind === "reconnected" ? "RECONNECTED" : "CONNECTED", resultError: null },
    });
    return nativeResultHtml(
      true,
      out.kind === "reconnected" ? "Google Drive reconnected!" : "Google Drive connected!",
      `"${out.label}" (${out.email}) is now linked to Loom (${initiatingUser.name}).`
    );
  } catch (err) {
    const msg = ((err as Error).message || "Failed to connect Google Drive").slice(0, 240);
    await prisma.gDriveOAuthState
      .update({ where: { id: stateRow.id }, data: { consumedAt: new Date(), resultStatus: "FAILED", resultError: msg } })
      .catch(() => {});
    return nativeResultHtml(false, "Could not connect Google Drive", msg);
  }
}
