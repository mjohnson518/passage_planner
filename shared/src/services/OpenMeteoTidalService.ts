/**
 * OpenMeteoTidalService — global tide-height fallback.
 *
 * NOAA CO-OPS covers US waters and a handful of overseas military bases.
 * For everyone else we use Open-Meteo's marine endpoint which exposes
 * `sea_level_height_msl` — the modelled global tide height above mean sea
 * level, derived from FES2014 + dynamical models. It is less accurate than
 * a local harmonic station but lets us produce non-null tide curves for
 * Mediterranean, UK, AU/NZ, SE Asia and Pacific passages.
 *
 * SAFETY:
 * - Returns peaks/troughs as `TidePrediction[]` matching NOAATidalService.
 * - Marks the source as `OpenMeteo (modelled)` so the planner UI can flag
 *   it visually — modelled tides are not a substitute for an Admiralty
 *   tide table in shoal water.
 * - Caches with [TIDAL_CACHE_TTL_S] — once per day per coord; freshness is
 *   still enforced by the orchestrator.
 */

import { Logger } from 'pino';
import axios, { AxiosInstance } from 'axios';
import CircuitBreaker from 'opossum';
import { CacheManager } from './CacheManager';
import { CircuitBreakerFactory } from './resilience/circuit-breaker';
import { TIDAL_CACHE_TTL_S } from '../constants/safety-thresholds';

const MARINE_API = 'https://marine-api.open-meteo.com/v1/marine';

export interface ModelledTidePrediction {
  t: Date;
  v: number; // height above MSL, metres
  type: 'H' | 'L'; // High or Low water
}

export interface ModelledTideForecast {
  latitude: number;
  longitude: number;
  predictions: ModelledTidePrediction[];
  source: 'OpenMeteo (modelled)';
  fetchedAt: Date;
  /** Modelled tides are global but lower accuracy than local stations. */
  modelled: true;
  /** Free-text caveat for the UI. */
  caveat: string;
}

export class OpenMeteoTidalService {
  private cache: CacheManager;
  private logger: Logger;
  private http: AxiosInstance;
  /**
   * Shares its host (marine-api.open-meteo.com) with the wave/wind marine
   * endpoint in OpenMeteoWeatherService — opossum dedupes by breaker name
   * so we use a distinct one here. A trip-out of the marine API affects
   * both wave data and modelled tides; that's correct behaviour.
   */
  private tideBreaker: CircuitBreaker;

  constructor(cache: CacheManager, logger: Logger) {
    this.cache = cache;
    this.logger = logger;
    this.http = axios.create({
      timeout: 15000,
      headers: { 'User-Agent': 'Helmwise/1.0 (https://helmwise.co)' },
    });
    this.tideBreaker = CircuitBreakerFactory.create(
      'openmeteo:tide',
      (params: Record<string, unknown>) =>
        this.http.get(MARINE_API, { params }).then((r) => r.data),
      { timeout: 15000 },
    );
  }

