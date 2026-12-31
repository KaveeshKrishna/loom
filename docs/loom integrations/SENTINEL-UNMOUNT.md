# Safe SSD Unmount & Remount Integration (Sentinel)

Loom runs as an unprivileged container user (`UID 1000`, no `CAP_SYS_ADMIN`), so it **never** mounts or unmounts disks itself. Instead, it exposes a dedicated, least-privilege **Storage Maintenance ("Safe to Unmount")** API so an external host manager like **Sentinel** can cleanly pause all Loom writes before unmounting the external SSD, and resume Loom right after remounting.

---

## 1. Configuration

Generate a strong random token (minimum **24 characters**) on the host:

```bash
openssl rand -base64 32
```

Add the **same** token to:
- Loom's environment file (see `.env.example` — variable name `LOOM_MAINTENANCE_TOKEN`).
- Sentinel's secret store / environment (e.g. `LOOM_MAINTENANCE_TOKEN`).

Restart `loom-web` after setting `LOOM_MAINTENANCE_TOKEN`.

### Scope & Security
- Compared in constant time (`crypto.timingSafeEqual`).
- Ignored if missing or shorter than 24 characters.
- Grants access **only** to:
  - `GET /api/storage/mount-status`
  - `POST /api/storage/maintenance` with `{ "enabled": true | false }`
- Cannot acknowledge `deviceChanged` (`400 Bad Request` — Owner browser session required).
- Cannot read or modify files, users, Google Drives, backups, or settings.

---

## 2. Endpoints

### `GET /api/storage/mount-status`

Returns mount health, maintenance state, device ID (`st_dev`), and live active writer counts.

**Headers:**
```http
Authorization: Bearer <LOOM_MAINTENANCE_TOKEN>
```

**Response (`200 OK`):**
```json
{
  "mediaRoot": "/media",
  "mounted": true,
  "mediaMountWarning": false,
  "warningReason": null,
  "entryCount": 10,
  "indexedFileCount": 10431,
  "maintenanceMode": false,
  "maintenanceReason": null,
  "maintenanceScope": null,
  "maintenancePausedRuns": 0,
  "deviceId": "2065",
  "deviceMajorMinor": "8:17",
  "fsType": "exfat",
  "mountSource": "/dev/sdb1",
  "mountPropagation": "parent-rslave",
  "mountHasMaster": true,
  "zeroDowntimeUnmountReady": true,
  "deviceChanged": false,
  "activeWriters": {
    "uploads": 0,
    "copyJobs": 0,
    "driveTransfers": 0,
    "backupRuns": 0,
    "backupMaintenance": 0,
    "backupPausedNotAcked": 0,
    "scannerJobs": 0,
    "total": 0
  },
  "activeJobs": [],
  "safeToUnmount": false,
  "safeToRestart": false
}
```

