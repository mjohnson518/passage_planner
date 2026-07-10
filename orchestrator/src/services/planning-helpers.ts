/**
 * Pure helpers for the P0.1 departure-time chain in SimpleOrchestrator.
 *
 * Kept as module-level pure functions (no orchestrator instance, no I/O) so
 * the time-critical maths that decides forecast horizons, tide windows, and
 * forecast-period alignment is trivially unit-testable without booting the
 * agent stack.
 */

export const MS_PER_HOUR = 3_600_000;
export const MS_PER_DAY = 24 * MS_PER_HOUR;

/**
 * How many days past the departure time can we still trust a departure-time
 * string? Requests older than this are almost certainly stale client state
 * (or replayed payloads) and would silently plan against last week's weather.
 */
export const MAX_PAST_DEPARTURE_MS = 24 * MS_PER_HOUR;

/**
 * NOAA CO-OPS publishes reliable tide predictions ~2 weeks out. Beyond this
 * horizon a fetch would silently return the wrong week's predictions, which
 * is worse than no data — callers must skip the fetch and warn instead.
 */
export const TIDE_PREDICTION_HORIZON_MS = 14 * MS_PER_DAY;

/**
 * Forecast horizon in days covering the departure lead time plus the
 * estimated passage duration, with one day of slack. Clamped to [3, 16] —
 * 3 is the historical minimum the planner always fetched, 16 is the
 * Open-Meteo maximum (the NOAA path self-caps at ~7 days internally).
 */
export function computeForecastDays(
  hoursUntilDeparture: number,
  passageHours: number,
): number {
  const lead = Number.isFinite(hoursUntilDeparture)
    ? Math.max(0, hoursUntilDeparture)
    : 0;
  const passage = Number.isFinite(passageHours) ? Math.max(0, passageHours) : 0;
  return Math.min(16, Math.max(3, Math.ceil((lead + passage) / 24) + 1));
}

/**
 * Tide prediction window bracketing an event (departure or estimated
 * arrival): [event - 1 day, event + 2 days]. The asymmetry is deliberate —
 * mariners need the cycle leading into the event and enough forward window
 * to cover weather delays (20% buffer) without refetching.
 */
export function tideWindowFor(eventMs: number): {
  startDate: string;
  endDate: string;
} {
  return {
    startDate: new Date(eventMs - MS_PER_DAY).toISOString(),
    endDate: new Date(eventMs + 2 * MS_PER_DAY).toISOString(),
  };
}

/**
 * Remove EXACT duplicate warnings while preserving first-occurrence order.
 * Never merges non-identical warnings — two warnings differing by one
 * character are different safety signals and both must surface.
 */
export function dedupeWarnings(warnings: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const warning of warnings) {
    if (seen.has(warning)) continue;
    seen.add(warning);
    out.push(warning);
  }
  return out;
}

/**
 * Select the forecast period relevant to `target` (the requested departure
 * or estimated arrival) instead of blindly taking periods[0]:
 *  - prefer the period whose [startTime, endTime) window contains target;
 *  - otherwise the period whose start/time field is nearest to target;
 *  - fall back to periods[0] with aligned=false ONLY when no period carries
 *    a parseable time field (callers must surface a data warning then).
 */
export function selectForecastPeriod(
  periods: any[],
  target: string | number | Date | undefined,
): { period: any; aligned: boolean } {
  const list = Array.isArray(periods) ? periods : [];
  if (list.length === 0) return { period: undefined, aligned: false };

  const targetMs =
    target !== undefined ? new Date(target as any).getTime() : NaN;
  if (!Number.isFinite(targetMs)) return { period: list[0], aligned: false };

  let best: any;
  let bestDistance = Infinity;
  let anyTimeField = false;
  for (const period of list) {
    const startRaw =
      period?.startTime ?? period?.time ?? period?.timestamp ?? period?.date;
    const startMs = startRaw !== undefined ? new Date(startRaw).getTime() : NaN;
    if (!Number.isFinite(startMs)) continue;
    anyTimeField = true;

    const endMs =
      period?.endTime !== undefined ? new Date(period.endTime).getTime() : NaN;
    if (Number.isFinite(endMs) && targetMs >= startMs && targetMs < endMs) {
      return { period, aligned: true };
    }

    const distance = Math.abs(startMs - targetMs);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = period;
    }
  }

  if (!anyTimeField) return { period: list[0], aligned: false };
  return { period: best, aligned: true };
}

