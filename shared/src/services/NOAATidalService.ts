import axios, { AxiosInstance } from "axios";
import axiosRetry from "axios-retry";
import { Logger } from "pino";
import pino from "pino";
import { CacheManager } from "./CacheManager";
import { CircuitBreakerFactory } from "./resilience/circuit-breaker";
import CircuitBreaker from "opossum";
import { RetryClient } from "./resilience/retry-client";

/**
 * REAL NOAA Tides & Currents API Client
 * This is the CRITICAL missing piece for passage planning
 * API Documentation: https://api.tidesandcurrents.noaa.gov/api/prod/
 */

export interface TidalStation {
  id: string;
  name: string;
  lat: number;
  lon: number;
  timezone: string;
  type: "harmonic" | "subordinate";
  reference_id?: string;
}

export interface TidalPrediction {
  time: Date;
  height: number; // in feet or meters based on units
  type?: "H" | "L"; // High or Low tide
}

export interface TidalExtreme {
  time: Date;
  height: number;
  type: "high" | "low";
}

export interface CurrentPrediction {
  time: Date;
  velocity: number; // knots
  direction: number; // degrees true
  type?: "max_flood" | "max_ebb" | "slack";
}

/**
 * A NOAA current-prediction station (mdapi type=currentpredictions).
 * IMPORTANT: these IDs (e.g. "BOS1111_14") are a DISJOINT namespace from tide
 * station IDs (e.g. "8443970") — the currents_predictions product rejects tide
 * station IDs with "Wrong Station ID".
 */
export interface CurrentStation {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

export interface TidalWindow {
  start: Date;
  end: Date;
  minHeight: number;
  maxHeight: number;
  isSafe: boolean;
  reason?: string;
}

export interface TidalData {
  station: TidalStation;
  predictions: TidalPrediction[];
  extremes: TidalExtreme[];
  currentHeight?: number;
  datum: string;
  units: "metric" | "english";
  // Timestamp at which this prediction set was fetched from NOAA. Safety-
  // critical: downstream consumers (agents/tidal) assert freshness against
  // MAX_TIDAL_AGE_MS before returning tides to callers. Populated on fresh
  // fetch; for fallback-cache paths, rehydrated from the cached payload's
  // own fetchedAt so staleness is measured from the original fetch, not the
  // cache-replay moment.
  fetchedAt: Date;
}

export class NOAATidalService {
  private httpClient: AxiosInstance;
  private logger: Logger;
  private cache: CacheManager;
  private stationCache = new Map<string, TidalStation>();
  private stationsBreaker: CircuitBreaker;
  private predictionsBreaker: CircuitBreaker;

  // NOAA Tides API endpoints
  private readonly TIDES_API_BASE =
    "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter";
  private readonly STATIONS_API =
    "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json";
  // Station-list cache keys carry a version suffix: pre-v2 entries were
  // poisoned with [] for 30/90 days by the tidal === "true" filter bug
  // (live mdapi returns boolean true). Bumping the namespace bypasses those
  // entries without requiring a manual Redis flush on deploy.
  private readonly STATION_CACHE_VERSION = "v2";

  constructor(cache: CacheManager, logger?: Logger) {
    this.cache = cache;
    this.logger =
      logger ||
      pino({
        level: process.env.LOG_LEVEL || "info",
      });

    // Create axios instance for NOAA Tides API
    this.httpClient = axios.create({
      timeout: 30000,
      headers: {
        Accept: "application/json",
      },
    });

    // Configure retry logic
    axiosRetry(this.httpClient, {
      retries: 3,
      retryDelay: (retryCount) => retryCount * 1000,
      retryCondition: (error) => {
        return (
          axiosRetry.isNetworkOrIdempotentRequestError(error) ||
          (error.response?.status || 0) >= 500
        );
      },
      onRetry: (retryCount, error) => {
        this.logger.warn(
          `Tidal API retry attempt ${retryCount} for ${error.config?.url}`,
        );
      },
    });

    // Initialize circuit breakers for NOAA Tides API calls
    this.stationsBreaker = CircuitBreakerFactory.create(
      "noaa-tidal-stations",
      this.getAllStations.bind(this),
      {
        timeout: 30000,
        errorThresholdPercentage: 50,
        resetTimeout: 60000,
      },
    );

    this.predictionsBreaker = CircuitBreakerFactory.create(
      "noaa-tidal-predictions",
      this.fetchPredictions.bind(this),
      {
        timeout: 30000,
        errorThresholdPercentage: 50,
        resetTimeout: 60000,
      },
    );

    this.logger.info(
      "NOAA Tidal Service initialized - Critical component ready",
    );
  }

