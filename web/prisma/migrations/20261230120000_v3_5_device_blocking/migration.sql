-- Additive migration: allow temporarily blocking/unblocking paired devices.
ALTER TABLE "devices"
  ADD COLUMN IF NOT EXISTS "blockedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "blockedReason" TEXT;
