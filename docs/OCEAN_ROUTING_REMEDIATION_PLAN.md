# Ocean Routing Remediation Plan v2 — Circumnavigation-Grade Passages, Real Waypoints, Real Land Avoidance

**Status:** Proposed (v2 — supersedes v1 of 2026-07-08) · **Owner:** Routing/Safety · **Revised:** 2026-07-08
**Evidence base:** 198-agent end-to-end platform audit + 8-subsystem deep audit + 3 architecture investigations, all against the **live running stack**, with adversarial verification of findings. Every current-state claim below carries `file:line` and/or live-probe evidence.

**Goal:** A mariner can plan any passage — a coastal hop, Lisbon→LA via the Panama Canal, or a **full circumnavigation returning to the departure port** — with an unlimited number of _real, coordinate-bearing_ waypoints. The plan is geometrically navigable (never over land), time-honest (never presents forecast-grade confidence beyond the real forecast horizon), and numerically trustworthy end to end (ETAs, reserves, risk verdicts, tides, and exports all derived from the same consistent model).

---

## 0. Non-negotiable invariants

These are design invariants, not features. Any phase that violates one does not ship.

1. **Never present a route that crosses land as navigable.** A route the engine cannot make water-only returns `ROUTE_INFEASIBLE` — never a silent straight-line fallback (today's behavior at `SimpleOrchestrator.ts:349-363`).
2. **Never present forecast-grade confidence beyond the forecast horizon.** Live-verified ceilings: NOAA ≈ 7 days (US boxes only, `NOAAWeatherService.ts:252`), Open-Meteo wind = 16 days (17 → HTTP 400, live-verified), **Open-Meteo waves = 10 days** (days 11-16 return silent nulls, live-verified — and `OpenMeteoWeatherService.ts:241` currently maps null→`0` which would fabricate flat calm). Beyond horizon = labeled climatology or explicit "no data", never extrapolation.
3. **One verdict, coherent everywhere.** Today one payload simultaneously says `status=SAFETY_WARNING`, `summary.safetyDecision=NO-GO`, and `riskScore=CAUTION 71` (live-verified). The three severity systems must be forced coherent; a plan that says "DO NOT depart" in a warning can never stamp GO.
4. **Fail loud, degrade honestly.** Any sampling cap, truncation (float plan `slice(0,12)`, share `slice(0,50)`), timeout fallback (endpoints-only safety pass), or missing dataset must be visible in the plan output, not silent.

**Physics bound (product must say this):** no vendor has a wind forecast for day 30 of a passage. "Completely accurate" for multi-week legs means: exact geometry, honest per-leg ETAs with uncertainty windows, forecast where forecasts exist, labeled climatology where they don't, and a rolling re-planning loop underway (the existing R4 drift-monitor cron is the refresh mechanism). That is the achievable, safe interpretation — and it must be communicated in-product.

---

## 1. Current state — what the audits proved

### 1.1 Waypoints are a dead control at three independent layers

- UI collects **name-only** waypoints; `Waypoint = {id, name, lat?, lng?}` — lat/lng never populated (`planner-form-types.ts:1-6`; `usePlannerState.ts:317-341`); rows are plain `<Input>`s, no PortSelector, no coordinates (`RouteTabPanel.tsx:117-128`).
- `planRequest` omits `formData.waypoints` entirely (`usePlannerState.ts:385-409`); `PassagePlanningRequest` has no waypoints member (`passagePlanningService.ts:35-67`).
- Backend Zod schema has no waypoints field (`SimpleOrchestrator.ts:2739-2772`); orchestrator hardcodes a 2-point route call (`:336-342`) and a 2-point safety list (`:437-446`).
- The route agent's `calculate_route` accepts no waypoints (`agents/route/src/index.ts:61-85`); `optimize_waypoints` **does** chain N points (`:315-326`) but is never called in production and has two bugs: per-leg ETAs restart at `now` per segment, and mixed point shapes (`{lat,lon}` vs `{latitude,longitude}`).

### 1.2 No land awareness anywhere in production

- `RoutingEngine` is validated GC/rhumb math only (loxodrome via isometric latitude, antimeridian guards — distance accuracy live-verified <0.5% on 1,800-5,000 nm routes) with zero land logic (`routing-engine.ts:402-450`).
- Live: direct Lisbon→LA returns 51 waypoints marching across Quebec, Lake Superior, the Rockies, and Arizona as a "valid" 35-day passage, risk 72/CAUTION.
- The only avoidance algorithm in the repo is the quarantined legacy `RouteAgent.ts calculateDetour` (`:380-458`) — real (offset-and-verify, fails closed) but unwired, single-obstacle-only, no land data source.
- No coastline/landmask dataset exists anywhere (repo-wide search: zero `.geojson`, no GSHHG/Natural Earth/OSM). PostGIS 3.3 **is** enabled with a proven `ST_DWithin` route-query pattern (`014_hazards_along_route.sql:16-56` + `HazardQueryService.ts`); pgRouting is **not** available (not in `postgis/postgis:15-3.3`, not in Supabase's allowlist) — avoidance must be app-level.

### 1.3 Time is broken before distance is: the departure-time defect chain

- The form's required departure picker value is **never sent** (`usePlannerState.ts:385-409`); the orchestrator never passes `departureTime` to `calculate_route` (`:336-342`), so **every waypoint ETA is computed from `now`** and frozen into an hour-bucketed route cache (`agents/route/src/index.ts:184-187`).
- Weather/tides are fetched for a window anchored at **today**: live probe showed forecast periods `today 00:00Z → +72h` for a departure 2 days out — only ~15 h of the passage covered, no warning. Tide window is hardcoded `[departure, now()+7d]` (`SimpleOrchestrator.ts:404,422`) — arrival tides describe the wrong week on any passage >7 days.
- The UI then labels `periods[0]` (today) as "Departure" conditions (`SimpleOrchestrator.ts:3123-3124`).

### 1.4 The verdict layer is anti-conservative (E2E audit top risks #1-#3)

- **Risk score is blind to grounding:** live GO-86 beside "CRITICAL: Vessel will ground — DO NOT PROCEED". `buildRiskInput` reads a `clearanceFt` no producer sets (`SimpleOrchestrator.ts:2473-2477`); `shallow_water` isn't in the hazard mapping; grounding isn't a hard fail (`risk-score.ts:378-385,443-465`).
- **Reserves category is dead code:** `plan.fuelWater` is never assigned server-side, so the 30%-reserve hard-fail can never fire; live plan carried "CRITICAL: Insufficient fuel… DO NOT depart" **and** `riskScore GO 85` simultaneously (`SimpleOrchestrator.ts:2486-2491`).
- **Stale gate measures the wrong clock:** rejects on NOAA model-issuance age (routinely 2-5 h) instead of fetch age → false "DATA REJECTED / NO-GO" on essentially every US plan (`SimpleOrchestrator.ts:1452-1468`, `risk-score.ts:144-148`) while **false grounding criticals** from land-geocoded endpoints (`BathymetryService.ts:287`, `agents/safety/src/index.ts:741-752`) flood every plan — alarm fatigue destroying the NO-GO signal.
- **Tidal subsystem is 100% inoperative:** `NOAATidalService.ts:632` filters `s.tidal === "true"` but NOAA returns boolean `true` — zero stations ever load (live: 237 boolean-true stations, 0 string matches), empty result cached 30 days. Even fixed, currents can't populate: the agent queries `currents_predictions` with **tide**-station IDs, a disjoint namespace — live NOAA rejects a valid Boston tide station with "Wrong Station ID" and the error is swallowed to `[]` (`agents/tidal/src/index.ts:381-385`, `NOAATidalService.ts:463-499`). And the adjustment model applies one scalar max-current as head-on adverse over the whole route, direction parsed but unused (`SimpleOrchestrator.ts:1960-1988`).
- **No ocean-current data exists at all** (repo-wide grep for OSCAR/RTOFS/HYCOM/CMEMS/pilot chart/gyre: zero) — ±0.5-2.5 kt sustained currents are invisible to any multi-week ETA.

### 1.5 Long-passage math and payloads don't scale

- **Fuel model assumes motoring 100% of the passage** (`fuelRatePerHour × raw duration`, no sail/motor distinction, `SimpleOrchestrator.ts:991-1008`): live sailboat plan with a 300 L tank got "🔴 DO NOT depart" demanding 1,540 L; a 25,000 nm sail circumnavigation would "require" ~13,500 L. Reserve math also uses the **unbuffered** duration while the plan's own ETA uses buffered — reserves validated against a passage 20% shorter than the plan asserts (`:992` vs `:1047,1184`).
- **Watch schedule materializes one row per 4 h watch, uncapped**, from buffered duration (`:1805-1904`): live 20-day plan = 143 rows ≈ 26 KB; a 160-day passage ⇒ ~1,152 rows ≈ 208 KB of repeating "Crew 1/2/3".
- **ETA is a single flat ×1.2 point estimate** with no cap, floor, or uncertainty window (`:1035-1045`, `safety-thresholds.ts:24`) — a 160-day passage gets exactly +32 days as one confident timestamp.
- **Payload/limits:** 158.7 KB at 48 wp/4,625 nm (live), doubled by the WS `planning_completed` broadcast; global `express.json({limit:'1mb'})` (`:3791`) 413s big saves as an **HTML stack-trace page** the UI misreports as "Sign in to enable history" (`RouteVisualizationCard.tsx:88-92`); passages live **only in Redis** (365-day TTL, 100-item cap, `z.unknown()` payload, `:5201-5255`); `GET /api/passages` returns up to 100 **full** blobs.
- **Client aborts at 30 s while server worst-case is 60 s+** (30 s parallel + 30 s two-pass + unbounded brief re-issue, `:333,773,816-832`; `passagePlanningService.ts:19`); progress = exactly 3 WS events; the frontend's `agent_active` handler is dead code (`usePlannerState.ts:289-291`). The two-pass full-route safety check **silently** falls back to endpoints-only on timeout (`:793-798`). No monthly quota is checked or recorded anywhere (`FeatureGate` imported by zero files).
- **Delivery bug:** WS `planning_completed` broadcasts the **raw** internal plan shape, which the results renderer crashes on (`SimpleOrchestrator.ts:1396-1403` + `usePlannerState.ts:292-295`); compare flow picks `candidate.plan` (raw) over `candidate.analysis` — same crash (`:4052-4056`).

### 1.6 Frontend map & display can't show what we'll build

- Polyline = raw `L.latLng` per waypoint, **no longitude unwrapping** — an antimeridian crossing (engine output verified correct: +178.4→−179.9) renders as a line slashing across the world map; `fitBounds` degenerates to whole-world; center midpoint is wrong across the dateline (`RouteMap.tsx:144-147,187-198`; `RouteVisualizationCard.tsx:227-230`).
- One DOM divIcon marker + popup **per waypoint**, full teardown/rebuild per prop change, no decimation/canvas — degrades in the low hundreds (`RouteMap.tsx:128-184`).
- Straight Mercator segments (no geodesic densification) visibly diverge from the true GC track at high latitudes.
- Weather/Tidal cards hardcode a 2-column departure/destination layout; **no waypoint table exists anywhere in results**; the service worker refuses cross-origin tile caching (`sw.js:73-78`) so offline chart display is structurally zero.

### 1.7 Geocoding & gateway data aren't router-ready

- Live probes: "Strait of Gibraltar" → mid-strait water ✓; "Panama Canal"/"Suez Canal" → mid-canal segments (not entrance pairs); **"Cape Horn" → Cape Horn, California** (real cape ranked 6th, invisible at default limit 5; wrong set now cached 7 days); city results are land centroids; feature codes `MT`/`PPL` pass unfiltered; no water/land validation exists anywhere in the geocode path (`GeocodingService.ts:85-89,151-201`).
- Port DB = 97 ports, schema rich enough to seed gateways, but **zero** Panama/Suez/Galapagos/Marquesas/Red Sea entries; not exposed via any HTTP endpoint; frontend keeps a divergent hardcoded 47-port copy (`portDatabase.ts`, `globalPorts.ts`, `PortSelector.tsx:36-174`).
- Nominatim: per-request fallback with no server-side 1 req/s aggregate throttle; reverse path bypasses the circuit breaker — a waypoint editor multiplying geocode volume risks a ToS ban.

### 1.8 Status plumbing (what `ROUTE_INFEASIBLE` must touch)

- `PLAN_STATUS` defined in shared (`safety-thresholds.ts:28-35`) **and hand-duplicated** in the frontend (`passagePlanningService.ts:75-79`); banner rendering is non-exhaustive `===` checks — an unknown status renders **no banner at all** (`PlannerSafetyBanners.tsx:13-78`).
- Status assigned in exactly one ternary (`SimpleOrchestrator.ts:1108-1114`). Route failure **never** produces an error status (silent straight-line fallback). Compare ranking consults only `riskScore` — an infeasible candidate could win "best window" (`:2318-2351`). `toast.success` + analytics fire on every 200 regardless of status (`usePlannerState.ts:457`). Float plans/share links/exports omit `status` entirely (`ShareService.ts:263-346`).
- Early-exit points mapped: infeasibility knowable at the routeData unwrap (`:759-761`); skippable downstream: two-pass safety (`:767-799`), brief re-issue (`:815-838`), risk score (`:1232`), crew certs (`:1249`), broadcast (`:1396`). Long-term: hoist routing ahead of the weather/tidal/port `Promise.all` (`:718-744`) so doomed requests never burn the API budget.

### 1.9 What already works (build on it, don't rebuild it)

- GC/loxodrome math exact (<0.5% live), antimeridian-safe. `optimize_waypoints` N-point chaining exists. Two-pass safety already accepts >2 waypoints. Coverage code normalizes both point shapes (`:1068-1074`).
- Open-Meteo serves **real global marine data** — live mid-Atlantic (25°N, 45°W) returned 72 h of real wind/wave; multi-model (GFS/ECMWF/ICON + wave models) verified 100% non-null mid-ocean.
- Agent-layer weather hygiene is exemplary (worst-case wind parse, gust flags, NaN-not-North direction). Emergency harbors at 25/50/75% work. Share redaction is leak-free (verified). RTZ/OpenCPN exporters are already N-waypoint generic. The PostGIS `ST_DWithin` pattern and migration conventions are proven. PortSelector is a reusable geocoding autocomplete. The R4 drift-monitor cron (6 h re-score) is the natural rolling-refresh vehicle for long passages.

---

## 2. Target architecture

### 2.1 Route model v2 — legs as the first-class unit

```ts
// shared/src/types/route-v2.ts
export interface RoutePoint {
  latitude: number;
  longitude: number;
  name?: string;
  kind:
    | "departure"
    | "user-waypoint"
    | "computed-waypoint"
    | "gateway"
    | "destination";
}

export interface Leg {
  index: number;
  from: RoutePoint;
  to: RoutePoint;
  waypoints: Waypoint[]; // engine-generated, ≤100nm spacing (existing engine interval)
  distanceNm: number;
  type: "great_circle" | "rhumb_line";
  etaStart: string;
  etaEnd: string; // ISO, chained from requested departure — never "now"
  etaWindow: { earliest: string; latest: string }; // per-leg buffered bounds
  forecastCoverage: number; // 0..1 — fraction of leg time inside provider horizon
  weatherSource: "forecast" | "climatology" | "none";
  currentAdjustmentKt?: number; // signed along-track component (Phase 4)
  landCheck: "clear" | "crossing" | "unchecked";
}

export interface RouteV2 {
  legs: Leg[];
  totalDistanceNm: number; // Σ legs — must equal Σ within 0.1nm (invariant test)
  waypoints: Waypoint[]; // flattened, continuous cumulative distance + ETA (back-compat)
  isLoop: boolean; // circumnavigation: departure == destination && legs ≥ 2
  crossesAntimeridian: boolean;
  routingMode: "direct" | "auto-avoid";
  infeasible?: {
    legIndex: number;
    reason: string;
    crossingSegments?: [RoutePoint, RoutePoint][];
  };
}
```

Per-leg is what makes everything downstream honest: ETAs, weather sampling, safety scans, reserve checks (reprovisioning ports reset tank state), risk scoring, and rendering all iterate legs.

### 2.2 Request schema v2 (verbatim addition to `PassageRequestSchema`, `SimpleOrchestrator.ts:2739`)

```ts
waypoints: z.array(z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  name: z.string().max(200).optional(),
})).max(200).optional(),           // hard cap 200 user waypoints; engine densifies beyond that
routing: z.enum(['direct', 'auto-avoid']).default('direct'),
departure.time: /* replace z.string().max(100) with */ z.string().datetime()  // fixes the "any string 500s the plan" hole (:2744)
```

`departure == destination` becomes **valid iff `waypoints.length ≥ 1`** (loop route); with zero waypoints it's rejected with an actionable message (today it returns a degenerate 0 nm plan, live-verified). "Unlimited" is delivered as: 200 user waypoints (hard cap, clear error) × engine densification to ≤100 nm spacing ⇒ ~600+ effective route points on a circumnavigation, streamed and virtualized end-to-end. RTZ/OpenCPN take that unbounded; Garmin GPX splits at its real ~250-point device limit (§5, Phase 5).

### 2.3 Land avoidance stack (three cooperating layers)

1. **Data (migration 026):** `land_polygons(geom geography(MULTIPOLYGON,4326))`, Natural Earth 1:10m land (public domain), `ST_Subdivide`(max 256 vertices) for GIST efficiency; loader script `scripts/load-land-polygons.ts`. Resolution note: NE 10m ≈ ±1-2 km coastline fidelity — sufficient because the product already disclaims harbor pilotage; harbor-approach legs rely on the existing bathymetry/port layer, not this.
2. **Detection (SQL + service):** `route_crosses_land(geojson_linestring)` returning crossing segment indices — clone of `hazards_along_route` (`014`) using `ST_Intersects`; `LandQueryService.ts` clones `HazardQueryService.ts` (LineString build, statement timeout, fail-safe degrade → `landCheck:'unchecked'` + loud warning, never a false 'clear'). Antimeridian: split the LineString at ±180 before the query (PostGIS geography handles it, but split keeps segment indices meaningful).
3. **Avoidance (app-level A\*, `agents/route/src/maritime-router.ts`):**
   - **Graph:** offline-built global navigable-water grid, base 0.5° (721×361 ≈ 260k cells; 1 bit/cell water mask ≈ 33 KB — trivially cacheable in Redis + bundled static asset), refined 0.1° within 2° of any coastline (~2-3 MB). Built by `scripts/build-nav-grid.ts` from `land_polygons` (`ST_Intersects` per cell), versioned (`navgrid:v1:<sha>`).
   - **Topology:** longitude column 0 adjoins column N−1 (**wraparound — this is what makes circumnavigation routable**); polar caps ≥85° masked non-navigable (no commercial sail routing there; avoids grid singularity).
   - **Search:** A\* with 16-connectivity, great-circle edge costs (reuse `RoutingEngine.calculateDistance`), admissible GC heuristic. Cost modifiers: +∞ land, configurable penalty within 10 nm of coast (prefer offing), gateway edges (below) at true transit distance.
   - **Gateways (migration 026b `maritime_gateways`):** hand-curated paired entrance/exit portals with transit constraints `{name, entrance geography(POINT), exit geography(POINT), maxDraftM, airDraftM?, pilotage bool, notes}` — Panama (Cristóbal 9.36,−79.92 ↔ Balboa 8.93,−79.56), Suez (Port Said 31.26,32.31 ↔ Suez 29.93,32.55), Gibraltar, Torres, Malacca, Kiel, Magellan, plus rounding waypoints for Cape Horn (−55.98,−67.29) and Good Hope. **Never geocoder-derived** — live probes proved the geocoder returns mid-canal segments and wrong continents. Injected as graph edges; vessel draft > `maxDraftM` removes the edge (a >18 m-draft vessel can't route via Panama).
   - **Output:** Douglas-Peucker-simplified turn points (tolerance ~5 nm oceanic / 1 nm coastal) → fed into the multi-leg engine as `kind:'computed-waypoint'` → **final route re-verified by layer 2** (belt-and-braces: A\* on a coarse grid can clip a headland the polygon check catches).
   - **Budget:** A\* on 260k+refined cells completes in tens of ms–low seconds; the plan pipeline gets a distance-scaled routing budget (Phase 5's async job model absorbs worst cases). Router failure/timeout → `ROUTE_INFEASIBLE`, never a fallback line (Invariant 1).

### 2.4 Time-aligned weather model

- **Sampling:** points every ~200 nm or 24 h along each leg (whichever is denser), spatially deduplicated to a 0.5° cell + nearest-forecast-hour key. A 25,000 nm circumnavigation ⇒ ~125 samples; with dedup + the existing 1 h Redis weather cache (`NOAAWeatherService.ts:155,282`), marginal API cost is bounded (Open-Meteo is keyless; NOAA only fires inside its 6 coverage boxes, `GlobalWeatherService.ts:35-58`).
- **Time alignment:** each sample is evaluated at `ETA(point)` — index into hourly periods at the nearest hour — not at "today" (`extractWeatherLocation` misuse of `periods[0]`, `:3123-3124`, dies here).
- **Horizon honesty:** per-provider ceilings (NOAA 7 d / OM wind 16 d / OM waves 10 d) recorded per sample → `leg.forecastCoverage`; wave nulls finite-gated (fix `?? 0` at `OpenMeteoWeatherService.ts:241` **before** raising `forecast_days`, or days 11-16 render flat calm). `days` param becomes `clamp(ceil(hoursToDeparture/24 + durationHr/24)+1, 3, 16)` replacing hardcoded `days:3` (`:369,386`).
- **Beyond horizon → climatology (Phase 4):** migration 027 `climatology_cells` — monthly 1° cells `{month, windRose (16-dir % + mean kt), meanCurrentSetDeg, meanCurrentDriftKt, galePct, tcRisk}` sourced from NOAA pilot-chart/COADS derivatives (US-gov public domain; ERA5-derived monthly normals as fallback — Copernicus license permits redistribution with attribution; **licensing spike is a Phase-1 deliverable so Phase 4 can't be blocked**). Every sample tagged `forecast | climatology | none`; risk-score weather category forced to CAUTION-with-disclaimer when `forecastCoverageFraction < 0.8` (per deep-audit rec, hooks at `buildRiskInput` `:2364-2495` + `risk-score.ts` `RiskInput.weather` → per-leg array).
- **Multi-model:** extend R1 disagreement (verified global, non-null mid-ocean) from departure-only/5-day/Premium to sampled points at ETA within horizon; un-gate from Premium for passages >3 days per the existing safety-floor override precedent (R2/R4/F4).
- **Swell:** surface `swell_wave_height/period` + `wind_wave_height` — already fetched, currently discarded (`OpenMeteoWeatherService.ts:174-184` vs `:238-245`).

### 2.5 Currents & tides for long passages

- **Ocean currents (climatology-grade, Phase 4):** from `climatology_cells` mean set/drift, compute the **along-track component per leg** (vector projection onto leg bearing — direction data finally used) → `leg.currentAdjustmentKt`, replacing the whole-route scalar worst-case (`:1960-1988`). Label clearly: "mean seasonal current — actual may vary ±100%". Optional later tier: near-real-time OSCAR/CMEMS.
- **Tidal fixes (Phase 0):** boolean filter one-liner (`NOAATidalService.ts:632`) + never-cache-empty + flush `tidal:*` on deploy (poisoned entries outlive the code fix); add **current-station discovery** (`mdapi type=currentpredictions`) instead of reusing tide-station IDs; tide window per-point at ETA (`[eta−1d, eta+2d]`) replacing `now()+7d` (`:404,422`). Tides remain endpoint+gateway-relevant (coastal); mid-ocean legs get currents, not tides.

### 2.6 Status & verdict coherence

- Add `ROUTE_INFEASIBLE` to shared `PLAN_STATUS` (`safety-thresholds.ts:28-35`) and **make the frontend import the shared type**, deleting the hand-copied union (`passagePlanningService.ts:75-79`).
- Precedence: `ROUTE_INFEASIBLE > SAFETY_UNVERIFIED > SAFETY_WARNING > COVERAGE_LIMITED > OK` (`:1108-1114`).
- Detection immediately after routeData unwrap (`:759-761`); on infeasible: skip two-pass safety, brief re-issue, risk score, crew certs; return minimal plan `{status, routeFailure, warnings}`; **delete the straight-line fallback** (`:349-363`) for routes beyond trivial length. Longer-term: hoist routing ahead of the `Promise.all` so doomed circumnavigation requests don't burn 12 agents' API budget.
- Coherence enforcement: `mapPlanToAnalyzeResponse` forces `safetyDecision='NO-GO'`/`suitableForPassage=false` on infeasible; `computeRiskScore` gains hard-fails for grounding + infeasible + reserves (once `plan.fuelWater` exists); compare ranking excludes infeasible candidates (`:2318-2351`); `toast.success`/analytics gate on status (`usePlannerState.ts:457`); float-plan/share/export **block or watermark** infeasible plans and carry `status` in the share allow-list. HTTP contract: **200 + status** (matches the existing fail-closed pattern; the frontend turns non-200 into a transient toast with zero persistent UI).
- Frontend: `ROUTE_INFEASIBLE` branch in `PlannerSafetyBanners` reusing the red `role=alert` pattern; `PlannerResults` suppresses GO-looking cards + export/save actions under an infeasible banner; make banner rendering exhaustive (default-case fallback banner for unknown status — never silently nothing).

---

## 3. Phased implementation

Safety-first ordering. Each phase ships independently behind `ROUTING_V2` where marked.

---

### Phase 0 — Foundation of truth (correctness hotfixes the rest builds on)

_Nothing here is new architecture — these are small, live-verified defects that make today's plans dishonest and would poison every later phase. Target: 1-1.5 weeks, ship to all users._

**P0.1 Departure time end-to-end** — send `time: formData.departureDate.toISOString()` in `planRequest.departure` (`usePlannerState.ts:385-409`); tighten schema to `z.string().datetime()` (`:2744`); pass `departureTime: request.departure.time` into `calculate_route` (`:336-342`) so ETAs chain from departure AND the route cache buckets on departure-hour not wall-clock (`agents/route/src/index.ts:184-187`); select the forecast period nearest departure instead of `periods[0]` (`:3123-3124`); derive weather `days` from passage duration (`:369,386`, clamp 3..16); tide window per ETA (`:404,422`). Reject past departures and dep==dest-without-waypoints in `validatePassageRequest` (`:3837`) with actionable errors.
**P0.2 Tidal resurrection** — boolean filter fix + never-cache-empty + `tidal:*` cache flush + current-station discovery via `mdapi type=currentpredictions` (§2.5). Regression test pinning the live NOAA payload shape.
**P0.3 Verdict integrity** — wire depth into risk: populate `riskInput.depth.clearanceFt` from the safety agent's min-clearance; add `shallow_water` to hazard mapping; grounding = hard fail (`:2473-2477`, `risk-score.ts:378-385`). Populate `plan.fuelWater` server-side before `buildRiskInput` (`:1226-1233`) so the reserves hard-fail stops being dead code. Fix the stale gate to fetch-age (plumb `fetchedAt`; keep model-run age as a transparency note). Return distinct "no bathymetry data" vs "0 ft depth" (`BathymetryService.ts:287`) killing the false grounding criticals. Dedupe `summary.warnings` (live: 26 items, 17 unique, one ×7).
**P0.4 Delivery + reserve sanity** — broadcast the mapped shape (or planningId only) in `planning_completed` (`:1396-1403`) and switch compare to `candidate.analysis` (`:4052-4056`) — un-crash results. Reserve math: use **buffered** duration for fuel & water (`:992`); sail vessels get a motoring-fraction model (default 30% of hours, user-overridable, assumption printed in the warning) instead of motoring-100% (`:991-1008`).
**Acceptance:** a plan for a departure 2 days out shows departure-day forecasts and station tides (US); no false "DATA REJECTED"/grounding criticals on a clean harbor-to-harbor run; a genuine grounding or empty-tank hard-fails to NO-GO; results render from the WS event; Boston→Portland golden values locked in tests.

---

### Phase 1 — Land data, detection & `ROUTE_INFEASIBLE`

_The safety net that everything else assumes. ~1.5-2 weeks. Ships to all users._

1. Migration `026_land_polygons.sql` + loader (`scripts/load-land-polygons.ts`: NE 10m → `ST_Subdivide` ≤256 vtx → insert; idempotent, Supabase-safe per `023` conventions) + `route_crosses_land()` SQL (clone `014`) + `LandQueryService.ts` (clone `HazardQueryService.ts`; antimeridian split; fail-safe → `'unchecked'` + loud warning).
2. Status plumbing exactly per §2.6 (shared enum, precedence, early-exit at `:759-761`, fallback deletion at `:349-363`, coherence forcing, frontend banner + suppression + toast/analytics gating, export/share/float-plan guards).
3. Run detection on every plan (direct mode included) — the LineString of all leg waypoints, one GIST query (~ms; timeout-guarded).
   **Graded policy (decided 2026-07-10):** total land intersection > 10 nm OR any single crossing > 5 nm ⇒ `ROUTE_INFEASIBLE`; smaller clips (coastal headlands, geocoded-city endpoints at NE-10m ±1-2 km fidelity) ⇒ CRITICAL clip warning naming the location + `SAFETY_WARNING`, plan still produced; endpoint inside a land polygon ⇒ "coordinate appears to be on land — verify position" warning. Rationale: coastal GC routes legitimately clip headlands until waypoint editing (Phase 2) and auto-avoid (Phase 3) ship; blunt flagging would brick every coastal passage. Invariant 1's fail-loud is satisfied by the CRITICAL warning; continent-scale crossings can never pass.
   **Resequencing (decided 2026-07-10, product owner):** shipping Phase 1 alone made honest-but-blocked the answer for common coastal city pairs (Boston→Portland genuinely crosses 25 nm of Cape Ann landmass as a straight line). Product requirement: the platform must _route around_ land, not refuse — `ROUTE_INFEASIBLE` is never an acceptable answer to a normal passage request. Therefore Phase 3's core (nav grid + A\* + gateways + endpoint water-snap + verify-and-repair) is pulled forward, ahead of the Phase 2 waypoint-editor UI, and `routing: 'auto-avoid'` becomes the DEFAULT. `ROUTE_INFEASIBLE` is demoted to (a) input validation ("departure appears to be far inland — no navigable water within 150 nm") and (b) rare internal router failure, logged and alerting — both with actionable messages.
4. Per-leg coverage assessment replaces the endpoints-only checks (frontend `usePlannerState.ts:362-378`, backend `:1057-1077`); frontend imports shared coverage (kills the `frontend/lib/coverage.ts` drift copy).
5. **Deliverable spike:** climatology licensing decision (pilot-chart/COADS vs ERA5 normals) — documented, so Phase 4 is unblocked.
   **Acceptance:** direct Lisbon→LA returns `ROUTE_INFEASIBLE` naming the crossing legs, no ETA/risk score/exports, red blocking banner; Lisbon→Panama (all-water) passes clean; a plan with land-check DB failure shows `'unchecked'` + warning, never false-clear. Golden: known over-land GC always flagged; antimeridian-crossing water route never false-flagged.

---

### Phase 2 — Real waypoints end-to-end (multi-leg engine + editor)

_The explicit user ask. ~2-2.5 weeks. `ROUTING_V2` flag._

**Backend/engine:**

1. Schema v2 (§2.2). Loop-route validation (dep==dest ⇒ ≥1 waypoint).
2. `calculate_route` accepts `waypoints[]` + `departureTime`; builds `orderedPoints = [departure, ...waypoints, destination]`; legs via `RoutingEngine.calculateOptimalRoute` per pair with a **running departure clock** (fixes the per-leg ETA reset in `optimize_waypoints:315-326`); one canonical point shape (`{latitude, longitude}` — the request shape; engine adapters convert); returns `RouteV2` (§2.1) with back-compat flattened `waypoints`/`totalDistance`.
3. Orchestrator: pass `request.waypoints` + time into the route call; feed the **full** flattened list to two-pass safety (already >2-capable, `:766-799`) — chunk safety scans per ~500 nm segment so partial results survive the timeout instead of silently reverting to endpoints-only (`:793-798` becomes user-visible `safetyCoverage:'partial'` if any chunk fails); buoy/wind-field sampling gets the full list (`:437-446`).
4. Per-leg ETA/buffer model: 20% buffer per leg, arrival as `{earliest, expected, latest}` for passages >5 days (`summary` addition; single number preserved for short passages); reserve + watch schedule consume buffered per-leg durations.
   **Frontend:**
5. Waypoint editor: replace name-only inputs with `PortSelector`-backed rows (coordinates required; manual lat/lon entry; map click-to-add; drag reorder; per-leg distance/bearing/ETA readout) — `RouteTabPanel.tsx:115-141`, `usePlannerState.ts`, `planner-form-types.ts` (Waypoint gains required coords). Include `waypoints` in `planRequest` + `PassagePlanningRequest`.
6. Map: longitude-unwrap pass before polyline build + `worldCopyJump:true` (fixes antimeridian line + fitBounds + center in one function, `RouteMap.tsx:53,144-198`, `RouteVisualizationCard.tsx:227-230`); canvas renderer; markers only for named/gateway/endpoint points with zoom-based decimation of computed waypoints; keyed diff instead of teardown/rebuild; GC densification of drawn segments (≤120 nm spacing from the engine makes Mercator divergence negligible).
7. New virtualized `WaypointTable` results component (name/lat/lon/bearing/dist/ETA per leg, click-to-focus map sync) — currently absent entirely.
8. Geocode hardening (waypoint entry multiplies volume): maritime-term ranking + always-query-Nominatim-for-marine-features + no-7-day-cache-for-non-marine-top-hit (fixes Cape Horn, California; `GeocodingService.ts:85-89,151-201`); `navigable` flag via `land_polygons` point-check; server-side 1 req/s Nominatim aggregate throttle + breaker on reverse path. Expose `GET /api/ports/search` wrapping the 97-port DB; merge into PortSelector; retire the 47-port frontend copy; extend `globalPorts.ts` with circumnavigation stopovers (Shelter Bay/Colón, Balboa, Port Said/Suez, Puerto Ayora, Taiohae, Darwin, Djibouti…).
   **Acceptance:** Lisbon→LA with hand-placed waypoints [Gibraltar approach, Canaries, mid-Atlantic, Cristóbal, Balboa, off-Baja] plans as a continuous multi-leg passage — ETAs chain from requested departure, Σ leg distances = total ±0.1 nm, every leg land-checked, waypoint table + map render correctly across 200+ points. A San-Diego loop via [Marquesas, Fiji, Torres, Good Hope, Horn...] validates as a loop (`isLoop:true`) with monotonic ETAs and correct >21,600 nm total. Adding/reordering a waypoint changes the route deterministically.

---

### Phase 3 — Automatic land avoidance & gateways

_"Real land avoidance built in." ~3-4 weeks. `ROUTING_V2` flag._

1. `scripts/build-nav-grid.ts` (offline grid build per §2.3, versioned artifact + Redis).
2. `maritime-router.ts` A\* (16-connectivity, lon wraparound, polar mask, coastal-offing penalty, admissible GC heuristic) + gateway edge injection from migration `026b` with draft filtering.
3. `routing:'auto-avoid'`: A\* between each consecutive user point (so user waypoints are **constraints**, not suggestions), DP-simplified turn points inserted as `computed-waypoint`s, full result re-verified via `route_crosses_land`, verified-clear plans only. Router failure/timeout ⇒ `ROUTE_INFEASIBLE` with reason (never a fallback line). Salvage legacy `calculateDetour` topology (`RouteAgent.ts:380-458`) re-backed by `RoutingEngine` math for local single-obstacle refinement near coasts.
4. UI: "Route around land automatically" toggle; computed waypoints visually distinct + draggable (drag converts to user waypoint and re-plans); gateway transit cards (Panama/Suez notes, draft check result).
5. Route cache v2: key on `{orderedPoints hash, routing mode, vessel draft, navgrid version}`.
   **Acceptance:** auto Lisbon→LA (zero manual waypoints) transits Gibraltar→Canaries lane→Cristóbal→**Panama gateway**→Balboa→LA, `route_crosses_land = ∅`, distance within 15% of the hand-optimized reference. Auto San Diego→San Diego westabout circumnavigation routes water-only through Panama or Horn per draft/preference. Suez, Malacca, Torres, Magellan golden transits pass. A 20 m-draft vessel is _not_ routed through Panama and gets the explanatory alternative/infeasible reason.

---

### Phase 4 — Long-horizon weather, climatology & currents

_Honest accuracy across weeks-to-months. ~3 weeks. Flagged._

1. Along-track time-aligned sampling per §2.4 (finite-gate wave nulls FIRST); per-leg weather blocks in the plan; `WeatherResultsCard`/`TidalResultsCard` redesigned to a leg timeline (2-point layout as degenerate case); staleness indicator aggregates the **oldest** sampled leg.
2. Horizon-honesty layer: per-sample provider+horizon tags; `BEYOND_FORECAST_HORIZON` handling; forecast/climatology boundary rendered on the timeline + map ("forecast to Jul 22 · climatology beyond"); provenance fixed (`weather-aggregator.ts:199` hardcoded `'noaa'` → real source; drop the phantom `ukmo`/`openweather` listings).
3. Migration `027_climatology_cells` + loader per the licensing spike; `ClimatologyService`; per-leg current adjustment (vector, along-track) + seasonal tropical-cyclone flagging (Caribbean Sep, SW Pacific Dec-Apr, N Indian monsoon windows) as prominent warnings with season dates.
4. Risk score v2: per-leg `RiskInput.weather[]` + `forecastCoverageFraction`; weather category CAUTION-forced with disclaimer when coverage <0.8; multi-model extended to sampled points within horizon and un-gated from Premium for >3-day passages; swell surfaced.
5. ETA uncertainty: buffer grows for climatology legs (e.g. ×1.2 forecast-covered, ×1.35 climatology — constants in `safety-thresholds.ts`); arrival window widens accordingly; float plan prints the window, not a point.
6. Rolling refresh: R4 drift-monitor re-scores saved long passages every 6 h as legs roll into forecast range; push/email when a leg's forecast materially degrades ("Leg 7 now inside forecast horizon: gale risk").
   **Acceptance:** a 35-day passage shows real forecast (≤10 d waves/16 d wind) then labeled climatology, zero fabricated calm (null-tail test), a hurricane-season Caribbean leg carries a seasonal warning, riskScore says CAUTION-with-reason rather than confident GO built on 3 days of endpoint data, and the saved plan visibly refreshes as departure approaches.

---

### Phase 5 — Scale: async jobs, payloads, exports, durability

_Make 600-point, multi-month plans operationally solid. ~2-2.5 weeks._

1. **Async job model:** routes over a distance threshold return `202 + planningId`; progress over the existing per-user WS channel (wire the dead `agent_active` handler, `usePlannerState.ts:289`) with per-stage events (`route_computed`, `weather_sampled i/n`, `safety_chunk i/n`); `GET /api/plan/:planningId` fallback polling; dissolves the 30 s client-abort vs 60 s+ server mismatch. Per-stage budgets scaled by distance replace the flat `agentTimeout=30000`.
2. **Quota + limits:** wire `FeatureGate.checkPassagePlanningLimit` before `planPassage` + usage INSERT after (both currently dead code); cost-weighted (long routes count more); move `/api/plan` to the existing unused tier-aware fail-closed `RateLimiter` (`middleware/rateLimiter.ts:20-37`), IP bucket as pre-auth backstop only.
3. **Payload budget:** summary-first response + lazily-fetched waypoint/weather detail; stop double-sending full plans over HTTP+WS; watch schedule emits the rotation pattern + first 48 h concrete rows + generator metadata, hard-capped (kills the 1,152-row/208 KB block, `:1805-1904`); scoped `express.json` limit 10 MB for `POST /api/passages` + JSON 413 handler (no more HTML stack pages); save a **persisted-plan projection** (route/summary/request/safety — not raw weather grids); status-branched save-failure toasts.
4. **Durable persistence:** migration `028_passages.sql` — Postgres `passages(id, user_id, name, plan JSONB, waypoint_count, distance_nm, saved_at)` as system of record (logbook pattern), Redis demoted to read cache; `GET /api/passages` returns summary projections (id/name/route stats), full blob only on detail.
5. **Exports for long routes:** float plan — replace `slice(0,12)` (`:2619`) with full paginated schedule or even-sampling + explicit "N of M shown" notice (never silent); share links — revisit `slice(0,50)` + add `status` to the redaction allow-list; Garmin GPX — split routes >250 points into sequential `<rte>` segments with an export-time notice; RTZ/OpenCPN stay unbounded (verified generic); pre-export waypoint-count notice in `ChartplotterExportMenu`.
6. **Offline corridor tiles (scoped):** "download route corridor" flow prefetching tiles along the track at 2-3 zoom levels into a dedicated SW cache (requires the `sw.js:73-78` opaque-response special-case) — the current SW guarantees zero offline charts; explicitly a bounded v1 (corridor-only, quota-aware LRU).
   **Acceptance:** a 600-waypoint circumnavigation plans via job flow with live progress, saves durably (survives Redis flush), lists instantly (summaries), exports to a Garmin plotter as split routes with notice, and produces a full-route float plan; a Free user hits the monthly cap **before** the expensive work runs.

---

### Phase 6 — Validation, golden routes & rollout

_~2 weeks, overlapping 3-5. Gates flag removal._

**Golden-route matrix (CI, asserts distance ±1%, land-check ∅, ETA chain monotonic, status, per-leg coverage tags):**

| #   | Route                                                | Exercises                                                                                                                 |
| --- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| G1  | Boston→Portland (85 nm)                              | Short-route regression, P0 values                                                                                         |
| G2  | Lisbon→Ponta Delgada                                 | Foreign coast, Open-Meteo provenance                                                                                      |
| G3  | Fiji→Tahiti                                          | Antimeridian (engine + map + bounds)                                                                                      |
| G4  | Lisbon→LA direct                                     | `ROUTE_INFEASIBLE` (over-land flagging)                                                                                   |
| G5  | Lisbon→LA auto                                       | Panama gateway transit, ~via-Panama reference distance                                                                    |
| G6  | Suva→Auckland                                        | S. hemisphere, coverage tags                                                                                              |
| G7  | Gibraltar→Port Said→Suez→Djibouti                    | Suez gateway + Red Sea corridor                                                                                           |
| G8  | Punta Arenas→Magellan→Valparaíso                     | Strait gateway, high-lat coast offing                                                                                     |
| G9  | San Diego loop (Marquesas, Torres, Good Hope, Horn…) | **Circumnavigation:** `isLoop`, >21,600 nm, multi-antimeridian, climatology legs, ETA windows, watch/reserve/export scale |
| G10 | 20 m-draft via Panama request                        | Gateway draft filtering                                                                                                   |
| G11 | dep==dest, no waypoints                              | Validation rejection (today: degenerate 0 nm 200)                                                                         |
| G12 | Departure in the past / unparseable time             | Validation rejection (today: silent accept / 500)                                                                         |

**Plus:** land-crossing property test (random ocean pairs in auto mode ⇒ `route_crosses_land = ∅`); null-tail wave test (no 0.0 m fabrication past day 10); verdict-coherence property test (no GO/CAUTION coexisting with CRITICAL hard-fail warnings); ≥90% coverage on `agents/route`, `agents/safety`, `maritime-router`, `LandQueryService`, `ClimatologyService`; **repair the red safety suite first** (238/562 failing from jest 29/jest-mock 30 mismatch + `resetMocks:true` — currently masking a real gust regression: 90%-of-limit gusts still GO) and the failing weather (14/119) and tidal (6) suites — the coverage mandate is meaningless while the suites are red; fix the `next build` blocker (async-params in `app/p/[token]/page.tsx`) so any of this can deploy.
**Rollout:** P0+P1 to all users (pure safety); P2-P5 behind `ROUTING_V2` → staff → beta cohort → GA when G1-G12 green in CI and the E2E audit's routing-adjacent top risks (#1 #2 #3 #5) are verified closed by re-probe.

---

## 4. Accuracy specification (what "factually correct" means, per subsystem)

| Subsystem      | Spec                                                                                                                                                                | Enforced by                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Route geometry | GC/rhumb distance within 0.5% of reference; Σ legs = total ±0.1 nm; no segment intersects `land_polygons`                                                           | G1-G9 + property test             |
| Waypoint ETAs  | Chained from requested departure; monotonic; per-leg window `{earliest, latest}`; loop ETAs span months correctly                                                   | P0.1 + P2.4 tests                 |
| Weather        | Real forecast only within provider horizon (7/16/10 d), evaluated at ETA-of-position; beyond = labeled climatology/none; provenance truthful; no null→0 fabrication | P4 horizon layer + null-tail test |
| Tides/currents | Station tides (US) at ETA-window; modelled tides labeled ±0.2 m; per-leg mean-current adjustment labeled climatological                                             | P0.2 + P4.3                       |
| Reserves       | Buffered duration; sail motoring-fraction model with printed assumption; hard-fail wired to verdict; per-leg reset at reprovisioning ports                          | P0.3/P0.4 + P2.4                  |
| Verdict        | status/safetyDecision/riskScore never contradict; CRITICAL warning ⇒ never GO; infeasible ⇒ no score at all                                                         | Coherence property test           |
| Exports        | Any truncation/sampling explicitly stated on the artifact; device limits encoded (Garmin 250)                                                                       | P5.5 tests                        |
| Rendering      | Antimeridian-continuous polyline; drawn track ≤ visual GC divergence at ≤120 nm spacing; every status renders a banner (exhaustive)                                 | G3 + component tests              |

## 5. Data & infrastructure deliverables

| Artifact          | Contents                                                                        | Notes                                                                 |
| ----------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Migration 026     | `land_polygons` (NE 10m, subdivided, GIST) + `route_crosses_land()`             | Public domain; loader idempotent                                      |
| Migration 026b    | `maritime_gateways` (paired portals + constraints)                              | Hand-curated, never geocoder-derived                                  |
| Migration 027     | `climatology_cells` (monthly 1°: wind rose, current set/drift, gale %, TC risk) | Source per Phase-1 licensing spike                                    |
| Migration 028     | `passages` durable table                                                        | Redis demoted to cache                                                |
| Nav grid          | Versioned static artifact + Redis (`navgrid:v1:<sha>`)                          | 0.5° base + 0.1° coastal refinement; lon wraparound; polar mask       |
| Port DB extension | Circumnavigation stopovers in `globalPorts.ts` + `GET /api/ports/search`        | Retires frontend's 47-port copy                                       |
| No pgRouting      | —                                                                               | Confirmed unavailable on image + Supabase; A\* is app-level by design |

## 6. Risk register

| Risk                                             | Mitigation                                                                                                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Climatology licensing/sourcing (biggest unknown) | Phase-1 spike deliverable; pilot charts are US-gov public domain; ERA5 normals as fallback                                                   |
| A\* grid vs narrow passages                      | Gateways as explicit edges (not grid-resolved); 0.1° coastal refinement; post-A\* polygon re-verification; DP-simplify tuned per water class |
| Long-route compute blows budgets                 | Async job model + per-stage distance-scaled budgets + chunked safety scans; router timeout ⇒ INFEASIBLE, never a silent line                 |
| Geocode volume → Nominatim ban                   | Server-side 1 req/s aggregate throttle + breaker on reverse + port-DB-first autocomplete                                                     |
| Payload growth (per-leg weather × 600 wp)        | Summary-first + lazy detail + watch-schedule compression + persisted-plan projection; baseline measured (158.7 KB @ 48 wp)                   |
| Poisoned caches outlive fixes                    | Deploy-time flush lists per phase (`tidal:*`, `geocode:*` non-marine, `route:*` on model change); cache keys versioned                       |
| Red test suites mask regressions                 | Suite repair is a Phase-6 _entry_ gate, not exit                                                                                             |
| Existing saved passages (v1 shape)               | Reader tolerates both shapes; drift monitor skips v1 plans for per-leg re-scoring                                                            |

## 7. Milestones

| Phase | Outcome                                                                           | Effort           | Ships     |
| ----- | --------------------------------------------------------------------------------- | ---------------- | --------- |
| 0     | Time, tides, verdict, delivery, reserves — plans stop lying                       | 1-1.5 wk         | All users |
| 1     | Land detection + `ROUTE_INFEASIBLE`; no over-land plan ever presented             | 1.5-2 wk         | All users |
| 2     | Unlimited real waypoints, multi-leg ETAs, loop routes, editor + map + table       | 2-2.5 wk         | Flag      |
| 3     | Auto land avoidance + canal/strait gateways (circumnavigation routable)           | 3-4 wk           | Flag      |
| 4     | Time-aligned forecast + climatology + currents; honest month-scale ETAs           | ~3 wk            | Flag      |
| 5     | Async jobs, quotas, payloads, durable saves, long-route exports, offline corridor | 2-2.5 wk         | Flag      |
| 6     | Golden matrix G1-G12, suite repair, property tests, staged GA                     | ~2 wk (overlaps) | GA        |

**Total: ~13-16 engineering weeks** (some 2/3 and 4/5 parallelism possible with two engineers). Phases 0-1 are unconditional safety wins and should start immediately; they also de-risk everything after.

## 8. Explicit non-goals (v2 scope honesty)

- Harbor-approach pilotage routing (product already disclaims; NE 10m fidelity is oceanic).
- Real-time current assimilation (OSCAR/CMEMS live feeds) — climatology first; live currents are a labeled later tier.
- True isochrone weather-_optimization_ for multi-week routes (the 5-day engine stays for short passages once GRIB data exists; long-route optimization against climatology is a research-grade follow-on).
- Polar (>85°) routing.
- Literal ∞ waypoints: 200 user waypoints + engine densification, enforced with a clear error — a DoS-safe interpretation of "unlimited" that no real voyage exceeds.
