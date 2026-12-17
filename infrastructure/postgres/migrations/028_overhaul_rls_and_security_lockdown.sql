-- ============================================================================
-- Migration 028: Overhaul RLS & Security Lockdown
-- ============================================================================
-- Closes all verified Row-Level Security & privilege-escalation holes:
--   1. Enables + FORCES RLS on all user/billing/fleet/ops tables lacking it.
--   2. Guards privileged columns on public.profiles via BEFORE UPDATE trigger
--      so authenticated users can NEVER self-promote to admin/pro/whitelisted.
--   3. Drops public write policies (missing TO service_role) on safety,
--      coastline, gateway, hazard, usage, and webhook tables, recreating them
--      strictly scoped TO service_role.
-- Idempotent and safe on both Supabase and local Docker Postgres.
-- ============================================================================

-- 1. Helper: detect service_role safely on both Supabase and plain Postgres
CREATE OR REPLACE FUNCTION public.is_service_role()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claim.role', true), '') = 'service_role'
    OR current_user IN ('postgres', 'service_role', 'supabase_admin'),
    false
  );
$$;

-- 2. Guard privileged columns on public.profiles against client self-promotion
CREATE OR REPLACE FUNCTION public.guard_profile_privileged_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  IF public.is_service_role() THEN
    RETURN NEW;
  END IF;

  IF NEW.role IS DISTINCT FROM OLD.role
     OR NEW.subscription_tier IS DISTINCT FROM OLD.subscription_tier
     OR NEW.subscription_status IS DISTINCT FROM OLD.subscription_status
     OR NEW.bonus_passages IS DISTINCT FROM OLD.bonus_passages
     OR NEW.is_whitelisted IS DISTINCT FROM OLD.is_whitelisted
     OR NEW.is_founding_member IS DISTINCT FROM OLD.is_founding_member
     OR NEW.stripe_customer_id IS DISTINCT FROM OLD.stripe_customer_id
     OR NEW.stripe_subscription_id IS DISTINCT FROM OLD.stripe_subscription_id
  THEN
    RAISE EXCEPTION 'Forbidden: privileged profile attributes cannot be modified by client sessions'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.profiles') IS NOT NULL THEN
    -- Ensure columns exist before trigger references them in migrations-only DBs
    ALTER TABLE public.profiles
      ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'user',
      ADD COLUMN IF NOT EXISTS subscription_tier TEXT DEFAULT 'free',
      ADD COLUMN IF NOT EXISTS subscription_status TEXT DEFAULT 'active',
      ADD COLUMN IF NOT EXISTS bonus_passages INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS is_whitelisted BOOLEAN DEFAULT false,
      ADD COLUMN IF NOT EXISTS is_founding_member BOOLEAN DEFAULT false,
      ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT,
      ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT,
      ADD COLUMN IF NOT EXISTS onboarding_completed_at TIMESTAMPTZ;

    DROP TRIGGER IF EXISTS trg_guard_profile_privileged_columns ON public.profiles;
    CREATE TRIGGER trg_guard_profile_privileged_columns
      BEFORE UPDATE ON public.profiles
      FOR EACH ROW
      EXECUTE FUNCTION public.guard_profile_privileged_columns();

    -- Allow 'enterprise', 'harbor', 'cruiser', 'fleet' tiers cleanly
    ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_subscription_tier_check;
    ALTER TABLE public.profiles ADD CONSTRAINT profiles_subscription_tier_check
      CHECK (subscription_tier IN ('free', 'harbor', 'premium', 'cruiser', 'pro', 'fleet', 'enterprise'));
  END IF;
END $$;

-- 3. Enable & FORCE RLS on all unprotected tables
DO $$
DECLARE
  tbl TEXT;
  target_tables TEXT[] := ARRAY[
    'subscriptions',
    'fleets',
    'fleet_members',
    'fleet_invitations',
    'email_logs',
    'agent_health',
    'payment_events',
    'feature_usage',
    'funnel_events',
    'revenue_metrics',
    'user_cohorts'
  ];
