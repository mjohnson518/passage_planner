/**
 * Passage Planning Service
 * Connects to production backend API to fetch comprehensive passage planning data
 *
 * Integrates 6 data sources:
 * 1. Route calculations
 * 2. Weather data (NOAA)
 * 3. Tidal predictions (NOAA)
 * 4. Navigation warnings
 * 5. Safety analysis
 * 6. Port information
 */

import { getSupabase } from '../../app/lib/supabase-client';

// In the browser, route through same-origin Next.js /api rewrites so httpOnly
// cookies, CSRF checks, and PWA Service Worker offline caching work cleanly.
const API_URL =
  typeof window !== 'undefined'
    ? ''
    : process.env.ORCHESTRATOR_URL || process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8080';
const TIMEOUT = 65000; // 65s timeout accommodates full 5-agent OpenRouter briefing + safety checks

/**
 * Get auth token from Supabase session (if available)
 */
async function getAuthToken(): Promise<string | null> {
  try {
    const supabase = getSupabase();
    if (!supabase) return null;
    const { data } = await supabase.auth.getSession();
    return data.session?.access_token || null;
  } catch {
    return null;
  }
}

export interface PassagePlanningRequest {
  departure: {
    latitude: number;
    longitude: number;
    name?: string;
    /** ISO-8601 departure instant. ETAs, weather windows, and tide lookups
     *  chain from this server-side — omitting it makes the orchestrator
     *  assume "now". */
    time?: string;
  };
  destination: {
    latitude: number;
    longitude: number;
    name?: string;
  };
  vessel?: {
    cruiseSpeed?: number;
    draft?: number;
    crewExperience?: 'novice' | 'intermediate' | 'advanced' | 'professional';
    crewSize?: number;
  };
  /** Premium-only (R1) — request the multi-model GFS/ECMWF/ICON comparison.
   *  Free users still get a plan; the server soft-downgrades and surfaces
   *  `modelComparisonGated: true` in the response instead. */
  multiModel?: boolean;
  /** Premium-only (V1) — route using the active polar for `vesselId`.
   *  Without this flag, the isochrone uses a generic cruising polar. */
  usePolars?: boolean;
  /** The vessel whose active polar should be used. Required when
   *  `usePolars: true`. */
  vesselId?: string;
  /** Pro-only (F1) — IDs of crew_certifications records representing crew
   *  on board. Server appends expiry warnings to safety.warnings. Advisory
   *  only; never blocks the plan. */
  crewIds?: string[];
  /** Ordered intermediate waypoints the route must pass through (server cap:
   *  200). Loop routes (departure == destination) are legal only when at
   *  least one waypoint is present. */
  waypoints?: Array<{ latitude: number; longitude: number; name?: string }>;
  /** Routing mode. 'auto-avoid' (the server default) routes around land via
   *  the navigation grid + canal gateways; 'direct' is the legacy
   *  great-circle behavior. The planner always sends 'auto-avoid'
   *  explicitly. */
  routing?: 'auto-avoid' | 'direct';
}

/** Classification of each waypoint on the returned route. */
export type RouteWaypointKind =
  | 'departure'
  | 'user-waypoint'
  | 'computed-waypoint'
  | 'gateway'
  | 'destination';

/**
 * One waypoint of the computed route as returned by
 * POST /api/passage-planning/analyze (`mapPlanToAnalyzeResponse`).
 */
export interface RouteWaypoint {
  latitude: number;
  longitude: number;
  name?: string;
  /** ETA at this waypoint (ISO-8601), chained from `departure.time`. */
  eta?: string;
  /** Leg distance from the previous waypoint, nautical miles. */
  distanceFromPreviousNm?: number;
  /** Running distance from departure, nautical miles. */
  cumulativeDistanceNm?: number;
  kind: RouteWaypointKind;
  /** Gateway key (e.g. "panama") when the leg to the NEXT waypoint is a
   *  canal transit. */
  gatewayTransitNext?: string;
}

/**
 * Plan-status codes surfaced from the orchestrator.
 * OK — no critical issues
 * SAFETY_WARNING — critical hazard detected on the route
 * SAFETY_UNVERIFIED — safety system failed to run (fail-closed, show caution)
 * COVERAGE_LIMITED — route exits Helmwise's validated coverage region; data fidelity is degraded
 * ROUTE_INFEASIBLE — route is not navigable as planned (crosses land); never use for navigation
 *
 * Values live in lib/plan-status.ts (mirror of the shared PLAN_STATUS enum,
 * drift-guarded by the shared-constants parity test).
 */
export type { PlanStatus } from '../plan-status';
import type { PlanStatus } from '../plan-status';

/** One detected land crossing along the computed route. */
export interface RouteLandCrossing {
  /** Human-readable location, e.g. "Newfoundland" or "48.2°N 66.5°W". */
  label?: string;
  /** Length of this crossing in nautical miles. */
  lengthNm?: number;
}

