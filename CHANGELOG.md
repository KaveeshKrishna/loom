# Changelog

What changed in each version of Loom, newest first. Update with `./scripts/update.sh`, see [docs/UPGRADING.md](docs/UPGRADING.md).

## 3.5.0

- **App access & security controls for lost/stolen devices:**
  - Interactive paired-app sessions (Windows Desktop & Android WebView) can now access Owner pages such as **LoomVault Backups** (`/backups`), **Settings** (`/settings`), and **Devices** (`/devices`) directly inside the app while keeping raw transfer-engine `Bearer` tokens restricted from admin routes.
  - Added **Block / Unblock device** controls on `/devices` (additive migration `20261230120000_v3_5_device_blocking` adding `blockedAt` and `blockedReason` to `devices`). Blocking a device immediately cuts off its transfer token, embedded browser session, and SSE stream without deleting the entry, and can be undone later without re-pairing.
  - Added a self-service **Change your password** card on `/devices` (`POST /api/account/password`), verifying the current password and signing out all other browsers and revoking paired devices by default so a stolen device is locked out immediately.
  - Pairs with **Desktop `1.8.1`** (`on_new_window` fix so `target="_blank"` links open in your default browser) and **Android `1.7.1`** (`setSupportMultipleWindows(true)` + `onCreateWindow` fix).

## 3.4.0

- **Resumable Streaming LoomVault Backups & OOM Elimination:**
  - Eliminated whole-file RAM buffering (`fileChunksToCommit`) by streaming pack sealing directly in bounded memory (~185 MiB peak RSS vs 1.81 GiB OOM kills on large videos).
  - Replaced O(N²) `Buffer.concat` chunking in `scanner/src/backup/chunker.ts` with a `Buffer[]` accumulator (~102 MB/s, ~10× faster).
  - Added `INCOMPLETE` snapshot status, `BackupFileCheckpoint` intra-file checkpoints (for files ≥ 128 MiB with strict whole-file SHA-256 verification on finalize), bounded retries (`maxAttempts = 3` with exponential backoff), graceful `SIGTERM` handling across all run kinds (`stop_grace_period: 60s`), `mem_limit: 1200m` / `NODE_OPTIONS=--max-old-space-size=768`, and `driveFileName` tracking with bare-metal DR manifest v2 (`scripts/loom-backup-restore.mjs`).
  - Added clear **Snapshot Delete** modal with explicit **"Also delete unshared backup data from Google Drive"** checkbox on every snapshot status (always queues `GC`, never silently skipped behind active jobs, truthful toast wording + **View Runs** link) and separate **Resume** action on `INCOMPLETE`/`FAILED` snapshots.
  - Added `Pool Health` parity showing healthy + `incomplete`/`failed` snapshot counts.
- **Exact Elapsed Durations Across the Stack:**
  - Added `activeMs` / `durationMs` tracking on `BackupRun`, `BackupSnapshot`, `BackgroundJob` (`COPY` and `GDRIVE_*`), and `ScanJob`.
  - Displayed exact `Took ...` durations (and live ticking `Elapsed ...` on active runs) across Backups Runs/Snapshots, Scanner jobs, UploadWidget, DriveActivityWidget, and both native apps (`Desktop 1.8.0`, `Android 1.7.0`).
- **Security & Reliability Hardening:**
  - Fixed session `deviceId` propagation (blocking device-token-to-browser privilege escalation), disabled-user session hook, centralized cookie CSRF/Origin checks, FFmpeg/ffprobe `-format_whitelist` SSRF protection + canonical segment validation + `503 Retry-After`, `clientIp` with `LOOM_TRUSTED_IP_HEADER` / rightmost `X-Forwarded-For` + capped rate-limit maps + per-link share unlock limit + progressive login backoff, `lan/Caddyfile` XFF overwrite, strict boolean checks and serialized last-Owner advisory locks in `/api/users`, streamed chunk body capping on Drive uploads, `rootFolderId` preservation on Drive share edits, safe `LMENC01` header peek in Drive ZIP downloads, script hardening (`umask 077`, `ENVIRON` awk, `--single-transaction`, `SKIP_ROTATE=1`), `compose.yml` `cap_drop: [ALL]` + `no-new-privileges`, `scanner` disk-before-DB trash expiry and transient error classification.
- **UI, Accessibility & Demo Parity:**
  - Unified bottom-right Activity Stack combining local uploads and Google Drive activity so widgets never overlap.
  - Improved WCAG AA contrast across light and dark themes, fixed `TextViewer` overwrite race and touch font size, `MediaViewer` keyboard/HLS error handling, `PairApprove` autofocus, `Toaster` timer tracking, `DriveHub`/`ShareDialog`/`SharingPanel` error handling, `TopBar` search IDs & Escape handling, `BackupMap` mobile/empty states, policy quiet hours / `deferDuringUploads` controls, unified pool Limits modal, and Demo mock parity (`DemoXHR.abort()`, `/api/fs/jobs`, backup routes).
- **Database migration:** Additive migration (`20261230000000_v3_4_resumable_backups_and_durations`).

## 3.3.2

