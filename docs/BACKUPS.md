# LoomVault Multi-Account Backups

LoomVault (`/backups`, **Owner-only**) turns connected Google Drive accounts into an encrypted, deduplicated, losslessly compressed, versioned backup target with strict **global** free-space protection across every Vault sharing a Google account.

## Architecture (Why FastCDC + Packs + Erasure Coding Instead of Torrent)

BitTorrent is built for live peer-to-peer distribution — Google Drive is passive HTTP object storage with no peer seeding. Instead, LoomVault follows the proven design of **Restic, Kopia, and BorgBackup**:

1. **Idle-drive incremental walk:** Compares `size + mtimeMs` against the previous snapshot. Unchanged files are never re-read from `/media`.
2. **FastCDC content-defined chunking:** Variable-size rolling chunks (1–8 MiB, avg 4 MiB). Editing bytes near the start of a huge file deduplicates nearly all remaining chunks across every file, folder, and historical snapshot.
3. **Smart lossless compression (`zstd`):** Compresses compressible files (text, code, logs, SQL, PDFs, Office docs, RAW/BMP/WAV) losslessly using Node 22's built-in Zstandard codec. Already-compressed media (`MP4`, `HEVC`, `JPEG`, `HEIC`, `PNG`, `ZIP`, etc.) is detected via extension + entropy sampling and stored uncompressed inside packs to avoid wasting CPU. Restores are always **100% bit-for-bit identical** (SHA-256 verified).
4. **AEAD encryption (`AES-256-GCM`):** Enabled by default. Every chunk is encrypted with a random 12-byte nonce using a repository Data Encryption Key (DEK) wrapped by your Recovery Key (and optionally server-managed for unattended scheduled runs).
5. **Immutable ~64 MiB pack files:** Bundles small chunks together to drastically reduce Google Drive API calls. Large files (even 50 GB+ videos exceeding any single 15 GB account) automatically span multiple packs across multiple Drive accounts.
6. **Configurable redundancy & anti-correlation (minimum Drives per vault):**
   - **None (1× — min 1 Drive):** 0% overhead, maximum usable capacity. Includes a **Loss Impact Analyzer** listing exact affected files per account.
   - **Mirror 2× (min 2 Drives):** 100% overhead. Every pack stored on 2 distinct accounts; fastest failover.
   - **XOR Parity (`k+1`, default — min `k+1` Drives):** 12.5%–25% overhead. Pure Node bitwise XOR; survives the complete loss of **any 1 account** per stripe.
   - **Reed-Solomon (`k+m`, e.g. `4+2` or `6+2` — min `k+m` Drives):** 33%–50% overhead. Pure-TS Cauchy GF(2⁸) erasure coding; survives **any `m` simultaneous account losses** per stripe.
   - No two shards/copies of the same stripe are ever placed on the same Google Drive account.
   - Each Vault has its **own independent Recovery Key** (all policies inside that Vault share that Vault's key).
7. **Disaster-recovery manifest quorum:** Encrypted snapshot manifests are mirrored into `.loom-backup/repo-<vaultId>/` across up to 3 distinct Drive accounts.

```mermaid
flowchart LR
  SSD["Local SSD Folders"] --> Pol["Policies (schedule, retention, optional priority)"]
  Pol --> Vault["Vault (FastCDC + zstd + AES-256-GCM + Redundancy)"]
  Vault --> D1["Google Drive A (Reserve Protected)"]
  Vault --> D2["Google Drive B (Reserve Protected)"]
  Vault --> D3["Google Drive C (Reserve Protected)"]
```

## One Vault vs. Multiple Vaults

| Setup | Recommended When | Trade-Offs |
| --- | --- | --- |
| **1 Vault + Multiple Policies** | Default for most self-hosters pooling multiple Google accounts together (e.g., *Documents* nightly + *Photos* weekly + *Archive* manual). | Shared chunk deduplication across policies, single Recovery Key to store, one unified pool balance. |
| **Multiple Vaults** | You need **different redundancy levels** (e.g., `MIRROR_2X` for irreplaceable docs vs. `NONE` for disposable videos), **different encryption modes** (`PASSPHRASE_ONLY` vs. `SERVER_MANAGED_WRAPPED`), or separate isolated Google Drive pools. | Separate Recovery Keys, no chunk deduplication *between* Vaults. Global backup caps still protect shared Gmail accounts across **all** Vaults combined. |

## `.loom-backup` Directory Layout (3 Concrete Examples)

Every Vault stores its packs inside `My Drive/.loom-backup/repo-<vaultId>/` on each pooled Drive (one folder **per Vault**, never per Policy). Multiple Policies targeting the same Vault share deduplicated chunks and packs inside that single folder.

### Example 1 — Single-Copy Vault (`NONE`, 1 Drive)

```text
Drive A / My Drive / .loom-backup / repo-cm9abc123/
├── pack_1766950000_a1b2c3d4e5f6.lmvp      # ~64 MiB encrypted pack (multiple policies share chunks)
├── pack_1766950045_778899aabbcc.lmvp
└── manifest_snap_docs_01.json.enc         # encrypted snapshot index (points to chunks & packs)
```

### Example 2 — Mirror 2× Vault (`MIRROR_2X`, 2 Drives)

```text
Drive A / My Drive / .loom-backup / repo-cm9xyz789/
├── stripe_st01_m.lmvp.0                   # Primary copy of stripe st01
└── manifest_snap_photos_04.json.enc       # Manifest copy 1 of quorum

Drive B / My Drive / .loom-backup / repo-cm9xyz789/
├── stripe_st01_m.lmvp.1                   # Identical mirror copy of stripe st01
└── manifest_snap_photos_04.json.enc       # Manifest copy 2 of quorum
```

### Example 3 — XOR Parity `2+1` Vault (3 Drives, two Policies sharing one Vault)

```text
Drive A / My Drive / .loom-backup / repo-cm9pool01/
├── stripe_st10_d0.lmvp                    # Data pack 0 (docs + photos chunks)
└── manifest_snap_docs_09.json.enc

Drive B / My Drive / .loom-backup / repo-cm9pool01/
├── stripe_st10_d1.lmvp                    # Data pack 1
└── manifest_snap_docs_09.json.enc

Drive C / My Drive / .loom-backup / repo-cm9pool01/
├── stripe_st10_p0.lmvp                    # XOR parity pack (rebuilds d0 OR d1 if either Drive vanishes)
└── manifest_snap_docs_09.json.enc
```

## Protecting Everyday Gmail Space Across Multiple Vaults

Each pool member enforces:
- **Keep free for Gmail (`keepFreeBytes`, default 3 GB):** Checked against Google's **live** total usage (`storageQuota.usage` = Gmail + Google Photos + personal Drive + Trash).
- **Global backup cap (`maxBackupBytes` / `maxBackupPercent`):** Summed across **every Vault** sharing that Google account so two Vaults cannot individually fill a 15 GB Gmail past its limit.
- **Safety margin (128 MiB)** and **750 GB/day rolling upload cap** per account.

### What Happens When a Drive Fills Mid-Backup?

- The scanner runs **one backup job at a time** (Postgres `FOR UPDATE OF br SKIP LOCKED`).
- **Priority ordering (optional):** When multiple scheduled runs wait in the queue, `RESTORE`, `RESTORE_TO_DRIVE`, and `DRAIN` run first, followed by Policies ordered by optional `priority DESC` (default `0`, with light hourly wait aging so low-priority policies never starve), then oldest `createdAt ASC`.
- **No-change backup skip:** If a manual (**Back up now**) or scheduled policy run finds zero added, modified, or deleted files since the previous snapshot, Loom creates no snapshot or run row and sends a `BACKUP_NO_CHANGES` notification to enabled Owners instead.
- **Full-stripe rollback & checkpointed resume:** If a backup is interrupted, stopped, or runs out of Drive space, Loom rolls back only the **incomplete current stripe**, marks the snapshot `INCOMPLETE` (or `FAILED` after exhausting retries), and preserves **earlier committed packs** plus per-file byte checkpoints (`BackupFileCheckpoint`, including intra-file resume with strict whole-file SHA-256 verification on files ≥ 128 MiB). Clicking **Resume** (or re-running the policy) skips already-uploaded files and chunks.
- **Snapshot deletion & Google Drive cleanup:** Deleting any snapshot shows an explicit checkbox to queue Google Drive cleanup immediately (even behind an active run in `PENDING`, never silently skipped). Only chunks no longer referenced by any remaining snapshot are permanently removed from Drive; shared deduplicated chunks stay intact.

```mermaid
flowchart TD
  Start["Backup Run Starts"] --> Pre["Live quota refresh + pre-flight Drive count check"]
  Pre -->|"Eligible >= minRequired"| Stripe["Pack chunks & upload stripe (shrinks dynamically if < fullWidth)"]
  Pre -->|"Eligible < minRequired"| Fail["Fail fast with per-Drive headroom reasons"]
  Stripe -->|"All shards OK"| Commit["Commit stripe & update global backup usage"]
  Stripe -->|"Drive full / error mid-stripe"| Rollback["Delete partial stripe shards & DB rows; mark snapshot FAILED"]
  Rollback --> Resume["Retry reuses committed packs OR Delete + GC reclaims"]
  Commit --> Manifest["Sync encrypted manifest quorum (up to manifestQuorum Drives)"]
  Start --> Diff["Compare walk vs previous snapshot"]
  Diff -->|"No changes"| Skip["Skip snapshot & run row; post BACKUP_NO_CHANGES notification"]
```

## Three Restore Targets

Every Snapshot (or individual file/folder inside **Browse**) offers three restore targets:

1. **Local SSD (Default):** Restores to the original path or a chosen folder on `/media`. SHA-256 verified before moving replaced files to Loom Trash, auto-indexes `FileNode`s, queues thumbnails, and shows an **Open Restored Folder** link in Runs.
2. **Google Drive (`RESTORE_TO_DRIVE`):** Streams decrypted, SHA-256-verified files directly into a chosen Google Drive account & folder via resumable 8 MiB chunks (minimal VPS RAM, partial HTTP `308` safe). Includes an **optional unchecked-by-default `"Re-encrypt as .lmenc"`** toggle (leave unchecked so files stay viewable on `drive.google.com`). Refreshes live destination quota and checks global `keepFreeBytes` reserves, 128 MiB margin, `.lmenc` overhead, and the 750 GB/day upload cap before queueing.
3. **This Device (PC / Smartphone):** `POST /api/backups/snapshots/:id/download` streams decrypted bytes straight to your browser — direct file download for a single file, or streaming **ZIP64** (store mode) for folders/selections. Runs a `?check=1` JSON preflight before downloading so errors show inline, enforces concurrency limits matching local ZIP downloads, and sends passphrases in the `POST` body only (never in URLs). For very large multi-GB folders, prefer **Local SSD** or **Google Drive** so a dropped connection never interrupts the transfer.

## Maintenance, Automatic Draining & Immutable Settings

- **Verify:** Fast check that every pack exists on Drive with matching size and `md5Checksum` (transient network/auth errors report `inconclusive` instead of falsely degrading stripes).
- **Deep Scrub:** Downloads and verifies pack integrity, decrypting and checking chunk SHA-256 digests.
- **Repair:** Reconstructs missing/corrupt shards using Mirror/XOR/Reed-Solomon onto healthy accounts, removing corrupt copies cleanly.
- **Prune & GC:** Applies GFS retention (`retainLast`, daily, weekly, monthly, yearly) while preserving locked snapshots and shared chunks; stripe-aware GC sweeps unreferenced `DATA`, `PARITY`, `MIRROR`, and manifest files.
- **Active / Offline Toggle & Automatic `DRAINING`:** Manually switch a pool member between **Active** (accepts new writes) and **Offline** (pauses new writes while keeping existing packs readable). Switching a Drive to **Draining** is automatic: clicking **Drain** sets the member to `DRAINING`, migrates every pack onto healthy pool Drives, deletes the old copies, and automatically restores its previous **Active** or **Offline** state when draining completes, fails, or cancels.
- **Convert Redundancy (`CONVERT`):** Safely downgrades a vault from `MIRROR_2X`/`XOR_PARITY`/`REED_SOLOMON` to `NONE` (cleaning redundant parity/mirror shards) so spare Drives can be drained or removed without losing data, or updates stripe parameters for future backups.
- **Locked Settings (DB Safety):** Redundancy layout, encryption mode, and key mode are locked after creation so existing packs stay readable; `repositoryId` on policies is immutable. Use **Convert** to change redundancy.
- **Interactive Backup Map & `?` Help Guide:** Use the **Backup Map** tab in `/backups` (Postgres-only, zero SSD reads) to visualize folders → policies → vaults → Google Drives and spot unprotected folders, or click **`?`** on any page for a contextual reference guide.

## Vault Encryption vs. Direct `/drive` `.lmenc` Encryption

They are **separate, independent encryption layers**:
- **LoomVault (`/backups`):** FastCDC chunks + `zstd` compression + per-chunk AES-256-GCM using the Vault's own random DEK (wrapped by that Vault's **Recovery Key** or passphrase).
- **Direct `/drive` uploads (`.lmenc`):** Standalone per-file `LMENC01` container encrypting contents + filename + MIME type using a key derived from `LOOM_GDRIVE_ENCRYPTION_KEY` (or `BETTER_AUTH_SECRET`). Supports HTTP `206` seeking inside Loom.

## Bare-Metal Disaster Recovery (No Server or Database Needed)

Save your **Recovery Key** printed when creating a vault somewhere safe off-server (e.g., password manager). If your server SSD and PostgreSQL database are ever lost:

1. Download the `.loom-backup/repo-<id>/` folder contents (`manifest_<snapshotId>.json.enc` and `*.lmvp` pack files) from your Google Drive accounts into a local folder `./downloaded/`.
2. Run the standalone restore script:

```bash
node scripts/loom-backup-restore.mjs \
  --manifest ./downloaded/manifest_<snapshotId>.json.enc \
  --packs-dir ./downloaded \
  --out ./restored-files \
  --recovery-key XXXX-XXXX-...
```

Every restored file is verified against its recorded SHA-256 hash.

## Important Caution

LoomVault does not protect against Google suspending a cluster of free consumer accounts created solely to bypass storage limits. Keep your primary/irreplaceable Gmail account separate from heavy backup pools and maintain an independent local/paid backup for irreplaceable data.
