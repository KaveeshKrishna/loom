-- Scoped Home Roots, granular user capabilities, storage quotas, and account suspension (additive only).

-- AlterTable
ALTER TABLE "users"
  ADD COLUMN "homeRootPath" TEXT,
  ADD COLUMN "storageQuotaBytes" BIGINT,
  ADD COLUMN "canWrite" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "canDelete" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "canShare" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "disabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "scopeVersion" INTEGER NOT NULL DEFAULT 1;

-- CreateIndex
CREATE INDEX "trash_items_originalPath_idx" ON "trash_items"("originalPath");
