# Google Drive Integration

Loom 3.0+ lets you connect and manage **multiple Google Drive accounts** from one unified interface — browse, search, edit text/code files, stream photos and videos (including on-demand HLS transcoding for non-browser formats), drag-and-drop upload files, download ZIPs, and transfer files bidirectionally between your local SSD and Google Drive.

## Quick Setup (One OAuth Client for All Your Accounts)

You do **not** need separate `.env` entries for each Gmail account. Configure **one** Google Cloud OAuth Client once in **Settings → Google Drive**, then click **Connect Google Drive** for each Google account you want to link.

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and create (or pick) a project.
2. Go to **APIs & Services → Library** and enable **Google Drive API**.
3. Go to **Google Auth Platform**:
   - Under **Branding** & **Audience**, choose **External** (or **Internal** if all accounts belong to one Google Workspace organization).
   - Add your app name (e.g., *Loom*) and support email.
   - **Important — prevent 7-day token expiry:** Under **Audience → Publishing status**, click **Publish app** to switch from **Testing** to **In production**. In *Testing* mode, Google expires Drive refresh tokens after 7 days. For personal/self-hosted use (< 100 unique Google accounts), you do **not** need formal Google verification — when connecting an account, simply click **Advanced → Go to Loom (unsafe)** once.
4. Go to **Google Auth Platform → Clients → Create client**:
   - Application type: **Web application**.
   - **Authorized redirect URIs**: Copy the exact URI shown at the top of **Settings → Google Drive** (normally `https://<your-loom-domain>/api/gdrive/oauth/callback`).
5. Paste the **Client ID** and **Client Secret** into **Settings → Google Drive → OAuth Client Profiles → Add Client**. Loom encrypts the secret with **AES-256-GCM** before storing it in PostgreSQL.
6. Go to **Google Drive** in the sidebar and click **Connect Google Drive**.