  /**
   * Find nearest tidal stations to a location
   * This is essential for getting accurate local tide predictions
   */
  async findNearestStations(
    lat: number,
    lon: number,
    radiusNM: number = 50,
  ): Promise<TidalStation[]> {
    const cacheKey = `tidal:stations:${this.STATION_CACHE_VERSION}:${lat.toFixed(2)}:${lon.toFixed(2)}:${radiusNM}`;

    // Check cache with metadata (stations don't change often - 30 day TTL).
    // An empty cached list is treated as a miss (never trusted): see the
    // never-cache-empty guards on the write side.
    const cachedData =
      await this.cache.getWithMetadata<TidalStation[]>(cacheKey);
    if (cachedData && cachedData.value && cachedData.value.length > 0) {
      this.logger.debug(
        { age: cachedData.age, ttl: cachedData.ttl },
        "Returning cached tidal stations",
      );
      return cachedData.value;
    }

    try {
      // Fetch all stations with circuit breaker protection
      const allStations: TidalStation[] = await this.stationsBreaker
        .fire()
        .then((result: any) => result)
        .catch(async (error) => {
          // If circuit is open, try to return cached data
          this.logger.warn(
            { error: error.message },
            "Circuit breaker open for stations, checking fallback cache",
          );
          const fallbackCache = await this.cache.get<TidalStation[]>(
            `tidal:stations:fallback:${this.STATION_CACHE_VERSION}`,
          );
          // An empty fallback is treated as a miss — better to fail loudly
          // than to report "no stations" from a poisoned cache entry.
          if (fallbackCache && fallbackCache.length > 0) {
            this.logger.info("Using fallback cached station data");
            return fallbackCache;
          }
          throw error; // Re-throw if no cache available
        });

      // Calculate distances and filter by radius
      const nearbyStations = allStations
        .map((station) => ({
          ...station,
          distance: this.calculateDistance(lat, lon, station.lat, station.lon),
        }))
        .filter((station) => station.distance <= radiusNM)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, 10); // Return top 10 nearest

      // Cache for 30 days (stations don't change often). NEVER cache an empty
      // list: a poisoned [] entry outlives any code fix for up to 30 days and
      // silently disables tidal planning for that location.
      if (nearbyStations.length > 0) {
        await this.cache.setWithTTL(cacheKey, nearbyStations, 2592000); // 30 days = 2592000 seconds
      } else {
        this.logger.warn(
          { lat, lon, radiusNM },
          "No tidal stations within radius — not caching empty station list",
        );
      }

      // Also store fallback cache for circuit breaker. Store the FULL station
      // list (not this query's location-filtered top-10): during a circuit-open
      // event a query for a DIFFERENT location reads this fallback and then
      // distance-filters it. If we stored one location's neighbours, every other
      // location would distance-filter to empty and wrongly report "no stations".
      // Same never-cache-empty guard as above.
      if (allStations.length > 0) {
        await this.cache.setWithTTL(
          `tidal:stations:fallback:${this.STATION_CACHE_VERSION}`,
          allStations,
          7776000,
        ); // 90 days fallback
      } else {
        this.logger.warn(
          "NOAA returned zero tidal stations — not caching empty fallback station list",
        );
      }

      this.logger.info(
        { count: nearbyStations.length },
        "Found nearby tidal stations",
      );
      return nearbyStations;
    } catch (error) {
      this.logger.error({ error }, "Failed to find tidal stations");
      throw new Error("Unable to find nearby tidal stations");
    }
  }

