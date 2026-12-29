-- Loom 3.3.0: optional BackupPolicy priority + explicit RESTORE_TO_DRIVE run kind
ALTER TYPE "BackupRunKind" ADD VALUE IF NOT EXISTS 'RESTORE_TO_DRIVE';

ALTER TABLE "backup_policies"
  ADD COLUMN IF NOT EXISTS "priority" INTEGER NOT NULL DEFAULT 0;