| Field | Meaning |
|---|---|
| `mounted` | `false` if `/media` is unreadable or empty while files are indexed in Postgres |
| `mediaMountWarning` | `true` when Loom detects a detached/unmounted or empty media drive |
| `entryCount` | Top-level entries on `/media` (excluding `.LoomTrash` and `.tmp-upload`) |
| `indexedFileCount` | Live non-trashed file count in Postgres |
| `maintenanceMode` | `true` when Loom is blocking new SSD writes (`503`) and pausing background jobs |
| `maintenanceReason` | Optional human-readable label passed by Sentinel (e.g. `"Container update"`) |
| `maintenanceScope` | `"storage"` (unmount/disk ops) or `"service"` (restart/update Loom containers) |
| `maintenancePausedRuns` | Count of LoomVault runs paused automatically by maintenance (auto-resumed on exit) |
| `deviceId` | String form of `stat("/media").dev` (changes if a different filesystem is mounted) |
| `deviceMajorMinor` | Linux block `MAJOR:MINOR` (e.g. `"8:17"`, parsed from `/proc/self/mountinfo`) matching `lsblk` / `findmnt` directly |
| `fsType` | Live filesystem type (e.g. `"exfat"`), or `null` if detached |
| `mountSource` | Host block device node (e.g. `"/dev/sdb1"`), or `null` if detached |
| `mountPropagation` | `"parent-rslave"` (zero-downtime unmount ready), `"parent-detached"` (SSD submount unmounted), `"direct-rslave"` (legacy direct bind mount — stop containers around `umount`), or `"local"` (non-slave / orphaned mount!) |
| `mountHasMaster` | `true` when `/proc/self/mountinfo` still carries a `master:` peer group (drops to `false` if a direct bind mount was orphaned by host `umount`) |
| `zeroDowntimeUnmountReady` | `true` only when Loom is using a **parent directory `rslave` bind mount** so host `umount`/`mount` propagates cleanly without stopping containers |
| `deviceChanged` | `true` if `deviceId` changed from the last healthy mount (cleared by Owner in Settings → Storage Safety) |
| `activeWriters.backupRuns` | Active `BACKUP`, `RESTORE`, or `RESTORE_TO_DRIVE` runs |
| `activeWriters.backupMaintenance` | Active `GC`, `VERIFY`, `SCRUB`, `REPAIR`, `DRAIN`, or `CONVERT` runs |
| `activeWriters.backupPausedNotAcked` | `1` while a paused run is **still flushing its checkpoint/in-flight chunk** inside `loom-scanner` (race-free guard!) |
| `activeWriters.scannerJobs` | Active `FULL_RESCAN` or `PROCESS_FILE` jobs |
| `activeJobs` | Human-readable array of `{ kind, id, label }` explaining exactly what is still running |
| `safeToUnmount` | **`true` only when `maintenanceMode === true && activeWriters.total === 0`** |
| `safeToRestart` | **`true` only when `maintenanceMode === true && activeWriters.total === 0`** (also safe to restart/update `loom-web` and `loom-scanner`) |

---

### `POST /api/storage/maintenance`

Enables or disables Storage / Service Maintenance mode.

When `enabled: true`:
1. Sets `storage_maintenance = "true"` in Postgres (`assertMediaWriteAllowed()` returns HTTP `503` on new uploads, file ops, deletes, restores, and backups) and stores optional `scope` + `reason`.
2. Cooperatively sets **all** `RUNNING` LoomVault runs (`BACKUP`, `RESTORE`, `RESTORE_TO_DRIVE`, `GC`, `VERIFY`, `SCRUB`, `REPAIR`, `DRAIN`, `CONVERT`) to `PAUSED`, recording **only** those newly-paused IDs so any runs manually paused by the Owner stay paused.
3. Pauses active in-memory Google Drive ↔ SSD transfers inside `loom-web`.
4. Sends `NOTIFY loom_jobs, 'maintenance'` so `loom-scanner` stops claiming new jobs and pauses active `FULL_RESCAN` jobs cleanly back to `PENDING`.
5. Writes an audit log entry (`STORAGE_MAINTENANCE_ON`, `source: "maintenance-token"`, `scope`, `reason`, `pausedRunsCount`).

When `enabled: false`:
1. Clears `storage_maintenance = "false"`, `maintenance_reason`, and `maintenance_scope`.
2. Automatically resumes the LoomVault runs and Drive transfers that maintenance itself paused (set `"resumePaused": false` to leave them paused; Owner-paused runs are **never** touched).
3. Sends `NOTIFY loom_jobs, 'maintenance'` so `loom-scanner` resumes scans and backups immediately.
4. Writes an audit log entry (`STORAGE_MAINTENANCE_OFF`, `resumedRunsCount`).

**Headers:**
```http
Authorization: Bearer <LOOM_MAINTENANCE_TOKEN>
Content-Type: application/json
```

**Request body:**
```json
{
  "enabled": true,
  "scope": "storage",
  "reason": "Sentinel SSD unmount"
}
```
- `scope` (optional): `"storage"` (default) or `"service"` (for restarts/updates).
- `reason` (optional): short label (max 160 chars) recorded in audit log & status.
- `resumePaused` (optional, when `enabled: false`): defaults to `true` (resumes only runs paused by maintenance).

