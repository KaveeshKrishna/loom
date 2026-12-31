# Loom External Integration APIs

This folder documents the HTTP APIs that external services (such as **Sentinel** or host automation scripts) can safely call against Loom.

| Guide | Purpose |
|---|---|
| [SENTINEL-UNMOUNT.md](SENTINEL-UNMOUNT.md) | Step-by-step **Safe SSD Unmount, Restart & Remount** workflow (`LOOM_MAINTENANCE_TOKEN`), zero-downtime `parent-rslave` binding, and the outbound **1-click Unmount SSD** webhook contract |
| [API-REFERENCE.md](API-REFERENCE.md) | Complete index of public, maintenance-token, device-token, and Owner-only operational APIs |

## Authentication Tiers

Loom enforces four distinct authentication models:

1. **Public / Unauthenticated** — Liveness probe (`GET /api/health`), pre-pairing server discovery (`GET /api/client/info`), and public share links (`/api/share/:token/*`).
2. **Scoped Maintenance Bearer Token (`LOOM_MAINTENANCE_TOKEN`)** — Dedicated least-privilege token (minimum 24 characters) configured in Loom's environment. Grants access to **only**:
   - `GET /api/storage/mount-status`
   - `POST /api/storage/maintenance` (`{ "enabled": true | false }`)
   - It grants **zero** access to files, users, Google Drive, backups, settings, or device-change acknowledgement.
3. **Device / App Bearer Token (`Authorization: Bearer loomd_...`)** — Paired client token for native apps or automated file sync tools. Also the only credential accepted on the optional LAN HTTPS listener (`loom-lan`, port `8443`). Cannot access Owner-only admin endpoints.
4. **Interactive Owner Session Cookie** — Standard signed-in browser session for an `OWNER` account. Required for scanner triggers, backups, system-file cleanup, user management, and audit logs.

## Base URLs

- **Localhost (host-side services like Sentinel):** `http://127.0.0.1:8085` (or whatever `LOOM_BIND` / `LOOM_PORT` is configured). Calling `127.0.0.1:8085` avoids reverse-proxy timeouts and works even if your tunnel/domain is down.
- **Public HTTPS:** your configured `BETTER_AUTH_URL` (e.g. `https://loom.example.com`).
- **LAN HTTPS (apps only, device tokens only):** `https://<LOOM_LAN_HOST>:8443` with the pinned root CA.

## Quick Rules

- Always inspect response status codes (`503` means maintenance mode is active or the drive looks detached).
- All maintenance and status responses include `Cache-Control: no-store`.
- Never log or expose `LOOM_MAINTENANCE_TOKEN` or `loomd_*` bearer tokens.