- **Encrypted `.lmenc` Google Drive Download Filenames & Decryption Visibility:**
  - Fixed context-menu downloads missing `data-loom-name` (`MenuItem.dataLoomName` in `Menu.tsx`), which caused native apps to save `.lmenc` downloads as `drive-download` with no extension.
  - Added clear decryption feedback across Web (`DriveActivityContext`, `DriveBrowser`, `MediaViewer`), Windows (`1.7.2`), and Android (`1.6.2`) — labels, tooltips, toasts, and Transfers states now clearly show **Decrypt & Download** / **Decrypting** / **Decrypted** as part of downloading `.lmenc` files.
  - Native Windows and Android downloaders now parse RFC 5987 `Content-Disposition` filenames (`filename*=UTF-8''...`, falling back to `filename="..."` with strict path-traversal and reserved-name sanitization), persist `display_name`/`encrypted` in SQLite (keeping partial resume files keyed to the original path), update single-file batch titles immediately, trust decrypted `Content-Range`/`Content-Length` over any stale size, and set Android `MediaStore` `MIME_TYPE` from the decrypted file extension.

## 3.3.1

- **No-Change Backup Skip:** When a manual (**Back up now**) or scheduled backup policy detects zero added, modified, or deleted files since the previous snapshot, Loom skips creating a snapshot or run entry and posts a `BACKUP_NO_CHANGES` notification for enabled Owners (with an `auditLog` entry `BACKUP_SKIPPED_NO_CHANGES`).
- **OAuth Handoff CSRF Protection & Direct Status Tracking:** Native Windows/Android Google OAuth handoffs (`nativeHandoff: true`) now present a `script-src 'none'` `POST` confirmation screen displaying the target Loom account, Drive label, and access mode before linking — preventing cross-user Drive-linking CSRF. Added `resultStatus`/`resultError` columns on `GDriveOAuthState` (`20261229210000_v3_3_1_oauth_result_status`) to eliminate transient `"failed"` poll races and decouple status polling from `AuditLog`.
- **Google Drive & Streaming Download Hardening:**
  - `/api/gdrive/accounts/:id/files/:fileId/serve` emits strong `ETag`s and honors `If-Range` for both regular and `.lmenc` files, streams full `200 OK` `.lmenc` downloads in a single pass, returns `416` on `Range` for 0-byte files, and forwards upstream `404`/`403` statuses cleanly.
  - Fixed Workspace export filenames (`ensureExportExtension`), stopped forcing stale `.lmenc` `download` attributes on decrypted downloads, added `?check=1` preflight before streaming ZIP64 downloads (matching Snapshot downloads), and added live `__gdrive__` SSE refresh in Drive Hub, Drive Browser, and Settings.
  - Added **Edit / Rotate Secret** modal for OAuth client profiles and **Pause / Enable** Drive toggle with affected-vault confirmation in Settings → Google Drive.
- **Backup Engine, Restore & Topology Reliability:**
  - Fixed partial HTTP `308` commit handling in `RESTORE_TO_DRIVE` and `gdrive.ts` (re-prepends unaccepted bytes, treats missing `Range` as `0`, caps zero-progress retries).
  - Hardened `readPackWithRecovery` & `reader.ts` (skips unhealthy primary packs, verifies size + MD5, supports parity shard reconstruction, validates `dek && !nonce`).
  - Verified all `DATA` packs before `CONVERT` to `NONE`, added transactional rollback preserving reassigned chunks, fixed `PAUSED` run state transitions/guards across all backup routes, enforced strictest cross-Vault caps (`max(keepFreeBytes)`, `min(maxBackup*)`) and `globalUsedByBackupBytes` in `BALANCED` strategy, aligned UTC cron/quiet-hours across `web` and `scanner`, enabled dynamic stripe shrinking when `minRequired <= eligible < fullWidth`, tracked manifest sizes for GC accounting, and paginated snapshot/chunk queries to stay bounded on low-RAM hosts.
  - Hardened snapshot ZIP64 downloads (`archiver` error/warning listeners, abort stream cleanup, drain race guard, `?check=1` preflight, `Origin` check, concurrency cap).
  - Upgraded `topology/route.ts` to single SQL `GROUP BY` + `DISTINCT ON`, fixed nested root discovery in `snapshots/[id]/files`, fixed `preview/route.ts` exclusions, and hardened `BackupMap`, `BackupsDashboard`, `Dialog` (full-width mobile sheets), `HelpGuide`, `DriveActivityContext`, `Menu`, `TopBar`, and unified `loom-demo` fixtures.
- **Native Clients Parity (`Desktop 1.7.1`, `Android 1.6.1`):** Enabled ETag-verified Drive resume on both clients, added `Store::set_size` progress tracking in Rust, validated `gdrive://` IDs and re-encoded `exportMime`, routed Android WebView Drive downloads into native Transfers, enforced strict origin equality and `http(s)` external link checks, and guarded FAT/exFAT reserved names in `LocalFiles.kt`.
- **Database migration:** Additive migration (`20261229210000_v3_3_1_oauth_result_status`) adding `resultStatus` (`DEFAULT 'PENDING'`) and `resultError` to `gdrive_oauth_states`.

## 3.3.0

- **Interactive Backup Map & Contextual `?` Help Guide.**
  - New **Backup Map** tab in `/backups` powered by `@xyflow/react` and Postgres-only `GET /api/backups/topology` (zero external SSD reads): 4 columns (`Local SSD Folders → Policies → Vaults → Google Drives`) with `<DriveAvatar>`, proportional edges, active-run animated pulses, hover path tracing, click detail drawer, dashed amber unprotected folders with **`+ Protect`** action, and a mobile summary view (`390px` safe).
  - Subtle page-scoped **`?` Help Guide** button (desktop TopBar icon, mobile menu entry + page headers) opening a near-full-screen accessible, searchable reference modal explaining every button, redundancy mode, encryption layer, pool state, and setting.
