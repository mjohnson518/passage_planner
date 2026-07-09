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
