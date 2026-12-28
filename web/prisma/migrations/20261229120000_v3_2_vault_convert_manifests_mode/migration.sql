-- Loom 3.2.0: safe redundancy conversion, tracked manifest Drive file IDs, and POSIX file mode preservation.
ALTER TYPE "BackupRunKind" ADD VALUE IF NOT EXISTS 'CONVERT';
ALTER TABLE "backup_snapshots" ADD COLUMN IF NOT EXISTS "manifestFileIds" JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE "backup_snapshot_entries" ADD COLUMN IF NOT EXISTS "fileMode" INTEGER;