  /**
   * Get tidal predictions for a specific station
   * This is the core functionality - returns actual tide times and heights
   */
  async getTidalPredictions(
    stationId: string,
    startDate: Date,
    endDate: Date,
  ): Promise<TidalData> {
    const cacheKey = `tidal:predictions:${stationId}:${startDate.toISOString()}:${endDate.toISOString()}`;

    // Check cache with metadata (24 hour TTL for predictions)
    const cachedData = await this.cache.getWithMetadata<TidalData>(cacheKey);
    if (cachedData && cachedData.value) {
      this.logger.debug(
        {
          stationId,
          age: cachedData.age,
          ttl: cachedData.ttl,
        },
        "Returning cached tidal predictions",
      );
      // JSON round-trip through the cache turns Date into string; rehydrate so
      // downstream consumers work on real Date instances. This covers not just
      // fetchedAt (freshness assertion) but every predictions[].time and
      // extremes[].time — calculateTidalWindows calls .getTime() on those and
      // would throw "getTime is not a function" on any cache hit otherwise.
      const cachedValue = cachedData.value;
      if (cachedValue.fetchedAt && !(cachedValue.fetchedAt instanceof Date)) {
        cachedValue.fetchedAt = new Date(
          cachedValue.fetchedAt as unknown as string,
        );
      }
      if (Array.isArray(cachedValue.predictions)) {
        cachedValue.predictions = cachedValue.predictions.map((p) => ({
          ...p,
          time: p.time instanceof Date ? p.time : new Date(p.time),
        }));
      }
      if (Array.isArray(cachedValue.extremes)) {
        cachedValue.extremes = cachedValue.extremes.map((e) => ({
          ...e,
          time: e.time instanceof Date ? e.time : new Date(e.time),
        }));
      }
      return cachedValue;
    }

    try {
      // Format dates for NOAA API (YYYYMMDD HH:MM)
      const beginDate = this.formatDate(startDate);
      const endDateStr = this.formatDate(endDate);
      const range = Math.ceil(
        (endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60),
      );

      // Track whether predictions came from a circuit-breaker fallback cache,
      // and if so, the original fetch time — so TidalData.fetchedAt reflects
      // when the predictions were actually retrieved from NOAA, not when this
      // fallback path happened to run. Without this, a stale fallback would
      // sail past the downstream MAX_TIDAL_AGE_MS check.
      let fallbackFetchedAt: Date | null = null;

      // Fetch predictions and extremes in parallel with circuit breaker protection
      const [predictions, extremes, station] = await Promise.all([
        this.predictionsBreaker
          .fire(stationId, beginDate, range)
          .then((result: any) => result)
          .catch(async (error) => {
            // If circuit is open, try to return cached data
            this.logger.warn(
              { error: error.message },
              "Circuit breaker open for predictions, checking fallback cache",
            );
            const fallbackCache = await this.cache.get<{
              predictions: TidalPrediction[];
              fetchedAt: string | Date;
            }>(`tidal:predictions:fallback:${stationId}`);
            if (fallbackCache && Array.isArray(fallbackCache.predictions)) {
              this.logger.info("Using fallback cached predictions data");
              fallbackFetchedAt =
                fallbackCache.fetchedAt instanceof Date
                  ? fallbackCache.fetchedAt
                  : new Date(fallbackCache.fetchedAt);
              return fallbackCache.predictions;
            }
            throw error; // Re-throw if no cache available
          }),
        this.fetchExtremes(stationId, beginDate, endDateStr),
        this.getStationInfo(stationId),
      ]);

      const fetchedAt = fallbackFetchedAt ?? new Date();
      const tidalData: TidalData = {
        station,
        predictions,
        extremes,
        currentHeight: predictions[0]?.height, // First prediction is nearest to current
        datum: "MLLW",
        units: "english",
        fetchedAt,
      };

      // Cache for 24 hours (tide predictions)
      await this.cache.setWithTTL(cacheKey, tidalData, 86400); // 24 hours = 86400 seconds

      // Store fallback cache for circuit breaker. Persist the fetch timestamp
      // alongside the payload so a future fallback-path read can preserve it
      // and the tidal-agent freshness assertion measures staleness from the
      // original NOAA fetch, not from the fallback-replay moment.
      await this.cache.setWithTTL(
        `tidal:predictions:fallback:${stationId}`,
        { predictions, fetchedAt },
        604800, // 7 days fallback
      );

      this.logger.info(
        {
          stationId,
          predictions: predictions.length,
          extremes: extremes.length,
        },
        "Retrieved tidal predictions successfully",
      );

      return tidalData;
    } catch (error) {
      this.logger.error(
        { error, stationId },
        "Failed to get tidal predictions",
      );
      throw new Error(
        `Unable to retrieve tidal predictions for station ${stationId}`,
      );
    }
  }