/**
 * Why the route was declared ROUTE_INFEASIBLE (or why a smaller land clip
 * produced a CRITICAL warning). Present when the routing engine detected
 * land intersections.
 */
export interface RouteFailure {
  /** Human-readable explanation for the mariner. */
  reason?: string;
  /** Individual land crossings, worst first. */
  crossings?: RouteLandCrossing[];
  /** Total route distance over land, nautical miles. */
  totalLandNm?: number;
}

/**
 * Auto-reroute metadata — present when the router automatically adjusted the
 * requested route to keep it in navigable water (rounding headlands,
 * threading canals, snapping endpoints to the nearest water). Informational
 * — the adjusted route IS the plan; this is not a warning.
 */
export interface RouteAdjustment {
  /** Number of waypoints the router inserted vs the direct route. */
  addedWaypoints: number;
  /** Extra distance vs the direct great-circle route, nautical miles. */
  addedNm: number;
  /** Named gateways the adjusted route transits, e.g. "Panama Canal". */
  usedGateways: string[];
  /** True when departure/destination were moved to nearest navigable water. */
  snapped: boolean;
  /** Human-readable summary authored by the orchestrator. */
  note: string;
}

/**
 * One time-aligned weather sample along the route (stint 6 contract —
 * weather agent `get_route_weather`, surfaced by the orchestrator as
 * `plan.routeWeather`).
 *
 * Honesty invariant: `beyond-horizon` means NO forecast exists for this
 * sample's ETA — it must never be rendered as calm/zero conditions.
 */
export interface RouteWeatherSample {
  lat: number;
  lon: number;
  /** ETA at this point (ISO-8601), chained from departure time. */
  etaIso: string;
  /** Index of the route leg this sample falls on. */
  legIndex: number;
  /**
   * forecast — the ETA hour exists in real fetched provider data.
   * beyond-horizon — ETA is past ALL provider data (no forecast; UNKNOWN).
   * unavailable — the fetch failed for this point (fail-honest).
   */
  status: 'forecast' | 'beyond-horizon' | 'unavailable';
  windKt?: number;
  gustKt?: number;
  /** Wave height in metres. null when beyond the wave horizon — NEVER 0. */
  waveM?: number | null;
  /** Waves have a shorter horizon (~10d) than wind (~16d): a sample can be
   *  wind-covered but wave-blind. */
  waveStatus?: 'forecast' | 'beyond-wave-horizon';
  source?: 'noaa' | 'openmeteo';
  /** When the provider data backing this sample was fetched (ISO-8601). */
  fetchedAt?: string;
  /** Last forecast hour available at this point (ISO-8601). */
  horizonEndIso?: string;
}

/** Time-aligned route weather block on the plan response. */
export interface RouteWeather {
  samples: RouteWeatherSample[];
  coverage: {
    /** 0..1, time-weighted by sample — share of the passage with real
     *  forecast data. */
    fraction: number;
    /** ETA of the first sample past the forecast horizon (ISO-8601). */
    firstBeyondIso?: string;
  };
  /** Worst-case over COVERED samples only — beyond-horizon samples are
   *  unknown, not calm, and are deliberately excluded. */
  worstCase: {
    maxWindKt?: number;
    maxGustKt?: number;
    maxWaveM?: number;
    basis: 'covered-samples-only';
  };
}

export interface CoverageDisclaimer {
  outOfCoveragePoint: { lat: number; lon: number; label?: string };
  departureRegion: string | null;
  destinationRegion: string | null;
  gaps: string[];
  message: string;
}

