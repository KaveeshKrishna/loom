# Loom for Windows: changes

Each section becomes the release notes the app shows in Settings › Updates.
Loom for Windows needs Loom 2.2 or later on the server; the newest features
need the version noted.

## 1.8.2

- **Native ZIP downloads in Transfers & Windows file-lock fix:** Local and Google Drive **Download ZIP** actions now run directly inside the native **Transfers** window (live progress, speed, duration, cancel) instead of an invisible WebView2 browser download. Archives stream to `.loomdownload`, sync to disk, close their handle, verify readability against temporary Windows/Defender locks, and only then rename to `.zip` — preventing premature extraction errors.
- **Browser-style download readiness check:** Remaining WebView2 downloads (such as backup snapshot downloads) wait for the file to become readable before showing the **Saved** toast.

## 1.8.1

- **External links & `target="_blank"` fix:** Added `.on_new_window(...)` on the main WebView2 window so every `target="_blank"` and `window.open()` link (**Open in Google Drive**, **Release notes**, **Help Guide**, **Details** links, etc.) opens cleanly in your default system browser instead of being dropped or trapped inside the app.

## 1.8.0

- **Transfer durations & reliability:** Tracks wall-clock `active_ms` (excluding paused/waiting time) in SQLite and shows `Took ...` on completed Transfers rows and completion notifications.
- **Google Drive partial `308` retry fix & upload hardening:** Fixes buffer/offset corruption on partial HTTP `308` recovery, calls `classify()` + `spawn_blocking` in `gdrive_put_chunk`, runs `api.wipe_batch` *before* local `wipe_cancel`, enforces HTTPS + `ca_sha256` on `set_lan`, respects `use_lan` in network tests, fixes `exportMime` `+` decoding, bounds `416` retries and validates `Content-Range` starts, and slices speed-limiter bursts accurately.
- **Security & desktop polish:** Restricts plain `http://` pairing to loopback/RFC1918/`*.local` with a warning banner, validates `approvePath`, saves device tokens before `config.json`, adds a 10-minute pairing deadline, redacts query strings from navigation logs, breaks `forward_snapshots`/`forward_events` `Arc` cycles, strips bidi filename characters, fixes `Directory\Background` `"%V\."` and `reload_main` `?`/`&`, resumes on cancel-dialog dismiss, and guards `gdrive://` destinations.

## 1.7.2

- **Encrypted `.lmenc` downloads save with original filename & extension:** Parses RFC 5987 `Content-Disposition` headers (`filename*=UTF-8''...` / `filename="..."`, path-traversal & reserved-name sanitized) on Google Drive downloads while keeping `.loomdownload` partial resume files stable, updates Transfers batch/item titles to the decrypted filename immediately, trusts decrypted `Content-Range`/`Content-Length` sizes, and clearly shows **Decrypting & downloading** / **Decrypting** / **Decrypted** states.

## 1.7.1

- **Google Drive download resume & progress fixes:** Enabled `ETag`/`If-Range`-verified resume for Google Drive downloads (matching Loom `3.3.1`), added `Store::set_size` so downloaded size updates immediately from `Content-Range`/`Content-Length` instead of staying at `0 B / 0 B`, strictly validated `gdrive://` account/file IDs and re-encoded `exportMime`, and restricted external link launches to `http`/`https` schemes.

## 1.7.0

- **Single-file Google Drive downloads in Transfers:** Clicking Download on a Google Drive file or Workspace export inside Loom for Windows now queues directly inside the native **Transfers** engine (`gdrive://<accountId>/<fileId>`) with progress, speed limit, pause/resume (Range-aware for regular & `.lmenc` files), retry, and `"Open Transfers"` toast.
- **Seamless Google Drive account connection:** Connecting or reconnecting a Google account now completes cleanly in the system browser and refreshes the app automatically via `nativeHandoff` status polling (needs Loom `3.3.0`, zero app restart required).

## 1.6.0

- **Optional `.lmenc` encryption toggle on Google Drive uploads:** Added an unchecked-by-default **Encrypt on Drive (`.lmenc`)** toggle in the upload destination dialog when targeting a `gdrive://` folder, matching Web and Android parity.
- **Drive queue reliability & parity:** Routes `gdrive://` cancel/wipe actions to Google Drive abort/wipe endpoints instead of local SSD endpoints, skips local `/api/fs/conflicts` checks for Drive batches, preserves `session_id` across transient offset-probe errors, aborts orphaned Drive sessions if a local source file vanishes mid-upload, rejects `.`/`..` IDs, reads dynamic `chunkSize` on resume, and enforces the configured speed limiter.
- **Pause media on window minimize:** Minimizing the main window now pauses active `<video>` and `<audio>` playback just like closing to tray.
- **Dialog drag-out fix:** Modal dialogs ignore mouseup events outside the backdrop if the press started inside the dialog, trap and restore focus, and stop `Escape` propagation.

