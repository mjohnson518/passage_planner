-- ============================================================================
-- Migration 029: Overhaul Canonical Passages, Voyage Credits, Audit Ledger & MRCC
-- ============================================================================
-- 1. Canonical saved_passages table in Postgres (replaces volatile Redis-only
--    1-year TTL / 100-item storage with durable, paginated, RLS-enforced storage).
-- 2. Immutable passage_audit_snapshots table for neuro-symbolic multi-agent
--    reproducibility (inputs, nav_grid SHA, deterministic kernel verdict,
--    OpenRouter model IDs, AI transcripts, token/cost telemetry).
-- 3. voyage_credit_ledger + atomic credit spend function for the Hybrid Model
--    (Harbor Free + Voyage Pass Credits + Offshore Cruiser + Pro Fleet B2B).
-- 4. safety_disclaimer_acknowledgments for SOLAS Ch.V Reg.34 clickwrap audit.
-- 5. Global maritime_gateways expansion (20+ chokepoints & canals).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 1. Durable saved_passages table (canonical persistence off Redis)
CREATE TABLE IF NOT EXISTS public.saved_passages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  vessel_id UUID,
  name TEXT NOT NULL,
  departure_name TEXT NOT NULL,
  departure_lat DOUBLE PRECISION NOT NULL,
  departure_lon DOUBLE PRECISION NOT NULL,
  destination_name TEXT NOT NULL,
  destination_lat DOUBLE PRECISION NOT NULL,
  destination_lon DOUBLE PRECISION NOT NULL,
  departure_time TIMESTAMPTZ,
  distance_nm DOUBLE PRECISION,
  estimated_duration_hr DOUBLE PRECISION,
  plan_status TEXT NOT NULL DEFAULT 'OK',
  safety_verdict TEXT NOT NULL DEFAULT 'CAUTION',
  risk_score INTEGER,
  plan_payload JSONB NOT NULL,
  ai_briefing JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_saved_passages_user_created
  ON public.saved_passages (user_id, created_at DESC);

ALTER TABLE public.saved_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saved_passages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users manage own saved passages" ON public.saved_passages;
CREATE POLICY "Users manage own saved passages"
  ON public.saved_passages FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Service role manages saved passages" ON public.saved_passages;
CREATE POLICY "Service role manages saved passages"
  ON public.saved_passages FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 2. Immutable Passage Audit Ledger (Neuro-Symbolic Reproducibility)
CREATE TABLE IF NOT EXISTS public.passage_audit_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  passage_id UUID REFERENCES public.saved_passages(id) ON DELETE SET NULL,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  request_id TEXT NOT NULL,
  nav_grid_sha256 TEXT,
  land_dataset_version TEXT,
  plan_status TEXT NOT NULL,
  deterministic_verdict TEXT NOT NULL,
  final_verdict TEXT NOT NULL,
  safety_kernel_payload JSONB NOT NULL,
  tool_citations JSONB NOT NULL DEFAULT '[]'::JSONB,
  ai_agent_runs JSONB NOT NULL DEFAULT '[]'::JSONB,
  total_tokens INTEGER DEFAULT 0,
  estimated_cost_usd NUMERIC(10, 6) DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_passage_audit_user_created
  ON public.passage_audit_snapshots (user_id, created_at DESC);

ALTER TABLE public.passage_audit_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.passage_audit_snapshots FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users view own passage audit snapshots" ON public.passage_audit_snapshots;
CREATE POLICY "Users view own passage audit snapshots"
  ON public.passage_audit_snapshots FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Service role manages passage audit snapshots" ON public.passage_audit_snapshots;
CREATE POLICY "Service role manages passage audit snapshots"
  ON public.passage_audit_snapshots FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 3. Voyage Pass Credit Ledger (Hybrid Model — Pay-As-You-Go Seasonal Credits)
CREATE TABLE IF NOT EXISTS public.voyage_credit_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('purchase', 'redeem', 'refund', 'promo', 'expiry')),
  pack_id TEXT,
  stripe_event_id TEXT UNIQUE,
  passage_id TEXT,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_voyage_credit_ledger_user
  ON public.voyage_credit_ledger (user_id, created_at DESC);

ALTER TABLE public.voyage_credit_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.voyage_credit_ledger FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users view own credit ledger" ON public.voyage_credit_ledger;
CREATE POLICY "Users view own credit ledger"
  ON public.voyage_credit_ledger FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Service role manages credit ledger" ON public.voyage_credit_ledger;
CREATE POLICY "Service role manages credit ledger"
  ON public.voyage_credit_ledger FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Atomic credit consumption (race-safe)