// ---------------------------------------------------------------------------
// P0.4 — fuel/water reserves (SHARED CONTRACT with agents/safety/risk-score.ts)
// ---------------------------------------------------------------------------

/** 30% reserve rule: available must be >= planned × 1.3 (CLAUDE.md). */
export const DEFAULT_RESERVE_FACTOR = 1.3;

/** Sailboat default: engine assumed running ~30% of passage time. */
export const SAIL_DEFAULT_MOTORING_FRACTION = 0.3;

export interface FuelWaterAssumptions {
  /** Fraction of passage time the engine is assumed to run (0..1). */
  motoringFraction: number;
  /** Reserves are checked against the plan's own worst-case (buffered) ETA. */
  usedBufferedDuration: true;
}

/**
 * SHARED CONTRACT — plan.fuelWater. The orchestrator computes this block;
 * the safety agent's risk score consumes it verbatim (field names must match
 * RiskInput.reserves in agents/safety/src/risk-score.ts). A pair (fuel or
 * water) is present only when the vessel carries BOTH of its inputs — the
 * risk score treats an absent pair as unknown, never as satisfied.
 */
export interface FuelWaterBlock {
  /** Engine-hours the passage plans to use: bufferedHours × motoringFraction. */
  fuelHoursPlanned?: number;
  /** Engine-hours aboard: fuelCapacity / fuelRatePerHour. */
  fuelHoursAvailable?: number;
  /** Days of water the passage plans to use: bufferedHours / 24. */
  waterDaysPlanned?: number;
  /** Days of water aboard: waterCapacity / waterRatePerDay. */
  waterDaysAvailable?: number;
  assumptions: FuelWaterAssumptions;
}

/**
 * Resolve the motoring-fraction assumption for the fuel model.
 *  - Non-sail vessels always motor: 1.0, NOT overridable — letting a
 *    powerboat declare 30% engine use would underestimate fuel burn in the
 *    unsafe direction.
 *  - Sailing vessels: vessel.motoringFraction override (0..1), else 0.3.
 *  - Unknown/absent type is treated as non-sail (1.0) — overestimating fuel
 *    need is the conservative direction.
 */
export function resolveMotoringFraction(
  vesselType: string | undefined,
  override?: number,
): number {
  const isSail =
    typeof vesselType === "string" &&
    /sail|sloop|ketch|yawl|schooner|cutter|catboat/i.test(vesselType);
  if (!isSail) return 1.0;
  if (
    override !== undefined &&
    Number.isFinite(override) &&
    override >= 0 &&
    override <= 1
  ) {
    return override;
  }
  return SAIL_DEFAULT_MOTORING_FRACTION;
}

/**
 * Compute the plan.fuelWater block and its CRITICAL reserve warnings from the
 * vessel's tankage and the plan's WORST-CASE duration (the buffered duration
 * that summary.estimatedDuration reports — never the raw route estimate).
 *
 * Returns { fuelWater: null } when no complete fuel or water pair exists so
 * the risk score's reserves category stays honestly "unknown".
 */