export interface PassagePlanningResponse {
  success: boolean;
  /** Server-generated plan UUID */
  id?: string;
  /** When the plan was generated (ISO string) */
  timestamp?: string;
  /** Safety fail-closed status */
  status?: PlanStatus;
  /** Present when the routing engine detected land intersections — always set
   *  when status === ROUTE_INFEASIBLE, may accompany a CRITICAL warning for
   *  smaller headland clips. */
  routeFailure?: RouteFailure | null;
  /** Present when the router automatically adjusted the route to stay in
   *  navigable water (emitted by mapPlanToAnalyzeResponse). Render as an
   *  informational note — never warning-styled. */
  routeAdjustment?: RouteAdjustment | null;
  /** Weather-optimized route (isochrone), when available */
  weatherRoute?: {
    waypoints?: Array<{ latitude: number; longitude: number; name?: string }>;
    totalDistance?: number;
    estimatedDuration?: string;
    adjustedDuration?: string;
    averageSpeed?: number;
    comparison?: unknown;
    safetyWarnings?: string[];
    /** V1 — set when the route was computed using the user's uploaded polar
     *  rather than the engine's default cruising polar. */
    usedPolar?: {
      name: string;
      source: 'upload' | 'starter' | 'edited';
    };
  } | null;
  route: {
    distance: number;
    distanceNm: number;
    distanceKm: number;
    bearing: number;
    estimatedDuration: string;
    estimatedDurationHours: number;
    waypoints: RouteWaypoint[];
    departure: string;
    destination: string;
  };
  weather: {
    departure: {
      forecast: string;
      windSpeed: number;
      windDirection: number;
      waveHeight: number;
      temperature: number;
      conditions: string;
      warnings: string[];
      source: string;
      timestamp: string;
      /** Forecast issue time — used for the >1h staleness gate */
      issuedAt?: string;
      windDescription: string;
    };
    destination: {
      forecast: string;
      windSpeed: number;
      windDirection: number;
      waveHeight: number;
      temperature: number;
      conditions: string;
      warnings: string[];
      source: string;
      timestamp: string;
      /** Forecast issue time — used for the >1h staleness gate */
      issuedAt?: string;
      windDescription: string;
    };
    summary: {
      maxWindSpeed: number;
      suitable: boolean;
      warnings: string[];
      overall: string;
    };
  };
  navigationWarnings: {
    count: number;
    critical: number;
    warnings: Array<{
      id: string;
      type: string;
      title: string;
      description: string;
      location: any;
      severity: 'critical' | 'warning' | 'info';
      effectiveDate: string;
      expiryDate?: string;
      source: string;
    }>;
    lastChecked: string;
  };
  tidal: {
    departure: {
      station: string;
      stationId?: string;
      distance?: number;
      predictions: Array<{
        time: string;
        type: 'high' | 'low';
        height: number;
        unit: string;
      }>;
      nextTide: any;
      nextTideFormatted: string;
      source: string;
      warning?: string;
    };
    destination: {
      station: string;
      stationId?: string;
      distance?: number;
      predictions: Array<{
        time: string;
        type: 'high' | 'low';
        height: number;
        unit: string;
      }>;
      nextTide: any;
      nextTideFormatted: string;
      source: string;
      warning?: string;
    };
    summary: {
      departureStation: string;
      destinationStation: string;
      tidalDataAvailable: boolean;
      warnings: string[];
    };
  };
  safety: {
    safetyScore: 'Excellent' | 'Good' | 'Fair' | 'Poor';
    goNoGo: 'GO' | 'CAUTION' | 'NO-GO';
    overallRisk: 'low' | 'moderate' | 'high' | 'critical';
    riskFactors: string[];
    safetyWarnings: string[];
    recommendations: string[];
    hazards: any[];
    emergencyContacts: any;
    watchSchedule: any;
    timestamp: string;
    source: string;
    decision: {
      goNoGo: string;
      overallRisk: string;
      safetyScore: string;
      proceedWithPassage: boolean;
      requiresCaution: boolean;
      doNotProceed: boolean;
    };
    analysis: {
      riskFactors: string[];
      hazardsDetected: number;
      warningsActive: number;
      crewExperienceConsidered: boolean;
      vesselDraftConsidered: boolean;
    };
  };
  /** Time-aligned weather samples along the route with explicit forecast
   *  coverage — beyond-horizon samples are UNKNOWN, never rendered as calm.
   *  Absent when the route-weather fetch was not performed. */
  routeWeather?: RouteWeather | null;
  /** Honest scoping payload — present when route exits validated coverage */
  coverageDisclaimer?: CoverageDisclaimer | null;
  port: {
    departure: {
      found?: boolean;
      name?: string;
      type?: string;
      distance?: string;
      facilities?: any;
      navigation?: any;
      contact?: any;
      customs?: any;
      recommendations?: string[];
      rating?: number;
      message?: string;
    };
    destination: {
      found?: boolean;
      name?: string;
      type?: string;
      distance?: string;
      facilities?: any;
      navigation?: any;
      contact?: any;
      customs?: any;
      recommendations?: string[];
      rating?: number;
      message?: string;
    };
    emergencyHarbors: Array<{
      name: string;
      distance: string;
      vhf: string;
      protection: number;
      facilities: number;
    }>;
    summary: {
      departurePortAvailable: boolean;
      destinationPortAvailable: boolean;
      emergencyOptions: number;
      nearestEmergency: string;
    };
  };
  summary: {
    totalDistance: string;
    estimatedTime: string;
    safetyDecision: 'GO' | 'CAUTION' | 'NO-GO';
    safetyScore: 'Excellent' | 'Good' | 'Fair' | 'Poor';
    overallRisk: 'low' | 'moderate' | 'high' | 'critical';
    suitableForPassage: boolean;
    warnings: string[];
    recommendations: string[];
    /** Average speed for the weather-optimized route (knots), when available */
    averageSpeed?: number | string;
  };
  /** R2 — composite GO/CAUTION/NO-GO risk score. Always present for
   *  authenticated requests; falls back to undefined only if scoring threw. */
  riskScore?: {
    score: number;
    status: 'GO' | 'CAUTION' | 'NO-GO';
    breakdown: Array<{
      category: 'weather' | 'depth' | 'hazards' | 'reserves' | 'crew';
      weight: number;
      score: number;
      status: 'good' | 'marginal' | 'poor' | 'unknown';
      contributors: string[];
    }>;
    hardFails: string[];
    disclaimers: string[];
    dataMissing: string[];
    generatedAt: string;
    weatherDataAgeMin: number | null;
    multiModelApplied: boolean;
  };
  /** R1 multi-model comparison — present when the caller requested it and
   *  the user's tier permits it. `null` + `modelComparisonGated: true` means
   *  the request was made but the user is on Free. */
  modelComparison?: {
    location: { latitude: number; longitude: number };
    issuedAt: string;
    models: string[];
    evaluatedAt: string;
    windSpeed: ModelVariableAgreement | null;
    windGust: ModelVariableAgreement | null;
    waveHeight: ModelVariableAgreement | null;
    temperature: ModelVariableAgreement | null;
    recommendation: string;
  } | null;
  modelComparisonGated?: boolean;
}