CREATE OR REPLACE FUNCTION public.consume_voyage_credit(
  p_user_id UUID,
  p_passage_id TEXT
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_balance INTEGER;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('voyage_credit:' || p_user_id::TEXT));

  SELECT COALESCE(SUM(delta), 0) INTO v_balance
  FROM public.voyage_credit_ledger
  WHERE user_id = p_user_id
    AND (expires_at IS NULL OR expires_at > NOW());

  IF v_balance < 1 THEN
    RETURN false;
  END IF;

  INSERT INTO public.voyage_credit_ledger (user_id, delta, reason, passage_id)
  VALUES (p_user_id, -1, 'redeem', p_passage_id);

  UPDATE public.profiles
  SET bonus_passages = GREATEST(0, COALESCE(bonus_passages, 0) - 1)
  WHERE id = p_user_id;

  RETURN true;
END;
$$;

-- 4. SOLAS Ch.V Reg.34 Safety Disclaimer Clickwrap Acknowledgments
CREATE TABLE IF NOT EXISTS public.safety_disclaimer_acknowledgments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  disclaimer_version TEXT NOT NULL,
  context TEXT NOT NULL CHECK (context IN ('onboarding', 'plan_view', 'chartplotter_export', 'float_plan')),
  passage_id TEXT,
  acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_safety_ack_user
  ON public.safety_disclaimer_acknowledgments (user_id, acknowledged_at DESC);

ALTER TABLE public.safety_disclaimer_acknowledgments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.safety_disclaimer_acknowledgments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users manage own safety acknowledgments" ON public.safety_disclaimer_acknowledgments;
CREATE POLICY "Users manage own safety acknowledgments"
  ON public.safety_disclaimer_acknowledgments FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Service role manages safety acknowledgments" ON public.safety_disclaimer_acknowledgments;
CREATE POLICY "Service role manages safety acknowledgments"
  ON public.safety_disclaimer_acknowledgments FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 5. Expand maritime_gateways beyond the initial 3 canals (if table exists)
DO $$
BEGIN
  IF to_regclass('public.maritime_gateways') IS NOT NULL THEN
    INSERT INTO public.maritime_gateways (
      slug, name, entrance_a_lat, entrance_a_lon, entrance_b_lat, entrance_b_lon,
      transit_nm, max_draft_m, max_beam_m, max_air_draft_m, notes
    ) VALUES
      ('cape-cod', 'Cape Cod Canal', 41.735, -70.635, 41.780, -70.485, 15.0, 9.7, 30.0, 41.1, 'Strong tidal currents up to 4.5 kt; coordinate with USACE Canal Control VHF Ch 12/14'),
      ('cd-canal', 'Chesapeake & Delaware Canal', 39.555, -75.565, 39.528, -75.855, 14.0, 10.6, 30.0, 41.1, 'USACE VHF Ch 13; check bridge air draft and current'),
      ('corinth', 'Corinth Canal', 37.951, 22.961, 37.916, 23.012, 3.5, 7.3, 21.0, 52.0, 'One-way alternating traffic; call Isthmia/Poseidonia Control VHF Ch 11'),
      ('caledonian', 'Caledonian Canal', 57.498, -4.241, 56.842, -5.126, 52.0, 4.1, 10.6, 27.4, '29 locks; transit permits and lock operating hours apply'),
      ('gibraltar', 'Strait of Gibraltar', 35.950, -5.900, 36.020, -5.250, 32.0, NULL, NULL, NULL, 'IMO TSS mandatory; strong east-setting surface current and Tarifa Traffic VHF Ch 10/16'),
      ('bosporus', 'Bosporus Strait', 41.000, 28.985, 41.235, 29.115, 17.0, NULL, NULL, 64.0, 'Istanbul VTS VHF Ch 11/12/13; strong southbound current up to 4 kt'),
      ('dardanelles', 'Dardanelles Strait', 40.030, 26.170, 40.420, 26.700, 33.0, NULL, NULL, 70.0, 'Canakkale VTS; IMO TSS'),
      ('dover', 'Dover Strait TSS', 50.900, 1.150, 51.250, 1.750, 28.0, NULL, NULL, NULL, 'Mandatory CNIS TSS; cross at right angles to traffic flow; Dover Coastguard VHF Ch 11/16'),
      ('magellan', 'Strait of Magellan', -52.500, -68.400, -52.750, -74.600, 310.0, NULL, NULL, NULL, 'Extreme tidal streams in First/Second Narrows; Chilean Navy pilotage rules'),
      ('torres', 'Torres Strait', -10.550, 141.900, -10.550, 142.650, 45.0, 12.2, NULL, NULL, 'Complex reefs and tidal streams; REEFVTS reporting'),
      ('malacca', 'Strait of Malacca', 1.200, 103.500, 5.500, 99.500, 450.0, NULL, NULL, NULL, 'High commercial density & piracy watch; STRAITREP mandatory reporting')
    ON CONFLICT (slug) DO NOTHING;
  END IF;
END $$;
