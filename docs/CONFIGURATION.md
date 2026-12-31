# Configuration

All configuration is environment variables in `.env` at the repo root. Docker Compose loads it into each service (`env_file: .env`). `.env.example` documents the defaults, and the installer generates `.env` from it. After changing `.env`, apply it with `docker compose up -d`.

## Storage paths

| Variable | Default | Required | Purpose |
|---|---|---|---|
| `LOOM_MEDIA_PATH` | `./data/media` | Yes, point it at your real files | Host folder mounted at `/media` in both containers (or the logical SSD path when using the parent bind-mount override below). This is your file library. Loom works on it in place and keeps its own working files only in the hidden `.LoomTrash/` and `.tmp-upload/` subfolders. |
| `LOOM_MEDIA_BIND_SOURCE` | `${LOOM_MEDIA_PATH}` | No | Optional host **parent** directory (on your internal OS drive) to bind-mount instead of the SSD mountpoint itself, enabling zero-downtime unmount/remount propagation without stopping containers. Example: `/srv/storage/personal`. |
| `LOOM_MEDIA_BIND_TARGET` | `/media` | No | In-container target path for `LOOM_MEDIA_BIND_SOURCE`. Example: `/host-media`. |
| `LOOM_CONTAINER_MEDIA_ROOT` | `/media` | No | In-container `MEDIA_ROOT` passed to both `loom-web` and `loom-scanner`. Example: `/host-media/media` (must be inside `LOOM_MEDIA_BIND_TARGET`). See [docs/loom integrations/SENTINEL-UNMOUNT.md](loom%20integrations/SENTINEL-UNMOUNT.md). |
| `LOOM_CACHE_PATH` | `./data/cache` | Yes, pick a path with free space | Host folder mounted at `/cache`. Holds generated thumbnails, previews, video posters and converted video segments. Entirely derived and safe to delete; Loom regenerates it. **Must not be the media folder or inside it**: the installer refuses that, and the scanner won't change any file ownership if it detects it. |

