-- Loom 3.3.1: explicit native OAuth handoff result state (eliminates AuditLog coupling & mid-exchange race)
ALTER TABLE "gdrive_oauth_states"
  ADD COLUMN IF NOT EXISTS "resultStatus" TEXT NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS "resultError" TEXT;
