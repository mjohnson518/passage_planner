-- ============================================================================
-- 024 — Fleet invitation columns + subscriptions table guarantee
--
-- 1. fleet_invitations gains `name` (invitee display name) and `permissions`
--    (per-invite capability JSON), plus a UNIQUE(fleet_id, email) constraint so
--    a fleet cannot double-invite the same address (enables upsert semantics).
-- 2. Ensures a `subscriptions` table with UNIQUE(user_id) exists on any
--    database (migrations-only, Supabase, or local docker) so billing code and
--    migration 012's ALTERs have a stable target.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- subscriptions — idempotent guarantee (mirrors the shape 012 ALTERs)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES profiles(id) ON DELETE CASCADE,
  tier TEXT NOT NULL DEFAULT 'free' CHECK (tier IN ('free','premium','pro','enterprise')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','canceled','past_due','trialing')),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN DEFAULT FALSE,
  trial_ends_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id)
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id);

-- Guarantee the UNIQUE(user_id) constraint even if the table pre-existed
-- without it (e.g. created by an older docker seed).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'subscriptions'::regclass
      AND contype = 'u'
      AND conkey = ARRAY[
        (SELECT attnum FROM pg_attribute
          WHERE attrelid = 'subscriptions'::regclass AND attname = 'user_id')
      ]
  ) THEN
    ALTER TABLE subscriptions
      ADD CONSTRAINT subscriptions_user_id_key UNIQUE (user_id);
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- fleet_invitations — ensure table exists, then add name/permissions + UNIQUE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fleet_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fleet_id UUID REFERENCES fleets(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL,
  vessel_ids UUID[] DEFAULT '{}',
  invited_by UUID REFERENCES profiles(id),
  token TEXT UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE fleet_invitations ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE fleet_invitations ADD COLUMN IF NOT EXISTS permissions JSONB DEFAULT '{}'::jsonb;

-- UNIQUE(fleet_id, email): guard because ADD CONSTRAINT has no IF NOT EXISTS.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fleet_invitations_fleet_email_unique'
      AND conrelid = 'fleet_invitations'::regclass
  ) THEN
    ALTER TABLE fleet_invitations
      ADD CONSTRAINT fleet_invitations_fleet_email_unique UNIQUE (fleet_id, email);
  END IF;
END $$;
