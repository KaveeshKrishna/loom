-- Loom 3.0.0: User Categories, Multi-Account Google Drive (default-deny + peer sharing + folder scoping),
-- and LoomVault multi-account compressed/deduplicated/versioned backup engine (strictly additive).

-- CreateEnum
CREATE TYPE "GDriveStatus" AS ENUM ('CONNECTED', 'NEEDS_REAUTH', 'DISABLED', 'ERROR');
CREATE TYPE "GDriveScopeMode" AS ENUM ('FULL', 'READONLY');
CREATE TYPE "BackupRedundancyMode" AS ENUM ('NONE', 'XOR_PARITY', 'REED_SOLOMON', 'MIRROR_2X');
CREATE TYPE "BackupKeyMode" AS ENUM ('SERVER_MANAGED_WRAPPED', 'PASSPHRASE_ONLY');
CREATE TYPE "BackupPoolMemberState" AS ENUM ('ACTIVE', 'DRAINING', 'OFFLINE');
CREATE TYPE "BackupPlacementStrategy" AS ENUM ('WEIGHTED_HEADROOM', 'BALANCED', 'SEQUENTIAL');
CREATE TYPE "BackupSnapshotStatus" AS ENUM ('BUILDING', 'COMPLETE', 'DEGRADED', 'PRUNED', 'FAILED');
CREATE TYPE "BackupPackRole" AS ENUM ('DATA', 'PARITY', 'MIRROR');
CREATE TYPE "BackupPackStatus" AS ENUM ('HEALTHY', 'MISSING', 'CORRUPT', 'DRAINING');
CREATE TYPE "BackupStripeStatus" AS ENUM ('HEALTHY', 'DEGRADED', 'UNRECOVERABLE');
CREATE TYPE "BackupScopeMode" AS ENUM ('FULL_LIBRARY', 'SELECTED_FOLDERS');
CREATE TYPE "BackupScheduleMode" AS ENUM ('MANUAL', 'INTERVAL', 'CRON');
CREATE TYPE "BackupRunKind" AS ENUM ('BACKUP', 'RESTORE', 'VERIFY', 'SCRUB', 'REPAIR', 'GC', 'DRAIN', 'IMPORT');
CREATE TYPE "BackupRunStatus" AS ENUM ('PENDING', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateTable: user_categories
CREATE TABLE "user_categories" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "color" TEXT NOT NULL DEFAULT 'slate',
    "description" TEXT,
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "defaultCanWrite" BOOLEAN NOT NULL DEFAULT true,
    "defaultCanDelete" BOOLEAN NOT NULL DEFAULT true,
    "defaultCanShare" BOOLEAN NOT NULL DEFAULT false,
    "defaultCanAccessGD" BOOLEAN NOT NULL DEFAULT false,
    "defaultCanAddGD" BOOLEAN NOT NULL DEFAULT false,
    "defaultQuotaBytes" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_categories_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "user_categories_slug_key" ON "user_categories"("slug");

-- Seed default non-owner categories (all Google Drive permissions default OFF)
INSERT INTO "user_categories" ("id", "name", "slug", "color", "description", "isSystem", "defaultCanWrite", "defaultCanDelete", "defaultCanShare", "defaultCanAccessGD", "defaultCanAddGD", "updatedAt")
VALUES
    ('cat_family', 'Family', 'family', 'slate', 'Default household / family account category', true, true, true, true, false, false, CURRENT_TIMESTAMP),
    ('cat_friends', 'Friends', 'friends', 'emerald', 'Friends with curated access', false, false, false, false, false, false, CURRENT_TIMESTAMP),
    ('cat_work', 'Work', 'work', 'indigo', 'Work collaborators and project partners', false, true, false, false, false, false, CURRENT_TIMESTAMP)
ON CONFLICT ("slug") DO NOTHING;

-- AlterTable: users (strictly additive, all Drive permissions default false)
ALTER TABLE "users"
    ADD COLUMN "canAccessGoogleDrive" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "canAddGoogleDrive" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "categoryId" TEXT;

CREATE INDEX "users_categoryId_idx" ON "users"("categoryId");

ALTER TABLE "users"
    ADD CONSTRAINT "users_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "user_categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable: gdrive_oauth_clients
CREATE TABLE "gdrive_oauth_clients" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "clientSecretEnc" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "gdrive_oauth_clients_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "gdrive_oauth_clients_clientId_key" ON "gdrive_oauth_clients"("clientId");

-- CreateTable: google_drive_accounts
CREATE TABLE "google_drive_accounts" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "color" TEXT NOT NULL DEFAULT 'sky',
    "oauthClientId" TEXT,
    "googleUserId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "avatarUrl" TEXT,
    "scopeMode" "GDriveScopeMode" NOT NULL DEFAULT 'FULL',
    "grantedScopes" TEXT NOT NULL,
    "accessTokenEnc" TEXT NOT NULL,
    "refreshTokenEnc" TEXT NOT NULL,
    "tokenExpiresAt" TIMESTAMP(3),
    "status" "GDriveStatus" NOT NULL DEFAULT 'CONNECTED',
    "lastError" TEXT,
    "lastSuccessAt" TIMESTAMP(3),
    "quotaLimitBytes" BIGINT,
    "quotaUsedBytes" BIGINT,
    "quotaDriveUsedBytes" BIGINT,
    "quotaTrashBytes" BIGINT,
    "quotaUpdatedAt" TIMESTAMP(3),
    "uploadedBytes24h" BIGINT NOT NULL DEFAULT 0,
    "uploadedWindowResetAt" TIMESTAMP(3),
    "addedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "google_drive_accounts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "google_drive_accounts_googleUserId_idx" ON "google_drive_accounts"("googleUserId");
CREATE INDEX "google_drive_accounts_status_idx" ON "google_drive_accounts"("status");
CREATE INDEX "google_drive_accounts_addedByUserId_idx" ON "google_drive_accounts"("addedByUserId");

ALTER TABLE "google_drive_accounts"
    ADD CONSTRAINT "google_drive_accounts_oauthClientId_fkey" FOREIGN KEY ("oauthClientId") REFERENCES "gdrive_oauth_clients"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    ADD CONSTRAINT "google_drive_accounts_addedByUserId_fkey" FOREIGN KEY ("addedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable: google_drive_permissions
CREATE TABLE "google_drive_permissions" (
    "id" TEXT NOT NULL,
    "driveAccountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "grantedByUserId" TEXT,
    "canView" BOOLEAN NOT NULL DEFAULT false,
    "canDownload" BOOLEAN NOT NULL DEFAULT false,
    "canUpload" BOOLEAN NOT NULL DEFAULT false,
    "canEdit" BOOLEAN NOT NULL DEFAULT false,
    "canDelete" BOOLEAN NOT NULL DEFAULT false,
    "canTransfer" BOOLEAN NOT NULL DEFAULT false,
    "rootFolderId" TEXT,
    "rootFolderName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "google_drive_permissions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "google_drive_permissions_driveAccountId_userId_key" ON "google_drive_permissions"("driveAccountId", "userId");
CREATE INDEX "google_drive_permissions_userId_idx" ON "google_drive_permissions"("userId");

ALTER TABLE "google_drive_permissions"
    ADD CONSTRAINT "google_drive_permissions_driveAccountId_fkey" FOREIGN KEY ("driveAccountId") REFERENCES "google_drive_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "google_drive_permissions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "google_drive_permissions_grantedByUserId_fkey" FOREIGN KEY ("grantedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable: gdrive_oauth_states
CREATE TABLE "gdrive_oauth_states" (
    "id" TEXT NOT NULL,
    "stateHash" TEXT NOT NULL,
    "codeVerifierEnc" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT,
    "oauthClientId" TEXT,
    "label" TEXT NOT NULL,
    "color" TEXT NOT NULL DEFAULT 'sky',
    "scopeMode" "GDriveScopeMode" NOT NULL DEFAULT 'FULL',
    "reconnectAccountId" TEXT,
    "returnTo" TEXT NOT NULL DEFAULT '/drive',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gdrive_oauth_states_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "gdrive_oauth_states_stateHash_key" ON "gdrive_oauth_states"("stateHash");
CREATE INDEX "gdrive_oauth_states_expiresAt_idx" ON "gdrive_oauth_states"("expiresAt");

ALTER TABLE "gdrive_oauth_states"
    ADD CONSTRAINT "gdrive_oauth_states_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "gdrive_oauth_states_oauthClientId_fkey" FOREIGN KEY ("oauthClientId") REFERENCES "gdrive_oauth_clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable: gdrive_upload_sessions
CREATE TABLE "gdrive_upload_sessions" (
    "id" TEXT NOT NULL,
    "driveAccountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "parentFolderId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "received" BIGINT NOT NULL DEFAULT 0,
    "resumableUriEnc" TEXT NOT NULL,
    "conflictAction" TEXT NOT NULL DEFAULT 'keep',
    "existingFileId" TEXT,
    "lastModified" BIGINT,
    "batchId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "resultFileId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "gdrive_upload_sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "gdrive_upload_sessions_driveAccountId_userId_idx" ON "gdrive_upload_sessions"("driveAccountId", "userId");
CREATE INDEX "gdrive_upload_sessions_expiresAt_idx" ON "gdrive_upload_sessions"("expiresAt");

ALTER TABLE "gdrive_upload_sessions"
    ADD CONSTRAINT "gdrive_upload_sessions_driveAccountId_fkey" FOREIGN KEY ("driveAccountId") REFERENCES "google_drive_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "gdrive_upload_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable: gdrive_media_meta
CREATE TABLE "gdrive_media_meta" (
    "id" TEXT NOT NULL,
    "driveAccountId" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "versionKey" TEXT NOT NULL,
    "browserCompatible" BOOLEAN,
    "durationSeconds" DOUBLE PRECISION,
    "width" INTEGER,
    "height" INTEGER,
    "videoCodec" TEXT,
    "audioCodec" TEXT,
    "hlsCacheDir" TEXT,
    "thumbCachePath" TEXT,
    "lastAccessedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gdrive_media_meta_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "gdrive_media_meta_driveAccountId_fileId_key" ON "gdrive_media_meta"("driveAccountId", "fileId");
CREATE INDEX "gdrive_media_meta_lastAccessedAt_idx" ON "gdrive_media_meta"("lastAccessedAt");

ALTER TABLE "gdrive_media_meta"
    ADD CONSTRAINT "gdrive_media_meta_driveAccountId_fkey" FOREIGN KEY ("driveAccountId") REFERENCES "google_drive_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable: backup_repositories
CREATE TABLE "backup_repositories" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "encryptionEnabled" BOOLEAN NOT NULL DEFAULT true,
    "encryptionKeyMode" "BackupKeyMode" NOT NULL DEFAULT 'SERVER_MANAGED_WRAPPED',
    "salt" TEXT,
    "wrappedDekPassphraseEnc" TEXT,
    "wrappedDekServerEnc" TEXT,
    "recoveryKeyHash" TEXT,
    "chunkMinBytes" INTEGER NOT NULL DEFAULT 1048576,
    "chunkAvgBytes" INTEGER NOT NULL DEFAULT 4194304,
    "chunkMaxBytes" INTEGER NOT NULL DEFAULT 8388608,
    "compressionCodec" TEXT NOT NULL DEFAULT 'zstd',
    "compressionLevel" INTEGER NOT NULL DEFAULT 3,
    "packTargetBytes" INTEGER NOT NULL DEFAULT 67108864,
    "redundancyMode" "BackupRedundancyMode" NOT NULL DEFAULT 'XOR_PARITY',
    "dataShards" INTEGER NOT NULL DEFAULT 4,
    "parityShards" INTEGER NOT NULL DEFAULT 1,
    "placementStrategy" "BackupPlacementStrategy" NOT NULL DEFAULT 'WEIGHTED_HEADROOM',
    "manifestFolderName" TEXT NOT NULL DEFAULT '.loom-backup',
    "manifestQuorum" INTEGER NOT NULL DEFAULT 3,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "backup_repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable: backup_pool_members
CREATE TABLE "backup_pool_members" (
    "id" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "driveAccountId" TEXT NOT NULL,
    "state" "BackupPoolMemberState" NOT NULL DEFAULT 'ACTIVE',
    "keepFreeBytes" BIGINT NOT NULL DEFAULT 3221225472,
    "maxBackupBytes" BIGINT,
    "maxBackupPercent" INTEGER,
    "usedByBackupBytes" BIGINT NOT NULL DEFAULT 0,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "driveBackupFolderId" TEXT,
    "lastVerifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "backup_pool_members_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "backup_pool_members_repositoryId_driveAccountId_key" ON "backup_pool_members"("repositoryId", "driveAccountId");
CREATE INDEX "backup_pool_members_driveAccountId_idx" ON "backup_pool_members"("driveAccountId");

ALTER TABLE "backup_pool_members"
    ADD CONSTRAINT "backup_pool_members_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "backup_repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "backup_pool_members_driveAccountId_fkey" FOREIGN KEY ("driveAccountId") REFERENCES "google_drive_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CreateTable: backup_policies
CREATE TABLE "backup_policies" (
    "id" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "scopeMode" "BackupScopeMode" NOT NULL DEFAULT 'FULL_LIBRARY',
    "includePaths" JSONB NOT NULL DEFAULT '[]',
    "excludePatterns" JSONB NOT NULL DEFAULT '[".LoomTrash/**",".tmp-upload/**","**/.loom-tmp-*"]',
    "scheduleMode" "BackupScheduleMode" NOT NULL DEFAULT 'MANUAL',
    "intervalHours" INTEGER,
    "cronExpr" TEXT,
    "quietHoursStart" TEXT,
    "quietHoursEnd" TEXT,
    "bandwidthLimitMbps" INTEGER,
    "deferDuringUploads" BOOLEAN NOT NULL DEFAULT true,
    "retainLast" INTEGER DEFAULT 10,
    "retainDaily" INTEGER DEFAULT 7,
    "retainWeekly" INTEGER DEFAULT 4,
    "retainMonthly" INTEGER DEFAULT 6,
    "retainYearly" INTEGER DEFAULT 2,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "nextRunAt" TIMESTAMP(3),
    "lastRunAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "backup_policies_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "backup_policies_repositoryId_idx" ON "backup_policies"("repositoryId");
CREATE INDEX "backup_policies_enabled_nextRunAt_idx" ON "backup_policies"("enabled", "nextRunAt");

ALTER TABLE "backup_policies"
    ADD CONSTRAINT "backup_policies_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "backup_repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable: backup_snapshots
CREATE TABLE "backup_snapshots" (
    "id" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "policyId" TEXT,
    "parentSnapshotId" TEXT,
    "status" "BackupSnapshotStatus" NOT NULL DEFAULT 'BUILDING',
    "fileCount" INTEGER NOT NULL DEFAULT 0,
    "dirCount" INTEGER NOT NULL DEFAULT 0,
    "rawBytes" BIGINT NOT NULL DEFAULT 0,
    "dedupedBytes" BIGINT NOT NULL DEFAULT 0,
    "compressedBytes" BIGINT NOT NULL DEFAULT 0,
    "uploadedBytes" BIGINT NOT NULL DEFAULT 0,
    "addedCount" INTEGER NOT NULL DEFAULT 0,
    "modifiedCount" INTEGER NOT NULL DEFAULT 0,
    "unchangedCount" INTEGER NOT NULL DEFAULT 0,
    "deletedCount" INTEGER NOT NULL DEFAULT 0,
    "durationMs" INTEGER,
    "manifestDriveIds" JSONB NOT NULL DEFAULT '[]',
    "isLocked" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "backup_snapshots_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "backup_snapshots_repositoryId_createdAt_idx" ON "backup_snapshots"("repositoryId", "createdAt");
CREATE INDEX "backup_snapshots_policyId_idx" ON "backup_snapshots"("policyId");

ALTER TABLE "backup_snapshots"
    ADD CONSTRAINT "backup_snapshots_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "backup_repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "backup_snapshots_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "backup_policies"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable: backup_stripes
CREATE TABLE "backup_stripes" (
    "id" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "redundancyMode" "BackupRedundancyMode" NOT NULL,
    "dataShards" INTEGER NOT NULL,
    "parityShards" INTEGER NOT NULL,
    "shardSizeBytes" BIGINT NOT NULL DEFAULT 0,
    "status" "BackupStripeStatus" NOT NULL DEFAULT 'HEALTHY',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "backup_stripes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "backup_stripes_repositoryId_status_idx" ON "backup_stripes"("repositoryId", "status");

ALTER TABLE "backup_stripes"
    ADD CONSTRAINT "backup_stripes_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "backup_repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable: backup_packs
CREATE TABLE "backup_packs" (
    "id" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "stripeId" TEXT,
    "role" "BackupPackRole" NOT NULL DEFAULT 'DATA',
    "shardIndex" INTEGER NOT NULL DEFAULT 0,
    "driveAccountId" TEXT NOT NULL,
    "driveFileId" TEXT NOT NULL,
    "driveMd5" TEXT,
    "rawSize" BIGINT NOT NULL DEFAULT 0,
    "storedSize" BIGINT NOT NULL DEFAULT 0,
    "chunkCount" INTEGER NOT NULL DEFAULT 0,
    "status" "BackupPackStatus" NOT NULL DEFAULT 'HEALTHY',
    "lastVerifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "backup_packs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "backup_packs_repositoryId_status_idx" ON "backup_packs"("repositoryId", "status");
CREATE INDEX "backup_packs_driveAccountId_idx" ON "backup_packs"("driveAccountId");
CREATE INDEX "backup_packs_stripeId_idx" ON "backup_packs"("stripeId");

ALTER TABLE "backup_packs"
    ADD CONSTRAINT "backup_packs_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "backup_repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "backup_packs_stripeId_fkey" FOREIGN KEY ("stripeId") REFERENCES "backup_stripes"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    ADD CONSTRAINT "backup_packs_driveAccountId_fkey" FOREIGN KEY ("driveAccountId") REFERENCES "google_drive_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CreateTable: backup_chunks
CREATE TABLE "backup_chunks" (
    "id" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "rawSize" INTEGER NOT NULL,
    "storedSize" INTEGER NOT NULL,
    "compression" TEXT NOT NULL DEFAULT 'none',
    "packId" TEXT,
    "packOffset" INTEGER NOT NULL DEFAULT 0,
    "packLength" INTEGER NOT NULL DEFAULT 0,
    "nonce" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "backup_chunks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "backup_chunks_repositoryId_sha256_key" ON "backup_chunks"("repositoryId", "sha256");
CREATE INDEX "backup_chunks_packId_idx" ON "backup_chunks"("packId");

ALTER TABLE "backup_chunks"
    ADD CONSTRAINT "backup_chunks_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "backup_repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "backup_chunks_packId_fkey" FOREIGN KEY ("packId") REFERENCES "backup_packs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable: backup_snapshot_entries
CREATE TABLE "backup_snapshot_entries" (
    "id" TEXT NOT NULL,
    "snapshotId" TEXT NOT NULL,
    "relativePath" TEXT NOT NULL,
    "parentPath" TEXT NOT NULL DEFAULT '',
    "name" TEXT NOT NULL,
    "type" "NodeType" NOT NULL,
    "size" BIGINT NOT NULL DEFAULT 0,
    "modifiedAt" TIMESTAMP(3),
    "sourceVersion" TEXT,
    "sha256" TEXT,
    "chunkHashes" JSONB NOT NULL DEFAULT '[]',
    "changeKind" TEXT NOT NULL DEFAULT 'UNCHANGED',

    CONSTRAINT "backup_snapshot_entries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "backup_snapshot_entries_snapshotId_relativePath_key" ON "backup_snapshot_entries"("snapshotId", "relativePath");
CREATE INDEX "backup_snapshot_entries_snapshotId_parentPath_idx" ON "backup_snapshot_entries"("snapshotId", "parentPath");
CREATE INDEX "backup_snapshot_entries_snapshotId_relativePath_idx" ON "backup_snapshot_entries"("snapshotId", "relativePath");

ALTER TABLE "backup_snapshot_entries"
    ADD CONSTRAINT "backup_snapshot_entries_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "backup_snapshots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable: backup_runs
CREATE TABLE "backup_runs" (
    "id" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "policyId" TEXT,
    "snapshotId" TEXT,
    "kind" "BackupRunKind" NOT NULL,
    "status" "BackupRunStatus" NOT NULL DEFAULT 'PENDING',
    "payload" JSONB NOT NULL DEFAULT '{}',
    "progress" INTEGER NOT NULL DEFAULT 0,
    "stats" JSONB NOT NULL DEFAULT '{}',
    "error" TEXT,
    "requestedBy" TEXT,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "heartbeatAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "backup_runs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "backup_runs_status_createdAt_idx" ON "backup_runs"("status", "createdAt");
CREATE INDEX "backup_runs_repositoryId_createdAt_idx" ON "backup_runs"("repositoryId", "createdAt");

ALTER TABLE "backup_runs"
    ADD CONSTRAINT "backup_runs_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "backup_repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "backup_runs_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "backup_policies"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    ADD CONSTRAINT "backup_runs_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "backup_snapshots"("id") ON DELETE SET NULL ON UPDATE CASCADE;