## 1.5.0

- **Pause video & audio when closing to tray:** Hiding the main window now pauses active `<video>` and `<audio>` playback immediately so media never keeps playing in the background.
- **Resumable Google Drive upload queue (`apiVersion: 4`):** Added `gdrive://<accountId>/<folderId>` queue support with `308` byte-offset resume, `ifExists: "reuse"` folder creation, strict source-file drift checks (clear error on deleted/moved/renamed; aborts old session & restarts on modified), and `DELETE` cleanup of aborted Drive sessions.

## 1.4.0

- **Loom 3.0 bridge (`apiVersion: 3`) & Google Drive capabilities.** Parses and persists `canAccessGoogleDrive` and `canAddGoogleDrive` account flags from the server and accepts optional Google Drive context (`driveAccountId`, `folderId`) on `setLocation` messages.
- **Built-in web improvements on Loom 3.0:** Automatically picks up multi-account Google Drive browsing/transfers, LoomVault backups (Owner), custom user categories, video zoom (`1×–5×`) with docked playback controls, and the fixed touchscreen zoom/pan gesture stage.

## 1.3.0

- **Scoped Home Root & permission-aware UI** (needs Loom 2.4.0): shows scoped workspaces directly from **Home** without exposing parent paths, disables uploads and read-only folders when write access is off, hides **Wipe everything uploaded** when delete access is off, and blocks **Replace** on conflicts for upload-only accounts.
- **Per-user storage quota reporting**: stops queued transfers clearly with the workspace quota error instead of reporting that the server's drive is full.
- **Live account & scope sync without restarting**: refreshes permissions and `scopeVersion` in real time (`UserUpdated` + 60 s background checks) and clears cached recent destinations whenever account scope changes.
- **Account sign-out isolation & transfer error clarity**: clears local `transfers.db` transfer history on sign-out and surfaces per-batch error details even when transfer rows are collapsed.

## 1.2.1

- **Fixed File Explorer multi-folder "Upload to Loom" / "Send to" freeze**: coalesces simultaneous Explorer launches cleanly on an async worker instead of synchronously creating WebView2 windows inside Windows single-instance callbacks, preventing the blank white freeze when selecting multiple folders.
- **Fixed stale homepage transfer progress after closing to tray**: re-syncs the current transfer pill and refreshes the file list immediately when reopening Loom from the tray or taskbar, and zeros out residual transfer speed once batches finish.

## 1.2.0

- **Direct email & password sign-in** alongside browser approval and one-time QR/pairing codes. Syncs app version on launch and detects removed device tokens cleanly.
- **Pause-first Cancel dialog** defaulting to **Cancel & keep uploaded** on Enter, with a **Wipe everything uploaded** option to permanently remove newly uploaded files and newly created empty folders right away (needs Loom 2.3.0).
- **Fixed Paused tab resume bug**: resuming a single transfer from the Paused view works properly without unpausing unrelated transfers.
- **Zero duplicate folders & faster LAN transfers**: deduplicates nested folder creation, lifts 64 KB piece-slicing bottlenecks, tolerates transient LAN packet drops, and raises probe timeouts for multi-router home setups.
- **Home network & speed test** in Settings to verify direct LAN reachability and measure live upload/download Mbps, plus instant WebView refreshes when tray restores or batches finish.

## 1.1.1

- Loom's new logo, woven threads, for the app, the taskbar, the tray and the installer.
- Uploading a folder shows it in Loom's window straight away (needs Loom 2.2.3).

## 1.1.0

- Updates install themselves: Loom downloads new versions in the background and asks before installing (Settings › Updates also offers "install when idle" or "only tell me"). This is the last version you install by hand.
- Dropping files and folders on Loom's window works, with a confirmation first ("Upload 2 folders and 3 files to Photos?"). Folders are read by the app itself, so huge folders start at once. Needs Loom 2.2.2.
- When Loom is restarting or offline, the window shows "Can't reach Loom" and comes back by itself once Loom answers, instead of an error page that stayed until you quit the app. "Reload Loom" is in the tray menu too.
- Minimizing Transfers turns it into a small floating progress bar you can put anywhere.

## 1.0.0

- First release.