  async getTideForecast(
    latitude: number,
    longitude: number,
    forecastDays = 7,
    startDate?: Date,
  ): Promise<ModelledTideForecast> {
    const start = startDate ?? new Date();
    const end = new Date(
      start.getTime() + Math.max(1, Math.min(forecastDays, 10)) * 24 * 60 * 60 * 1000,
    );
    const startIso = start.toISOString().slice(0, 10);
    const endIso = end.toISOString().slice(0, 10);
    const cacheKey = `openmeteo:tide:${latitude.toFixed(3)}:${longitude.toFixed(3)}:${startIso}:${endIso}`;
    // Empty cached forecasts (pre-guard entries) are treated as a miss.
    const cached = await this.cache.get<ModelledTideForecast>(cacheKey);
    if (cached && (cached.predictions?.length ?? 0) > 0) {
      return {
        ...cached,
        fetchedAt: new Date(cached.fetchedAt),
        predictions: cached.predictions.map((p) => ({
          ...p,
          t: new Date(p.t),
        })),
      };
    }

    // SAFETY: request explicit UTC start_date/end_date so future departure
    // windows are anchored to the actual passage date, never blindly "today".
    const data = (await this.tideBreaker.fire({
      latitude,
      longitude,
      hourly: 'sea_level_height_msl',
      timezone: 'UTC',
      start_date: startIso,
      end_date: endIso,
      ...(process.env.OPEN_METEO_API_KEY ? { apikey: process.env.OPEN_METEO_API_KEY } : {}),
    })) as {
      hourly?: { time?: string[]; sea_level_height_msl?: (number | null)[] };
    };

    const times: string[] = data?.hourly?.time ?? [];
    const heights: (number | null)[] = data?.hourly?.sea_level_height_msl ?? [];

    const predictions = this.extractHighsAndLows(times, heights);

    const forecast: ModelledTideForecast = {
      latitude,
      longitude,
      predictions,
      source: 'OpenMeteo (modelled)',
      fetchedAt: new Date(),
      modelled: true,
      caveat:
        'Modelled global tide — within ±0.2m of measured for most open coast. ' +
        'For shoal-water passages or harbour entry, cross-check a local tide table.',
    };

    // Never cache a forecast with zero resolvable highs/lows — an empty entry
    // would keep reporting "modelled tide unavailable" for the full TTL even
    // after the upstream series recovers.
    if (predictions.length > 0) {
      await this.cache.set(cacheKey, forecast, TIDAL_CACHE_TTL_S);
    } else {
      this.logger.warn(
        { latitude, longitude },
        'Modelled tide forecast has no highs/lows — not caching empty result',
      );
    }
    return forecast;
  }

  /**
   * Parse an Open-Meteo hourly timestamp as UTC. We request timezone=UTC, but
   * the API still returns strings without a "Z" suffix (e.g. "2026-07-05T14:00")
   * which `new Date()` would interpret in the server's local zone. Appending
   * "Z" pins them to UTC.
   */
  private parseUtc(t: string): Date {
    return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t}Z`);
  }

  /**
   * Walk the hourly height series and emit a high-water mark at each local
   * maximum and a low-water mark at each local minimum.
   *
   * We detect extremes by the SIGN CHANGE of the first difference (slope),
   * not by an absolute height gap. A fixed 0.05m gate silently suppressed all
   * highs/lows in micro-tidal regions (Mediterranean ranges of 0.3–0.4m, where
   * the hourly step near a peak is only ~0.05m) — which is precisely where this
   * modelled fallback is supposed to help. A tiny slope epsilon (5mm) ignores
   * numerical jitter while still resolving small-range tides.
   */
  private extractHighsAndLows(
    times: string[],
    heights: (number | null)[],
  ): ModelledTidePrediction[] {
    const result: ModelledTidePrediction[] = [];
    const slopeEps = 0.005; // metres — treat sub-5mm hourly change as flat

    let prevSlope = 0; // -1 falling, +1 rising, 0 flat/unknown
    for (let i = 1; i < heights.length; i++) {
      const h = heights[i];
      const prev = heights[i - 1];
      if (h == null || prev == null) {
        prevSlope = 0; // gap in data — reset slope tracking
        continue;
      }

      const diff = h - prev;
      const slope = diff > slopeEps ? 1 : diff < -slopeEps ? -1 : 0;
      if (slope === 0) continue; // flat — hold prevSlope across the plateau

      // Rising then falling => the previous sample (i-1) is a high water.
      if (prevSlope === 1 && slope === -1) {
        result.push({ t: this.parseUtc(times[i - 1]), v: prev, type: 'H' });
      } else if (prevSlope === -1 && slope === 1) {
        // Falling then rising => the previous sample is a low water.
        result.push({ t: this.parseUtc(times[i - 1]), v: prev, type: 'L' });
      }
      prevSlope = slope;
    }

    if (result.length === 0) {
      this.logger.warn(
        { samples: heights.length },
        'OpenMeteo modelled tide series yielded no detectable highs/lows',
      );
    }

    return result;
  }
}
