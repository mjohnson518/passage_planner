-- ============================================================================
-- Land polygons + route land-crossing detection (ocean routing Phase 1, W1)
--
-- Data layer of the land-avoidance stack (OCEAN_ROUTING_REMEDIATION_PLAN §2.3):
--   land_polygons       — Natural Earth 1:10m land, ST_Subdivide'd to ≤256
--                         vertices per row so the GIST index stays selective.
--                         Loaded by scripts/load-land-polygons.mjs (idempotent
--                         per dataset_version).
--   route_crosses_land  — detection SQL used by LandQueryService: given a
--                         GeoJSON LineString or MultiLineString route, returns
--                         one row per contiguous land crossing with its length
--                         in nautical miles and a representative point, so the
--                         orchestrator can apply the graded policy (total
--                         >10 nm or any single crossing >5 nm ⇒
--                         ROUTE_INFEASIBLE; smaller clips ⇒ CRITICAL warning).
--
-- Resolution note: NE 10m ≈ ±1-2 km coastline fidelity — sufficient because
-- the product disclaims harbor pilotage; harbor-approach legs rely on the
-- bathymetry/port layer, not this.
-- ============================================================================

-- Self-contained, matching the migration 013/023 pattern of inlining required
-- extensions. PostGIS powers geography storage, GIST indexing and the
-- geodesic length math below.
CREATE EXTENSION IF NOT EXISTS postgis;

-- ----------------------------------------------------------------------------
-- land_polygons — subdivided Natural Earth land masses
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.land_polygons (
  id              BIGSERIAL PRIMARY KEY,
  -- e.g. 'ne_10m_v<sha12>' — lets the loader replace a dataset atomically and
  -- lets queries/audits state exactly which coastline snapshot was used.
  dataset_version TEXT NOT NULL,
  geom            GEOGRAPHY(MULTIPOLYGON, 4326) NOT NULL
);

CREATE INDEX IF NOT EXISTS land_polygons_geom_idx
  ON public.land_polygons USING GIST (geom);
CREATE INDEX IF NOT EXISTS land_polygons_dataset_version_idx
  ON public.land_polygons (dataset_version);

ALTER TABLE public.land_polygons ENABLE ROW LEVEL SECURITY;

-- Public reference data — readable by anyone (matches piracy_zones /
-- restricted_areas posture). Only the service role (loader script) writes;
-- on Supabase the service role bypasses RLS, so the write policies mirror
-- migration 013's permissive shape rather than naming a role that does not
-- exist on plain PostgreSQL dev containers.
DROP POLICY IF EXISTS "Anyone can read land polygons"   ON public.land_polygons;
CREATE POLICY "Anyone can read land polygons" ON public.land_polygons
  FOR SELECT USING (true);

DROP POLICY IF EXISTS "Service can insert land polygons" ON public.land_polygons;
CREATE POLICY "Service can insert land polygons" ON public.land_polygons
  FOR INSERT WITH CHECK (true);
DROP POLICY IF EXISTS "Service can update land polygons" ON public.land_polygons;
CREATE POLICY "Service can update land polygons" ON public.land_polygons
  FOR UPDATE USING (true);
DROP POLICY IF EXISTS "Service can delete land polygons" ON public.land_polygons;
CREATE POLICY "Service can delete land polygons" ON public.land_polygons
  FOR DELETE USING (true);

COMMENT ON TABLE public.land_polygons IS
  'Natural Earth land masses, ST_Subdivide''d to <=256 vertices per row for GIST efficiency. Loaded by scripts/load-land-polygons.mjs; versioned via dataset_version. Read-only reference data for route_crosses_land().';

