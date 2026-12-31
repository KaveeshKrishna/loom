# Loom API Reference for External Services

Summary of Loom's open, token-scoped, device-token, and Owner-only operational HTTP endpoints. Verified against `web/app/api/**` in Loom `3.5.0`.

---

## 1. Public / Unauthenticated Endpoints

| Method & Path | Purpose | Key Response Fields |
|---|---|---|
| `GET /api/health` | Liveness & DB readiness probe (used by Docker/scripts/Sentinel) | `{ status: "ok" \| "unavailable", version, build }` (`200` / `503`) |
| `GET /api/client/info` | Pre-pairing server discovery (also returns user caps & LAN CA when authenticated) | `{ product, version, apiVersion, instanceId, publicUrl, capabilities, upload, lanConfigured, user?, lan? }` |
| `GET /api/share/:token` | Public share link metadata | Share type, name, password-required flag |
| `POST /api/share/:token/unlock` | Unlock password-protected share link | Sets share cookie |
| `GET /api/share/:token/list` | List files in a public folder share | Folder children |
| `GET /api/share/:token/file` | Download/stream file from a share | File bytes (`Range` supported) |
| `GET /api/share/:token/thumb` | Thumbnail for shared file | Image bytes |
| `GET /api/share/:token/zip` | Streaming ZIP of public folder share | `application/zip` |

---

## 2. Scoped Host-Manager Token (`LOOM_MAINTENANCE_TOKEN`)

Dedicated least-privilege Bearer token (min 24 chars) — see [SENTINEL-UNMOUNT.md](SENTINEL-UNMOUNT.md).

| Method & Path | Purpose |
|---|---|
| `GET /api/storage/mount-status` | Mount health, `mediaMountWarning`, `maintenanceSource` (`"idle-park" \| "manual" \| "sentinel" \| null`), `isIdleParked`, `deviceId`, `deviceMajorMinor`, `fsType`, `mountSource`, `mountPropagation`, `mountHasMaster`, `zeroDowntimeUnmountReady`, `deviceChanged`, `volumeIdVerified`, `activeWriters`, `activeJobs`, `safeToUnmount`, `safeToRestart` |
| `POST /api/storage/maintenance` | Body `{ "enabled": boolean, "scope"?: "storage" \| "service", "reason"?: string, "resumePaused"?: boolean }` — quiesces all backups/maintenance runs, rescans, and Drive transfers; auto-resumes maintenance-paused work on exit |

---

## 3. Authenticated User / Device Token (`Authorization: Bearer loomd_...` or cookie)

Device tokens are issued via `/api/devices/codes`, `/api/devices/login`, or `/api/devices/pair/*`. Both public HTTPS and the optional LAN listener (`:8443`) accept device tokens.

| Method & Path | Purpose |
|---|---|
| `GET /api/network/ping` | Lightweight latency & LAN-vs-proxy check (`{ ok, viaLan, clientIp, serverVersion, ts }`) |
| `GET /api/network/speedtest` / `POST` | Throughput test endpoints |
| `GET /api/events` | Server-Sent Events (SSE) stream of folder/device/storage changes (`: ping` every 25 s; disable proxy buffering) |
| `GET /api/storage` | Disk usage (Owner) or user quota usage (scoped user) + `mountStatus` for Owner |
| `GET /api/files?path=` | List folder children (permission-filtered) |
| `GET /api/files/serve?path=&download=1` | Stream/download a local file (`Range` + `ETag` supported) |
| `POST /api/download/zip` | Streaming ZIP of local files/folders (JSON `{ paths: string[] }` or form `path=...`) |
| `POST /api/fs/mkdir`, `/move`, `/copy`, `/rename`, `/restore`, `/conflicts`, `/trash` | File operations respecting user ACLs & `maintenanceMode` (`503` during maintenance) |
| `POST /api/upload/sessions` / `PUT` / `POST .../complete` / `POST /api/upload/wipe` | Resumable chunked local uploads |
| `GET /api/gdrive/status` | Enabled/configured status & accessible Google Drive accounts |
| `GET /api/gdrive/accounts/:id/files` / `serve` / `download/zip` | Browse, stream, and ZIP Google Drive files (when permitted) |
| `GET /api/devices/me` / `POST /api/devices/web-login` | Current device info & mint short-lived browser cookie link |

---

## 4. Owner-Only Operational APIs (Interactive Browser Session)

> Raw `Authorization: Bearer loomd_...` transfer tokens are **blocked** from admin/backup/settings routes. Use an interactive Owner session cookie.

| Method & Path | Purpose |
|---|---|
| `GET /api/scan` | Scanner online status, heartbeat, active rescan jobs, hardware profile, upload settle state |
| `POST /api/scan` | `{ action: "rescan" \| "pause_processing" \| "resume_processing" \| "process_now" \| "set_profile", profile? }` |
| `DELETE /api/scan?id=` | Cancel queued/running rescan or clear finished scan history |
| `GET /api/storage/system-files?scope=windows-trash\|hidden` | Inspect `$RECYCLE.BIN` / `RECYCLER` / `.Trashes` (with decoded `$I*` original names) or hidden/OS entries on `/media` |
| `DELETE /api/storage/system-files` | `{ action: "empty_windows_trash" }` or `{ paths: string[] }` (refuses `.LoomTrash`, `.tmp-upload`, `System Volume Information`, symlinks, and normal library files) |
| `POST /api/storage/unmount` | 1-click **Unmount SSD**: enters maintenance, waits up to 20s for `safeToUnmount`, then calls optional `LOOM_HOST_UNMOUNT_URL` (Sentinel webhook) to physically unmount |
| `POST /api/storage/mount` | 1-click **Remount SSD**: calls optional `LOOM_HOST_MOUNT_URL` (Sentinel webhook), waits for `rslave` propagation, exits maintenance, and resumes paused runs |
| `GET / PATCH / POST /api/storage/autopark` | Opt-in **Idle SSD Auto-Park & Auto-Wake** (disabled by default): read config & readiness (`GET`), toggle `enabled` / `idleHours` 1–168 (`PATCH`), or `{ "action": "sleep_now" \| "wake_now" }` (`POST`) |
| `GET /api/backups/health` | Aggregate backup pool capacity, reserves, snapshot counts, active runs, `mediaMountWarning`, `maintenanceMode` |
| `GET /api/backups/runs` / `DELETE` | List recent backup/restore/maintenance runs (auto-capped at 100) / clear finished run logs |
| `PATCH /api/backups/runs/:id` / `DELETE` | `{ action: "pause" \| "resume" \| "cancel" \| "retry" }` / delete one finished run log |
| `GET /api/backups/policies` / `POST` | List or create backup policies |
| `POST /api/backups/policies/:id/run` | Trigger manual backup (or resume `INCOMPLETE`/`FAILED` snapshot via `{ resumeSnapshotId }`) |
| `GET /api/backups/snapshots` / `DELETE /api/backups/snapshots/:id` | List snapshots with full size breakdown / delete snapshot (optional `deleteDriveData`) |
| `POST /api/backups/maintenance` | Queue `VERIFY`, `SCRUB`, `REPAIR`, `GC`, `DRAIN`, or `CONVERT` |
| `GET /api/audit` | Audit log entries |
| `GET /api/notifications` | Notifications feed |

---

## 5. Health Check Note for Reverse Proxies

If you monitor Loom through a reverse proxy or Cloudflare Tunnel, prefer calling **`http://127.0.0.1:8085/api/health`** and **`http://127.0.0.1:8085/api/storage/*`** from host-local services like Sentinel so safe-unmount keeps working even when internet/DNS is down.
