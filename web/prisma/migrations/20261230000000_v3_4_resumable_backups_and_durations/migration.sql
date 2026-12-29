-- Additive migration: v3.4 resumable backup checkpoints, elapsed durations, DR pack names & performance indexes.

ALTER TYPE "BackupSnapshotStatus" ADD VALUE IF NOT EXISTS 'INCOMPLETE';

-- Backup snapshots: track total files discovered, attempt count & last checkpoint timestamp
ALTER TABLE "backup_snapshots"
  ADD COLUMN IF NOT EXISTS "filesTotal" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "attemptCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lastCheckpointAt" TIMESTAMP(3);

-- Intra-file checkpoints for large (> 128 MiB) files so restarts resume from committed stripes
CREATE TABLE IF NOT EXISTS "backup_file_checkpoints" (
  "id" TEXT NOT NULL,
  "snapshotId" TEXT NOT NULL,
  "relativePath" TEXT NOT NULL,
  "sourceVersion" TEXT,
  "committedBytes" BIGINT NOT NULL DEFAULT 0,
  "chunkRefs" JSONB NOT NULL DEFAULT '[]',
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "backup_file_checkpoints_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "backup_file_checkpoints_snapshotId_fkey"
    FOREIGN KEY ("snapshotId") REFERENCES "backup_snapshots"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "backup_file_checkpoints_snapshotId_relativePath_key"
  ON "backup_file_checkpoints"("snapshotId", "relativePath");
CREATE INDEX IF NOT EXISTS "backup_file_checkpoints_snapshotId_idx"
  ON "backup_file_checkpoints"("snapshotId");

-- Backup packs: store actual Drive filename for reliable bare-metal disaster recovery (NONE & repaired packs)
ALTER TABLE "backup_packs"
  ADD COLUMN IF NOT EXISTS "driveFileName" TEXT;

-- Backup runs: active elapsed duration (excluding paused time), retry cap/backoff & worker ownership
ALTER TABLE "backup_runs"
  ADD COLUMN IF NOT EXISTS "activeMs" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "attemptCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "maxAttempts" INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS "nextAttemptAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "workerId" TEXT;

-- Background jobs (copy/drive transfers): elapsed duration & timestamps
ALTER TABLE "background_jobs"
  ADD COLUMN IF NOT EXISTS "activeMs" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "startedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "completedAt" TIMESTAMP(3);

-- Performance indexes (strictly additive; no existing indexes dropped for rollback safety)
CREATE INDEX IF NOT EXISTS "content_identities_createdAt_idx" ON "content_identities"("createdAt");
CREATE INDEX IF NOT EXISTS "scan_jobs_type_status_completedAt_idx" ON "scan_jobs"("type", "status", "completedAt");
CREATE INDEX IF NOT EXISTS "backup_runs_policyId_idx" ON "backup_runs"("policyId");
CREATE INDEX IF NOT EXISTS "backup_runs_snapshotId_idx" ON "backup_runs"("snapshotId");
CREATE INDEX IF NOT EXISTS "backup_snapshots_repositoryId_status_idx" ON "backup_snapshots"("repositoryId", "status");
CREATE INDEX IF NOT EXISTS "gdrive_upload_sessions_status_updatedAt_idx" ON "gdrive_upload_sessions"("status", "updatedAt");
CREATE INDEX IF NOT EXISTS "gdrive_upload_sessions_userId_idx" ON "gdrive_upload_sessions"("userId");
CREATE INDEX IF NOT EXISTS "gdrive_oauth_states_userId_idx" ON "gdrive_oauth_states"("userId");
CREATE INDEX IF NOT EXISTS "audit_logs_userId_idx" ON "audit_logs"("userId");
CREATE INDEX IF NOT EXISTS "sessions_expiresAt_idx" ON "sessions"("expiresAt");
CREATE INDEX IF NOT EXISTS "verifications_identifier_expiresAt_idx" ON "verifications"("identifier", "expiresAt");
CREATE INDEX IF NOT EXISTS "upload_sessions_updatedAt_idx" ON "upload_sessions"("updatedAt");
CREATE UNIQUE INDEX IF NOT EXISTS "backup_runs_one_running_per_repo_idx"
  ON "backup_runs"("repositoryId") WHERE "status" = 'RUNNING';