BEGIN
  FOREACH tbl IN ARRAY target_tables LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    END IF;
  END LOOP;
END $$;

-- 4. Scoped policies for newly locked-down user/billing/fleet tables
DO $$
BEGIN
  IF to_regclass('public.subscriptions') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own subscriptions" ON public.subscriptions;
    CREATE POLICY "Users can view own subscriptions"
      ON public.subscriptions FOR SELECT
      TO authenticated
      USING (auth.uid() = user_id);

    DROP POLICY IF EXISTS "Service role manages subscriptions" ON public.subscriptions;
    CREATE POLICY "Service role manages subscriptions"
      ON public.subscriptions FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);

    ALTER TABLE public.subscriptions DROP CONSTRAINT IF EXISTS subscriptions_tier_check;
    ALTER TABLE public.subscriptions ADD CONSTRAINT subscriptions_tier_check
      CHECK (tier IN ('free', 'harbor', 'premium', 'cruiser', 'pro', 'fleet', 'enterprise'));
  END IF;

  IF to_regclass('public.fleets') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Fleet owners and members can view fleets" ON public.fleets;
    CREATE POLICY "Fleet owners and members can view fleets"
      ON public.fleets FOR SELECT
      TO authenticated
      USING (
        owner_id = auth.uid()
        OR EXISTS (
          SELECT 1 FROM public.fleet_members fm
          WHERE fm.fleet_id = fleets.id AND fm.user_id = auth.uid()
        )
      );

    DROP POLICY IF EXISTS "Service role manages fleets" ON public.fleets;
    CREATE POLICY "Service role manages fleets"
      ON public.fleets FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;

  IF to_regclass('public.fleet_members') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Fleet members can view own fleet roster" ON public.fleet_members;
    CREATE POLICY "Fleet members can view own fleet roster"
      ON public.fleet_members FOR SELECT
      TO authenticated
      USING (
        user_id = auth.uid()
        OR EXISTS (
          SELECT 1 FROM public.fleets f
          WHERE f.id = fleet_members.fleet_id AND f.owner_id = auth.uid()
        )
      );

    DROP POLICY IF EXISTS "Service role manages fleet members" ON public.fleet_members;
    CREATE POLICY "Service role manages fleet members"
      ON public.fleet_members FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;

  -- fleet_invitations: ZERO anon/authenticated policy — invite tokens are service_role only
  IF to_regclass('public.fleet_invitations') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Service role manages fleet invitations" ON public.fleet_invitations;
    CREATE POLICY "Service role manages fleet invitations"
      ON public.fleet_invitations FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;

  IF to_regclass('public.email_logs') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Users can view own email logs" ON public.email_logs;
    CREATE POLICY "Users can view own email logs"
      ON public.email_logs FOR SELECT
      TO authenticated
      USING (auth.uid() = user_id);

    DROP POLICY IF EXISTS "Service role manages email logs" ON public.email_logs;
    CREATE POLICY "Service role manages email logs"
      ON public.email_logs FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;
END $$;

-- 5. Strip PUBLIC write access on critical safety, coastline, hazard & billing tables
--    and restrict all write operations strictly TO service_role.
DO $$
DECLARE
  pol RECORD;
  system_tables TEXT[] := ARRAY[
    'subscription_events',
    'usage_events',
    'safety_audit_logs',
    'piracy_zones',
    'navarea_warnings',
    'ice_hazards',
    'land_polygons',
    'maritime_gateways'
  ];
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY system_tables LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);

      -- Drop any permissive INSERT/UPDATE/DELETE policies granted to PUBLIC/anon/authenticated
      FOR pol IN
        SELECT policyname
        FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = tbl
          AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, tbl);
      END LOOP;

      EXECUTE format(
        'CREATE POLICY "service_role_full_access_%s" ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
        tbl, tbl
      );
    END IF;
  END LOOP;
END $$;