**Response (`200 OK`):** Same JSON schema as `GET /api/storage/mount-status`.

*(Owner browser sessions can also send `{ "acknowledgeDeviceChange": true }` to clear `deviceChanged` — maintenance tokens receive `400 Bad Request` for that field.)*

---

## 3. Recommended Sentinel Workflows

### A. Safe SSD Unmount

First check `status.zeroDowntimeUnmountReady` (and `status.mountPropagation`):

#### Zero-downtime mode (`mountPropagation === "parent-rslave"`, **Recommended**)

Configure Loom's `.env` once so Docker bind-mounts the SSD's **parent** directory (on the internal OS drive) instead of the SSD mountpoint itself:

```dotenv
LOOM_MEDIA_BIND_SOURCE=/srv/storage/personal
LOOM_MEDIA_BIND_TARGET=/host-media
LOOM_CONTAINER_MEDIA_ROOT=/host-media/media
```

*(Why: if Docker bind-mounts `/srv/storage/personal/media:/media` directly with `rslave`, unmounting `/srv/storage/personal/media` happens at `/` of that bind mount, so Linux drops `master:` and leaves orphaned read-write mounts inside `loom-web` and `loom-scanner` even after host `umount` exits `0`. Binding the parent `/srv/storage/personal:/host-media:rslave` makes the unmount an event **inside** the shared parent mount, so Linux propagates both `umount` and `mount` cleanly into both running containers.)*

```text
1. POST /api/storage/maintenance   {"enabled": true, "scope": "storage", "reason": "SSD unmount"}
2. Poll GET /api/storage/mount-status every 1–2s (up to e.g. 60s)
   until status.safeToUnmount === true (and activeWriters.total === 0)
   - Note: `backupPausedNotAcked` stays > 0 until loom-scanner finishes flushing its checkpoint!
   - If timeout expires and activeWriters.total > 0:
     ABORT unmount, report `status.activeJobs`, and ask the user
     (do NOT force-unmount under an active write!)
3. On the host: run `sync` and then unmount the SSD (`umount /srv/storage/personal/media`)
   - Verify via `GET /api/storage/mount-status` that `mountPropagation === "parent-detached"` and `mounted === false`
4. Notify user that the SSD is safely unmounted (Loom stays online for Google Drive, Settings & Backups UI!)
```

#### Legacy fallback (`mountPropagation === "direct-rslave"` or `"local"`)

If Loom still bind-mounts `/srv/storage/personal/media:/media` directly (or `mountHasMaster === false`):

```text
1. POST /api/storage/maintenance   {"enabled": true, "scope": "storage", "reason": "SSD unmount"}
2. Poll GET /api/storage/mount-status until status.safeToUnmount === true
3. Stop Loom containers (`docker compose stop loom-scanner loom-web`) so no orphaned namespace mount remains
4. On the host: `sync && umount /srv/storage/personal/media`
5. After remounting the SSD later: `docker compose start loom-web loom-scanner`, wait for `/api/health`,
   then POST /api/storage/maintenance {"enabled": false, "resumePaused": true}
```

### B. Safe Container Restart / Server Maintenance

```text
1. POST /api/storage/maintenance   {"enabled": true, "scope": "service", "reason": "Service restart"}
2. Poll GET /api/storage/mount-status every 1–2s until status.safeToRestart === true
   - If timeout expires and activeWriters.total > 0: report `status.activeJobs` and wait/confirm
3. Restart/update Loom containers (`docker compose restart` / `up -d`)
4. Wait until GET /api/health returns 200
5. POST /api/storage/maintenance   {"enabled": false, "resumePaused": true}
   -> Loom automatically resumes any backups, maintenance runs, and rescans it paused!
```

### C. Recommended Sentinel Remount Workflow

```text
1. On the host: mount the SSD back at the exact bind-mount path
2. Verify Loom sees the drive: GET /api/storage/mount-status
   - Expect mounted === true && mediaMountWarning === false
   - If deviceChanged === true, warn the user to confirm in Settings → Storage Safety
3. POST /api/storage/maintenance   {"enabled": false, "resumePaused": true}
```

