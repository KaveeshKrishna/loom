# Upgrading

## Updating

From your Loom folder:

```bash
./scripts/update.sh
```

This is the safe way to update. It:

1. **Checks first.** Verifies that Docker is running and your `.env` is valid, and stops if you've edited any of Loom's tracked files, so your edits are never overwritten (see [Local changes](#local-changes)).
2. **Shows what's coming.** The version you're going to, the list of changes, and whether the database schema changes. Then it asks before doing anything.
3. **Backs up the database** to `backups/` and verifies the backup is complete. If the backup fails, it stops and nothing changes.
4. **Downloads the new code.** It only ever fast-forwards: it never merges, rebases or throws anything away.
5. **Builds the new images while the current version keeps running.** If the build fails, it puts the code back and Loom keeps running as before.
6. **Restarts Loom**, which applies any database migrations, then waits until both loom-web and loom-scanner are healthy. If they don't come up, it shows the log and offers to roll back.

Your media folder is never touched by any of this. Only the code, the Docker images and the database change. `.env`, `data/`, `backups/` and `compose.override.yml` are never touched either.

### Options

| Command | What it does |
|---|---|
| `./scripts/update.sh` | Show what's new, back up, update, verify |
| `./scripts/update.sh --check` | Only report whether an update is available (exit code 2 = yes) |
| `./scripts/update.sh --yes` | Don't ask for confirmation, e.g. from cron. `ASSUME_YES=1` does the same. |
| `./scripts/update.sh --rebuild` | Rebuild and restart even if already up to date, to pick up security fixes in the base images |
| `./scripts/update.sh --rollback` | Go back to the version before the last update |

Read [CHANGELOG.md](../CHANGELOG.md) before a big update. Anything you need to do by hand is listed there and in the version notes below.

## Going back (rollback)

```bash
./scripts/update.sh --rollback
```

This moves the code back to the version you had before the last update, rebuilds and restarts. It also offers to restore the database backup taken just before that update.

You usually don't need the database restore: Loom's migrations only ever add things, so the older version runs fine on the updated database. Restore it only if the update failed while changing the database. Restoring loses whatever changed in the database since the update (new users, favorites, share links). Your files on disk stay as they are either way.

After a rollback, `update.sh` will offer the same version again next time and warn you that you rolled back from it, so you can wait for a fixed version. Anything the older version added to the index in the meantime is repaired automatically when you update again.

## Backups and restores

```bash
./scripts/backup-db.sh                                         # back up now
./scripts/restore-db.sh backups/loom-20260101-120000.sql.gz    # restore one
```

- **What's in a backup:** the database only. Users, the file index, favorites, permissions, share links and the audit log.
- **What's not:** your media (back that up yourself, like any important data) and the thumbnail cache (Loom rebuilds it).
- Backups are gzipped, verified after writing, and private (mode 600).
- The newest 10 are kept; set `LOOM_KEEP_BACKUPS` to keep more.
- A restore backs up the current database first, so a restore can be undone too.

## Updating by hand

If you'd rather not use the script:

```bash
./scripts/backup-db.sh
git pull --ff-only
docker compose build --pull
docker compose up -d
docker compose ps        # wait until loom-web shows (healthy)
```

## Version notes

### 3.5.0

No manual steps: `./scripts/update.sh` applies the additive migration (`20261230120000_v3_5_device_blocking`) automatically.

- **Device blocking & password change controls:** Adds **Block / Unblock device** on `/devices` (`devices.blockedAt`, `devices.blockedReason`), cutting off a blocked device's transfer token, embedded browser session, and SSE stream immediately without deleting the entry. Adds a self-service **Change your password** card on `/devices` (`POST /api/account/password`) that verifies the current password and signs out all other browsers and paired devices by default.
- **Full interactive app access:** Paired Desktop and Android WebView sessions can access `/backups`, `/settings`, and `/devices` directly (raw `Bearer` transfer tokens stay restricted from admin routes).
- **GC pause/cancel/progress & Retry fixes:** `runGcSweep()` now checks pause/cancel/stop at every chunk, pack, stripe, and manifest step, reports live progress (`packsDeleted`, `reclaimedBytes`, `currentFile`), never overwrites `CANCELLED` with `COMPLETED`, coalesces multiple snapshot deletes into a single `PENDING` `GC` run, and wires Run **Retry** through proper error/toast handling.
- Pairs with **Desktop `1.8.1`** (`on_new_window` external-link fix) and **Android `1.7.1`** (`onCreateWindow` external-link fix).

### 3.4.0

No manual steps: `./scripts/update.sh` applies the additive migration (`20261230000000_v3_4_resumable_backups_and_durations`) automatically.

- **Resumable streaming backups:** Replaces buffered whole-file chunking with bounded streaming I/O (`loom-scanner` stays under ~190 MiB RSS even on multi-GB files), adds `INCOMPLETE` snapshots and `BackupFileCheckpoint` intra-file resume (with strict whole-file SHA-256 verification on files ≥ 128 MiB), automatic retry cap (`maxAttempts = 3` with exponential backoff), and `stop_grace_period: 60s` + configurable `LOOM_SCANNER_MEM_LIMIT` (`1200m`) / `LOOM_SCANNER_MAX_OLD_SPACE_MB` (`768`).
- **Snapshot delete Drive cleanup & exact durations:** Deleting any snapshot offers an explicit Drive-cleanup checkbox that always queues GC immediately (even behind an active run). Adds exact elapsed durations (`durationMs` / `activeMs`, `Took ...` and live `Elapsed ...`) across backups, scans, uploads, downloads, and Google Drive transfers.
- **Security & native hardening:** Fixes `deviceId` cookie/header propagation, FFmpeg `-format_whitelist` and canonical HLS segment checks, `LOOM_TRUSTED_IP_HEADER` + rightmost `X-Forwarded-For` + progressive login backoff, per-link share unlock rate limiting, and pairs with `Desktop 1.8.0` / `Android 1.7.0` (partial HTTP `308` retry fix, `content://` share validation, HTTPS-only Android release config, `?t=` log redaction, and native durations).

### 3.3.1

No manual steps: `./scripts/update.sh` applies the additive migration (`20261229210000_v3_3_1_oauth_result_status`) automatically.

- Adds `resultStatus` / `resultError` on `gdrive_oauth_states` for race-free native OAuth status polling and explicit `POST` confirmation preventing cross-user Drive-linking CSRF.
- Adds **no-change backup skip** (creates a `BACKUP_NO_CHANGES` Owner notification without leaving empty snapshot/run rows), strong `ETag`/`If-Range` Drive resume, partial HTTP `308` commit safety, `CONVERT` data-pack verification, cross-Vault strictest cap enforcement, `OAuth` Edit/Rotate Secret modal, Drive Pause/Enable toggle, `?check=1` preflight on streaming ZIP/Snapshot downloads, and `Desktop 1.7.1` / `Android 1.6.1`.

### 3.3.0

No manual steps: `./scripts/update.sh` applies the additive migration (`20261229180000_v3_3_policy_priority_restore_drive`) automatically.

- Adds `RESTORE_TO_DRIVE` to `BackupRunKind` and optional `priority` (`DEFAULT 0`) to `backup_policies`.
- Introduces the interactive **Backup Map** (`@xyflow/react`, Postgres-only), contextual **`?` Help Guide**, 3 restore targets (**Local SSD**, **Google Drive**, **This Device**), automatic `DRAINING` state lifecycle, global cross-Vault backup caps, and native app OAuth/Transfers parity (`Desktop 1.7.0` / `Android 1.6.0`).

### 3.2.0

No manual steps: `./scripts/update.sh` applies the additive migration (`20261229120000_v3_2_vault_convert_manifests_mode`) automatically.

- Adds `CONVERT` to `BackupRunKind`, `manifestFileIds` on `backup_snapshots`, and `fileMode` on `backup_snapshot_entries`.
- Adds Google account avatar caching, global `DriveActivityProvider`, Range-aware `.lmenc` seeking, multi-select context menus, post-restore indexing, redundancy conversion, hardened `<Dialog>` modals, and `.lmenc` toggle parity across `Desktop 1.6.0` / `Android 1.5.0`.

### 3.1.0

No manual steps: `./scripts/update.sh` applies the additive migration (`20261229000000_v3_1_drive_resilience_and_maintenance`) automatically.

- Adds resumable Google Drive uploads with 24 h cleanup, optional `.lmenc` encryption, unmounted-drive guards, Safe-to-Unmount maintenance mode (`LOOM_MAINTENANCE_TOKEN` optional), and background media pause in `Desktop 1.5.0` / `Android 1.4.0`.

### 3.0.0

No manual `.env` edits required: `./scripts/update.sh` applies the additive migration (`20261228000000_v3_gdrive_vault_categories`) automatically. Rollback to 2.4.0 remains safe.

- **All existing non-Owner accounts** start with Google Drive access **OFF** (`canAccessGoogleDrive = false`, `canAddGoogleDrive = false`). Enable access per user in **Settings → Users** and per Drive account in **Settings → Google Drive**.
- **Google Drive setup:** Open **Settings → Google Drive**, copy the Authorized Redirect URI, paste your Google Cloud OAuth Client ID and Secret once (encrypted in Postgres), then connect accounts from **Google Drive**. Set your Google OAuth consent screen to **In Production** to avoid 7-day token expiry — see [docs/GOOGLE-DRIVE.md](GOOGLE-DRIVE.md).
- **Optional encryption keys:** To isolate Google OAuth tokens and backup DEKs from `BETTER_AUTH_SECRET`, optionally set `LOOM_GDRIVE_ENCRYPTION_KEY` / `LOOM_BACKUP_MASTER_KEY` before connecting accounts (see [docs/CONFIGURATION.md](CONFIGURATION.md)). Back up any **Recovery Key** printed when creating a LoomVault backup vault.
- **Native apps:** Windows and Android app source trees were updated for bridge `apiVersion: 3` and Drive capability flags; existing installed apps continue to work cleanly via web fallback until you compile and release new versions.

### 2.4.0

No manual steps: `./scripts/update.sh`. An additive migration (`20261214000000_scoped_roots_and_privileges`) adds optional user workspace confinement (`homeRootPath`), storage quota limits (`storageQuotaBytes`), granular capability flags (`canWrite`, `canDelete`, `canShare`, `disabled`, `scopeVersion`), and an index on `trash_items(originalPath)`. Rollback to 2.3.x remains safe. Existing accounts keep full defaults (`homeRootPath = null`, `canWrite = canDelete = canShare = true`, unlimited quota) until edited in **Settings → Users**.

### 2.3.0

No manual steps: `./scripts/update.sh`. An additive migration adds `upload_sessions.batchId` and the `upload_batch_artifacts` table for pause-first Keep-vs-Wipe cancel cleanup (rollback to 2.2.3 still works). Both fresh installs and upgraded servers automatically tune scanner concurrency and HLS transcoding to CPU/RAM (`Auto` default; configurable in **Settings → Scanner**) and defer heavy thumbnail generation while uploads are active.

### 2.2.3

No manual steps: `./scripts/update.sh`. No migration. Brings the new logo and favicon, and the Devices page's download buttons for the apps.

### 2.2.2

No manual steps: `./scripts/update.sh`. No migration. Pages that are open during the update reload themselves once it's done.

### 2.2.1

No manual steps: `./scripts/update.sh`. No migration. Needed for Loom for Windows' upload and download menus to work inside the app.

### 2.2.0

No manual steps: `./scripts/update.sh`. A migration adds the devices tables and new upload columns. Optional afterwards: turn on LAN access for the apps with `./scripts/lan.sh enable` ([docs/APPS.md](APPS.md#lan-access-server-side)), and, behind Cloudflare Tunnel, pass on visitors' real addresses ([REVERSE-PROXY.md](REVERSE-PROXY.md#cloudflare-tunnel)).

Rolling back to 2.1 works (the migration only adds things), but paired apps stop working until you update again, and unfinished app uploads start over. If LAN access was on, run `./scripts/lan.sh disable` first, since 2.1's scripts don't know about the `loom-lan` service.

### 2.1.0

No manual steps and no database migration. Update with `./scripts/update.sh` as usual. New in this release: Windows-style conflict handling, background copies, and crash recovery (see [CHANGELOG.md](../CHANGELOG.md)).

### Upgrading to 2.0

2.0 is a big release. Things to know:

- **The old updater.** If your Loom was set up before 2.0, the `update.sh` on your server is the old, simpler one. Just run it as usual: it pulls the new code, backs up with the new backup script, rebuilds and restarts. Every update after that uses the new script. Note your current version first with `git rev-parse --short HEAD`, because the old script doesn't record it for `--rollback`. To go back by hand: `git reset --hard <that commit>`, then `docker compose up -d --build`.
- **The migration.** It adds columns and indexes and fills them in. On a big library the first start can take a few minutes; loom-web shows as starting until it's done. If two index rows point at the same path (which older versions could create), the extras are removed and their favorites moved to the one that's kept. Nothing on disk changes.
- **The scanner runs as uid 1000** (the unprivileged `node` user) instead of root. On first start it gives any root-owned files in the cache folder to that user. Only the cache is changed, never the media folder. The scanner also needs to be able to read your media as uid 1000, which loom-web already needed.
- **Thumbnails are regenerated** with the correct rotation for photos taken sideways. This happens in the background as you browse. To do it all at once, run Scan Now in Settings → Scanner.
- **Public sign-up is closed.** New accounts are created by the Owner in Settings → Users. If you relied on people signing up themselves, add them there.
- **`BETTER_AUTH_SECRET` must be a real value.** If it's empty or still the example value, loom-web won't start. Generate one with `openssl rand -base64 48`. Changing it signs everyone out.
- **Share links are off** until the Owner turns them on in Settings → Sharing.
- **Reverse proxies:** check [REVERSE-PROXY.md](REVERSE-PROXY.md). Uploads now go in 32 MB chunks, and live updates use a long-lived connection to `/api/events` that must not be buffered.

### One-time step for installs from before tracked migrations

Early Loom used `prisma db push` instead of tracked migrations. If your install predates migrations, the first upgrade needs one extra step. Without it, loom-web won't start, because it tries to run the first migration's `CREATE TABLE` statements on tables that already exist.

**Check whether this applies to you** by looking for a `_prisma_migrations` table:

```bash
docker compose exec postgres psql -U loom -d loom -c "\dt _prisma_migrations"
```

If that table doesn't exist, baseline once before upgrading:

1. **Back up.** This doesn't change data, but back up anyway:
   ```bash
   ./scripts/backup-db.sh
   ```
2. **Pull and build the new image, but don't start it yet:**
   ```bash
   git pull --ff-only
   docker compose build loom-web
   ```
3. **Mark the first migration as already applied**, since your tables already match it:
   ```bash
   docker compose run --rm --entrypoint sh loom-web -c \
     "node /opt/prisma-cli/node_modules/prisma/build/index.js migrate resolve --applied 20260101000000_init"
   ```
   This only writes a bookkeeping row into `_prisma_migrations`. It doesn't touch your tables.
4. **Start normally:**
   ```bash
   docker compose up -d
   ```
   `prisma migrate deploy` sees the first migration is marked applied and continues with any newer ones.
5. **Check both containers are healthy:**
   ```bash
   docker compose ps
   ```

You only do this once. Every upgrade after that is the normal flow above.

## If a migration fails

loom-web exits rather than starting in a broken state, and `update.sh` shows its log and offers to roll back. Usual causes:

- the baseline step above wasn't done on a pre-migrations install;
- the database was changed outside Loom (a manual `ALTER TABLE`, for example) in a way that conflicts with a migration.

To recover, run `./scripts/update.sh --rollback` and say yes to restoring the database. Then open an issue with the exact error from `docker compose logs loom-web`.

## Local changes

`update.sh` refuses to run if you've edited files that are part of Loom (for example `compose.yml`). To keep your own changes across updates, put them in a `compose.override.yml` file instead. Docker Compose reads it automatically on top of `compose.yml`, and git ignores it, so updates never conflict with it.

To set edits aside for one update:

```bash
git stash            # set your edits aside
./scripts/update.sh
git stash pop        # put them back
```
