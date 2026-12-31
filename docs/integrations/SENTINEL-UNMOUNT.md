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
  "deviceId": "2065",
  "deviceChanged": false,
  "activeWriters": {
    "uploads": 0,
    "copyJobs": 0,
    "driveTransfers": 0,
    "backupRuns": 0,
    "scannerJobs": 0,
    "total": 0
  },
  "safeToUnmount": false
}
```

| Field | Meaning |
|---|---|
| `mounted` | `false` if `/media` is unreadable or empty while files are indexed in Postgres |
| `mediaMountWarning` | `true` when Loom detects a detached/unmounted or empty media drive |
| `entryCount` | Top-level entries on `/media` (excluding `.LoomTrash` and `.tmp-upload`) |
| `indexedFileCount` | Live non-trashed file count in Postgres |
| `maintenanceMode` | `true` when Loom is blocking new SSD writes (`503`) |
| `deviceId` | String form of `stat("/media").dev` (changes if a different filesystem is mounted) |
| `deviceChanged` | `true` if `deviceId` changed from the last healthy mount (cleared by Owner in Settings → Storage Safety) |
| `activeWriters` | Counts of active uploads (updated in last 10 min), copy/move jobs, Drive↔SSD transfers, running `BACKUP`/`RESTORE` runs, and running scanner jobs |
| `safeToUnmount` | **`true` only when `maintenanceMode === true && activeWriters.total === 0`** |

---

### `POST /api/storage/maintenance`

Enables or disables Storage Maintenance mode.

When `enabled: true`:
1. Sets `storage_maintenance = "true"` in Postgres (`assertMediaWriteAllowed()` returns HTTP `503` on new uploads, file ops, deletes, restores, and backups).
2. Cooperatively sets any `RUNNING` `BACKUP` or `RESTORE` runs to `PAUSED` so checkpoints flush cleanly.
3. Sends `NOTIFY loom_jobs, 'maintenance'` so `loom-scanner` stops claiming new jobs immediately.
4. Writes an audit log entry (`STORAGE_MAINTENANCE_ON`, `source: "maintenance-token"`).

When `enabled: false`:
1. Clears `storage_maintenance = "false"`.
2. Sends `NOTIFY loom_jobs, 'maintenance'` so `loom-scanner` resumes normally.
3. Writes an audit log entry (`STORAGE_MAINTENANCE_OFF`, `source: "maintenance-token"`).

*(Note: Paused backup runs stay `PAUSED` after disabling maintenance so the Owner or scheduler can resume them deliberately.)*

**Headers:**
```http
Authorization: Bearer <LOOM_MAINTENANCE_TOKEN>
Content-Type: application/json
```

**Request body:**
```json
{ "enabled": true }
```

**Response (`200 OK`):** Same JSON schema as `GET /api/storage/mount-status`.

*(Owner browser sessions can also send `{ "acknowledgeDeviceChange": true }` to clear `deviceChanged` — maintenance tokens receive `400 Bad Request` for that field.)*

---

## 3. Recommended Sentinel Unmount Workflow

```text
1. POST /api/storage/maintenance   {"enabled": true}
2. Poll GET /api/storage/mount-status every 1–2s (up to e.g. 60s)
   until status.safeToUnmount === true (and activeWriters.total === 0)
   - If timeout expires and activeWriters.total > 0:
     ABORT unmount, report which counter is non-zero, and ask the user
     (do NOT force-unmount under an active write!)
3. On the host: run `sync` and then unmount the SSD (`umount /mnt/...`)
4. Notify user that the SSD is safely unmounted
```

### Recommended Sentinel Remount Workflow

```text
1. On the host: mount the SSD back at the exact bind-mount path
2. Verify Loom sees the drive: GET /api/storage/mount-status
   - Expect mounted === true && mediaMountWarning === false
   - If deviceChanged === true, warn the user to confirm in Settings → Storage Safety
3. POST /api/storage/maintenance   {"enabled": false}
```

*(If Docker bind-mount propagation isn't `rslave` / `shared` on your host, restarting `loom-web` and `loom-scanner` after remounting ensures the containers see the newly mounted inode.)*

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
