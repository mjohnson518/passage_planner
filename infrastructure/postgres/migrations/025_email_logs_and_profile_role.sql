-- ============================================================================
-- 025 — Email audit log table + profiles.role column
--
-- 1. email_logs: EmailService now records every transactional/marketing send
--    (EmailService.logEmail INSERT, cleanupOldEmailLogs DELETE). Without this
--    table those calls error at runtime and the daily/monthly cron jobs fail.
-- 2. profiles.role: adminGuard middleware runs `SELECT role FROM profiles`
--    and fails closed when the column is absent, so admin routes are
--    permanently 403. Add the column (default 'user') so real admins can be
--    granted access.
-- Idempotent: safe to re-run.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- email_logs — transactional/marketing send audit trail
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES profiles(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  recipient TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_email_logs_user ON email_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_email_logs_sent_at ON email_logs(sent_at);

-- ----------------------------------------------------------------------------
-- profiles.role — application role for admin gating (adminGuard middleware)
-- ----------------------------------------------------------------------------
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user';

-- Constrain to known roles without failing if the column already carried data.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'profiles'::regclass
      AND conname = 'profiles_role_check'
  ) THEN
    ALTER TABLE profiles
      ADD CONSTRAINT profiles_role_check CHECK (role IN ('user','admin'));
  END IF;
END $$;