- **Expanded Backup Restore Targets (3 Options).**
  - **Local SSD** (default, SHA-256 verified, replaced files to Trash, auto-indexed).
  - **Google Drive** (`RESTORE_TO_DRIVE`): streams decrypted, SHA-256-verified files into a chosen Drive folder via resumable 8 MiB chunks, checks free space & Gmail reserves, supports an **optional unchecked-by-default `"Re-encrypt as .lmenc"`** toggle, and links directly to **"Open in Google Drive"**.
  - **This Device (PC / Smartphone):** `POST /api/backups/snapshots/:id/download` streams decrypted single files or streaming **ZIP64** folders directly to the browser (passphrase travels in `POST` body only, bounded 2-pack RAM cache, soft warning above 2 GiB).
- **Snapshot Browser Fix, Multi-Vault Resilience & Immutability Guardrails.**
  - Fixed Snapshot Browser `"All changes"` showing `"No matching entries."` for nested-folder snapshots by auto-resolving shallowest existing root(s) + returning clickable root breadcrumbs.
  - Global cross-Vault backup cap enforcement (`globalUsedByBackupBytes` summed across all Vaults sharing a Drive account in `placer.ts`, `engine.ts`, and `/api/backups/health`).
  - Optional `priority` field on `BackupPolicy` (default `0`, restores/drains prioritized ahead of cron runs via `FOR UPDATE OF br SKIP LOCKED`).
  - Full-stripe pre-flight warning + Postgres-only `GET /api/backups/preview?policyId=...` size estimate + reusable-chunk hints on `FAILED` snapshots.
  - Simplified pool member toggle to manual **`Active / Offline`** only; **`DRAINING`** is now applied automatically during a `DRAIN` run and reverts to the prior `Active` or `Offline` state on completion, failure, or cancellation.
  - Closed settings safety gaps: `POST /pool` preserves existing member states, `PATCH /pool` warns below minimum active Drives, `DELETE /pool` warns on remaining manifest references, `policies` rejects empty `includePaths` on `SELECTED_FOLDERS`, `oauth-clients` locks `Client ID` when accounts are linked, `gdrive/accounts` warns when disabling a pooled Drive, and Vault cards show explicit lock badges on immutable fields.
- **Native App Google Drive OAuth Handoff & Transfers Integration (`Desktop 1.7.0`, `Android 1.6.0`).**
  - Fixed connecting/reconnecting Google Drive from Windows & Android apps when OAuth opens in the system browser (`nativeHandoff: true` + `GET /api/gdrive/oauth/status` + standalone HTML completion page + auto-refresh on poll/focus/SSE — zero app restart required).
  - Routed single-file Google Drive downloads (`/api/gdrive/accounts/:id/files/:fileId/serve?download=1`) into native **Transfers** via `gdrive://<accountId>/<fileId>[?exportMime=...]` with Range resume for regular/`.lmenc` files and instant web download feedback toast in `DriveActivityContext`.
- **Database migration:** Additive migration (`20261229180000_v3_3_policy_priority_restore_drive`) adding `RESTORE_TO_DRIVE` to `BackupRunKind` and `priority` (`DEFAULT 0`) to `backup_policies`.

## 3.2.0

- **Google Drive UX, Caching & Seeking Upgrades.**
  - Cached Google account profile avatars (`GET /api/gdrive/accounts/:id/avatar`, 96×96 WebP, stale-fallback, purged on disconnect) across Drive Hub, Drive Settings, Drive Browser, and LoomVault Pools.
  - Global `DriveActivityProvider` mounted in `MainShell` so resumable browser Drive uploads and `GDRIVE_*` transfer jobs persist across page/tab/account switches with live MB/s, ETA, Pause/Resume, and Wipe Batch.
  - Upgraded `/drive/:id` browser with right-click `<Menu>` / kebab / long-press context menus, `Ctrl`/`Shift`/`Ctrl+A` multi-select, bulk star/same-Drive Move & Copy/streaming hidden-form ZIP64 download/Trash/Restore/Delete, bounded concurrency (`3`) with live pending spinners & optimistic rollback, inline rename, sort dropdown, `dragDepth` drop overlay, section write gating, `NEEDS_REAUTH` banner, and `MediaViewer` details dialog.
  - HTTP `206` Range-aware `.lmenc` streaming decryption (`lmencEncryptedSpan` + `decryptLmencRangeStream`) for instant seekable playback of encrypted videos/audio on Google Drive, plus `replace` upload safety (never deletes existing file before integrity check passes).
  - Hardened Google Drive backend: cross-origin redirect `Authorization` stripping, fail-closed production encryption keys, root-folder move/rename & cycle guards, HLS probe/spawn deduplication + stderr draining, unique ZIP paths with cycle detection & truncation markers, and per-user SSE scoping for `__gdrive__`.