export function computeFuelWater(
  vessel:
    | {
        type?: string;
        motoringFraction?: number;
        fuelCapacity?: number;
        fuelRatePerHour?: number;
        waterCapacity?: number;
        waterRatePerDay?: number;
      }
    | undefined
    | null,
  bufferedDurationHours: number,
  reserveFactor: number = DEFAULT_RESERVE_FACTOR,
): { fuelWater: FuelWaterBlock | null; warnings: string[] } {
  const warnings: string[] = [];
  if (
    !vessel ||
    !Number.isFinite(bufferedDurationHours) ||
    bufferedDurationHours <= 0
  ) {
    return { fuelWater: null, warnings };
  }

  const positive = (v: unknown): v is number =>
    typeof v === "number" && Number.isFinite(v) && v > 0;
  const hasFuelPair =
    positive(vessel.fuelCapacity) && positive(vessel.fuelRatePerHour);
  const hasWaterPair =
    positive(vessel.waterCapacity) && positive(vessel.waterRatePerDay);
  if (!hasFuelPair && !hasWaterPair) {
    return { fuelWater: null, warnings };
  }

  const motoringFraction = resolveMotoringFraction(
    vessel.type,
    vessel.motoringFraction,
  );
  const block: FuelWaterBlock = {
    assumptions: { motoringFraction, usedBufferedDuration: true },
  };
  const reservePct = Math.round((reserveFactor - 1) * 100);
  const motoringPct = Math.round(motoringFraction * 100);
  const motoringNote =
    motoringFraction < 1
      ? ` (assuming engine use ~${motoringPct}% of passage time — adjust motoringFraction if you motor more)`
      : ` (assuming engine use 100% of passage time)`;

  if (hasFuelPair) {
    const fuelHoursPlanned = bufferedDurationHours * motoringFraction;
    const fuelHoursAvailable = vessel.fuelCapacity! / vessel.fuelRatePerHour!;
    block.fuelHoursPlanned = fuelHoursPlanned;
    block.fuelHoursAvailable = fuelHoursAvailable;
    const requiredWithReserve = fuelHoursPlanned * reserveFactor;
    if (fuelHoursAvailable < requiredWithReserve) {
      warnings.push(
        `🔴 CRITICAL: Insufficient fuel for this passage with required ${reservePct}% reserve. ` +
          `Planned engine time: ${fuelHoursPlanned.toFixed(1)}h of the ${bufferedDurationHours.toFixed(1)}h worst-case passage${motoringNote}, ` +
          `required with reserve: ${requiredWithReserve.toFixed(1)}h, ` +
          `fuel endurance aboard: ${fuelHoursAvailable.toFixed(1)}h ` +
          `(${vessel.fuelCapacity}L @ ${vessel.fuelRatePerHour}L/h). ` +
          `DO NOT depart without additional fuel.`,
      );
    }
  }

  if (hasWaterPair) {
    const waterDaysPlanned = bufferedDurationHours / 24;
    const waterDaysAvailable = vessel.waterCapacity! / vessel.waterRatePerDay!;
    block.waterDaysPlanned = waterDaysPlanned;
    block.waterDaysAvailable = waterDaysAvailable;
    const requiredWithReserve = waterDaysPlanned * reserveFactor;
    if (waterDaysAvailable < requiredWithReserve) {
      warnings.push(
        `🔴 CRITICAL: Insufficient water for this passage with required ${reservePct}% reserve. ` +
          `Planned use: ${waterDaysPlanned.toFixed(1)} days of supply for the ${bufferedDurationHours.toFixed(1)}h worst-case passage, ` +
          `required with reserve: ${requiredWithReserve.toFixed(1)} days, ` +
          `water endurance aboard: ${waterDaysAvailable.toFixed(1)} days ` +
          `(${vessel.waterCapacity}L @ ${vessel.waterRatePerDay}L/day). ` +
          `DO NOT depart without additional water.`,
      );
    }
  }

  return { fuelWater: block, warnings };
}

// ---------------------------------------------------------------------------
// Depth signals from the safety agent's route analysis (stint 1 shapes)
// ---------------------------------------------------------------------------

/**
 * Parse the minimum VERIFIED under-keel clearance (feet) out of the safety
 * agent's shallow_water hazards. These hazards are only emitted from verified
 * soundings (bathymetry available === true), so a parsed clearance is genuine
 * — never fabricated from a coverage gap. Formats matched are the exact
 * strings DepthCalculator.calculateDepthSafety emits:
 *   "Only 0.5ft clearance under keel"            → 0.5
 *   "Clearance 1.5ft is below recommended…"      → 1.5
 *   "(12.0ft + -1.0ft tide = 11.0ft) is less than vessel draft (12.0ft)"
 *                                                 → 11.0 − 12.0 = −1.0
 * Returns undefined when no clearance figure can be parsed.
 */
export function extractVerifiedMinClearanceFt(
  hazards: any[],
): number | undefined {
  let min: number | undefined;
  const consider = (value: number) => {
    if (Number.isFinite(value) && (min === undefined || value < min)) {
      min = value;
    }
  };
  for (const hazard of Array.isArray(hazards) ? hazards : []) {
    if (hazard?.type !== "shallow_water") continue;
    const text = String(hazard?.description ?? "");
    const only = text.match(/Only (-?\d+(?:\.\d+)?)\s*ft clearance/i);
    if (only) consider(Number(only[1]));
    const below = text.match(/Clearance (-?\d+(?:\.\d+)?)\s*ft is/i);
    if (below) consider(Number(below[1]));
    const grounding = text.match(
      /=\s*(-?\d+(?:\.\d+)?)\s*ft\)\s*is less than vessel draft \((-?\d+(?:\.\d+)?)\s*ft\)/i,
    );
    if (grounding) consider(Number(grounding[1]) - Number(grounding[2]));
  }
  return min;
}

