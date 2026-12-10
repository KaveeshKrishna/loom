# Tests

Integration tests that run against a real, disposable Loom built from this checkout. They never touch an existing installation: the stack has its own compose project (`loomtest`), database, ports and media folder, and reads nothing from the repo's `.env`.

## Running them

```bash
tests/stack/stack.sh up          # build and start the test Loom (first build takes a few minutes)
cd tests && npm ci && npm run api
./run-e2e.sh                     # browser responsive E2E suite (desktop, tablet, and phone)
tests/stack/stack.sh down        # stop it and delete its data
```

Run against a fresh stack (`tests/stack/stack.sh reset`). The tests create the Owner through first-run setup, and some rate limits are counted per process, so a second run against the same stack can trip them.

| Variable | Default | What |
|---|---|---|
| `LOOM_TEST_DIR` | `~/.cache/loomtest` | Media, cache and the LAN test CA. `down` only deletes a folder that `up` created. |
| `LOOM_TEST_PORT` | `18085` | loom-web |
| `LOOM_TEST_LAN_PORT` | `18443` | loom-lan (HTTPS, app tokens only) |
| `LOOM_TEST_PG_PORT` | `18432` | Postgres, for time travel in the tests |

The stack uses 1 MiB upload chunks and a 64 MiB write window, so multi-chunk paths and limits are reached with small files.

## What's covered

- `api/devices.test.ts`: pairing (approve, QR, and email+password app login flows), bearer tokens and what they may not do, the Devices list (paired apps + signed-in web browsers, Owner scope, session sign-out), removal, password resets, and signing an app's browser in.
- `api/uploads.test.ts`: browser in-order & app numbered parallel chunks (out of order, duplicates, checksums, write window, caps, aborts, server restarts), idempotent `ifExists: "reuse"` nested folder creation without `(1)` clones, surgical `wipeUploadBatch`, unfinished uploads, expiry, and housekeeping.
- `api/lan.test.ts`: `/api/client/info`, `/api/network/ping`, `/api/network/speedtest`, LAN listener certificate & app-only access, and LAN uploads.
- `e2e/*.spec.ts`: responsive Playwright checks across desktop, tablet, and mobile viewports (live tree updates, upload cancel Keep vs Wipe, Devices apps + browser sessions, Settings Network & Scanner panels, native bridge).
