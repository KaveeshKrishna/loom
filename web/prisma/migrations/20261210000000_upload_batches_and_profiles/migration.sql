-- Batch tracking for safe upload wipe on cancel (additive only).

-- AlterTable
ALTER TABLE "upload_sessions" ADD COLUMN "batchId" TEXT;

-- CreateTable
CREATE TABLE "upload_batch_artifacts" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "relativePath" TEXT NOT NULL,
    "fileNodeId" TEXT,
    "replaced" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "upload_batch_artifacts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "upload_sessions_userId_batchId_idx" ON "upload_sessions"("userId", "batchId");

-- CreateIndex
CREATE INDEX "upload_batch_artifacts_userId_batchId_idx" ON "upload_batch_artifacts"("userId", "batchId");

-- CreateIndex
CREATE INDEX "upload_batch_artifacts_createdAt_idx" ON "upload_batch_artifacts"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "upload_batch_artifacts_userId_batchId_kind_relativePath_key" ON "upload_batch_artifacts"("userId", "batchId", "kind", "relativePath");

-- AddForeignKey
ALTER TABLE "upload_batch_artifacts" ADD CONSTRAINT "upload_batch_artifacts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