  /**
   * Fetch hourly predictions from NOAA
   */
  private async fetchPredictions(
    stationId: string,
    beginDate: string,
    hours: number,
  ): Promise<TidalPrediction[]> {
    const params = {
      product: "predictions",
      station: stationId,
      datum: "MLLW", // Mean Lower Low Water
      units: "english", // feet
      time_zone: "gmt",
      format: "json",
      begin_date: beginDate,
      range: hours,
      interval: "h", // hourly predictions
    };

    // Use retry logic for resilience
    const data = await RetryClient.requestWithRetry<any>(
      () => this.httpClient.get(this.TIDES_API_BASE, { params }),
      {
        retries: 3,
        minTimeout: 1000,
        onFailedAttempt: (error) => {
          this.logger.warn(
            {
              attempt: error.attemptNumber,
              stationId,
            },
            "Tidal predictions fetch retry",
          );
        },
      },
    );

    if (data.error) {
      throw new Error(data.error.message);
    }

    return data.predictions.map((pred: any) => ({
      time: new Date(pred.t + "Z"), // Add Z for UTC
      height: parseFloat(pred.v),
    }));
  }

  /**
   * Fetch high/low tide times from NOAA
   */
  private async fetchExtremes(
    stationId: string,
    beginDate: string,
    endDate: string,
  ): Promise<TidalExtreme[]> {
    const params = {
      product: "predictions",
      station: stationId,
      datum: "MLLW",
      units: "english",
      time_zone: "gmt",
      format: "json",
      begin_date: beginDate,
      end_date: endDate,
      interval: "hilo", // High/Low predictions only
    };

    // Use retry logic for resilience
    const data = await RetryClient.requestWithRetry<any>(
      () => this.httpClient.get(this.TIDES_API_BASE, { params }),
      {
        retries: 3,
        minTimeout: 1000,
        onFailedAttempt: (error) => {
          this.logger.warn(
            {
              attempt: error.attemptNumber,
              stationId,
            },
            "Tidal predictions fetch retry",
          );
        },
      },
    );

    if (data.error) {
      throw new Error(data.error.message);
    }

    return data.predictions.map((pred: any) => ({
      time: new Date(pred.t + "Z"),
      height: parseFloat(pred.v),
      type: pred.type === "H" ? "high" : "low",
    }));
  }

