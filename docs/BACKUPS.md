# LoomVault Multi-Account Backups

LoomVault (`/backups`, **Owner-only**) turns connected Google Drive accounts into an encrypted, deduplicated, losslessly compressed, versioned backup target with strict per-account free-space protection for your Gmail, Google Photos, and personal Drive files.

## Architecture (Why FastCDC + Packs + Erasure Coding Instead of Torrent)

BitTorrent is built for live peer-to-peer distribution — Google Drive is passive HTTP object storage with no peer seeding. Instead, LoomVault follows the proven design of **Restic, Kopia, and BorgBackup**:

1. **Idle-drive incremental walk:** Compares `size + mtimeMs` against the previous snapshot. Unchanged files are never re-read from `/media`.
2. **FastCDC content-defined chunking:** Variable-size rolling chunks (1–8 MiB, avg 4 MiB). Editing bytes near the start of a huge file deduplicates nearly all remaining chunks across every file, folder, and historical snapshot.
3. **Smart lossless compression (`zstd`):** Compresses compressible files (text, code, logs, SQL, PDFs, Office docs, RAW/BMP/WAV) losslessly using Node 22's built-in Zstandard codec. Already-compressed media (`MP4`, `HEVC`, `JPEG`, `HEIC`, `PNG`, `ZIP`, etc.) is detected via extension + entropy sampling and stored uncompressed inside packs to avoid wasting CPU. Restores are always **100% bit-for-bit identical** (SHA-256 verified).
4. **AEAD encryption (`AES-256-GCM`):** Enabled by default. Every chunk is encrypted with a random 12-byte nonce using a repository Data Encryption Key (DEK) wrapped by your Recovery Key (and optionally server-managed for unattended scheduled runs).
5. **Immutable ~64 MiB pack files:** Bundles small chunks together to drastically reduce Google Drive API calls. Large files (even 50 GB+ videos exceeding any single 15 GB account) automatically span multiple packs across multiple Drive accounts.
6. **Configurable redundancy & anti-correlation:**
   - **None (1×):** 0% overhead, maximum usable capacity. Includes a **Loss Impact Analyzer** listing exact affected files per account.
   - **XOR Parity (`k+1`, default):** 12.5%–25% overhead. Pure Node bitwise XOR; survives the complete loss of **any 1 account** per stripe.
   - **Reed-Solomon (`k+m`, e.g. `4+2` or `6+2`):** 33%–50% overhead. Pure-TS Cauchy GF(2⁸) erasure coding; survives **any `m` simultaneous account losses** per stripe.
   - **Mirror 2×:** 100% overhead. Every pack stored on 2 distinct accounts; fastest failover.
   - No two shards/copies of the same stripe are ever placed on the same Google Drive account.
7. **Disaster-recovery manifest quorum:** Encrypted snapshot manifests are mirrored into `.loom-backup/repo-<id>/` across up to 3 distinct Drive accounts.

## Protecting Your Everyday Gmail Space

Each pool member has:
- **Keep free for Gmail (`keepFreeBytes`, default 3 GB):** Checked against Google's **live** total usage (`storageQuota.usage` = Gmail + Google Photos + personal Drive + Trash).
- **Max backup cap (`maxBackupBytes` / `maxBackupPercent`):** Hard ceiling on LoomVault usage per account.
- **Safety margin (128 MiB)** and **750 GB/day rolling upload cap** per account.

If an account's headroom drops below the required pack size, LoomVault skips it automatically and routes packs to eligible accounts with available budget.

## Maintenance, Draining & Safe Disconnect

- **Verify:** Fast check that every pack exists on Drive with matching size and `md5Checksum`.
- **Deep Scrub:** Downloads and verifies pack integrity.
- **Repair:** Reconstructs missing/corrupt shards using Mirror/XOR/Reed-Solomon onto healthy accounts.
- **Prune & GC:** Applies GFS retention (`retainLast`, daily, weekly, monthly, yearly) while preserving locked snapshots and shared chunks; sweeps unreferenced packs only.
- **Drain:** Copies every pack off a Drive account onto healthy pool members (respecting stripe distinctness), verifies size, updates DB references, and only then removes old packs.
- **Disconnect guard:** Disconnecting a Google Drive account holding active backup packs is blocked (`409`) until drained.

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
