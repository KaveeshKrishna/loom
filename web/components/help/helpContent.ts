/**
 * web/components/help/helpContent.ts — contextual per-page interactive guide
 * definitions explaining Loom's buttons, settings, modes, and safety rules.
 */

export interface HelpEntry {
  term: string;
  badge?: string;
  summary: string;
}

export interface HelpSection {
  id: string;
  title: string;
  description?: string;
  entries: HelpEntry[];
}

export interface PageHelpGuide {
  id: string;
  title: string;
  subtitle: string;
  docPath?: string;
  sections: HelpSection[];
}

export const HELP_GUIDES: Record<string, PageHelpGuide> = {
  backups: {
    id: "backups",
    title: "LoomVault Backups Guide",
    subtitle: "How Vaults, Policies, Snapshots, redundancy modes, and restore targets work together.",
    docPath: "https://github.com/KaveeshKrishna/loom/blob/main/docs/BACKUPS.md",
    sections: [
      {
        id: "buttons",
        title: "Buttons & Maintenance Actions",
        entries: [
          { term: "Backup Map", badge: "Tab", summary: "Interactive Postgres-only diagram showing which local SSD folders flow through Policies and Vaults into Google Drive accounts. Dashed amber folders are not yet backed up — click + Protect to add a policy." },
          { term: "Manage Pool", badge: "Vault", summary: "Add connected Google Drives to a Vault or adjust free-space reserves. Existing Offline/Draining states are preserved when updating limits." },
          { term: "Convert", badge: "Vault", summary: "Safely downgrade redundant mirror/parity shards to None (1×) so packs can be drained onto fewer Drives, or update redundancy settings for future stripes." },
          { term: "Verify", badge: "Fast", summary: "Checks every backup pack exists on Google Drive and matches its stored size and MD5 checksum. Downloads zero pack data (fast and API-light)." },
          { term: "Deep Scrub", badge: "Thorough", summary: "Downloads packs from Google Drive, decrypts every chunk, and verifies full SHA-256 integrity. Use periodically to detect silent bit-rot." },
          { term: "Repair", badge: "Recovery", summary: "Reconstructs missing or corrupt packs from surviving mirror or parity shards and uploads fresh copies to healthy pool Drives." },
          { term: "Prune & GC", badge: "Space", summary: "Applies each policy's GFS retention (keeping locked and latest snapshots), marks expired snapshots as PRUNED, and permanently deletes unreferenced chunks/packs from Drive." },
          { term: "Drain", badge: "Migration", summary: "Automatically switches that pool member to Draining, migrates every backup pack it holds to other healthy Drives in the Vault, deletes the old Drive copies, and restores its previous Active/Offline state when finished." },
          { term: "Impact", badge: "Check", summary: "Calculates what would happen if that Google Drive vanished today: how many packs live on it, how many survive via mirror/parity, and how many files would be lost." },
          { term: "Limits", badge: "Reserve", summary: "Sets how much free space stays reserved for Gmail/Photos and the global backup cap (%) across ALL Vaults sharing that Google account." },
        ],
      },
      {
        id: "redundancy",
        title: "Redundancy Modes (RAID across Google Drives)",
        entries: [
          { term: "None (1×)", badge: "1+ Drive", summary: "Single encrypted copy per pack. Maximum usable capacity (100%). If a Drive is lost, packs stored on that Drive cannot be recovered." },
          { term: "Mirror 2×", badge: "2+ Drives", summary: "Uploads two identical copies to two distinct Google Drives (50% efficiency). Survives losing any 1 Drive." },
          { term: "XOR Parity (k+1)", badge: "k+1 Drives", summary: "Stripes k data packs with 1 XOR parity shard across k+1 distinct Drives (e.g. 4+1 = 80% efficiency). Survives losing any 1 Drive per stripe." },
          { term: "Reed-Solomon (k+m)", badge: "k+m Drives", summary: "Systematic Cauchy erasure coding across k+m distinct Drives. Survives losing any m simultaneous Drives per stripe (data or parity)." },
        ],
      },
      {
        id: "encryption",
        title: "Encryption & Key Modes",
        entries: [
          { term: "Recovery Key + Server-wrapped", badge: "Recommended", summary: "Each Vault gets a unique 256-bit Data Encryption Key (DEK). Loom wraps one copy for scheduled background runs and one copy under your one-time Recovery Key so you can recover even if the server dies." },
          { term: "Passphrase only (zero-knowledge)", badge: "Strict", summary: "The server never stores a key that can unlock this Vault. You must enter your passphrase for backups, restores, downloads, and Deep Scrub. Passphrases are wiped from run records immediately after unlocking." },
          { term: "Vault Encryption vs .lmenc", badge: "Different", summary: "LoomVault backups chunk files (FastCDC), compress (zstd), encrypt chunks with the Vault DEK, and stripe across Drives. Direct /drive uploads use optional .lmenc (LMENC01) standalone per-file AES-256-GCM encryption tied to LOOM_GDRIVE_ENCRYPTION_KEY / BETTER_AUTH_SECRET." },
          { term: "Locked Vault Settings", badge: "Safety", summary: "Redundancy layout, encryption mode, and key mode are locked after creation so existing packs remain readable. Use Convert to safely change redundancy." },
        ],
      },
      {
        id: "states",
        title: "Pool Member States, Priority & Restore Targets",
        entries: [
          { term: "Active", badge: "Manual", summary: "Eligible to receive new backup packs, parity shards, and manifest copies." },
          { term: "Offline", badge: "Manual", summary: "Temporarily paused from receiving new writes. Existing packs stay readable for restores. Switching below minimum Drives triggers a warning." },
          { term: "Draining", badge: "Automatic", summary: "Managed automatically while a Drain job runs — you don't toggle this manually. Reverts to Active or Offline automatically when draining ends, fails, or cancels." },
          { term: "Policy Priority (optional)", badge: "Queue", summary: "Default is 0 (Normal). Higher-priority policies run ahead of lower-priority ones when multiple scheduled backups wait in the queue. Restores and Drains always jump ahead." },
          { term: "Global Reserve & Cap", badge: "Multi-Vault", summary: "When multiple Vaults share the same Google account, max backup % and GB caps are enforced across ALL Vaults combined, leaving Gmail/Photos space untouched." },
          { term: "3 Restore Targets", badge: "Restore", summary: "1) Local SSD (default, SHA-256 verified, replaced files go to Trash). 2) Google Drive (streams decrypted files directly into a chosen Drive folder, with optional unchecked .lmenc re-encryption). 3) This Device (direct stream for 1 file or streaming ZIP64 for folders)." },
        ],
      },
    ],
  },
  gdrive: {
    id: "gdrive",
    title: "Google Drive Guide",
    subtitle: "Browse multiple Google accounts in one place, move files safely, and control permissions.",
    docPath: "https://github.com/KaveeshKrishna/loom/blob/main/docs/GOOGLE-DRIVE.md",
    sections: [
      {
        id: "actions",
        title: "Browsing, Uploads & Downloads",
        entries: [
          { term: "Multi-Select & Right-Click", summary: "Use checkboxes, Ctrl/Shift click, or right-click any row/card to Download, Rename, Star, Move, Copy across Drives or to Local SSD, Trash, or inspect Details." },
          { term: "Encrypt on Drive (.lmenc)", badge: "Optional", summary: "Unchecked by default so uploaded files remain viewable in drive.google.com. Enable it to hide both contents and filename from Google using AES-256-GCM (random-access seeking still works inside Loom!)." },
          { term: "Resumable Uploads", summary: "Browser uploads persist across tab switches in Drive Activity. Paused/unfinished sessions are cleaned up automatically on cancel or after 24 hours so hidden temp buffers don't linger on Google." },
          { term: "Downloads & Native Transfers", summary: "On web, downloading shows immediate status in Drive Activity while OAuth/decryption begins. Inside Loom for Windows and Android, single-file Drive downloads open directly inside Transfers with pause, resume, speed, and retry." },
          { term: "Google Workspace Exports", summary: "Docs, Sheets, and Slides can be exported (PDF, DOCX, XLSX, etc.) up to Google's 10 MB API export limit." },
        ],
      },
      {
        id: "security",
        title: "Permissions & Safety",
        entries: [
          { term: "Default-Off Access", summary: "Only Owner accounts see all connected Drives by default. Non-owner accounts see zero Google Drives until explicitly granted access in Settings → Google Drive." },
          { term: "Folder Scoping", summary: "Granting a user access to a shared Drive can optionally restrict them to a single folder inside that Drive." },
        ],
      },
    ],
  },
  settings: {
    id: "settings",
    title: "Settings Guide",
    subtitle: "OAuth profiles, Drive permissions, Storage Safety, and account categories.",
    docPath: "https://github.com/KaveeshKrishna/loom/blob/main/docs/CONFIGURATION.md",
    sections: [
      {
        id: "gdrive-settings",
        title: "Google Drive & OAuth Settings",
        entries: [
          { term: "OAuth Client Profiles", summary: "Store one Google Cloud OAuth Client ID + Secret encrypted in Postgres to connect many Gmail accounts without editing .env." },
          { term: "Locked Client ID", badge: "Safety", summary: "Once Google accounts are linked to an OAuth profile, its Client ID cannot be changed (which would break token refresh). Create a new profile for a second app, or rotate only the secret." },
          { term: "Disabling a Pooled Drive", summary: "Pausing/disabling a Drive that belongs to a backup pool warns you first because backups and restores using its packs will pause until re-enabled." },
        ],
      },
      {
        id: "storage-settings",
        title: "Storage Safety & Maintenance Mode",
        entries: [
          { term: "Safe-to-Unmount Mode", summary: "Blocks new uploads/writes and pauses background scanners before safely unmounting an external media drive so no partial writes occur." },
          { term: "Unmounted Drive Guard", summary: "If the media drive appears empty while indexed files exist in Postgres, Loom blocks destructive pruning and backups automatically." },
        ],
      },
      {
        id: "users-settings",
        title: "Users & Custom Categories",
        entries: [
          { term: "Custom Account Titles", summary: "Create labels such as Family, Friends, or Work for organizing accounts while keeping Owner protection immutable (the last Owner cannot be demoted, disabled, or deleted)." },
        ],
      },
    ],
  },
  files: {
    id: "files",
    title: "Local Files Guide",
    subtitle: "Keyboard shortcuts, safe deletes, media playback, and upload resilience.",
    sections: [
      {
        id: "basics",
        title: "Navigation & Media Controls",
        entries: [
          { term: "Search Shortcut", badge: "/", summary: "Press / anywhere to jump straight into search. Toggle between current folder and global library search." },
          { term: "Photo & Video Zoom", summary: "Pinch or scroll to zoom into photos and videos. Single-finger drag pans smoothly after zooming in." },
          { term: "Loom Trash", summary: "Deleted or restore-replaced files move to Loom Trash first for safe recovery before permanent deletion." },
          { term: "Background Media Pause", summary: "In Loom for Windows and Android, closing to tray or backgrounding automatically pauses playing video and audio." },
        ],
      },
    ],
  },
};

export function resolveHelpGuideForPath(pathname: string): PageHelpGuide {
  if (pathname.startsWith("/backups")) return HELP_GUIDES.backups;
  if (pathname.startsWith("/drive")) return HELP_GUIDES.gdrive;
  if (pathname.startsWith("/settings")) return HELP_GUIDES.settings;
  return HELP_GUIDES.files;
}