  /**
   * Get current predictions for a NOAA CURRENT station.
   *
   * `stationId` must be a current-prediction station ID (mdapi
   * type=currentpredictions, e.g. "BOS1111_14") — NOT a tide station ID.
   * The two are disjoint namespaces; NOAA rejects tide IDs with
   * "Wrong Station ID". Resolve an ID with getCurrentPredictionsNear().
   *
   * Fail-safe contract: returns [] on any error (currents are advisory), but
   * the NOAA error message is always logged — never silently swallowed.
   */
  async getCurrentPredictions(
    stationId: string,
    startDate: Date,
    hours: number = 24,
  ): Promise<CurrentPrediction[]> {
    const params = {
      product: "currents_predictions",
      station: stationId,
      units: "english", // knots
      time_zone: "gmt",
      format: "json",
      begin_date: this.formatDate(startDate),
      range: hours,
      interval: "6", // 6-minute intervals
    };

    try {
      // Use retry logic for resilience
      const data = await RetryClient.requestWithRetry<any>(
        () => this.httpClient.get(this.TIDES_API_BASE, { params }),
        {
          retries: 3,
          minTimeout: 1000,
          onFailedAttempt: (error) => {
            this.logger.warn(
              {
                attempt: error.attemptNumber,
                stationId,
              },
              "Current predictions fetch retry",
            );
          },
        },
      );

      if (data.error) {
        // Surface WHY NOAA rejected the request — "Wrong Station ID" here
        // means a tide-station ID leaked into the currents namespace.
        this.logger.warn(
          { stationId, noaaError: data.error.message ?? data.error },
          "Current predictions not available for station",
        );
        return [];
      }

      // Live currents_predictions shape: { current_predictions: { cp: [
      //   { Time: "YYYY-MM-DD HH:mm", Velocity_Major, meanFloodDir,
      //     meanEbbDir, ... } ] } }. Velocity_Major is SIGNED knots:
      // positive = flooding, negative = ebbing. Also accept a flat array of
      // { t, v, d } defensively.
      const cp = Array.isArray(data.current_predictions)
        ? data.current_predictions
        : data.current_predictions?.cp;
      if (!Array.isArray(cp)) {
        this.logger.warn(
          { stationId },
          "Unexpected NOAA current predictions payload shape",
        );
        return [];
      }

      return cp.map((pred: any) => {
        const vMajor = parseFloat(pred.Velocity_Major ?? pred.v);
        const floodDir = parseFloat(pred.meanFloodDir ?? pred.d);
        const ebbDir = parseFloat(pred.meanEbbDir ?? pred.d);
        const rawTime = String(pred.Time ?? pred.t ?? "");
        return {
          // time_zone=gmt above, but NOAA omits the offset — pin to UTC.
          time: new Date(rawTime.replace(" ", "T") + "Z"),
          // Report speed as magnitude with the direction the water actually
          // flows (flood dir when flooding, ebb dir when ebbing). A signed
          // ebb velocity would be understated by worst-case Math.max()
          // consumers downstream — an unsafe adverse-current estimate.
          velocity: Math.abs(vMajor),
          direction: vMajor >= 0 ? floodDir : ebbDir,
          type: this.classifyCurrentType(vMajor),
        };
      });
    } catch (error) {
      this.logger.warn(
        { error, stationId },
        "Failed to get current predictions",
      );
      return [];
    }
  }

  /**
   * Get current predictions for a location by discovering the nearest NOAA
   * current-prediction station. Returns [] (honest "no current data") when no
   * current station exists within `radiusNM` — most coastlines have far
   * sparser current coverage than tide coverage.
   */
  async getCurrentPredictionsNear(
    lat: number,
    lon: number,
    startDate: Date,
    hours: number = 24,
    radiusNM: number = 50,
  ): Promise<CurrentPrediction[]> {
    try {
      const nearest = await this.findNearestCurrentStations(lat, lon, radiusNM);
      if (nearest.length === 0) {
        this.logger.info(
          { lat, lon, radiusNM },
          "No NOAA current-prediction stations within radius — returning no current data",
        );
        return [];
      }
      this.logger.debug(
        {
          lat,
          lon,
          stationId: nearest[0].id,
          stationName: nearest[0].name,
          distanceNM: Math.round(nearest[0].distance * 10) / 10,
        },
        "Resolved nearest current-prediction station",
      );
      return await this.getCurrentPredictions(nearest[0].id, startDate, hours);
    } catch (error) {
      this.logger.warn(
        { error, lat, lon },
        "Current-station discovery failed — returning no current data",
      );
      return [];
    }
  }