Both folders must be accessible to uid 1000. See [Installation → File permissions](INSTALLATION.md#file-permissions).

## Network

| Variable | Default | Required | Purpose |
|---|---|---|---|
| `LOOM_BIND` | `127.0.0.1` | No | Host address the web app's port is published on. Keep `127.0.0.1` and reach Loom through a reverse proxy or tunnel (see [REVERSE-PROXY.md](REVERSE-PROXY.md)). Use `0.0.0.0` only if you understand the exposure. |
| `LOOM_PORT` | `8085` | No | Host port for the web app (the container listens on 3000). |
| `LOOM_TRUSTED_IP_HEADER` | unset | No | Optional proxy header holding the real visitor IP (e.g. `cf-connecting-ip` behind Cloudflare). Falls back to the rightmost `X-Forwarded-For` hop, then `X-Real-IP`. |

## Database

| Variable | Default | Required | Purpose |
|---|---|---|---|
| `POSTGRES_PASSWORD` | none | **Yes** | Password for the `loom` PostgreSQL user. The installer generates a random one. If you set it yourself, make it long and random. |
| `DATABASE_URL` | built in `compose.yml` | No | Constructed automatically from `POSTGRES_PASSWORD`. Only set it yourself when running outside Docker Compose, e.g. against an external PostgreSQL. |

## Authentication and share links

| Variable | Default | Required | Purpose |
|---|---|---|---|
| `BETTER_AUTH_SECRET` | none | **Yes** | Signs login sessions and protects share links. The installer generates a random 48-byte value. loom-web **refuses to start** if it's missing or still the example value, and logs a warning if it's shorter than 32 characters. Changing it signs everyone out. |
| `BETTER_AUTH_URL` | `http://localhost:3000` | **Yes in production** | The public URL Loom is served at, e.g. `https://loom.example.com`. Used to build auth callback URLs and the share links you hand out (`https://loom.example.com/s/…`), so set it to the address people outside your network will use. |
| `TRUSTED_ORIGINS` | empty | Recommended | Comma-separated list of origins allowed to make logged-in requests, e.g. `https://loom.example.com,http://localhost:8085`. List every hostname and port you'll actually use. |

Related behavior that isn't configurable:

- **Public sign-up is always disabled.** The first account is created on the setup page; after that the Owner adds users in Settings → Users.
- **Sign-in is rate-limited** to 10 attempts per minute per IP address (password changes to 5 per minute). Pass `X-Forwarded-For` from your proxy so this applies per visitor.
- **Sessions** last 30 days and are refreshed once a day while in use. Changing a user's password or suspending an account in **Settings → Users** signs them out everywhere immediately, including their paired apps and active public share links.
- **Apps** (see [APPS.md](APPS.md)) sign in with a device token instead of storing a user's password: paired by approving the request in Loom, redeeming a one-time pairing/QR code, or exchanging credentials once via email & password sign-in. Only a hash of each token is stored. Under **Devices**, every user sees their paired apps and **Signed-in Web Browsers** and can rename or remove them; removing a device signs it out at once. Device tokens can't do Owner administration, manage devices or create share links.
- **Share links** are off until the Owner enables them in Settings → Sharing, and also honor per-user `canShare` capability flags (default off for Scoped accounts). Link tokens are stored encrypted with a key derived from `BETTER_AUTH_SECRET`; changing the secret doesn't break existing links, but they can no longer be copied again from the UI.

## Uploads and background work

All optional, with sensible defaults. Leave them unset unless you have a reason.

| Variable | Default | Limits | Purpose |
|---|---|---|---|
| `LOOM_UPLOAD_CHUNK_MB` | `32` | 1 to 95 | Size of each upload chunk from the browser (the apps choose their own, within 1 to 95 MB). Must be below your reverse proxy's request size limit (Cloudflare's is 100 MB; nginx's `client_max_body_size` must be larger than this). |
| `LOOM_MAX_UPLOAD_GB` | no limit | | Largest single file that can be uploaded. Independently, an upload is always refused if it would leave less than 256 MB free on the drive. |
| `LOOM_UPLOAD_RESUME_DAYS` | `7` | 1 to 30 | How long an app's unfinished upload stays resumable without progress (a browser's: 24 hours). |
| `LOOM_UPLOAD_PARALLEL_CHUNKS` | `4` | 1 to 16 | Chunks of one file an app may send at the same time. |
| `LOOM_UPLOAD_PARALLEL_PER_USER` | `8` | 1 to 64 | Chunks one user's apps may send at the same time, across files. |
| `LOOM_UPLOAD_MAX_INFLIGHT` | `16` | 1 to 128 | Chunks being written at once on the whole server. |
| `LOOM_UPLOAD_WINDOW_MB` | `512` | 64 to 16384 | How far ahead of the first missing part an app's chunk may land. Drives without sparse files (exFAT, common on external disks) fill any gap with zeros on the spot, so this keeps that to a bounded amount. |
| `LOOM_HARDWARE_PROFILE` | `auto` | `auto`, `eco`, `balanced`, `fast` | Hardware profile controlling background concurrency and FFmpeg threads. Also configurable at runtime in Settings → Scanner. |
| `LOOM_WORKER_CONCURRENCY` | `auto` (1–4) | 1 to 8 | Parallel scanner jobs (thumbnails, previews, video posters, metadata). `auto` scales cleanly to host CPU & RAM, or choose `Auto`/`Eco`/`Balanced`/`Fast` in Settings → Scanner. |
| `LOOM_SHARP_THREADS` | `auto` (1–4) | 1 to 8 | Threads the image library (`sharp`) uses per job (`auto` adapts to CPU count). Also sets default `ffmpeg` threads unless overridden. |
| `LOOM_MAX_TRANSCODES` | `auto` (1–4) | 1 to 8 | Concurrent video transcodes for HLS streaming (`auto` adapts to CPU count and available RAM). |
| `LOOM_SCAN_UPLOAD_SETTLE_MS` | `auto` (`8000` eco / `5000` balanced / `3000` fast) | 0 to 120000 | Milliseconds after the last upload activity before background processing resumes. Deferring thumbnails & previews gives uploads full CPU/disk bandwidth. |
| `LOOM_AUDIT_RETENTION_DAYS` | `180` | at least 1 | How long audit log entries are kept. |
| `LOOM_SCANNER_MEM_LIMIT` | `1200m` | Docker limit | Memory limit for `loom-scanner` in `compose.yml`. |
| `LOOM_SCANNER_MAX_OLD_SPACE_MB` | `768` | MB | V8 heap cap passed via `NODE_OPTIONS=--max-old-space-size=...` to `loom-scanner`. |

## LAN access for the apps

Optional: HTTPS on your local network so the [apps](APPS.md) upload straight to this machine at home. `./scripts/lan.sh enable` sets all of these for you.

| Variable | Default | Purpose |
|---|---|---|
| `COMPOSE_PROFILES` | empty | Contains `lan` while LAN access is on, which starts the `loom-lan` service. |
| `LOOM_LAN_HOST` | none | This machine's address on your network, e.g. `192.168.1.20`. The certificate is issued for it. |
| `LOOM_LAN_PORT` | `8443` | Port of the LAN address. |
| `LOOM_LAN_BIND` | `127.0.0.1` | Host address the port is published on; `lan.sh` sets it to `LOOM_LAN_HOST` so it's only on the LAN interface (Docker's published ports bypass host firewalls, so don't use `0.0.0.0`). |
| `LOOM_LAN_URL` | from host and port | Override the address given to the apps, if it differs from `https://LOOM_LAN_HOST:LOOM_LAN_PORT`. |
| `LOOM_LAN_PKI_PATH` | `./data/lan-pki` | The private certificate authority: `ca/root.key` (only readable by you and the loom-lan container) and `public/root.crt`. Must not be inside the media folder. Back it up; if it's lost, `lan.sh enable` makes a new one and the apps re-trust it automatically. |

