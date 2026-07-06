-- ============================================================================
-- Pricing Foundations Migration
-- Fixes subscription tier constraint + adds top-up/founding member columns
-- ============================================================================

-- Ensure the subscriptions table exists before ALTERing it. On a fresh
-- migrations-only database (no docker seed / Supabase base) this table would
-- otherwise be missing and the ALTER below would abort the whole migration
-- chain (halting 013-023, which include safety-relevant hazard tables).
CREATE TABLE IF NOT EXISTS subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES profiles(id) ON DELETE CASCADE,
  tier TEXT NOT NULL DEFAULT 'free' CHECK (tier IN ('free','premium','pro')),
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

-- Allow enterprise tier in subscriptions table (was sometimes excluded)
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_tier_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_tier_check
  CHECK (tier IN ('free', 'premium', 'pro', 'enterprise'));

-- Top-up passage pack columns
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS bonus_passages INTEGER DEFAULT 0;

-- Founding member tracking
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS is_founding_member BOOLEAN DEFAULT FALSE;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS founding_member_at TIMESTAMPTZ;

-- Internal whitelist (bypasses all quotas for testing/partners)
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS is_whitelisted BOOLEAN DEFAULT FALSE;

-- Idempotent webhook processing table
CREATE TABLE IF NOT EXISTS subscription_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stripe_event_id TEXT UNIQUE NOT NULL,
  event_type TEXT NOT NULL,
  processed_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_subscription_events_stripe_id
  ON subscription_events (stripe_event_id);

-- RLS for subscription_events (admin only)
ALTER TABLE subscription_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Admins can view subscription events" ON subscription_events;
DROP POLICY IF EXISTS "Service can insert subscription events" ON subscription_events;
CREATE POLICY "Admins can view subscription events" ON subscription_events
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM auth.users
      WHERE auth.users.id = auth.uid()
      AND auth.users.role = 'admin'
    )
  );
CREATE POLICY "Service can insert subscription events" ON subscription_events
  FOR INSERT WITH CHECK (true);
