# Loom for Android: changes

## 1.7.1

- **External links & `target="_blank"` fix:** Enabled `setSupportMultipleWindows(true)` and added `onCreateWindow(...)` so `target="_blank"` links open cleanly in Android's default browser instead of reloading inside the WebView.

## 1.7.0

- **Transfer durations & memory-safe streaming:** Tracks wall-clock `activeMs` (excluding paused/waiting time) in SQLite and shows `Took ...` on completed Transfers cards and completion notifications. Streams upload chunks over 4 MiB in 256 KiB slices instead of buffering up to 95 MB in heap.
- **Google Drive partial `308` retry & wipe parity:** Fixes buffer/offset corruption on partial HTTP `308` recovery, parses Drive wipe outcomes accurately (`filesRemoved`/`foldersRemoved`/`sessionsAborted`), validates `Content-Range` starts, bounds `416` retries, slices speed-limiter bursts accurately, and resumes on cancel-dialog dismiss.
- **Security hardening:** Restricts `ShareActivity`, `AndroidFiles.copyIn`, and drag-and-drop strictly to `content://` URIs; replaces global `usesCleartextTraffic="true"` with HTTPS-only `network_security_config.xml` (debug allows `10.0.2.2`/`127.0.0.1`); enforces HTTPS on `setLan`; redacts query strings from WebView logs and validates `next` redirects; fails closed in `Updates.sameSigner()`; strips bidi filename characters; and fixes the `signOutLocally()` DB-deletion race while wiping `incoming/`, `partial/`, and `WebStorage`.

## 1.6.2

- **Encrypted `.lmenc` downloads save with original filename, extension & MIME type:** Parses RFC 5987 `Content-Disposition` headers (`filename*=UTF-8''...` / `filename="..."`, path-traversal & FAT/exFAT-reserved-name sanitized) on Google Drive downloads and WebView download events while keeping `.part` resume files stable, sets `MediaStore` `MIME_TYPE` from the decrypted extension, updates Transfers batch/item titles to the decrypted filename immediately, trusts decrypted `Content-Range`/`Content-Length` sizes, and clearly shows **Decrypting & downloading** / **Decrypting** / **Decrypted** states.

## 1.6.1

- **Google Drive download routing, ETag resume & security hardening:** Routed single-file WebView Google Drive downloads into native **Transfers**, enabled `ETag`/`If-Range`-verified resume for Drive downloads (matching Loom `3.3.1`), strictly validated `gdrive://` IDs and re-encoded `exportMime`, replaced prefix URL checks with strict origin equality, restricted external intents to `http`/`https`, and guarded FAT/exFAT reserved filenames in `LocalFiles.kt`.

## 1.6.0

- **Single-file Google Drive downloads in Transfers:** Clicking Download on a Google Drive file or Workspace export inside Loom for Android now queues directly inside the native **Transfers** manager (`gdrive://<accountId>/<fileId>`) with progress, speed limit, pause/resume (Range-aware for regular & `.lmenc` files), retry, and notification controls.
- **Seamless Google Drive account connection:** Connecting or reconnecting a Google account now completes cleanly in the system browser and refreshes the app automatically via `nativeHandoff` status polling (needs Loom `3.3.0`, zero app restart required).

## 1.5.0

- **Optional `.lmenc` encryption toggle on Google Drive uploads:** Added an unchecked-by-default **Encrypt on Drive (`.lmenc`)** checkbox in the upload destination picker when targeting a `gdrive://` folder, matching Web and Windows parity.
- **Drive queue reliability & parity:** Passes `driveAccountId`/`folderId` through `setLocation`, routes `gdrive://` cancel/wipe actions to Google Drive abort/wipe endpoints, skips local `/api/fs/conflicts` checks for Drive batches, preserves `sessionId` across transient network errors, rethrows `CancellationException` cleanly, aborts orphaned sessions if a source file vanishes mid-upload, rejects `.`/`..` IDs, honors the configured speed limiter, and guards the Transfers conflict dialog poll.

## 1.4.0

- **Pause video & audio when leaving the app:** Backgrounding or closing the app pauses active `<video>` and `<audio>` playback (skipping screen rotations).
- **Resumable Google Drive upload queue (`apiVersion: 4`):** Added `gdrive://<accountId>/<folderId>` queue support with `308` byte-offset resume, `ifExists: "reuse"` folder creation, strict source-file drift checks, and `DELETE` cleanup of aborted Drive sessions.
- **CI stability:** Added automatic dismissal of transient Android emulator ANR modals in `AppTest.kt`.

## 1.3.0

- **Loom 3.0 bridge (`apiVersion: 3`) & Google Drive capabilities.** Parses and persists `canAccessGoogleDrive` and `canAddGoogleDrive` account flags from the server and accepts optional Google Drive context (`driveAccountId`, `folderId`) on `setLocation` messages.
- **Built-in web improvements on Loom 3.0:** Automatically picks up multi-account Google Drive browsing/transfers, LoomVault backups (Owner), custom user categories, video zoom (`1×–5×`) with docked playback controls, and the fixed touchscreen 1-finger panning after zooming in.

## 1.2.0

- **Scoped Home Root & permission-aware UI** (needs Loom 2.4.0): shows scoped accounts cleanly as **Home** with no parent paths exposed, displays workspace/permission status and quota in Settings, blocks uploads into read-only folders with detailed errors, and hides **Wipe everything uploaded** unless delete permission is enabled.
- **Per-user storage quota errors**: surfaces user quota limits cleanly without confusing them with server disk exhaustion.
- **Live permission & scope sync without restarting**: applies user capabilities immediately on sign-in, refreshes account scope every 60 s in the background, resets cached folders when user ID or `scopeVersion` changes, and improves transfer bridge delivery and binary size labels (`1024`-based units) in notifications.

## 1.1.0

- **Direct email & password sign-in** alongside browser approval and QR/pairing code sign-in. Syncs app version on startup and signs out cleanly if the device is removed.
- **Pause-first Cancel dialog** in Transfers defaulting safely to **Cancel & keep uploaded**, with a **Wipe everything uploaded** action to remove newly uploaded files and newly created empty folders immediately (needs Loom 2.3.0).
- **Paused filter & individual Resume fix**: resuming one paused batch lifts global pause without resuming other paused batches.
- **Home network & speed test** in Settings → Home network & speed test to verify LAN reachability and measure live speeds, plus persistent LAN certificates across restarts and higher resilience across dual-router home networks.
- **No duplicate folders & live page updates**: idempotent folder reuse eliminates numbered folder clones and updates the Loom view automatically when resuming the app or finishing transfers.

## 1.0.0

The first version of Loom for Android, for phones and tablets.

- **Loom in an app**: every part of Loom, made for touch, with uploads and downloads handed to the app's own transfer manager.
- **Transfers that finish**: uploads and downloads keep going with the app closed and the screen off, resume after a restart or a lost connection, and never upload a file twice. Pause, resume, cancel and retry them in Transfers or from the notification.
- **Straight over your home network** when this device and Loom are on the same network, and back over the internet when you leave.
- **Share › Loom** from any app, and an **Upload** shortcut on the app icon (touch and hold).
- **Whole folders** keep their structure. Files whose names are already taken ask before anything is replaced.
- **Tablets**: Transfers beside Loom on wide screens, and drag files from another app onto Loom in split screen.
- **Wi-Fi only** for big transfers, and a speed limit.
- **Sign in** by approving this device in Loom, or by scanning the pairing code from Loom's Devices page.
- **Updates itself** from GitHub: download and ask (the default), install automatically, or only tell you.