*(With parent-directory `rslave` binding — `mountPropagation === "parent-rslave"` — both unmount and remount propagate into and out of running containers with zero restarts. Sentinel can discover the host path from Docker by checking `Mounts` where `Destination === "/host-media"` (or `"/media"` in legacy mode), then combining with `MEDIA_ROOT` relative path when nested.)*

---

## 4. Crash & Accidental Shutdown Survival Matrix

Even if someone manually stops or crashes a Loom container (`SIGTERM`, `SIGKILL`, or power cut) **without** calling maintenance mode first:

| Operation | On clean stop (`SIGTERM`) | On hard kill / crash (`SIGKILL` / power cut) |
|---|---|---|
| **LoomVault `BACKUP`** | Flushes file entries + intra-file stripe checkpoint; returns `RUNNING` → `PENDING` (keeps `PAUSED` as `PAUSED`) without burning an attempt; auto-resumes on restart | `recoverInterruptedBackups()` re-queues with exponential backoff (up to `maxAttempts = 3`), resuming from last committed stripe checkpoint |
| **LoomVault `RESTORE` / `RESTORE_TO_DRIVE`** | Leaves `RUNNING` → `PENDING` (preserves `PAUSED`); removes half-written `.tmp` file; auto-resumes | Re-queued automatically on scanner startup |
| **LoomVault `GC` / `VERIFY` / `SCRUB` / `REPAIR` / `DRAIN` / `CONVERT`** | Cooperatively exits to `PENDING` (merging partial `GC` stats); preserves `PAUSED`; auto-resumes | Re-queued automatically on scanner startup (bounded retries) |
| **`FULL_RESCAN`** | Stops walk cleanly within grace window and leaves job `PENDING` (never `FAILED`); auto-resumes | Reset from `RUNNING` → `PENDING` on scanner startup |
| **`PROCESS_FILE` (thumbs/HLS)** | Waits up to 45s grace window to finish current file | Reset from `RUNNING` → `PENDING` on scanner startup |
| **Local chunked uploads** | Already-uploaded chunks persist in `.tmp-upload` | `fs-journal.ts` + `recovery.ts` finish committed uploads & delete orphan temps |
| **Local copy / move jobs** | Already-finished files kept; temp file discarded | `recovery.ts` marks job `FAILED` clearly and removes unfinished temp files |
| **Google Drive ↔ SSD transfers** | Paused during maintenance; auto-resumed on exit | Marked `FAILED` on restart; already-finished files stay intact |

---

## 4. Reference Snippets

### `curl`

```bash
# 1. Enter maintenance mode
curl -fsS -X POST "http://127.0.0.1:8085/api/storage/maintenance" \
  -H "Authorization: Bearer $LOOM_MAINTENANCE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"enabled":true}'

# 2. Check safeToUnmount
curl -fsS "http://127.0.0.1:8085/api/storage/mount-status" \
  -H "Authorization: Bearer $LOOM_MAINTENANCE_TOKEN"

# 3. Exit maintenance mode after remount
curl -fsS -X POST "http://127.0.0.1:8085/api/storage/maintenance" \
  -H "Authorization: Bearer $LOOM_MAINTENANCE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"enabled":false}'
```

### Python (example for Sentinel)

```python
import time
import requests

BASE = "http://127.0.0.1:8085"

def prepare_loom_unmount(token: str, timeout_s: int = 60) -> dict:
    headers = {"Authorization": f"Bearer {token}"}
    r = requests.post(
        f"{BASE}/api/storage/maintenance",
        headers=headers,
        json={"enabled": True},
        timeout=10,
    )
    r.raise_for_status()
    status = r.json()
    deadline = time.monotonic() + timeout_s
    while not status.get("safeToUnmount"):
        if time.monotonic() >= deadline:
            return status  # caller must abort unmount and surface activeWriters
        time.sleep(2)
        sr = requests.get(f"{BASE}/api/storage/mount-status", headers=headers, timeout=10)
        sr.raise_for_status()
        status = sr.json()
    return status

def resume_loom_after_remount(token: str) -> dict:
    headers = {"Authorization": f"Bearer {token}"}
    r = requests.post(
        f"{BASE}/api/storage/maintenance",
        headers=headers,
        json={"enabled": False},
        timeout=10,
    )
    r.raise_for_status()
    return r.json()
```

