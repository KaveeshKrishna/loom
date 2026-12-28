# Using Loom

A tour of what you can do once Loom is running. For installation see [INSTALLATION.md](INSTALLATION.md).

## Uploading

Drag files or whole folders onto any folder view, or use **New → Upload files / Upload folder**. Dropping files onto a folder tile uploads them into that folder. Loom asks before uploading anything you dropped ("Upload 3 files to Photos?"), so a stray drop never starts an upload.

- **Progress.** The upload panel in the corner shows overall progress, speed and time remaining. You can minimize it to a small pill that keeps showing progress; click the pill to bring the panel back.
- **Pause, resume, cancel.** Pause or cancel each file in the panel, or use **Pause all**, **Resume all** and **Cancel all**. A paused upload keeps what was already sent and continues from there. Cancelling pauses the upload first and asks whether to **Cancel & keep uploaded** (selected by default on Enter) or **Wipe everything uploaded** to permanently delete newly uploaded files and newly created empty folders immediately (pre-existing folders are never touched).
- **"Uploaded" means stored.** A file is marked Uploaded as soon as every byte is safely on disk and verified. Loom automatically defers heavy thumbnail and preview generation while uploads are running so transfers stay fast, then processes them gently in the background.
- **New folders appear by themselves.** Uploading nested folders reuses existing folder paths without creating duplicate `(1)` clones, and announces parent folders live so open views update straight away without reloading or restarting apps.
- **Interruptions.** If your connection drops, uploads retry on their own. If you close the tab or the server loses power, the upload panel lists the unfinished uploads the next time you open Loom. Pick the same files again (in the same folder) within 24 hours to resume where they stopped, even from another browser, or click **Discard** to free the space. Unfinished files never show up in your folders.
- **Files that already exist.** Before anything is sent, Loom asks what to do with each file that's already there: **Replace** (the old one goes to Trash), **Skip**, or **Keep both** (the new one becomes `name (1).ext`). Tick "Do this for the other N conflicts" to answer them all at once. Both files' size and date are shown, and probable duplicates are flagged.
- **Resuming a folder upload.** After an interrupted folder upload, pick the same folder again and choose Skip for all. Only what's missing is uploaded, with no `photo (1).jpg` duplicates.
- **Downloads** are run by your browser: pause or cancel them in its downloads list (Ctrl+J in most browsers). The [Loom apps](APPS.md) have their own downloads with pause and resume.
- **When Loom is unreachable** (restarting after an update, or you're offline), a bar at the top says "Can't reach Loom. Reconnecting…" and disappears once it's back. If Loom was updated meanwhile, open pages reload themselves (after your uploads finish, if any are running).

## Selecting and organizing

- **Selecting.** Click the circle on a tile, Ctrl/Cmd-click, or Shift-click for a range. On a phone, long-press; after that, taps add or remove items.
- **Bulk actions.** With items selected, the bar at the top can Download (as a ZIP), Move to, Copy to, Star, or move them to Trash.
- **Context menu.** Right-click (or the ⋮ button) on anything for every action: open, download, rename, move, copy, cut/copy/paste, star, pin to the sidebar, share link, details, and move to Trash.
- **Dragging.** Drag items onto a folder, a breadcrumb, a pinned folder, or All Files to move them. Hold Alt or Ctrl while dropping to copy instead.
- **Name clashes when moving or copying.** Folders with the same name merge, like in Windows. For each file that already exists, Loom asks Replace / Skip / Keep both, with "Do this for the other N conflicts". A file and a folder with the same name can't replace each other, so only Keep both or Skip applies there.
- **Background copies.** Copying runs in the background with a progress bar and a Cancel button. Cancelling keeps the files already copied; the one in progress is discarded, never left half-copied.
- **Undo.** Most actions (move, rename, delete) show an Undo button for a few seconds.
- **Pinned folders.** Pin any folder to the sidebar. Pins follow the folder when it's renamed or moved.

## Keyboard shortcuts

| Key | Action |
|---|---|
| Arrow keys | Move between items (Shift extends the selection) |
| Enter | Open |
| Alt + Enter | Show details |
| Space | Select / deselect |
| Ctrl/Cmd + A | Select all |
| Ctrl/Cmd + C / X / V | Copy / cut / paste |
| F2 | Rename |
| Delete (or Cmd + Backspace) | Move to Trash |
| Esc | Clear the selection |
| / | Search |
| ← / → (viewer) | Previous / next file |
| i (viewer) | Details |
| Esc (viewer) | Close |
| Ctrl/Cmd + S (editor) | Save |

## Viewing and editing

Click a file to open the viewer. The filmstrip at the bottom shows the other files in the folder, in the same order as the folder view.

| Type | What you get |
|---|---|
| Photos | A fast preview first; **Original** loads the full file. Zoom with the scroll wheel, a pinch or a double-click, drag to pan, and a slideshow mode. |
| Videos | Play immediately. Formats your browser can't play natively are converted on the fly, and you can seek anywhere. |
| Audio | Plays with auto-advance to the next track. |
| PDFs | Open in your browser's built-in PDF viewer. |
| Text, code, Markdown | Shown with syntax highlighting; Markdown is rendered. Files up to 5 MB can be edited. |

**Editing text files.** Click **Edit**, make your changes, then **Save** (or Ctrl/Cmd + S). If the file changed on disk while you were editing, Loom asks before overwriting. The previous version is always kept in Trash for 15 days, marked "previous version". **New → New text file** creates a file and opens it in the editor.

**Downloading.** Single files download directly. Any selection of files and folders downloads as one ZIP, generated on the fly with no size limit.

## Search, sorting and filters

- **Search** covers the current folder and its sub-folders. The globe button searches your whole library. Exact and prefix matches come first.
- **Sorting.** The sort button in the toolbar sorts by name, date, size or type. In list view you can also click the column headers.
- **Filters.** The chips in the toolbar (Photos, Videos, Audio, Documents, Folders) filter what you see.
- **Library-wide views.** Photos, Videos, Audio, Documents, Starred and Recent in the sidebar cover your whole accessible library, regardless of folder. **Starred** is private to your own account by default; Owners have a switch (**My starred** / **All users' starred**) to inspect what other accounts have starred.

## Share links

Right-click a file or folder and choose **Share link…** to create a link anyone can open without an account.

- **Options.** An expiry (1 day to never), an optional password, and whether visitors may download. The link is copied to your clipboard as soon as it's created.
- **What visitors can do.** Browse a shared folder, preview photos, browser-playable videos, audio and PDFs, and download single files or everything as a ZIP (if downloads are allowed).
- **Managing links.** **Shared links** in the sidebar lists the links you've made (and Owners can toggle between **My links** and **All users' links**). You can pause/re-enable or delete links there, or manage everything globally in **Settings → Sharing**. Links keep working when an item is renamed or moved, and pause while it's in Trash.
- **Who can share.** Sharing is off by default. Once the Owner turns it on in **Settings → Sharing**, accounts whose **Can create public share links** permission is enabled can share items they can fully access (an unscoped Family user can't share a folder with a denied sub-folder inside it; Scoped accounts default to share links off unless enabled by the Owner). Turning sharing off globally disables every link at once.

## Devices and apps

**Devices** (in the sidebar and the user menu) lists every login linked to your account in two sections: **Paired Apps** (connected via browser approval, QR/pairing code, or direct email & password login, showing app version and last activity) and **Signed-in Web Browsers**. Every user can rename or remove their devices and sign out individual browser sessions at any time.

To add a phone, tablet, or PC, open the app and sign in via browser approval, directly with email & password, or by choosing **Show pairing code** and scanning/entering the code. Codes work once and expire after 10 minutes. **Loom for Windows** and **Loom for Android** at the top of the page download the newest apps.

The Owner sees everyone's devices and sessions and can remove any of them.

## Trash

Deleted items stay in Trash for 15 days, then they're deleted for good. Each Trash row shows who deleted the item and the deletion date and time. From Trash you can:

- **Restore** an item to where it was (requires write permission and available quota). If the original folder no longer exists, it's recreated.
- **Restore to…** a different writable folder.
- **Delete forever** or **Empty Trash** (requires delete permission; for non-Owners, Empty Trash permanently removes only items inside folders you can access).

If something already exists at the original location, Loom asks what to do (Keep both or Replace, if allowed to delete) for every conflict, not just the first. Trash visibility follows folder access: the Owner sees everything, while Family and Scoped accounts see all trashed items originating inside folders they have permission to view (including items deleted inside that workspace by the Owner or collaborators).

## Details and storage

The sliders button in the toolbar (or Alt + Enter) opens the details panel: size, location, dates, the camera and date taken for photos, resolution and codecs for videos, the GPS location (linked to OpenStreetMap), file health, and recent activity.

The storage meter at the bottom of the sidebar adapts to your account: Owners and unscoped accounts see the server drive's usage (with a type breakdown in **Settings → Storage**), scoped accounts with a quota see `X of Y used`, and unlimited scoped accounts see only their workspace's `X used` (keeping host disk capacity private).

## For the Owner

| Where | What it does |
|---|---|
| Settings → Users | Create **Family**, **Scoped Partner**, **Scoped Viewer**, or **Owner** accounts; create **custom account categories** (e.g., *Friends*, *Work*, *Clients*); lock external accounts to a single **Home folder (Virtual Root)**; set optional **Storage quotas**; toggle **Write/Edit**, **Delete/Trash**, **Share**, **Google Drive access** (default OFF), and **Connect own Google Drive** (default OFF) independently; and suspend/re-enable accounts immediately. |
| Settings → Google Drive | Add your single Google Cloud OAuth Client ID/Secret once (encrypted at rest), pause/enable Google Drive globally, search/filter connected accounts, grant per-account permissions (`View`, `Download`, `Upload`, `Edit`, `Delete`, `Transfer`), and optionally scope any non-Owner user to a single folder inside a Drive. All Owner accounts always retain irrevocable access. See [docs/GOOGLE-DRIVE.md](GOOGLE-DRIVE.md). |
| Backups (sidebar, Owner-only) | Manage **LoomVault** backup repositories, Gmail free-space reserves, redundancy modes (`None`, `XOR Parity`, `Reed-Solomon`, `Mirror 2×`), schedules, snapshots/restores, verify/scrub/repair/drain, loss-impact analysis, and Recovery Keys. See [docs/BACKUPS.md](BACKUPS.md). |
| Settings → Permissions | Add fine-grained folder Allow/Deny rules for non-Owner accounts (scoped accounts can only have rules inside their Home folder). |
| Settings → Scanner | Scan Now picks up files added or changed outside Loom, choose the **Hardware Profile** (`Auto` / `Eco` / `Balanced` / `Fast`), see upload-deferred processing status or trigger **Process now**, and view cache sizes. |
| Settings → Network | Check whether you are reaching Loom directly on your Home Network (LAN) vs. Internet and run a zero-disk latency & upload/download speed test. |
| Settings → Sharing | Turn share links on or off for everyone, and see or delete every link. |
| Settings → Storage | Drive usage, a breakdown of the library by type, and space used by unfinished uploads (with Clean up). |
| Settings → Audit Log | Every change, who made it, and when. |
| File Health (sidebar) | Files that look damaged or that Loom can't preview, with Check again. |
