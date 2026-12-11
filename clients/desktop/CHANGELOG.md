# Loom for Windows: changes

Each section becomes the release notes the app shows in Settings › Updates.
Loom for Windows needs Loom 2.2 or later on the server; the newest features
need the version noted.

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