export interface ModelVariableAgreement {
  variable: 'wind_speed_kt' | 'wind_gust_kt' | 'wave_height_m' | 'temperature_f';
  consensus: number;
  worstCase: number;
  spread: number;
  status: 'agree' | 'mild' | 'divergent';
  perModel: Record<string, number>;
}

/**
 * Plan a passage with comprehensive data from all 6 sources
 * @param request Passage planning parameters
 * @returns Complete passage plan with route, weather, tidal, navigation, safety, and port data
 */
export async function planPassage(
  request: PassagePlanningRequest,
): Promise<PassagePlanningResponse> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT);

  try {
    const token = await getAuthToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await fetch(`${API_URL}/api/passage-planning/analyze`, {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Request failed' }));
      throw new Error(error.error || `API returned ${response.status}`);
    }

    const data = await response.json();

    if (!data.success) {
      throw new Error(data.error || 'Passage planning failed');
    }

    return data;
  } catch (error: any) {
    clearTimeout(timeoutId);

    if (error.name === 'AbortError') {
      throw new Error('Request timeout - please try again');
    }
    throw new Error(error.message || 'Failed to plan passage');
  }
}

// ----------------------------------------------------------------------------
// R3 — Multi-departure-time comparison (Premium)
// ----------------------------------------------------------------------------

export interface CandidateResultOk {
  departureTime: string;
  status: 'ok';
  /** RAW internal orchestrator plan — NOT the /analyze response shape, and
   *  deliberately typed `unknown` so nothing renders fields from it. It only
   *  overlaps the analyze shape incidentally. Sole sanctioned exception: the
   *  comparison cards narrowly read `riskScore` from it as a fallback,
   *  because the backend compare endpoint does not yet forward riskScore
   *  onto `analysis` (the /analyze endpoint attaches it after mapping; the
   *  compare mapper drops it). */
  plan: unknown;
  /** The candidate mapped through the same shape POST
   *  /api/passage-planning/analyze returns (backend
   *  `mapPlanToAnalyzeResponse`) — use THIS for the main results view. */
  analysis: PassagePlanningResponse;
}

export interface CandidateResultError {
  departureTime: string;
  status: 'error';
  error: string;
}

export type CandidateResult = CandidateResultOk | CandidateResultError;

export interface CompareResponse {
  success: boolean;
  candidates: CandidateResult[];
  bestIndex: number | null;
  summary: string[];
  upgradeRequired?: boolean;
}

export async function comparePassages(
  request: PassagePlanningRequest,
  candidateDepartures: string[],
): Promise<CompareResponse> {
  // Server-side comparison can be long-running — give it 3× the single-plan
  // budget since it fires N plans in parallel and waits for the slowest.
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT * 3);

  try {
    const token = await getAuthToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const response = await fetch(`${API_URL}/api/plan/compare`, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({ ...request, candidateDepartures }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      if (response.status === 403 && body?.upgradeRequired) {
        return {
          success: false,
          candidates: [],
          bestIndex: null,
          summary: [body.error ?? 'Premium subscription required.'],
          upgradeRequired: true,
        };
      }
      throw new Error(body?.error ?? `Compare failed (${response.status})`);
    }
    return (await response.json()) as CompareResponse;
  } catch (error: any) {
    clearTimeout(timeoutId);
    if (error.name === 'AbortError') {
      throw new Error('Comparison timed out — try fewer candidates.');
    }
    throw new Error(error.message || 'Failed to compare departure times');
  }
}