/**
 * Count shallow-water hazards by the severity buckets the risk score's
 * hazard contract expects: critical/severe/high → hard-fail bucket,
 * moderate/low → penalty bucket. Unknown severities land in the CRITICAL
 * bucket — an unclassifiable grounding hazard must fail safe, not vanish.
 */
export function countShallowWaterHazards(hazards: any[]): {
  critical: number;
  moderate: number;
} {
  let critical = 0;
  let moderate = 0;
  for (const hazard of Array.isArray(hazards) ? hazards : []) {
    if (hazard?.type !== "shallow_water") continue;
    const severity = String(hazard?.severity ?? "").toLowerCase();
    if (severity === "moderate" || severity === "low") moderate++;
    else critical++;
  }
  return { critical, moderate };
}

// ---------------------------------------------------------------------------
// Invariant 3 — GO must never coexist with a CRITICAL do-not-depart warning
// ---------------------------------------------------------------------------

/** Matches the blocking phrasing every CRITICAL warning source uses. */
export const BLOCKING_WARNING_RE = /DO NOT\s+(DEPART|PROCEED)/i;

/** Contributor text appended when the coherence backstop downgrades a GO. */
export const COHERENCE_DOWNGRADE_NOTE =
  "Downgraded: critical warning present — see warnings";

/** Warnings that forbid departure ("DO NOT depart" / "DO NOT PROCEED"). */
export function findBlockingCriticalWarnings(
  warnings: readonly unknown[] | undefined | null,
): string[] {
  return (Array.isArray(warnings) ? warnings : []).filter(
    (w): w is string => typeof w === "string" && BLOCKING_WARNING_RE.test(w),
  );
}

/**
 * Belt-and-braces coherence backstop (plan invariant 3): a GO risk score must
 * never ship alongside a CRITICAL "DO NOT depart/PROCEED" warning. True
 * hard-fails belong in risk-score.ts; this net catches warning sources the
 * score doesn't model yet. Mutates riskScore in place (status → CAUTION,
 * contributor note appended) and returns the matched warnings so the caller
 * can log the cause — or null when no downgrade was needed.
 */
export function applyRiskCoherenceBackstop(
  riskScore:
    | {
        status: string;
        breakdown?: Array<{ category?: string; contributors?: string[] }>;
      }
    | null
    | undefined,
  warnings: readonly unknown[] | undefined | null,
): string[] | null {
  if (!riskScore || riskScore.status !== "GO") return null;
  const blocking = findBlockingCriticalWarnings(warnings);
  if (blocking.length === 0) return null;

  riskScore.status = "CAUTION";
  (riskScore as any).coherenceDowngrade = COHERENCE_DOWNGRADE_NOTE;
  const breakdown = Array.isArray(riskScore.breakdown)
    ? riskScore.breakdown
    : [];
  const target =
    breakdown.find((b) => b?.category === "hazards") ?? breakdown[0];
  if (target) {
    if (!Array.isArray(target.contributors)) target.contributors = [];
    target.contributors.push(COHERENCE_DOWNGRADE_NOTE);
  }
  return blocking;
}

/**
 * Cross-field request checks Zod's per-field shape validation cannot
 * express. Returns an actionable error string, or null when valid.
 *
 * - Departure times more than 24h in the past are stale client state and
 *   would silently plan against outdated weather/tides.
 * - Identical departure/destination (within 0.001° ≈ 60 m) produces a
 *   degenerate 0 nm plan today; loop routes need waypoint support first.
 */
export function validateDepartureSemantics(
  data: {
    departure: { latitude: number; longitude: number; time?: string };
    destination: { latitude: number; longitude: number };
  },
  nowMs: number = Date.now(),
): string | null {
  if (data.departure.time) {
    const departureMs = new Date(data.departure.time).getTime();
    if (
      Number.isFinite(departureMs) &&
      departureMs < nowMs - MAX_PAST_DEPARTURE_MS
    ) {
      return "Departure time is in the past — choose a future departure";
    }
  }

  if (
    Math.abs(data.departure.latitude - data.destination.latitude) < 0.001 &&
    Math.abs(data.departure.longitude - data.destination.longitude) < 0.001
  ) {
    return "Departure and destination are the same point. Loop routes with waypoints arrive in a later release.";
  }

  return null;
}