-- ----------------------------------------------------------------------------
-- route_crosses_land — one row per contiguous land crossing along a route
--
-- Semantics (defensive, fail-loud — this feeds ROUTE_INFEASIBLE decisions):
--   * route_geojson must be a GeoJSON LineString or MultiLineString in
--     [lon, lat] order (EPSG:4326). Callers split at the antimeridian and
--     pass a MultiLineString so segment indices stay meaningful.
--   * segment_index is 0-based: 0 for a LineString; the part index for a
--     MultiLineString. Non-linear parts are ignored.
--   * Each input line is ST_Segmentize'd on the GEOGRAPHY type (25 km max
--     edge) BEFORE any planar math so the tested path follows the great
--     circle the geography index sees — otherwise a long chord evaluated in
--     planar lat/lon could miss land the geodesic crosses (false 'clear').
--   * Each densified line is then exploded into its 2-point chunks
--     (ST_DumpSegments) before the land join: a 25 km chunk only meets its
--     few local subdivided polygons via the GIST index, instead of the whole
--     route being re-intersected against every candidate polygon (measured
--     ~70x faster on a Lisbon->LA continent crossing: ~1 s -> ~15 ms).
--   * Intersection pieces from adjacent chunks/land rows are unioned and
--     line-merged back into contiguous crossings, then measured geodesically
--     (ST_Length on geography, / 1852 => nm). ST_PointOnSurface gives a
--     representative point ON the crossing for warning copy ("crosses land
--     near 46.6N 26.3W").
--   * min_report_nm (default 0.05 nm ≈ 93 m) drops degenerate slivers from
--     polygon-edge tangencies; keep it well below the 5 nm policy threshold.
--   * An empty result means "no crossing detected", never "check failed" —
--     invalid GeoJSON raises an error, which LandQueryService must surface
--     as landCheck:'unchecked' + loud warning, never a false 'clear'.
--
-- Mirrors migration 014 (hazards_along_route): LANGUAGE sql, STABLE, no
-- SECURITY DEFINER (land_polygons is anyone-read, so invoker rights suffice).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.route_crosses_land(
  route_geojson TEXT,
  min_report_nm DOUBLE PRECISION DEFAULT 0.05
)
RETURNS TABLE (
  segment_index INT,
  crossing_length_nm DOUBLE PRECISION,
  sample_lat DOUBLE PRECISION,
  sample_lon DOUBLE PRECISION
)
LANGUAGE sql
STABLE
-- JIT off: the set-returning ST_Dump/ST_DumpSegments defaults inflate row
-- estimates (~5000) past jit_above_cost, so every call would pay ~100 ms of
-- JIT compilation for a query that executes in ~10 ms. The SET clause also
-- (intentionally) prevents inlining, keeping the GUC scoped to this function.
SET jit = off
AS $$
  WITH input AS (
    SELECT ST_SetSRID(ST_GeomFromGeoJSON(route_geojson), 4326) AS route
  ),
  segments AS (
    -- One row per LineString part. ST_Dump paths are empty for a bare
    -- LineString (=> segment 0) and 1-based for MultiLineString parts.
    SELECT
      (COALESCE((d.path)[1], 1) - 1)::INT AS seg_idx,
      -- Densify along the geodesic (25 km) so planar intersection below
      -- follows the same great-circle path geography operators use.
      ST_Segmentize(d.geom::geography, 25000.0)::geometry AS line
    FROM input i, LATERAL ST_Dump(i.route) d
    WHERE GeometryType(d.geom) = 'LINESTRING'
  ),
  chunks AS (
    -- Explode into 2-point chunks so the spatial join below stays local:
    -- each ~25 km chunk touches only its nearby land rows.
    SELECT
      s.seg_idx,
      (ST_DumpSegments(s.line)).geom AS chunk
    FROM segments s
  ),
  pieces AS (
    -- GIST-accelerated candidate filter in geography (geodesic), then exact
    -- clipping in planar 4326 — safe because chunks are already densified
    -- along the geodesic and only ~25 km long.
    SELECT
      c.seg_idx,
      ST_Intersection(c.chunk, l.geom::geometry) AS piece
    FROM chunks c
    JOIN public.land_polygons l
      ON ST_Intersects(l.geom, c.chunk::geography)
  ),
  crossings AS (
    -- Adjacent chunks and subdivided land rows fragment one physical
    -- crossing into many pieces; union + line-merge stitches them back into
    -- contiguous crossings. CollectionExtract(_, 2) keeps linework only
    -- (tangent touches yield points, which are not crossings).
    SELECT
      p.seg_idx,
      (ST_Dump(
        ST_LineMerge(
          ST_UnaryUnion(
            ST_CollectionExtract(ST_Collect(p.piece), 2)
          )
        )
      )).geom AS crossing
    FROM pieces p
    GROUP BY p.seg_idx
  )
  SELECT
    c.seg_idx AS segment_index,
    (ST_Length(c.crossing::geography) / 1852.0) AS crossing_length_nm,
    ST_Y(ST_PointOnSurface(c.crossing)) AS sample_lat,
    ST_X(ST_PointOnSurface(c.crossing)) AS sample_lon
  FROM crossings c
  WHERE NOT ST_IsEmpty(c.crossing)
    AND (ST_Length(c.crossing::geography) / 1852.0) >= min_report_nm
  ORDER BY segment_index ASC, crossing_length_nm DESC;
$$;

COMMENT ON FUNCTION public.route_crosses_land(TEXT, DOUBLE PRECISION) IS
  'Detects land crossings for a GeoJSON (Multi)LineString route ([lon,lat] order). One row per contiguous crossing: 0-based segment index, geodesic length in nm, representative point. Empty result = no crossing; errors must be treated as unchecked, never clear.';

-- Read-only over anyone-readable data; grant broadly like hazards_along_route
-- so the frontend could call it via supabase.rpc(...) if ever needed.
GRANT EXECUTE ON FUNCTION public.route_crosses_land(TEXT, DOUBLE PRECISION)
  TO PUBLIC;