---

## 5. Error Codes

| HTTP Status | Cause |
|---|---|
| `401 Unauthorized` | Missing/invalid `LOOM_MAINTENANCE_TOKEN` (or token not set / shorter than 24 chars) and no Owner session |
| `400 Bad Request` | `enabled` is not a boolean, or maintenance token sent `acknowledgeDeviceChange: true` |
| `503 Service Unavailable` | Returned by Loom's write endpoints while maintenance mode is active (expected) |

---

## 6. 1-Click "Unmount SSD" from Loom's UI (Outbound Webhook to Sentinel)

Because Loom stays unprivileged (`UID 1000`, `cap_drop: ALL`), the **Unmount SSD** button in **Settings → Storage** (`POST /api/storage/unmount`, Owner session only) delegates the physical `sync && umount` call to Sentinel over an optional, SSRF-restricted webhook — keeping root authority strictly in Sentinel.

### Configuration (in Loom's `.env`, then recreate `loom-web`)

```dotenv
LOOM_HOST_UNMOUNT_URL=http://host.docker.internal:<PORT>/api/internal/loom/unmount
LOOM_HOST_MOUNT_URL=http://host.docker.internal:<PORT>/api/internal/loom/mount    # optional
LOOM_HOST_UNMOUNT_TOKEN=<separate-random-secret-min-24-chars>
```

Security rules enforced by Loom:
- Only `http:` / `https:` URLs targeting `host.docker.internal`, `localhost`, `127.0.0.1`, `::1`, or RFC1918 private IPv4 addresses are allowed. Redirects are rejected (`redirect: "manual"`).
- `LOOM_HOST_UNMOUNT_TOKEN` is sent as `Authorization: Bearer <token>` (ignored if shorter than 24 characters).
- Only interactive **Owner** sessions can call `POST /api/storage/unmount` and `POST /api/storage/mount` (device tokens and `LOOM_MAINTENANCE_TOKEN` are rejected).
- `compose.yml` maps `host.docker.internal` to the host gateway automatically for `loom-web`.
- **Host firewall (`ufw` / `iptables`):** On servers with a firewall enabled, Docker bridge traffic to `host.docker.internal:<PORT>` is blocked by default (causing `UND_ERR_CONNECT_TIMEOUT` / `ETIMEDOUT`). Allow your Docker bridge subnet to reach only the hook port — e.g. `sudo ufw allow from 172.16.0.0/12 to any port <PORT> proto tcp` (survives `docker compose down`, while still blocking LAN/public traffic), or narrow further to your specific `loom_default` bridge interface and subnet. Also ensure the webhook listener binds to `0.0.0.0` (or the bridge gateway IP), not only `127.0.0.1`.

### Sequence when the Owner clicks **Unmount SSD**
1. Loom enters maintenance mode (`storage_maintenance = true`, pauses all running LoomVault jobs, Drive transfers, and `FULL_RESCAN`s).
2. Loom waits up to 20s for `safeToUnmount === true` (`activeWriters.total === 0`, including `backupPausedAck`). If still busy, returns `409 Conflict` with `activeJobs` (keeps maintenance ON safely).
3. Loom sends `POST <LOOM_HOST_UNMOUNT_URL>`:
   ```json
   {
     "action": "unmount",
     "source": "loom",
     "mediaPath": "/host-media/media",
     "deviceMajorMinor": "8:1",
     "fsType": "exfat",
     "mountSource": "/dev/sda1",
     "mountPropagation": "parent-rslave",
     "zeroDowntimeUnmountReady": true
   }
   ```