- **LoomVault Backups Reliability, Redundancy Conversion & Guided UX.**
  - Post-restore automatic `FileNode` indexing, `PROCESS_FILE` thumbnail/metadata queueing, real `TrashItem` rows on replace, `fileMode`/dir `mtime` restoration, symlink containment checks, and **"Open Restored Folder"** button linking to `/files/<parent>?focus=<names>`.
  - Clear policy attribution (`policy.name`) on Snapshots & Runs, color-coded status pills, human-readable delta badges, Snapshot search/filter/pagination, Restore destination folder picker, `DELETE /api/backups/snapshots/:id`, and `DELETE /api/backups/repos/:id?deleteDriveFiles=1`.
  - New `CONVERT` maintenance job to downgrade vault redundancy (e.g. `XOR`/`MIRROR_2X` → `NONE`) and safely clean redundant shards, `ACTIVE`/`DRAINING`/`OFFLINE` pool member states, guided Drain fallback dialog, upfront shard/headroom pre-flight checks, atomic rollback + 30s tx timeouts on all stripe modes, orphan `BUILDING` snapshot recovery on scanner restart, proper 5-field UTC cron evaluator, and linear-time ReDoS-safe glob matching.
- **Dialog, Viewer, Storage Safety & Mobile Polish.**
  - Shared `<Dialog>` hardened against drag-out backdrop closes (`onMouseDown` + `button === 0`), focus stealing (`onClose` ref), stacked `z-index` + topmost-only Escape/Tab trapping, and ref-counted body scroll lock — migrated across Drive, Backups, Settings, and Windows desktop UI.
  - Fixed `ZoomPanStage` rotation-order pan clamping, synchronous gesture refs, and 2-finger pinch on `<video>`; added `assertMediaWriteAllowed()` across mutating local SSD routes and `canTouchMediaSafely()` guards in maintenance sweeps; added `deviceChanged` acknowledgement in **Settings → Storage**.
- **Native Clients Parity (`Desktop 1.6.0`, `Android 1.5.0`).**
  - Optional **"Encrypt on Drive (`.lmenc`)"** toggle (unchecked by default) wired end-to-end across Web, Windows (`Destination.tsx`), and Android (`Destination.kt`), plus `setLocation` Google Drive context, `gdrive://` cancel/wipe routing, local conflict skipping, transient offset preservation, vanished-file session abort, speed-limiter support, and Windows minimize media pause.
- **Database migration:** Strictly additive migration (`20261229120000_v3_2_vault_convert_manifests_mode`) adding `CONVERT` to `BackupRunKind`, `manifestFileIds` on `backup_snapshots`, and `fileMode` on `backup_snapshot_entries`.

## 3.1.0

- **Google Drive Upload/Transfer Resilience, Hygiene & Optional E2E Encryption.**
  - Resumable browser upload queue (`DriveUploadPanel`) with Pause/Resume/Pause All/Resume All, automatic exponential-backoff retry from Google's exact `308` byte offset, `online`/`offline` auto-pause & auto-resume, live MB/s + ETA, folder uploads (`ifExists: "reuse"`), pre-upload **Keep both / Skip / Replace** conflict picker, and Pause-first batch cancel (**Keep uploaded** vs **Wipe batch** via `POST /api/gdrive/accounts/:id/upload/wipe`).
  - Optional per-upload **"Encrypt on Drive (`.lmenc`)"** toggle (unchecked by default!) using standalone 256 KiB/4 MiB-aligned AES-256-GCM framing (`LMENC01`, domain-separated HKDF key) hiding both contents and filenames from Google, decrypted transparently by Loom or `scripts/loom-decrypt-file.mjs`.
  - Clean abort (`DELETE sessionUri`) on cancel, wipe, transfer failure, and hourly maintenance so zero hidden upload buffers linger on Google's servers; Owner hygiene card (**Drive Cache & Unfinished Sessions**) in **Settings → Google Drive**.
  - Cross-storage transfer fixes: fixed `move` + `skip` never trashing skipped sources, added MD5 checksum verification on downloads/uploads, `308` chunk retries, cooperative Pause/Resume, and live SSE Transfers drawer.
- **LoomVault Backup Fixes, Visual Folder Picker & Auto-Prune Disclaimers.**
  - Fail-closed guards reject missing `includePaths` folders or unmounted/empty `/media` before creating any snapshot or uploading any manifest (never silently producing a `0`-file `COMPLETE` snapshot).
  - Visual **Folder Picker** (`Browse & add folder…`) + **Preview (Dry Run)** (`POST /api/backups/preview`) inside Backup Policies, alongside manual path entry.
  - Full Policy edit/delete/enable-disable, Vault pool management (add/remove drained Drives, edit Gmail reserves, delete Vault), **Lock / Unlock snapshot** (`PATCH /api/backups/snapshots/:id`), configurable `autoPruneAfterBackup` toggle with retention math disclaimers, cooperative Pause/Resume inside backup/restore/verify/scrub/repair/drain, deep `SCRUB` decrypt + chunk SHA-256 checks, and `RESTORE` symlink/containment guards + guaranteed `.loom-tmp-restore-*` cleanup.
- **External Host-Ready Mount Safety & Safe-to-Unmount Mode.**
  - Unprivileged unmounted-media detection banner across Loom when `/media` is empty while `file_nodes` has indexed files.
  - **Safe-to-Unmount Maintenance Mode** (`Settings → Storage`, `GET /api/storage/mount-status`, `POST /api/storage/maintenance`, optional scoped `LOOM_MAINTENANCE_TOKEN`) pauses scanner & backups, blocks new SSD writes (`503`), and reports live active writers.
  - Switched `/media` bind mounts in `compose.yml` to `propagation: rslave` and added an empty-media warning in `scripts/update.sh`.