> **Optional `.env` override:** You can instead set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI` in `.env` (see `.env.example`). Database-stored profiles are managed in Settings and never expose secrets back to the browser.

## Permissions & Security Model

- **Default-deny:** Every non-Owner user starts with **zero** Google Drive access (`canAccessGoogleDrive = false`, `canAddGoogleDrive = false`, no Drive grants).
- **Per-user master switches** (**Settings → Users**):
  - **Can access Google Drives shared with them** (`canAccessGoogleDrive`)
  - **Can connect their own Google Drive(s) and share them with eligible users** (`canAddGoogleDrive`)
- **Per-account permissions** (**Settings → Google Drive → Permissions**, all OFF by default):
  - `View` (browse, search, thumbnails, inline video/audio streaming)
  - `Download` (file download, streaming ZIP64, Google Docs export)
  - `Upload` (drag-and-drop uploads, create folders/text files)
  - `Edit` (rename, move inside Drive, edit text/code/Markdown, star)
  - `Delete` (Trash, restore, permanent delete, replace conflicts)
  - `Transfer` (cross-storage `SSD ↔ Drive` and `Drive ↔ Drive` jobs; both source and destination permissions are checked!)
- **Per-folder scoping (`rootFolderId`):** Confine any non-Owner user to a single folder inside a Google Drive account. Parent folders, sibling folders, Drive Trash, Shared with me, Shared Drives, raw account email, and total Drive quota are hidden and fail closed (`403`).
- **Peer sharing for user-linked Drives:** If a non-Owner has `canAddGoogleDrive = true` and links their own Google Drive, they may share *their own* linked Drive with another non-Owner **only if** that user also has `canAccessGoogleDrive = true`.
- **Irrevocable Owner oversight:** Every `OWNER` account always sees and manages **all** connected Google Drive accounts (including accounts linked by non-Owners or other Owners). No user — not even another Owner — can disable, hide, or revoke an Owner's access.

## Features & Known Google Limits

- **Live media playback:** Browser-playable videos stream via HTTP range proxy (`206 Partial Content`). Non-browser formats (HEVC, 10-bit, MKV, MOV, AVI, AC3) transcode on demand via an internal token-gated `127.0.0.1` loopback bridge (`-protocol_whitelist http,tcp -max_redirects 0`) into `/cache/gdrive/videos/`.
- **Google Workspace files (Docs, Sheets, Slides, Drawings):** Cannot be downloaded raw; Loom exports them via `files.export` with a format picker (`.docx`, `.pdf`, `.xlsx`, `.csv`, `.pptx`, `.txt`, `.md`). Google imposes a **10 MB hard limit** on exported files — larger documents show a link to open directly in Google Drive.
- **Shortcuts & Shared Drives:** Automatically supported (`supportsAllDrives=true`, `includeItemsFromAllDrives=true`).
- **Security hardening:** Tokens, client secrets, and resumable session URIs are encrypted at rest (HKDF-SHA256 + AES-256-GCM; optional dedicated `LOOM_GDRIVE_ENCRYPTION_KEY`) and never exposed to browsers. File serving uses `X-Content-Type-Options: nosniff`, sandboxing CSP, RFC 5987 filenames, and HTTPS Google-domain redirect allowlists. OAuth uses PKCE (`S256`) and single-use session-bound state cookies. Device tokens cannot link/disconnect Drives or edit permissions.

## Important Google Policy & Quota Notes

- **100-user cap on unverified apps:** Unverified Google Cloud apps using Drive scopes allow up to 100 unique Google accounts (account #101 is blocked with `access_denied`, not banned).
- **Google Terms of Service:** Having a few legitimate separate accounts (personal, work, family) is normal. Pooling dozens of free consumer `@gmail.com` accounts to circumvent Google's 15 GB quota carries a real risk of automated abuse flags or account suspension. Keep your primary/irreplaceable Gmail account out of heavy automated backup pools, and never rely on free consumer accounts as the sole copy of critical data.
- **Multiple OAuth client profiles** exist strictly for legitimate organizational separation (e.g., personal vs. a company Google Workspace Internal app) — never to bypass Google's user caps or API limits.
- **6-month inactivity expiry:** Google revokes refresh tokens that go unused for 6 months. Loom's watchdog notifies Owners after 150 days of inactivity.
- **Polite API usage:** Loom uses `fields=` masks, metadata caching, per-account concurrency limits (`LOOM_GDRIVE_MAX_CONCURRENT`, default 3), token-refresh mutexes, and jittered exponential backoff honoring `Retry-After` on `429`/`5xx`.
- **Resumable Uploads, Hygiene & Optional E2E Encryption (Loom 3.1+ / 3.2+):**
  - Browser (`DriveActivityProvider`, survives page/tab/account switches) & native (`Desktop 1.7.1`, `Android 1.6.1`) uploads support Pause/Resume, exponential-backoff retry from Google's exact `308` offset, `offline`/`online` auto-pause & resume, `ifExists: "reuse"` folder uploads, conflict choices (`Keep both` / `Skip` / `Replace`), Pause-first cancel (`Keep` vs `Wipe batch`), MD5+size integrity verification (never deleting replaced files until verified), and strict source-file drift checks (`size + mtimeMs`).
  - Zero temporary files are created in your visible Drive folders: Google holds uncommitted chunks in its hidden upload buffer, and Loom calls `DELETE` on cancel, wipe, failure, and hourly expiry (> 24 h). Manage cache size and unfinished sessions in **Settings → Google Drive → Drive Cache & Unfinished Sessions**.
  - **Cached account avatars & Drive browser UX (3.2+):** Connected Google account profile photos are cached server-side (`GET /api/gdrive/accounts/:id/avatar`, 96×96 WebP, stale fallback) and paired with right-click/kebab/long-press context menus, `Ctrl`/`Shift`/`Ctrl+A` multi-select, bulk star/same-Drive Move & Copy/streaming hidden-form ZIP64 download, inline rename, sort controls, and live busy spinners.
  - **Optional "Encrypt on Drive (`.lmenc`)"** (unchecked by default on Web, Windows, and Android): uses standalone `LMENC01` AES-256-GCM encryption (256 KiB aligned header + 4 MiB aligned frames, HKDF domain-separated from Backup Vault DEKs) hiding both contents and filename from Google. Supports single-pass HTTP `200`/`206` range seeking for videos/audio inside Loom, or standalone offline decryption:

```bash
node scripts/loom-decrypt-file.mjs --in encrypted.lmenc --out restored.bin --key "$LOOM_GDRIVE_ENCRYPTION_KEY"
```

  - **Seamless Native App OAuth & Transfers Downloads (Loom 3.3.2+, Desktop 1.7.2+, Android 1.6.2+):**
    - Connecting or reconnecting a Google Drive account inside the Windows or Android app opens Google sign-in in the system browser using a single-use PKCE handoff (`nativeHandoff: true`), renders a `POST` confirmation screen displaying the target Loom account before linking (blocking Drive-linking CSRF), and automatically refreshes the running app via `GDriveOAuthState.resultStatus` polling (`GET /api/gdrive/oauth/status`) + `__gdrive__` SSE subscription — no app restart needed.
    - Single-file Google Drive downloads (including `.lmenc` files and Workspace exports) route directly into native **Transfers** (`gdrive://<accountId>/<fileId>[?exportMime=...]`) with live progress, speed limits, strong `ETag`/`If-Range`-verified Range resume (for regular & `.lmenc` files), RFC 5987 `Content-Disposition` filename restoration (saving decrypted `.lmenc` files under their original filename, extension, and Android `MediaStore` MIME type while displaying **Decrypting** / **Decrypted** status), and retry. On web browsers, Drive downloads display immediate status feedback in a toast while Google Drive prepares the stream.
  - **OAuth Client ID Lock & Rotation (3.3.1+):** Once accounts are linked to an OAuth profile, its `Client ID` is locked so existing refresh tokens cannot break (use **Edit** to rename or rotate the secret, or create a new profile for a second app).
