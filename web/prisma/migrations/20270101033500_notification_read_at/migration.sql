-- Track when a notification was marked read so it auto-clears 24h after reading.
ALTER TABLE "notifications" ADD COLUMN "readAt" TIMESTAMP(3);

CREATE INDEX "notifications_read_readAt_idx" ON "notifications"("read", "readAt");