- **Pause Video & Audio on App Close/Hide + Native Drive Queues.**
  - Windows (`1.5.0`) hides to tray after pausing `<video>`/`<audio>`; Android (`1.4.0`) pauses on `onStop()` (ignoring orientation changes); Web listens for `loom-app-hidden`/`pagehide`.
  - Extended `clients/desktop` (`1.5.0`) and `clients/android` (`1.4.0`) engines with `gdrive://<accountId>/<folderId>` resumable upload queues, strict source-file drift checks (`size + mtimeMs`), `DELETE sessionUri` cleanup, `apiVersion: 4`, and Android `AppTest.kt` ANR modal dismissal.
- **Database migration:** Additive migration (`20261229000000_v3_1_resilience_e2e_autoprune`) adding `gdrive_upload_sessions.{encrypted,expectedMd5,replacedExisting}`, `gdrive_batch_artifacts`, and `backup_policies.autoPruneAfterBackup`.

## 3.0.0

- **Multi-Account Google Drive Integration (`/drive`, Settings → Google Drive).** Connect and browse multiple Google Drive accounts (including Shared Drives, Shared with me, Starred, Recent, Trash, and shortcuts) in one unified interface. Supports drag-and-drop chunked resumable uploads (256 KiB-aligned via server relay, safe behind Cloudflare limits), in-browser text/code/Markdown editing with conflict detection, Google Docs/Sheets/Slides export format pickers (handling Google's 10 MB export limit), streaming ZIP64 downloads, live photo thumbnails/previews, range-aware video/audio playback (`206 Partial Content`), safe loopback on-demand HLS transcoding for non-browser codecs, and bidirectional background transfers (`Local SSD ↔ Google Drive` and `Google Drive ↔ Google Drive` with verify-before-trash move semantics).
- **One OAuth Client in Settings (No `.env` Editing Required).** Configure your Google Cloud OAuth Client ID and Secret once in **Settings → Google Drive** (stored encrypted with AES-256-GCM at rest; `.env` remains optional). Multiple OAuth client profiles are supported for legitimate separate organizations/apps. Polite per-account concurrency limits, token-refresh mutexes, `Retry-After` jittered exponential backoff, and strict Google-domain redirect allowlists keep API usage clean and secure.
- **Strict Default-Deny Google Drive Permissions & Per-Folder Scoping.** By default, **zero** non-Owner accounts have access to Google Drive (`canAccessGoogleDrive = false`, `canAddGoogleDrive = false`, all per-account flags default `false`). Owners can grant per-account permissions (`View`, `Download`, `Upload`, `Edit`, `Delete`, `Transfer`) and confine any user to a specific Drive folder (`rootFolderId` virtual root). Users with `canAddGoogleDrive` may link their own Google account and share it with other users who have `canAccessGoogleDrive = true`. Every `OWNER` account always retains irrevocable oversight across all connected Drives — neither non-Owners nor other Owners can disable or revoke an Owner's access.
- **LoomVault Multi-Account Backup Engine (`/backups`, Owner-only).** Pool multiple Google Drive accounts into fault-tolerant, encrypted, versioned backup vaults using **FastCDC content-defined chunking**, **smart lossless Zstandard (`zstd`) compression** (auto-bypassing incompressible media while guaranteeing bit-for-bit SHA-256-verified restores), **AES-256-GCM encryption** with printable **Recovery Keys**, ~64 MiB immutable pack files, and configurable redundancy (`None`, `XOR Parity k+1`, pure-TS Cauchy `Reed-Solomon k+m`, `Mirror 2×`). Protects everyday Gmail accounts via live `storageQuota` checks, per-account **Keep Free Reserve**, **Max Backup GB/%**, and 750 GB/day rolling upload caps. Includes GFS retention, mark-and-sweep GC, verify/scrub/repair, account drain/migration, loss-impact analysis, deletion guards, disaster-recovery manifest quorum, and standalone bare-metal restore (`scripts/loom-backup-restore.mjs`).
- **Custom User Categories / Titles.** Owners can now create custom colored categories (e.g., *Friends*, *Work*, *Clients*) in **Settings → Users**, keeping `Role` strictly `OWNER | FAMILY` and blocking reserved labels like `"owner"` / `"admin"`.
- **Touchscreen Zoom/Pan Fix & Video Zoom (`ZoomPanStage`).** Fixed broken 1-finger touch panning after zooming in by switching both image and video stages to a unified pointer-events state machine with `touch-action: none`, seamless 2-finger pinch → 1-finger handoff, focal-point wheel/pinch/double-tap zoom, rotation-aware clamping, swipe cooldown, and video zoom (`1×–5×`) with a docked external playback bar when zoomed so controls never clip off-screen.
- **Native app bridge `apiVersion: 3` & user metadata.** Updated `clients/desktop` (`1.4.0`) and `clients/android` (`1.3.0`) to parse `canAccessGoogleDrive`/`canAddGoogleDrive` and accept Drive location/download payloads cleanly.
- **Cleanup:** Removed the obsolete fully-merged `next` branch and dropped it from `.github/workflows/android.yml`.
- **Database migration:** Strictly additive migration (`20261228000000_v3_gdrive_vault_categories`) adding `user_categories`, `users.canAccessGoogleDrive`/`canAddGoogleDrive`/`categoryId`, Google Drive tables (`gdrive_oauth_clients`, `google_drive_accounts`, `google_drive_permissions`, `gdrive_oauth_states`, `gdrive_upload_sessions`, `gdrive_media_meta`), and LoomVault tables (`backup_*`). Existing users keep Google Drive permissions `false` by default until explicitly enabled.

## 2.4.0

- **Scoped Home Roots (Virtual `/` workspaces).** Owners can confine partner or collaborator accounts to any single folder as their virtual Home (`/`). All API routes, search results, upload responses, copy jobs, SSE live events, folder pickers, and Trash entries fail closed on out-of-scope paths and rewrite internal paths so parent folders, siblings, and physical disk layouts stay completely hidden. Renaming or moving a parent folder automatically updates descendant workspace roots and increments `scopeVersion` so native apps clear cached destinations; trashing an ancestor of an active workspace is blocked until reassigned.
- **Granular account privileges, storage quotas, and instant suspension.** Owners can pick presets (**Family**, **Scoped Partner**, **Scoped Viewer**, **Owner**) or independently toggle `canWrite`, `canDelete` (separating upload-only workflows from Trash/overwrite/delete), `canShare` (defaulting `false` on new Scoped accounts), optional per-user `storageQuotaBytes` enforced atomically under per-user reservation locks (`507 quotaExceeded`), and `disabled` suspension that cuts off web sessions, device tokens, and public share links immediately.
- **Scope-shared Trash & Personal Starred views.** Trash now shows items deleted inside any folder a user can access along with deleter attribution (`deleted by Name`) and full date/time; **Empty Trash** on non-Owners clears only in-scope items. **Starred** (`Favorites`) is personal by default for all users, with an Owner-only **My starred / All users' starred** inspector toggle.
- **Full-stack anti-exploit & native client hardening.** Blocked traversed-only folder stat/count leakage and UI menu exposure; enforced symlink refusal (`lstat`) across serve/copy/upload/scanner, ancestor realpath resolution, `-protocol_whitelist file` on FFmpeg/FFprobe, ZIP streaming concurrency/entry/byte/memory limits + abort cancellation, and quota-vs-disk-full distinction in Windows and Android apps.
- **Database migration:** Additive migration (`20261214000000_scoped_roots_and_privileges`) adding `homeRootPath`, `storageQuotaBytes`, `canWrite`, `canDelete`, `canShare`, `disabled`, `scopeVersion` to `users` and an index on `trash_items(originalPath)`.

## 2.3.0

- **Zero duplicate folders during concurrent uploads.** Directory creation now supports idempotent reuse (`ifExists: "reuse"`), and client transfer engines deduplicate directory walks so nested folder uploads never create `Folder (1)`, `Folder (2)` clones on retry or parallel workers.
- **Real-time folder & size updates.** Ancestor-aware tree change events (`publishTreeChange`), wildcard fallback for deep trees, SSE reconnect catchup, `no-store` file API responses, and focus/tray wake-up refreshes keep web views, Windows, and Android updated live without quitting or restarting Loom.
- **Pause-first Cancel with Keep vs. Wipe choice.** Clicking Cancel during an upload immediately pauses transfers and asks whether to **Cancel & keep uploaded** (selected by default when pressing Enter) or **Wipe everything uploaded** (`POST /api/upload/wipe`), which permanently deletes only files and newly created empty folders produced by that upload batch while leaving pre-existing data untouched.
- **Devices & web sessions.** **Devices** now lists both paired native apps (whether connected by browser approval, QR/pairing code, or direct email & password via `POST /api/devices/login`) and **Signed-in Web Browsers**, with Remove / Sign out controls for every user, startup `appVersion` syncing, and instant invalid-token sign-out recovery.
- **Owner link visibility & pause control.** On **Shared links**, Owners can toggle between **My links** and **All users' links**, plus temporarily pause/re-enable links alongside **Settings → Sharing**.
- **Home network & multi-router diagnostics + Speed Test.** Added zero-disk `/api/network/ping` and `/api/network/speedtest` endpoints plus a **Home network & speed test** panel in Settings across Web, Windows, and Android. Client LAN probes tolerate single transient packet drops across multi-router networks, wait 5 s on handshake/probes, use larger chunk writes, and persist LAN config on Android restarts. `scripts/lan.sh` now checks UFW/firewalld port `8443` and highlights dual-router Access Point mode.
- **Hardware auto-optimization & upload-deferred processing.** Fresh installs and upgraded servers automatically scale scanner worker concurrency, sharp threads, `nice -n 10` priority, and HLS transcoding to CPU/RAM (`Auto` default plus `Eco` / `Balanced` / `Fast` presets in Settings → Scanner), and automatically pause heavy thumbnail/preview processing while uploads are active (`LOOM_SCAN_UPLOAD_SETTLE_MS`).
- **Paused queue resume fix.** Resuming an individual transfer from the **Paused** view in Windows or Android now lifts global Pause All cleanly without resuming other paused transfers.
- **Database migration:** Additive migration (`20261210000000_upload_batches_and_profiles`) adding `upload_sessions.batchId` and `upload_batch_artifacts`. No manual steps required; rollback-safe.

## 2.2.3

- **New folders appear without a refresh.** Uploading a folder (from the website or a Loom app) now shows it in the folder you're looking at straight away; before, it only appeared after reloading the page. During long uploads into the open folder, new files keep appearing as they finish.
- **A real logo.** Loom's mark is woven threads: warp and weft passing over and under, the way a loom turns loose threads into cloth. It's on the sign-in pages, the sidebar and shared links, and Loom now has a favicon and a home-screen icon (and a web app manifest).
- **Devices › Loom for Windows / Loom for Android** download the newest app directly (they used to open an empty GitHub search). The Android app is out: see [docs/APPS.md](docs/APPS.md).

## 2.2.2

- **Dropped files are confirmed first.** Dropping files or folders on Loom asks "Upload 3 files to Photos?" before anything is uploaded.
- **Pause, resume and cancel uploads** in the website's upload panel, one at a time or all at once. Paused uploads continue from where they stopped.
- **When Loom restarts or goes offline**, open pages show a "Can't reach Loom. Reconnecting…" bar, reconnect by themselves, and reload themselves when Loom was updated meanwhile (no more stale pages after an update). `/api/health` now includes the build id.
- Browser downloads say where to pause or cancel them.
- For Loom for Windows 1.1: dropped files and whole folders go straight to the app (it reads folders itself), and the app's ZIP downloads are set up for the coming Android app.

## 2.2.1

Fixes from the first round of testing Loom for Windows.

- **Inside Loom for Windows**, Upload files / Upload folder (from the New button or a right-click), Download, Download as ZIP and Transfers in the user menu did nothing: the app never received the page's requests. They work now. The app confirms every request, and when it doesn't answer, the page uses its own file picker or the browser's download instead of doing nothing.
- **This PC** in the sidebar (inside the app) opens the app's Transfers, with a count of what's in progress, and its settings.
- Inside the app, folders and multiple items offer both **Download** (through the app, resumable, folders stay folders) and **Download as ZIP**.
- The approval page says where to compare the code: the Loom sign-in window on your PC.
- [Reverse proxy](docs/REVERSE-PROXY.md#cloudflare-tunnel): passing the visitor's real address on with Caddy older than 2.7.

## 2.2.0

The Loom apps: Loom for Windows, with uploads and downloads that keep going in the background and survive restarts. Plus fixes for iPhones and tablets.

### Apps

- **Loom for Windows** ([docs/APPS.md](docs/APPS.md)) shows Loom in a window and runs every upload and download through its own transfer manager: they continue with the window closed, resume after a restart or a dropped connection (network trouble never fails a transfer, it waits and retries), can be paused and resumed, and several files and parts of files move at once. "Upload to Loom" in File Explorer and Send to. An Android app for phones and tablets is next.
- **Devices** (sidebar and user menu) lists the apps signed in to your account, with rename and remove. Pair an app by approving it in Loom after checking the code it shows, or with a one-time code shown as a QR code. Removing a device signs it out at once; resetting a user's password removes their devices.
- **LAN access** (optional, `./scripts/lan.sh enable`): the apps upload straight to the server over your home network, with HTTPS from Loom's own certificate authority, instead of out to the internet and back.
- Uploads from the apps use numbered chunks sent in parallel and in any order, resumable for 7 days, and safe on exFAT drives (they never land far ahead of what's already written).

### Website

- Inside the apps, uploads and downloads go to the app's transfer manager after the usual conflict question.
- Browser uploads hold a Web Lock, so Chrome doesn't freeze a background tab mid-upload.
- iPhone and tablets: item menus and other controls that only appeared on hover are always visible on touch screens (they were hidden on tablets in landscape); text fields are 16 px so iPhone Safari no longer zooms in; on phones, unfinished uploads show as a small pill instead of a panel covering half the screen.
- Signing in returns you to the page you were on.

### Notes

- A database migration adds the devices tables and new upload columns (additive; rollback works).
- Behind Cloudflare Tunnel, pass the visitor's real address on: see [Reverse proxy → Cloudflare Tunnel](docs/REVERSE-PROXY.md#cloudflare-tunnel).
- New optional settings: `LOOM_UPLOAD_RESUME_DAYS`, `LOOM_UPLOAD_PARALLEL_CHUNKS`, `LOOM_UPLOAD_PARALLEL_PER_USER`, `LOOM_UPLOAD_MAX_INFLIGHT`, `LOOM_UPLOAD_WINDOW_MB`, and the LAN settings ([Configuration](docs/CONFIGURATION.md)).

## 2.1.0

Name clashes are handled like in Windows, and Loom now survives power cuts in the middle of anything.

- Uploading, copying or moving files that already exist asks what to do with each: Replace (the old one goes to Trash), Skip, or Keep both (numbered name), with "Do this for the other N conflicts". It shows both files' size and date and flags ones that are probably identical.
- Folders with the same name merge instead of clashing.
- After an interrupted folder upload, pick the folder again and choose Skip for all: only what's missing is uploaded, no more `photo (1).jpg` duplicates.
- Unfinished uploads are listed in the upload panel when you open Loom, with Discard. Settings → Storage shows the space they use, with Clean up. Uploads also resume from another browser.
- Copies run in the background with progress and Cancel, so big copies no longer fail behind proxies with time limits.
- Crash safety: copies and text edits are written to hidden temp files and only put in place when complete. A journal lets Loom finish or undo interrupted uploads, copies and edits on the next start. A rescan also removes old leftovers. Nothing half-written ever shows up in your folders.
- Restoring several items from Trash now asks about every conflict, not just the first.

No manual steps: update with `./scripts/update.sh`. There's no database migration in this release.

## 2.0.0

A big release: fast uploads, a new file browser, editing, share links, and a safe updater. Your files and settings carry over. The database is backed up and upgraded automatically.

### Before you update

- Run `./scripts/update.sh` as usual. On an install from before 2.0 your update.sh is the old one; that's fine, it handles this update. Note your current commit first (`git rev-parse --short HEAD`) in case you want to go back by hand. See "Upgrading to 2.0" in docs/UPGRADING.md.
- BETTER_AUTH_SECRET must be a real value. loom-web won't start if it's empty or the example value.
- Public sign-up is closed. The Owner adds accounts in Settings, Users.
- If you use a reverse proxy, allow request bodies of at least 32 MB and don't buffer /api/events (docs/REVERSE-PROXY.md).
- The first start runs a database migration that can take a few minutes on a big library.

### After you update

- Run Scan Now once (Settings, Scanner) to regenerate thumbnails with correct rotation for sideways photos. Otherwise it happens gradually as you browse.
- Share links are off until you turn them on in Settings, Sharing.

### Uploads

- Uploads go in 32 MB chunks straight to disk, so the server's memory stays flat whatever the file size, and they work behind Cloudflare's 100 MB limit.
- Every chunk is checked with SHA-256 and flushed to disk before it counts. A damaged chunk is retried automatically.
- An upload is marked done as soon as its last byte is stored. Thumbnails, previews and video info are made in the background and appear on their own.
- Uploads resume after a dropped connection, and after closing the tab (pick the same file again).
- Uploaded files keep their original modified date. Name clashes never overwrite; the new file gets a numbered name.
- Folder uploads by drag and drop, overall progress with speed and time left, retry and cancel.

### Background processing

- New uploads are processed within a second, in parallel (LOOM_WORKER_CONCURRENCY), and never wait behind a full rescan.
- The scanner never modifies your files: it reads them, and writes only into the cache, atomically.
- Photos are rotated correctly using their EXIF orientation. Camera, date taken, lens and GPS location are shown in the details panel. Videos show duration, resolution and codecs.
- Rescans are much faster on big libraries and don't rehash unchanged files.
- Interrupted jobs are picked up again after a restart.
- After an update the scanner waits for loom-web to finish the database migration instead of failing and restarting.

### File browser

- Rewritten to stay fast with tens of thousands of files in one folder.
- Live updates: folders refresh by themselves when uploads finish, thumbnails are ready, or someone else changes something.
- New button, inline rename (F2), multi-select with bulk move, copy, star, download and delete, drag and drop onto folders, breadcrumbs and the sidebar, Move to… and Copy to… with a folder picker, undo, keyboard shortcuts.
- Sort by name, date, size or type, and filter by kind.
- Details panel with EXIF, video info, file health and recent activity.
- Recent and Audio pages, starred folders, pinned folders that follow renames, a storage meter.
- Name clashes ask to keep both, replace or skip. Replace moves the old item to Trash.
- Trash can restore somewhere else, and restores into folders that no longer exist.

### Viewing and editing

- Viewer for photos (zoom, pan, slideshow), video, audio (auto-advance), PDF, text, code (syntax highlighting) and Markdown (rendered).
- Edit text files in the browser. Saving detects changes made on disk meanwhile, and the previous version goes to Trash.
- Download any selection of files and folders as one ZIP, streamed with no size limit.

### Share links

- Share a file or folder with anyone, no account needed. Optional password, expiry and view-only mode. Revoke at any time.
- Off by default; the Owner turns sharing on or off for everyone. Users can only share items they can fully access.
- Links stop working if the item is trashed, the creator loses access, or sharing is turned off.

### Video

- Converted streams are shared between copies of the same video and survive restarts.
- Seeking far ahead starts converting from there immediately.
- Converted output is 8-bit H.264 up to 1080p with stereo audio, so it plays everywhere (including 10-bit HEVC sources).
- LOOM_MAX_TRANSCODES limits how many videos are converted at once.

### Security

- Public sign-up disabled; roles can't be changed from the browser; sign-in is rate-limited; the setup page can't create a second Owner even with two requests at once.
- Fixed path traversal in folder creation, rename and upload, and a permission bypass through `..` in paths.
- Fixed permission checks on thumbnails and previews, favorites, file health, restoring other users' trash, and the root permission rule.
- Files served from Loom can't run scripts in Loom's origin (nosniff, sandboxing CSP, forced download for HTML and SVG). Security headers on every page.
- Symlinks can't be used to reach files outside the media folder.
- The last Owner can't be demoted or deleted. Changing a password signs that user out everywhere.
- A case-only rename (photo.JPG to photo.jpg) no longer risks losing the file.
- The scanner runs as an unprivileged user instead of root.

### Install and update

- `./scripts/update.sh` shows what's new, refuses to overwrite local edits, backs up and verifies the database, only fast-forwards, builds before stopping the running version, waits for health, and can `--rollback`. `--check` tells you if there's a new version.
- `./scripts/restore-db.sh` restores a backup (after backing up the current state).
- Backups are gzipped, verified, private (mode 600) and rotated (LOOM_KEEP_BACKUPS).
- The installer refuses a cache folder inside the media folder, asks before creating a missing media folder, and never changes ownership of your media.
- uninstall.sh backs up the database before deleting it.
- Password reset for a locked-out Owner: `docker compose exec loom-web node scripts/reset-password.mjs you@example.com`.
- File Health has a Check again button.
- Container logs are capped at 30 MB per service.
- /api/health reports the running version.

## 1.0.0

First public release.