4. Sentinel verifies the bearer token, runs `sync && umount /srv/storage/personal/media` (stopping/restarting containers only if `mountPropagation !== "parent-rslave"`), and returns HTTP `200` with JSON (e.g. `{ "ok": true }`).
5. On error (non-2xx / timeout), Loom keeps maintenance mode **ON** safely and returns `502` with Sentinel's `error` message.

### Optional **Remount SSD** (`POST /api/storage/mount`)
When `LOOM_HOST_MOUNT_URL` is configured and the SSD is detached, Loom shows **Remount SSD**, sends `{ "action": "mount", "source": "loom" }` to Sentinel, waits up to 3s for `rslave` propagation, then exits maintenance mode and resumes paused runs automatically.

### Note on `deviceChanged` after server reboots
Loom compares Linux's runtime `stat(MEDIA_ROOT).dev` (`MAJOR:MINOR`). After a reboot, Linux can renumber USB drives (for example `/dev/sdb1` `8:17` → `2065` becoming `/dev/sda1` `8:1` → `2049`) even though the filesystem **UUID** (`3261-720C`) is identical.

To avoid false warnings without losing security, Loom keeps a hidden random marker at `.tmp-upload/.volume-id` (preserved by housekeeping and never exposed in the UI or backups) matched against `SystemStatus.media_volume_id` using constant-time comparison:
- **Marker matches** on a `st_dev` change → Loom auto-updates `media_last_st_dev`, keeps `deviceChanged: false`, sets `volumeIdVerified: true`, logs `STORAGE_DEVICE_ID_AUTO_VERIFIED`, and sends the Owner an in-app notification (`STORAGE_DEVICE_RENUMBERED`) — **no manual Acknowledge required**.
- **Marker missing or mismatch** → Loom keeps `deviceChanged: true` and warns the Owner to manually **Acknowledge** (protecting against an accidentally swapped drive). Manual acknowledgement re-seeds `.tmp-upload/.volume-id` for the newly accepted drive.

*(No changes are needed in Sentinel for this — all existing endpoints and fields remain backwards-compatible, with `volumeIdVerified` added as an optional informational boolean.)*

---

## 7. Opt-in Idle SSD Auto-Park & Auto-Wake

Loom supports an **opt-in** Idle SSD Auto-Park & Auto-Wake mode (disabled by default, configurable in **Settings → Storage** with `6h`, `7h`, `12h`, or `24h` presets, or `1–168h` via API). It reuses the exact same `LOOM_HOST_UNMOUNT_URL` and `LOOM_HOST_MOUNT_URL` webhooks — **no Sentinel changes are required**.

- **Tracking:** Only real `/media` operations (file reads/streams/downloads, uploads, writes, system-files inspection, backup previews, and completed scan/backup jobs) reset the idle timer. Passive polling (`/api/health`, `/api/storage`, `mount-status`, Google Drive, Settings, NVMe `/cache` thumbnails) never resets the timer or wakes the drive.
- **Safety guard (`maintenanceSource`):** `GET /api/storage/mount-status` exposes `maintenanceSource` (`"idle-park" | "manual" | "sentinel" | null`) and `isIdleParked` (boolean).
  - `"idle-park"` → calm sky-blue sleep banner in the Owner UI; non-Owner family accounts see no red warning; Loom transparently wakes the SSD behind a single coalesced mutex on any real file access, upload, backup, or scan.
  - `"manual"` (**Unmount SSD** button) and `"sentinel"` (`LOOM_MAINTENANCE_TOKEN` call) → **never** auto-wake. Clicking **Unmount SSD** while the SSD is sleeping flips `maintenanceSource` from `"idle-park"` to `"manual"` so you can unplug safely.
- **Backoff & upcoming backups:** Skips parking if `activeWriters.total > 0`, jobs are queued/running, or a scheduled backup is due within 30 minutes. Failed auto-park webhooks keep the SSD awake and back off `15m → 1h → 4h`.
- **Owner API:** `GET/PATCH/POST /api/storage/autopark` (interactive Owner session only; `POST` accepts `{ "action": "sleep_now" | "wake_now" }`).