  /**
   * Find nearest NOAA current-prediction stations to a location.
   * Mirrors findNearestStations but over the currents station namespace.
   */
  async findNearestCurrentStations(
    lat: number,
    lon: number,
    radiusNM: number = 50,
  ): Promise<(CurrentStation & { distance: number })[]> {
    const allStations = await this.getAllCurrentStations();
    return allStations
      .map((station) => ({
        ...station,
        distance: this.calculateDistance(lat, lon, station.lat, station.lon),
      }))
      .filter((station) => station.distance <= radiusNM)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 5);
  }

  /**
   * Get all NOAA current-prediction stations (cached, never caches empty).
   */
  private async getAllCurrentStations(): Promise<CurrentStation[]> {
    const cacheKey = `tidal:current_stations:${this.STATION_CACHE_VERSION}`;

    const cached = await this.cache.get<CurrentStation[]>(cacheKey);
    if (cached && cached.length > 0) {
      return cached;
    }

    const data = await RetryClient.requestWithRetry<any>(
      () =>
        this.httpClient.get(this.STATIONS_API, {
          params: { type: "currentpredictions" },
        }),
      {
        retries: 3,
        minTimeout: 1000,
        onFailedAttempt: (error) => {
          this.logger.warn(
            { attempt: error.attemptNumber },
            "Current stations fetch retry",
          );
        },
      },
    );

    const stations: CurrentStation[] = (data.stations ?? [])
      .map((s: any) => ({
        id: s.id,
        name: s.name,
        lat: parseFloat(s.lat),
        lon: parseFloat(s.lng),
      }))
      .filter(
        (s: CurrentStation) =>
          Boolean(s.id) && Number.isFinite(s.lat) && Number.isFinite(s.lon),
      );

    if (stations.length === 0) {
      // Same never-cache-empty rule as tide stations.
      this.logger.warn(
        { receivedFromNoaa: data.stations?.length ?? 0 },
        "Zero current-prediction stations from NOAA mdapi — not caching",
      );
      return stations;
    }

    await this.cache.setWithTTL(cacheKey, stations, 2592000); // 30 days

    return stations;
  }

  /**
   * Calculate safe tidal windows for navigation
   * Critical for shallow draft vessels and bridge clearances
   */
  async calculateTidalWindows(
    stationId: string,
    startDate: Date,
    durationHours: number,
    requirements: {
      minTideHeight: number; // Minimum water depth needed
      maxTideHeight?: number; // Maximum height (for bridges)
      preferRising?: boolean; // Prefer rising tide for grounding safety
    },
  ): Promise<TidalWindow[]> {
    const endDate = new Date(
      startDate.getTime() + durationHours * 60 * 60 * 1000,
    );
    const tidalData = await this.getTidalPredictions(
      stationId,
      startDate,
      endDate,
    );

    const windows: TidalWindow[] = [];
    let currentWindow: TidalWindow | null = null;

    for (const prediction of tidalData.predictions) {
      const heightOk =
        prediction.height >= requirements.minTideHeight &&
        (!requirements.maxTideHeight ||
          prediction.height <= requirements.maxTideHeight);

      if (heightOk) {
        if (!currentWindow) {
          currentWindow = {
            start: prediction.time,
            end: prediction.time,
            minHeight: prediction.height,
            maxHeight: prediction.height,
            isSafe: true,
          };
        } else {
          currentWindow.end = prediction.time;
          currentWindow.minHeight = Math.min(
            currentWindow.minHeight,
            prediction.height,
          );
          currentWindow.maxHeight = Math.max(
            currentWindow.maxHeight,
            prediction.height,
          );
        }
      } else {
        if (currentWindow) {
          // Window must be at least 1 hour to be useful
          if (
            currentWindow.end.getTime() - currentWindow.start.getTime() >=
            3600000
          ) {
            windows.push(currentWindow);
          }
          currentWindow = null;
        }
      }
    }

    // Add final window if exists
    if (
      currentWindow &&
      currentWindow.end.getTime() - currentWindow.start.getTime() >= 3600000
    ) {
      windows.push(currentWindow);
    }

    this.logger.info(
      {
        stationId,
        windowsFound: windows.length,
        requirements,
      },
      "Calculated tidal windows",
    );

    return windows;
  }

  /**
   * Get all tidal stations (cached)
   */
  private async getAllStations(): Promise<TidalStation[]> {
    const cacheKey = `tidal:all_stations:${this.STATION_CACHE_VERSION}`;

    // Check cache (30 day TTL - stations rarely change). Empty entries are
    // never trusted — refetch instead of reporting "no stations" from cache.
    const cached = await this.cache.get<TidalStation[]>(cacheKey);
    if (cached && cached.length > 0) {
      return cached;
    }

    // Use retry logic for resilience
    const data = await RetryClient.requestWithRetry<any>(
      () => this.httpClient.get(this.STATIONS_API),
      {
        retries: 3,
        minTimeout: 1000,
        onFailedAttempt: (error) => {
          this.logger.warn(
            {
              attempt: error.attemptNumber,
            },
            "Stations fetch retry",
          );
        },
      },
    );

    const stations: TidalStation[] = data.stations
      // Live mdapi returns tidal as BOOLEAN true (verified 2026-07: 237
      // boolean, 0 string). Accept the string form defensively for any
      // older/alternate payloads.
      .filter((s: any) => s.tidal === true || s.tidal === "true")
      .map((s: any) => ({
        id: s.id,
        name: s.name,
        lat: parseFloat(s.lat),
        lon: parseFloat(s.lng),
        timezone: s.timezone,
        type: s.type === "H" ? "harmonic" : "subordinate",
        reference_id: s.reference_id,
      }));

    if (stations.length === 0) {
      // NEVER persist an empty station list — a poisoned entry disables the
      // entire tidal subsystem for the 30-day TTL, outliving any code fix.
      this.logger.warn(
        { receivedFromNoaa: data.stations?.length ?? 0 },
        "Zero tidal stations after filtering NOAA mdapi response — not caching",
      );
      return stations;
    }

    // Cache for 30 days (station list rarely changes)
    await this.cache.setWithTTL(cacheKey, stations, 2592000); // 30 days = 2592000 seconds

    return stations;
  }

  /**
   * Get station information
   */
  private async getStationInfo(stationId: string): Promise<TidalStation> {
    if (this.stationCache.has(stationId)) {
      return this.stationCache.get(stationId)!;
    }

    const allStations = await this.getAllStations();
    const station = allStations.find((s) => s.id === stationId);

    if (!station) {
      throw new Error(`Station ${stationId} not found`);
    }

    this.stationCache.set(stationId, station);
    return station;
  }

  /**
   * Calculate distance between two points (nautical miles)
   */
  private calculateDistance(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number,
  ): number {
    const R = 3440.065; // Earth radius in nautical miles
    const φ1 = (lat1 * Math.PI) / 180;
    const φ2 = (lat2 * Math.PI) / 180;
    const Δφ = ((lat2 - lat1) * Math.PI) / 180;
    const Δλ = ((lon2 - lon1) * Math.PI) / 180;

    const a =
      Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
      Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);

    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  /**
   * Format date for NOAA API
   */
  private formatDate(date: Date): string {
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, "0");
    const day = String(date.getUTCDate()).padStart(2, "0");
    const hours = String(date.getUTCHours()).padStart(2, "0");
    const minutes = String(date.getUTCMinutes()).padStart(2, "0");
    return `${year}${month}${day} ${hours}:${minutes}`;
  }

  /**
   * Classify current type based on velocity
   */
  private classifyCurrentType(
    velocity: number,
  ): CurrentPrediction["type"] | undefined {
    if (Math.abs(velocity) < 0.1) return "slack";
    if (velocity > 0.5) return "max_flood";
    if (velocity < -0.5) return "max_ebb";
    return undefined;
  }
}

// Export for immediate use
export const noaaTidalService = (cache: CacheManager, logger?: Logger) =>
  new NOAATidalService(cache, logger);