What the LAN address does and doesn't do:

- It only lets in requests carrying an app's device token, plus the two endpoints apps use to find it. There's no sign-in page and no browser session on it.
- Address headers sent by clients on your network are ignored; the proxy sets them.
- loom-web only ever sees the authority's public certificate (`/api/client/info` hands it to signed-in apps), never its key.

## Scripts

These are read by the scripts in `scripts/`, not by the containers.

| Variable | Default | Purpose |
|---|---|---|
| `LOOM_KEEP_BACKUPS` | `10` | How many database backups `backup-db.sh` keeps in `backups/`; older ones are deleted. Set it in `.env`, or for one run: `LOOM_KEEP_BACKUPS=30 ./scripts/backup-db.sh`. |
| `ASSUME_YES` | unset | Set to `1` to answer yes to every question, the same as `update.sh --yes`. Use carefully: `restore-db.sh` then restores without asking. |
| `LOOM_NEW_PASSWORD` | unset | For `reset-password.mjs` only: the new password, so the reset can run without a prompt. Normally you leave it unset and type the password when asked. |

## Next.js

| Variable | Default | Purpose |
|---|---|---|
| `NODE_ENV` | `production` | Standard Node environment flag. Leave it as `production`. |
| `NEXT_TELEMETRY_DISABLED` | `1` | Disables Next.js's anonymous telemetry. |

## Google Drive & LoomVault Backups (optional)

Google OAuth credentials are normally configured once in **Settings → Google Drive** (stored AES-256-GCM encrypted in PostgreSQL). These environment variables are all optional:

| Variable | Default | Purpose |
|---|---|---|
| `GOOGLE_CLIENT_ID` | unset | Fallback read-only OAuth Client ID (if not using Settings UI). |
| `GOOGLE_CLIENT_SECRET` | unset | Fallback read-only OAuth Client Secret. |
| `GOOGLE_REDIRECT_URI` | `${BETTER_AUTH_URL}/api/gdrive/oauth/callback` | Explicit OAuth redirect URI override. |
| `LOOM_GDRIVE_ENCRYPTION_KEY` | derived from `BETTER_AUTH_SECRET` | Dedicated key for encrypting Google OAuth tokens & client secrets. |
| `LOOM_BACKUP_MASTER_KEY` | `LOOM_GDRIVE_ENCRYPTION_KEY` or `BETTER_AUTH_SECRET` | Dedicated key for server-managed LoomVault backup DEK wrapping. |
| `LOOM_GDRIVE_UPLOAD_CHUNK_MB` | `8` | Chunk size (MB) for resumable Drive uploads (rounded down to a multiple of 256 KiB; 1–32). |
| `LOOM_GDRIVE_MAX_CONCURRENT` | `3` | Polite max concurrent API calls per Google Drive account (1–6). |
| `LOOM_GDRIVE_CACHE_MAX_GB` | `10` | Max disk cache under `/cache/gdrive/` for thumbnails and HLS segments. |
| `LOOM_MAINTENANCE_TOKEN` | unset | Optional bearer token (24+ random chars) enabling external host scripts to call `GET /api/storage/mount-status` and `POST /api/storage/maintenance` before safely unmounting or restarting Loom. |
| `LOOM_HOST_UNMOUNT_URL` | unset | Optional outbound webhook URL (loopback, RFC1918, or `host.docker.internal`) called by Loom's Owner-only **Unmount SSD** button (`POST /api/storage/unmount`) after draining all active writers. See [docs/loom integrations/SENTINEL-UNMOUNT.md](loom%20integrations/SENTINEL-UNMOUNT.md). |
| `LOOM_HOST_MOUNT_URL` | unset | Optional outbound webhook URL for Loom's **Remount SSD** button (`POST /api/storage/mount`) and opt-in Idle SSD Auto-Park wakeups (`/api/storage/autopark`). |
| `LOOM_HOST_UNMOUNT_TOKEN` | unset | Optional bearer token (24+ chars) sent to `LOOM_HOST_UNMOUNT_URL` / `LOOM_HOST_MOUNT_URL`. |

## Advanced: in-container path overrides

These are read inside the containers and exist for anyone running Loom outside Docker Compose. Leave them unset in a normal setup.

| Variable | Default | Read by | Purpose |
|---|---|---|---|
| `CACHE_ROOT` | `/cache` | loom-web and loom-scanner | In-container path of the cache. |
| `MEDIA_ROOT` | `/media` | loom-web and loom-scanner | In-container path of the media folder. Set automatically from `LOOM_CONTAINER_MEDIA_ROOT` in `compose.yml` (useful for parent-directory `rslave` bind mounts on removable SSDs). |

The public demo build uses one more variable, `NEXT_PUBLIC_DEMO_MODE=1`, set only by `loom-demo/build.sh`. Never set it for a real install.
