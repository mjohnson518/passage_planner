-- ============================================================================
-- Maritime gateways (ocean routing Phase 3, pulled forward per the 2026-07-10
-- resequencing note in OCEAN_ROUTING_REMEDIATION_PLAN §3 Phase 1)
--
-- Hand-curated paired entrance/exit portals (canals and strait assists) that
-- the maritime A* router (agents/route/src/maritime-router.ts) injects as
-- graph edges so water-only routing can thread canals the navigable-water
-- grid correctly shows as land (Panama isthmus, Suez, Kiel).
--
--   * Coordinates are HAND-CURATED, never geocoder-derived — live probes
--     proved the geocoder returns mid-canal segments and wrong continents
--     (plan §2.3). Treat edits as safety-reviewed data changes.
--   * max_draft_m gates edge injection: a vessel whose draft exceeds it is
--     NOT routed through the gateway (plan §2.3 draft filtering).
--   * transit_nm is the true transit distance used as the edge cost — the
--     entrance→exit great-circle understates a winding canal.
--   * kind: 'canal' = artificial waterway requiring transit formalities;
--     'strait-assist' = natural strait waypoint pair used to help the router
--     thread a narrow pass the grid resolution might otherwise pinch shut.
--
-- Consumed offline by scripts/build-nav-grid.mjs, which embeds these rows in
-- nav-grid-v1.meta.json so the router needs NO database access at runtime.
-- ============================================================================

-- Self-contained, matching the migration 013/023/026 pattern of inlining
-- required extensions (harmless if already present; this table is plain
-- lat/lon columns, but the routing stack around it assumes PostGIS).
CREATE EXTENSION IF NOT EXISTS postgis;

-- ----------------------------------------------------------------------------
-- maritime_gateways — paired entrance/exit portals with transit constraints
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.maritime_gateways (
  id            SERIAL PRIMARY KEY,
  -- Stable machine key ('panama', 'suez', ...) — seed idempotency + router
  -- references use this, never the display name.
  key           TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('canal', 'strait-assist')),
  entrance_lat  DOUBLE PRECISION NOT NULL,
  entrance_lon  DOUBLE PRECISION NOT NULL,
  exit_lat      DOUBLE PRECISION NOT NULL,
  exit_lon      DOUBLE PRECISION NOT NULL,
  -- Maximum permissible vessel draft through the gateway, metres. NULL means
  -- no published draft limit relevant at recreational/small-commercial scale.
  max_draft_m   DOUBLE PRECISION,
  -- True transit distance entrance→exit in nautical miles (edge cost).
  transit_nm    DOUBLE PRECISION,
  notes         TEXT
);

ALTER TABLE public.maritime_gateways ENABLE ROW LEVEL SECURITY;

-- Public reference data — readable by anyone (matches land_polygons /
-- restricted_areas posture). Only the service role writes; the permissive
-- write policies mirror migration 026's shape so plain PostgreSQL dev
-- containers (no Supabase roles) still work.
DROP POLICY IF EXISTS "Anyone can read maritime gateways"   ON public.maritime_gateways;
CREATE POLICY "Anyone can read maritime gateways" ON public.maritime_gateways
  FOR SELECT USING (true);

DROP POLICY IF EXISTS "Service can insert maritime gateways" ON public.maritime_gateways;
CREATE POLICY "Service can insert maritime gateways" ON public.maritime_gateways
  FOR INSERT WITH CHECK (true);
DROP POLICY IF EXISTS "Service can update maritime gateways" ON public.maritime_gateways;
CREATE POLICY "Service can update maritime gateways" ON public.maritime_gateways
  FOR UPDATE USING (true);
DROP POLICY IF EXISTS "Service can delete maritime gateways" ON public.maritime_gateways;
CREATE POLICY "Service can delete maritime gateways" ON public.maritime_gateways
  FOR DELETE USING (true);

COMMENT ON TABLE public.maritime_gateways IS
  'Hand-curated canal/strait portal pairs for the maritime router (plan §2.3). Never geocoder-derived. max_draft_m gates edge injection; transit_nm is the true edge cost. Embedded into nav-grid meta by scripts/build-nav-grid.mjs.';

-- ----------------------------------------------------------------------------
-- Seed data — idempotent (ON CONFLICT (key) DO NOTHING). Coordinates are the
-- customary pilot-boarding/breakwater approach positions, in open water on
-- the NE-10m coastline, NOT mid-canal points.
-- ----------------------------------------------------------------------------
INSERT INTO public.maritime_gateways
  (key, name, kind, entrance_lat, entrance_lon, exit_lat, exit_lon, max_draft_m, transit_nm, notes)
VALUES
  (
    'panama', 'Panama Canal', 'canal',
    9.36, -79.92,   -- Cristóbal breakwater (Atlantic/Caribbean side)
    8.93, -79.56,   -- Balboa anchorage (Pacific side)
    15.2, 40,
    'Pilotage compulsory; transit booking and admeasurement required. Atlantic entrance Cristóbal, Pacific exit Balboa.'
  ),
  (
    'suez', 'Suez Canal', 'canal',
    31.26, 32.31,   -- Port Said (Mediterranean side)
    29.93, 32.55,   -- Suez / Port Tewfik (Red Sea side)
    20.1, 105,
    'Convoy transit with compulsory pilotage; northbound/southbound convoys scheduled daily. Mediterranean entrance Port Said, Red Sea exit Suez.'
  ),
  (
    'kiel', 'Kiel Canal (Nord-Ostsee-Kanal)', 'canal',
    53.89, 9.13,    -- Brunsbüttel locks (Elbe/North Sea side)
    54.37, 10.15,   -- Kiel-Holtenau locks (Baltic side)
    9.5, 53,
    'Locks at both ends; small craft transit in daylight, pilotage above size thresholds. North Sea entrance Brunsbüttel, Baltic exit Kiel-Holtenau.'
  )
ON CONFLICT (key) DO NOTHING;
