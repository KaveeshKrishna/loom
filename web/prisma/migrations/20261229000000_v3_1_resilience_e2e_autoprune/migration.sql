-- Loom 3.1.0: additive migration for Drive upload E2E/integrity/batch-wipe
-- and configurable BackupPolicy auto-prune GFS toggle.

ALTER TABLE "gdrive_upload_sessions"
    ADD COLUMN IF NOT EXISTS "encrypted" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "expectedMd5" TEXT,
    ADD COLUMN IF NOT EXISTS "replacedExisting" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "gdrive_upload_sessions_driveAccountId_batchId_idx"
    ON "gdrive_upload_sessions"("driveAccountId", "batchId");

CREATE TABLE IF NOT EXISTS "gdrive_batch_artifacts" (
    "id" TEXT NOT NULL,
    "driveAccountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "driveFileId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gdrive_batch_artifacts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "gdrive_batch_artifacts_driveAccountId_batchId_idx"
    ON "gdrive_batch_artifacts"("driveAccountId", "batchId");

CREATE INDEX IF NOT EXISTS "gdrive_batch_artifacts_createdAt_idx"
    ON "gdrive_batch_artifacts"("createdAt");

ALTER TABLE "gdrive_batch_artifacts"
    ADD CONSTRAINT "gdrive_batch_artifacts_driveAccountId_fkey"
    FOREIGN KEY ("driveAccountId") REFERENCES "google_drive_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "gdrive_batch_artifacts"
    ADD CONSTRAINT "gdrive_batch_artifacts_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "backup_policies"
    ADD COLUMN IF NOT EXISTS "autoPruneAfterBackup" BOOLEAN NOT NULL DEFAULT true;
