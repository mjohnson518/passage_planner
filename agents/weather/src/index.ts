import {
  BaseAgent,
  NOAAWeatherService,
  GlobalWeatherService,
  CacheManager,
  CircuitBreakerFactory,
  NDBCBuoyService,
  GribService,
  loggerRedactOptions,
} from "@passage-planner/shared";
import {
  MCPValidationError as ValidationError,
  NOAAAPIError,
  toMCPError,
} from "@passage-planner/shared";
import { Logger } from "pino";
import pino from "pino";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

/**
 * SAFETY-CRITICAL: Hard ceiling on how old weather data may be before we
 * refuse to let it drive a navigation decision. CLAUDE.md mandates rejecting
 * weather >1h old; we enforce it here rather than only warning, because a
 * silent warning can be ignored but a thrown error forces the caller to refetch.
 */
export const MAX_WEATHER_AGE_MS = 60 * 60 * 1000;

/**
 * get_route_weather limits: hard cap on sample points per call, the cell
 * size (degrees) samples are deduplicated into (one provider fetch per
 * cell), and the fetch-concurrency pool for unique cells.
 */
export const ROUTE_WEATHER_MAX_SAMPLES = 60;
export const ROUTE_WEATHER_CELL_DEG = 0.5;
export const ROUTE_WEATHER_FETCH_POOL = 4;

export class StaleWeatherError extends Error {
  constructor(
    public readonly ageMinutes: number,
    public readonly issuedAt: Date,
  ) {
    super(
      `Weather data is ${ageMinutes} minutes old (max 60). Refusing to return — ` +
        `stale data cannot safely drive passage decisions. Refresh the forecast.`,
    );
    this.name = "StaleWeatherError";
  }
}

export function assertWeatherFresh(
  issuedAt: Date | string | number,
  now: number = Date.now(),
): void {
  const issued = issuedAt instanceof Date ? issuedAt : new Date(issuedAt);
  const ageMs = now - issued.getTime();
  if (Number.isNaN(ageMs) || ageMs > MAX_WEATHER_AGE_MS) {
    const ageMinutes = Number.isNaN(ageMs)
      ? Infinity
      : Math.round(ageMs / 60_000);
    throw new StaleWeatherError(ageMinutes, issued);
  }
}

export class WeatherAgent extends BaseAgent {
  /**
   * Region-aware weather provider. Routes US-coverage coords to NOAA and
   * everyone else to Open-Meteo, preserving the same forecast shape so the
   * rest of this agent (safety scoring, formatting, freshness checks) does
   * not need to know which provider answered.
   */
  private weatherService: GlobalWeatherService;
  private buoyService: NDBCBuoyService;
  private gribService: GribService;
  private cache: CacheManager;

  constructor() {
    const logger = pino({
      level: process.env.LOG_LEVEL || "info",
      transport: {
        target: "pino-pretty",
        options: { colorize: true },
      },
      ...loggerRedactOptions,
    });

    super(
      {
        name: "Weather Analysis Agent",
        version: "2.0.0",
        description:
          "Provides real-time marine weather forecasts and safety analysis using NOAA data",
        healthCheckInterval: 30000,
      },
      logger,
    );

    this.cache = new CacheManager(logger);
    this.weatherService = new GlobalWeatherService(this.cache, logger);
    this.buoyService = new NDBCBuoyService(this.cache, logger);
    this.gribService = new GribService(this.cache, logger);

    this.setupTools();
  }

  protected getAgentSpecificHealth(): any {
    return {
      weatherServiceActive: true,
      cacheStatus: "active",
      lastForecastTime: new Date(),
    };
  }

  private setupTools() {
    // List available tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: "get_marine_weather",
            description:
              "Get comprehensive marine weather forecast for a location",
            inputSchema: {
              type: "object",
              properties: {
                latitude: { type: "number", minimum: -90, maximum: 90 },
                longitude: { type: "number", minimum: -180, maximum: 180 },
                days: {
                  type: "number",
                  minimum: 1,
                  maximum: 16,
                  default: 7,
                  description:
                    "Forecast horizon in days. Open-Meteo serves up to 16 days " +
                    "(wave models end near day 10); NOAA self-caps at ~7 days " +
                    "(NWS publishes ~14 half-day periods). Requesting more than " +
                    "a provider covers returns that provider's full horizon.",
                },
              },
              required: ["latitude", "longitude"],
            },
          },
          {
            name: "check_weather_safety",
            description: "Check if weather conditions are safe for sailing",
            inputSchema: {
              type: "object",
              properties: {
                latitude: { type: "number" },
                longitude: { type: "number" },
                days: {
                  type: "number",
                  minimum: 1,
                  maximum: 16,
                  default: 3,
                  description:
                    "Forecast horizon in days to evaluate safety over. " +
                    "Same provider caps as get_marine_weather (NOAA ~7d, Open-Meteo 16d).",
                },
                maxWindSpeed: {
                  type: "number",
                  description: "Maximum safe wind speed in knots",
                },
                maxWaveHeight: {
                  type: "number",
                  description: "Maximum safe wave height in meters",
                },
                minVisibility: {
                  type: "number",
                  description: "Minimum required visibility in nm",
                },
              },
              required: ["latitude", "longitude"],
            },
          },
          {
            name: "get_weather_windows",
            description: "Find safe weather windows for sailing",
            inputSchema: {
              type: "object",
              properties: {
                startLat: { type: "number" },
                startLon: { type: "number" },
                endLat: { type: "number" },
                endLon: { type: "number" },
                departureDate: { type: "string", format: "date" },
                durationHours: { type: "number", minimum: 1 },
                maxWindSpeed: { type: "number" },
                maxWaveHeight: { type: "number" },
              },
              required: [
                "startLat",
                "startLon",
                "endLat",
                "endLon",
                "departureDate",
                "durationHours",
              ],
            },
          },
          {
            name: "get_buoy_wave_data",
            description:
              "Get real-time wave measurements from NDBC buoys along a route",
            inputSchema: {
              type: "object",
              properties: {
                waypoints: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      latitude: { type: "number" },
                      longitude: { type: "number" },
                    },
                    required: ["latitude", "longitude"],
                  },
                  description: "Route waypoints to search for nearby buoys",
                },
                radius_nm: {
                  type: "number",
                  default: 50,
                  description: "Search radius in nautical miles",
                },
              },
              required: ["waypoints"],
            },
          },
          {
            name: "get_route_wind_field",
            description:
              "Get gridded wind and wave forecast data along a route for weather routing",
            inputSchema: {
              type: "object",
              properties: {
                waypoints: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      latitude: { type: "number" },
                      longitude: { type: "number" },
                    },
                    required: ["latitude", "longitude"],
                  },
                  description: "Route waypoints to get wind field for",
                },
                forecastHours: {
                  type: "array",
                  items: { type: "number" },
                  description:
                    "Forecast hours to retrieve (default: [0, 6, 12, 18, 24, 48, 72])",
                },
              },
              required: ["waypoints"],
            },
          },
          {
            name: "get_route_weather",
            description:
              "Get time-aligned weather at route sample points (each sampled at its ETA). " +
              "Every sample carries an explicit status: 'forecast' (real fetched data covers " +
              "the ETA), 'beyond-horizon' (ETA past all provider data — conditions UNKNOWN, " +
              "never fabricated), or 'unavailable' (fetch failed). Waves may end before wind " +
              "(Open-Meteo waves ~10d vs wind 16d): then waveStatus='beyond-wave-horizon' and " +
              "waveM is null, never 0.",
            inputSchema: {
              type: "object",
              properties: {
                samples: {
                  type: "array",
                  minItems: 1,
                  maxItems: 60,
                  items: {
                    type: "object",
                    properties: {
                      lat: { type: "number", minimum: -90, maximum: 90 },
                      lon: { type: "number", minimum: -180, maximum: 180 },
                      etaIso: {
                        type: "string",
                        format: "date-time",
                        description:
                          "Estimated time of arrival at this point (ISO 8601)",
                      },
                    },
                    required: ["lat", "lon", "etaIso"],
                  },
                  description:
                    "Route sample points with per-point ETAs (max 60). Points are " +
                    "deduplicated into 0.5° cells so nearby samples share one fetch.",
                },
              },
              required: ["samples"],
            },
          },
          {
            name: "health",
            description:
              "Check the health status of the Weather Agent and its dependencies",
            inputSchema: {
              type: "object",
              properties: {},
            },
          },
        ],
      };
    });

    // Handle tool calls
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        switch (name) {
          case "get_marine_weather":
            return await this.getMarineWeather(args);

          case "check_weather_safety":
            return await this.checkWeatherSafety(args);

          case "get_weather_windows":
            return await this.getWeatherWindows(args);

          case "get_buoy_wave_data":
            return await this.getBuoyWaveData(args);

          case "get_route_wind_field":
            return await this.getRouteWindField(args);

          case "get_route_weather":
            return await this.getRouteWeather(args);

          case "health":
            return await this.checkHealth();

          default:
            throw new Error(`Unknown tool: ${name}`);
        }
      } catch (error) {
        this.logger.error({ error, tool: name }, "Tool execution failed");
        throw error;
      }
    });
  }

  private async getMarineWeather(args: any): Promise<any> {
    const { latitude, longitude, days = 7 } = args;

    try {
      // Validate coordinates
      ValidationError.validateCoordinates(latitude, longitude);
      const forecast = await this.weatherService.getMarineForecast(
        latitude,
        longitude,
        days,
      );

      // SAFETY: enforce the 1h freshness ceiling on WHEN WE FETCHED the data
      // (fetchedAt), not the model generation time (issuedAt). NWS gridpoint
      // runs routinely go 1-3h between regenerations, so gating on issuedAt
      // hard-rejects perfectly valid latest-available forecasts. Model age is
      // surfaced separately below as a transparency warning.
      assertWeatherFresh(forecast.fetchedAt ?? forecast.issuedAt);
      this.warnIfModelStale(forecast);

      // PROVENANCE: expose fetchedAt (when the provider was actually called —
      // preserved as-is across cache hits so cache age counts toward the 1h
      // staleness gate) and issuedAt (model-run time, transparency only) in a
      // top-level metadata block so the orchestrator can gate on fetch age
      // without digging through the content array. Fall back to issuedAt when
      // fetchedAt is missing — issuedAt is always older, so the fallback errs
      // toward rejecting, never accepting, borderline-stale data.
      const fetchedAtIso = new Date(
        forecast.fetchedAt ?? forecast.issuedAt,
      ).toISOString();

      return {
        content: [
          {
            type: "text",
            text: this.formatWeatherSummary(forecast, days),
          },
          {
            type: "data",
            data: forecast,
          },
        ],
        metadata: {
          fetchedAt: fetchedAtIso,
          issuedAt: new Date(forecast.issuedAt).toISOString(),
          requestedDays: days,
        },
      };
    } catch (error) {
      const mcpError = toMCPError(error);
      this.logger.error(
        {
          error: mcpError.toJSON(),
          args,
        },
        "Failed to get marine weather",
      );

      return {
        content: [
          {
            type: "text",
            text: `Unable to retrieve weather forecast: ${mcpError.message}`,
          },
        ],
        isError: true,
        errorCode: mcpError.code,
        retryable: mcpError.retryable,
      };
    }
  }

  private async checkWeatherSafety(args: any): Promise<any> {
    const {
      latitude,
      longitude,
      // Horizon over which the safety verdict is computed. Callers planning a
      // passage that arrives beyond 3 days MUST pass the full horizon — a
      // verdict over a shorter window silently ignores arrival-day weather.
      days = 3,
      maxWindSpeed = 25,
      maxWaveHeight = 2,
      minVisibility = 5,
    } = args;

    try {
      const forecast = await this.weatherService.getMarineForecast(
        latitude,
        longitude,
        days,
      );
      // SAFETY: same freshness gate as get_marine_weather — a safety verdict
      // must never be computed from stale data.
      assertWeatherFresh(forecast.fetchedAt ?? forecast.issuedAt);
      const safetyCheck = await this.weatherService.checkSafetyConditions(
        forecast,
        { maxWindSpeed, maxWaveHeight, minVisibility },
      );

      return {
        content: [
          {
            type: "text",
            text: safetyCheck.safe
              ? "✅ Weather conditions are SAFE for sailing"
              : "⚠️ Weather conditions are UNSAFE for sailing",
          },
          {
            type: "data",
            data: {
              safe: safetyCheck.safe,
              warnings: safetyCheck.warnings,
              forecast: forecast,
            },
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Unable to check weather safety: ${(error as Error).message}`,
          },
        ],
        isError: true,
      };
    }
  }

  private async getWeatherWindows(args: any): Promise<any> {
    const {
      startLat,
      startLon,
      endLat,
      endLon,
      departureDate,
      durationHours,
      maxWindSpeed = 25,
      maxWaveHeight = 2,
    } = args;

    try {
      // SAFETY: durationHours drives the window end time. If it is missing or
      // invalid, `windowEnd` becomes Invalid Date, every warning-overlap check
      // silently returns false, and every step is emitted as a "safe" window.
      // Fail loud instead.
      if (
        typeof durationHours !== "number" ||
        !Number.isFinite(durationHours) ||
        durationHours <= 0
      ) {
        throw new ValidationError(
          "durationHours is required and must be a positive number of hours",
          "durationHours",
        );
      }

      const [startForecast, endForecast] = await Promise.all([
        this.weatherService.getMarineForecast(startLat, startLon, 7),
        this.weatherService.getMarineForecast(endLat, endLon, 7),
      ]);

      // SAFETY: reject stale forecasts before deriving weather windows.
      assertWeatherFresh(startForecast.fetchedAt ?? startForecast.issuedAt);
      assertWeatherFresh(endForecast.fetchedAt ?? endForecast.issuedAt);

      const windows = this.findSafeWindows(
        startForecast,
        endForecast,
        new Date(departureDate),
        durationHours,
        { maxWindSpeed, maxWaveHeight, minVisibility: 5 },
      );

      return {
        content: [
          {
            type: "text",
            text:
              windows.length > 0
                ? `Found ${windows.length} safe weather windows for your passage`
                : "No safe weather windows found in the next 7 days",
          },
          {
            type: "data",
            data: {
              windows,
              startForecast,
              endForecast,
            },
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Unable to find weather windows: ${(error as Error).message}`,
          },
        ],
        isError: true,
      };
    }
  }

  private formatWeatherSummary(forecast: any, days: number = 7): string {
    const lines = [
      `🌊 Marine Weather Forecast for ${forecast.location.name || `${forecast.location.latitude.toFixed(2)}°, ${forecast.location.longitude.toFixed(2)}°`}`,
      `Issued: ${forecast.issuedAt.toLocaleString()}`,
      "",
    ];

    if (forecast.warnings.length > 0) {
      lines.push("⚠️ **WEATHER WARNINGS:**");
      forecast.warnings.forEach((w: any) => {
        lines.push(`- ${w.headline} (${w.severity})`);
      });
      lines.push("");
    }

    lines.push("**Forecast:**");
    // SAFETY: cover the FULL requested horizon, not a fixed period count.
    // The old `slice(0, 6)` truncated the text to 3 days for NOAA (half-day
    // periods) and to SIX HOURS for Open-Meteo (hourly periods) — a passage
    // departing in 48h had no arrival-day forecast in the summary at all.
    // Period cadence varies by provider, so filter by TIME, then thin evenly
    // to ~2 entries/day so hourly providers don't flood the text. Sampling
    // only affects this human-readable summary — the complete series ships
    // in the structured data block and drives every safety check.
    const horizonEndMs = Date.now() + days * 24 * 60 * 60 * 1000;
    const periodsInHorizon = (forecast.periods || []).filter(
      (p: any) => new Date(p.startTime).getTime() <= horizonEndMs,
    );
    const maxEntries = days * 2 + 1; // +1 absorbs a partial first period
    const step = Math.max(1, Math.ceil(periodsInHorizon.length / maxEntries));
    const lastIdx = periodsInHorizon.length - 1;
    periodsInHorizon.forEach((period: any, i: number) => {
      // Always include the final in-horizon period so the summary visibly
      // reaches the arrival day even when sampling.
      if (i % step !== 0 && i !== lastIdx) return;
      const start = new Date(period.startTime);
      lines.push(
        `${start.toLocaleDateString()} ${period.isDaytime ? "☀️" : "🌙"}: ${period.shortForecast}`,
      );
      lines.push(`  Wind: ${period.windSpeed} ${period.windDirection}`);
      lines.push(`  Temp: ${period.temperature}°${period.temperatureUnit}`);
    });

    // Transparency: say when the available forecast ends short of the
    // requested horizon (e.g. NOAA self-caps at ~7 days) rather than letting
    // the reader assume silent coverage.
    if (periodsInHorizon.length > 0) {
      const last = periodsInHorizon[lastIdx];
      const lastEndMs = new Date(last.endTime ?? last.startTime).getTime();
      if (Number.isFinite(lastEndMs) && lastEndMs < horizonEndMs) {
        lines.push(
          `Note: forecast coverage ends ${new Date(lastEndMs).toLocaleString()} — short of the requested ${days}-day horizon. Conditions beyond are UNKNOWN, not calm.`,
        );
      }
    }

    return lines.join("\n");
  }

  private findSafeWindows(
    startForecast: any,
    endForecast: any,
    departureDate: Date,
    durationHours: number,
    preferences: any,
  ): any[] {
    const windows = [];
    const endDate = new Date(departureDate);
    endDate.setDate(endDate.getDate() + 7);

    const current = new Date(departureDate);
    while (current < endDate) {
      const windowEnd = new Date(current);
      windowEnd.setHours(windowEnd.getHours() + durationHours);

      const startSafe = this.isWindowSafe(
        startForecast,
        current,
        windowEnd,
        preferences,
      );
      const endSafe = this.isWindowSafe(
        endForecast,
        current,
        windowEnd,
        preferences,
      );

      if (startSafe && endSafe) {
        windows.push({
          start: new Date(current),
          end: new Date(windowEnd),
          conditions: "Safe conditions at both departure and arrival",
        });
      }

      current.setHours(current.getHours() + 6);
    }

    return windows;
  }

  private isWindowSafe(
    forecast: any,
    start: Date,
    end: Date,
    preferences: any,
  ): boolean {
    // Active severe/extreme warnings overlapping the window.
    const activeWarnings = (forecast.warnings || []).filter(
      (w: any) =>
        new Date(w.onset) <= end &&
        new Date(w.expires) >= start &&
        (w.severity === "extreme" || w.severity === "severe"),
    );
    if (activeWarnings.length > 0) {
      return false;
    }

    const inWindow = (t: any): boolean => {
      const time = new Date(t);
      return time >= start && time <= end;
    };

    // SAFETY: the presence of an NWS alert is NOT the only thing that makes a
    // window unsafe. Enforce the caller's forecast thresholds directly, so a
    // 40kt / 4m window with no active alert is correctly rejected.
    const windInWindow = (forecast.windData || []).filter((w: any) =>
      inWindow(w.time),
    );
    if (
      windInWindow.some(
        (w: any) =>
          w.speed > preferences.maxWindSpeed ||
          w.gusts > preferences.maxWindSpeed,
      )
    ) {
      return false;
    }

    const wavesInWindow = (forecast.waveHeight || []).filter((w: any) =>
      inWindow(w.time),
    );
    if (wavesInWindow.some((w: any) => w.height > preferences.maxWaveHeight)) {
      return false;
    }

    if (preferences.minVisibility != null) {
      const visInWindow = (forecast.visibility || []).filter((v: any) =>
        inWindow(v.time),
      );
      if (
        visInWindow.some((v: any) => v.distance < preferences.minVisibility)
      ) {
        return false;
      }
    }

    return true;
  }

  /**
   * Surface (do not throw) a transparency note when the model-generation time
   * (issuedAt) is materially older than the fetch time. The freshness gate is
   * enforced on fetchedAt; this just tells the mariner the latest available run
   * is a few hours old so they can weigh it.
   */
  private warnIfModelStale(forecast: any): void {
    const issued = forecast?.issuedAt ? new Date(forecast.issuedAt) : null;
    if (!issued || Number.isNaN(issued.getTime())) return;
    const ageMs = Date.now() - issued.getTime();
    if (ageMs > MAX_WEATHER_AGE_MS) {
      const ageHours = (ageMs / (60 * 60 * 1000)).toFixed(1);
      forecast.dataWarnings = [
        ...(forecast.dataWarnings || []),
        `Latest available model run is ${ageHours}h old (generated ${issued.toISOString()}). This is the most recent forecast published; verify against official broadcasts.`,
      ];
    }
  }

  private async checkHealth(): Promise<any> {
    const health: any = {
      status: "healthy",
      timestamp: new Date().toISOString(),
      lastSuccess: null,
      errorRate: 0,
      circuitStates: {},
      dependencies: {},
    };

    try {
      // Check circuit breaker states
      const circuitNames = ["noaa-gridpoint", "noaa-forecast"];
      for (const name of circuitNames) {
        const state = (CircuitBreakerFactory as any).getState?.(name);
        const metrics = (CircuitBreakerFactory as any).getMetrics?.(name);

        health.circuitStates[name] = {
          state: state || "UNKNOWN",
          metrics: metrics || {},
        };

        if (state === "OPEN") {
          health.status = "degraded";
        }
      }

      // Check NOAA API connectivity
      try {
        const testForecast = await this.weatherService.getMarineForecast(
          42.3601, // Boston coordinates
          -71.0589,
          1,
        );
        health.dependencies.noaaApi = {
          status: "healthy",
          lastCheck: new Date().toISOString(),
        };
        health.lastSuccess = new Date().toISOString();
      } catch (error: any) {
        health.dependencies.noaaApi = {
          status: "unhealthy",
          error: error.message,
          lastCheck: new Date().toISOString(),
        };
        health.status = "unhealthy";
      }

      // Check Redis connectivity
      try {
        await this.cache.get("health:check");
        health.dependencies.redis = {
          status: "healthy",
          lastCheck: new Date().toISOString(),
        };
      } catch (error: any) {
        health.dependencies.redis = {
          status: "unhealthy",
          error: error.message,
          lastCheck: new Date().toISOString(),
        };
        health.status = "degraded";
      }

      // Calculate error rate (simplified - in production would track over time)
      const failures =
        health.circuitStates["noaa-forecast"]?.metrics?.failures || 0;
      const successes =
        health.circuitStates["noaa-forecast"]?.metrics?.successes || 0;
      const total = failures + successes;
      if (total > 0) {
        health.errorRate = (failures / total) * 100;
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(health, null, 2),
          },
        ],
      };
    } catch (error: any) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: "error",
                error: error.message,
                timestamp: new Date().toISOString(),
              },
              null,
              2,
            ),
          },
        ],
      };
    }
  }

  /**
   * Get real-time wave data from NDBC buoys along a route
   * SAFETY CRITICAL: Provides actual observed wave heights vs forecast estimates
   */
  private async getBuoyWaveData(args: any): Promise<any> {
    const { waypoints, radius_nm = 50 } = args;

    try {
      const routeWaveData = await this.buoyService.getWaveDataForRoute(
        waypoints.map((w: any) => ({ lat: w.latitude, lon: w.longitude })),
        radius_nm,
      );

      const buoySummary =
        routeWaveData.buoys.length > 0
          ? `Found ${routeWaveData.buoys.length} NDBC buoy(s) along route. ` +
            `Worst conditions: ${routeWaveData.worstConditions?.significantWaveHeight?.toFixed(1) || "N/A"}m wave height. ` +
            `Overall hazard: ${routeWaveData.overallHazard?.level ?? "unknown"}` +
            `${routeWaveData.overallHazard?.description ? ` (${routeWaveData.overallHazard.description})` : ""}. ` +
            `Coverage: ${routeWaveData.coverage}.`
          : "No NDBC buoy data available along this route. Wave estimates are forecast-based only.";

      return {
        content: [
          {
            type: "text",
            text: buoySummary,
          },
          {
            type: "data",
            data: {
              ...routeWaveData,
              fetchedAt: new Date().toISOString(),
              source: "NDBC (National Data Buoy Center)",
            },
          },
        ],
      };
    } catch (error) {
      this.logger.warn(
        { error, waypoints },
        "Failed to fetch route buoy wave data",
      );
      // SAFETY: do not return `overallHazard: "unknown"` — a downstream
      // consumer may treat "unknown" the same as "checked & safe". Surface
      // the degradation explicitly with a flag and a textual warning so the
      // planner can render a "buoy data unavailable" banner and the safety
      // analysis can note the missing data source in the audit log.
      return {
        content: [
          {
            type: "text",
            text:
              "SAFETY NOTICE: Real-time buoy wave data could not be retrieved. " +
              "Wave estimates fall back to model forecasts, which may underestimate " +
              "actual conditions. Cross-check with regional forecasts before departure.",
          },
        ],
        isError: false,
        data: {
          buoys: [],
          worstConditions: null,
          degraded: true,
          degradedReason:
            error instanceof Error ? error.message : "buoy_fetch_failed",
          hazardCheckPerformed: false,
          coverage: "none",
        },
      };
    }
  }

  /**
   * Get gridded wind/wave field along a route for weather routing
   * Returns interpolated forecast data at each waypoint for multiple time steps
   */
  private async getRouteWindField(args: any): Promise<any> {
    const { waypoints, forecastHours } = args;

    try {
      const windField = await this.gribService.getRouteWindField(
        waypoints.map((w: any) => ({
          latitude: w.latitude,
          longitude: w.longitude,
        })),
        forecastHours,
      );

      const summary =
        windField.source !== "unavailable"
          ? `Wind field data for ${windField.waypoints.length} waypoints across ${windField.waypoints[0]?.forecasts?.length || 0} time steps. ` +
            `Worst-case: ${windField.worstCase.maxWindSpeed.toFixed(1)}kt wind, ${windField.worstCase.maxWaveHeight.toFixed(1)}m waves, ${windField.worstCase.minPressure.toFixed(0)}hPa.`
          : "Gridded wind field data unavailable. Forecasts are based on API data only.";

      return {
        content: [
          { type: "text", text: summary },
          { type: "data", data: windField },
        ],
      };
    } catch (error) {
      this.logger.warn(
        { error, waypoints },
        "Failed to fetch route wind field",
      );
      // SAFETY: as with buoy data — surface degradation with an explicit
      // flag rather than returning a silent isError:false. The planner UI
      // needs to know the gridded wind field check did not run.
      return {
        content: [
          {
            type: "text",
            text:
              "SAFETY NOTICE: Gridded wind/wave field unavailable. Weather routing " +
              "fell back to point-forecast data only. Review departure window " +
              "against published marine forecasts before departure.",
          },
        ],
        isError: false,
        data: {
          degraded: true,
          degradedReason:
            error instanceof Error ? error.message : "windfield_fetch_failed",
          hazardCheckPerformed: false,
          source: "unavailable",
        },
      };
    }
  }

  /**
   * get_route_weather — time-aligned weather at route sample points.
   * (SAFETY CRITICAL — ocean-routing remediation §2.4 / Phase 4)
   *
   * Every sample is indexed to ITS OWN ETA hour, and the answer is honest
   * about coverage (Invariant 2: never present forecast-grade confidence
   * beyond the horizon):
   * - 'forecast'        — the ETA hour exists in real fetched data.
   * - 'beyond-horizon'  — the ETA is past ALL provider data. No numbers are
   *                       fabricated; the sample carries only horizonEndIso.
   * - 'unavailable'     — the fetch for this sample's cell failed (or came
   *                       back stale). Fail-honest, never fail-calm.
   * Waves can end before wind (Open-Meteo waves ~10d vs wind 16d): then
   * waveStatus='beyond-wave-horizon' and waveM is null — NEVER 0, because a
   * fabricated flat-calm sea state is a life-safety hazard.
   */
  private async getRouteWeather(args: any): Promise<any> {
    try {
      const samples = this.validateRouteWeatherSamples(args?.samples);

      // Horizon request sized to the LAST arrival, clamped to the same 3..16
      // day window the planner uses (Open-Meteo max 16d; NOAA self-caps ~7d).
      const nowMs = Date.now();
      const maxEtaMs = Math.max(...samples.map((s) => s.etaMs));
      const days = Math.min(
        16,
        Math.max(3, Math.ceil((maxEtaMs - nowMs) / (24 * 3600_000))),
      );

      // Dedup samples into 0.5° cells — nearby samples share one fetch, and
      // the provider caches (1h TTL) make repeat plans cheap.
      const cellKey = (lat: number, lon: number) =>
        `${(Math.round(lat / ROUTE_WEATHER_CELL_DEG) * ROUTE_WEATHER_CELL_DEG).toFixed(1)},` +
        `${(Math.round(lon / ROUTE_WEATHER_CELL_DEG) * ROUTE_WEATHER_CELL_DEG).toFixed(1)}`;
      const cells = new Map<string, { lat: number; lon: number }>();
      for (const s of samples) {
        const key = cellKey(s.lat, s.lon);
        if (!cells.has(key)) {
          cells.set(key, {
            lat:
              Math.round(s.lat / ROUTE_WEATHER_CELL_DEG) *
              ROUTE_WEATHER_CELL_DEG,
            lon:
              Math.round(s.lon / ROUTE_WEATHER_CELL_DEG) *
              ROUTE_WEATHER_CELL_DEG,
          });
        }
      }

      // Fetch unique cells with a small concurrency pool. Per-cell failures
      // degrade THAT cell's samples to 'unavailable' — they never sink the
      // whole tool call, and they are never papered over as calm.
      const cellEntries = [...cells.entries()];
      const cellResults = new Map<string, { forecast?: any; error?: string }>();
      let next = 0;
      const workers = Array.from(
        { length: Math.min(ROUTE_WEATHER_FETCH_POOL, cellEntries.length) },
        async () => {
          while (next < cellEntries.length) {
            const [key, cell] = cellEntries[next++];
            try {
              const forecast = await this.weatherService.getMarineForecast(
                cell.lat,
                cell.lon,
                days,
              );
              // SAFETY: a stale forecast must not masquerade as coverage.
              assertWeatherFresh(forecast.fetchedAt ?? forecast.issuedAt);
              cellResults.set(key, { forecast });
            } catch (error) {
              this.logger.warn(
                { error, cell, days },
                "get_route_weather: cell fetch failed — samples in this cell are 'unavailable'",
              );
              cellResults.set(key, {
                error: error instanceof Error ? error.message : "fetch_failed",
              });
            }
          }
        },
      );
      await Promise.all(workers);

      const outSamples = samples.map((s) => {
        const cell = cellResults.get(cellKey(s.lat, s.lon));
        if (!cell?.forecast) {
          return {
            lat: s.lat,
            lon: s.lon,
            etaIso: s.etaIso,
            status: "unavailable" as const,
          };
        }
        return this.deriveRouteWeatherSample(s, cell.forecast);
      });

      // Coverage — time-weighted: a leg interval only counts as covered when
      // BOTH endpoints are 'forecast' (conservative — a leg that ends beyond
      // the horizon is not a covered leg).
      let totalMs = 0;
      let coveredMs = 0;
      for (let i = 0; i + 1 < samples.length; i++) {
        const span = Math.max(0, samples[i + 1].etaMs - samples[i].etaMs);
        totalMs += span;
        if (
          outSamples[i].status === "forecast" &&
          outSamples[i + 1].status === "forecast"
        ) {
          coveredMs += span;
        }
      }
      const fraction =
        totalMs > 0
          ? coveredMs / totalMs
          : outSamples.every((o) => o.status === "forecast")
            ? 1
            : 0;
      const firstBeyond = outSamples.find((o) => o.status !== "forecast");
      const coverage: { fraction: number; firstBeyondIso?: string } = {
        fraction,
      };
      if (firstBeyond) coverage.firstBeyondIso = firstBeyond.etaIso;

      const covered = outSamples.filter((o) => o.status === "forecast").length;
      const summary =
        `Route weather: ${covered}/${outSamples.length} sample(s) covered by real forecast data ` +
        `(time-weighted coverage ${(fraction * 100).toFixed(0)}%).` +
        (coverage.firstBeyondIso
          ? ` No forecast from ${coverage.firstBeyondIso} onward — conditions there are UNKNOWN, not calm.`
          : "");

      return {
        content: [
          { type: "text", text: summary },
          { type: "data", data: { samples: outSamples, coverage } },
        ],
        metadata: {
          requestedDays: days,
          sampleCount: outSamples.length,
          uniqueCells: cellEntries.length,
        },
      };
    } catch (error) {
      const mcpError = toMCPError(error);
      this.logger.error(
        { error: mcpError.toJSON() },
        "Failed to get route weather",
      );
      return {
        content: [
          {
            type: "text",
            text: `Unable to retrieve route weather: ${mcpError.message}`,
          },
        ],
        isError: true,
        errorCode: mcpError.code,
        retryable: mcpError.retryable,
      };
    }
  }

  /**
   * Strict input validation for get_route_weather (Zod-equivalent, matching
   * the agent's existing handler-side validation style).
   */
  private validateRouteWeatherSamples(
    raw: any,
  ): Array<{ lat: number; lon: number; etaIso: string; etaMs: number }> {
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new ValidationError(
        "samples is required and must be a non-empty array",
        "samples",
        raw,
      );
    }
    if (raw.length > ROUTE_WEATHER_MAX_SAMPLES) {
      throw new ValidationError(
        `samples exceeds the maximum of ${ROUTE_WEATHER_MAX_SAMPLES} (got ${raw.length}). ` +
          "Thin the route sampling before calling get_route_weather.",
        "samples",
        raw.length,
      );
    }
    return raw.map((s: any, i: number) => {
      if (
        typeof s?.lat !== "number" ||
        typeof s?.lon !== "number" ||
        !Number.isFinite(s.lat) ||
        !Number.isFinite(s.lon)
      ) {
        throw new ValidationError(
          `samples[${i}] lat/lon must be finite numbers`,
          "samples.latlon",
          s,
        );
      }
      ValidationError.validateCoordinates(s.lat, s.lon);
      if (typeof s?.etaIso !== "string") {
        throw new ValidationError(
          `samples[${i}].etaIso is required and must be an ISO 8601 string`,
          "samples.etaIso",
          s?.etaIso,
        );
      }
      const etaMs = new Date(s.etaIso).getTime();
      if (!Number.isFinite(etaMs)) {
        throw new ValidationError(
          `samples[${i}].etaIso is not a parseable date: ${s.etaIso}`,
          "samples.etaIso",
          s.etaIso,
        );
      }
      return { lat: s.lat, lon: s.lon, etaIso: s.etaIso, etaMs };
    });
  }

  /**
   * Index one sample's ETA into a fetched forecast:
   * - wind horizon = the last real data hour (last wind entry / period end);
   * - ETA within it ⇒ 'forecast' with the NEAREST wind entry (NOAA's 12h
   *   periods map to the nearest period; hourly providers to the nearest hour);
   * - waves respect their own, shorter horizon — beyond it waveM is null
   *   with waveStatus 'beyond-wave-horizon' (existing finite-gating: wave
   *   entries only exist where the wave model had real values).
   */
  private deriveRouteWeatherSample(
    sample: { lat: number; lon: number; etaIso: string; etaMs: number },
    forecast: any,
  ): any {
    const windEntries: any[] = (forecast.windData || []).filter((w: any) =>
      Number.isFinite(new Date(w.time).getTime()),
    );
    const periods: any[] = forecast.periods || [];

    let horizonEndMs = -Infinity;
    for (const w of windEntries) {
      horizonEndMs = Math.max(horizonEndMs, new Date(w.time).getTime());
    }
    for (const p of periods) {
      const endMs = new Date(p.endTime ?? p.startTime).getTime();
      if (Number.isFinite(endMs)) horizonEndMs = Math.max(horizonEndMs, endMs);
    }

    const base = {
      lat: sample.lat,
      lon: sample.lon,
      etaIso: sample.etaIso,
    };

    if (!Number.isFinite(horizonEndMs) || horizonEndMs === -Infinity) {
      // Provider answered but with no usable time series — that is not
      // coverage. Fail-honest rather than claiming 'forecast'.
      return { ...base, status: "unavailable" as const };
    }

    const horizonEndIso = new Date(horizonEndMs).toISOString();
    const fetchedAt = forecast.fetchedAt
      ? new Date(forecast.fetchedAt).toISOString()
      : undefined;
    const source = this.forecastSourceTag(forecast);

    if (sample.etaMs > horizonEndMs) {
      return {
        ...base,
        status: "beyond-horizon" as const,
        ...(source ? { source } : {}),
        ...(fetchedAt ? { fetchedAt } : {}),
        horizonEndIso,
      };
    }

    // Nearest wind entry to the ETA (never fabricate: only real entries).
    let windKt: number | undefined;
    let gustKt: number | undefined;
    let bestDelta = Infinity;
    for (const w of windEntries) {
      const delta = Math.abs(new Date(w.time).getTime() - sample.etaMs);
      if (delta < bestDelta) {
        bestDelta = delta;
        windKt = Number.isFinite(w.speed) ? w.speed : undefined;
        gustKt = Number.isFinite(w.gusts) ? w.gusts : undefined;
      }
    }

    // Waves: own horizon. Entries are finite-gated at parse time, so the
    // last entry's time IS the wave-model horizon at this point.
    const waveEntries: any[] = (forecast.waveHeight || []).filter(
      (w: any) =>
        Number.isFinite(new Date(w.time).getTime()) &&
        Number.isFinite(w.height),
    );
    let waveHorizonMs = -Infinity;
    for (const w of waveEntries) {
      waveHorizonMs = Math.max(waveHorizonMs, new Date(w.time).getTime());
    }

    let waveM: number | null = null;
    let waveStatus: "forecast" | "beyond-wave-horizon" = "beyond-wave-horizon";
    if (sample.etaMs <= waveHorizonMs) {
      let bestWaveDelta = Infinity;
      for (const w of waveEntries) {
        const delta = Math.abs(new Date(w.time).getTime() - sample.etaMs);
        if (delta < bestWaveDelta) {
          bestWaveDelta = delta;
          waveM = w.height;
        }
      }
      waveStatus = "forecast";
    }

    return {
      ...base,
      status: "forecast" as const,
      ...(windKt !== undefined ? { windKt } : {}),
      ...(gustKt !== undefined ? { gustKt } : {}),
      waveM,
      waveStatus,
      ...(source ? { source } : {}),
      ...(fetchedAt ? { fetchedAt } : {}),
      horizonEndIso,
    };
  }

  /**
   * Provider identity from GlobalWeatherService's provenance annotation
   * (`Source: NOAA` / `Source: OpenMeteo` / `Source: OpenMeteo (NOAA fallback)`).
   */
  private forecastSourceTag(forecast: any): "noaa" | "openmeteo" | undefined {
    const tag = (forecast?.dataWarnings || []).find(
      (w: any) => typeof w === "string" && w.startsWith("Source: "),
    );
    if (!tag) return undefined;
    return tag.includes("OpenMeteo") ? "openmeteo" : "noaa";
  }

  /**
   * Public method to call tools directly (for orchestrator)
   */
  public async callTool(toolName: string, args: any): Promise<any> {
    switch (toolName) {
      case "get_marine_weather":
      case "get_marine_forecast": // Alias for compatibility
        return await this.getMarineWeather(args);
      case "check_weather_safety":
        return await this.checkWeatherSafety(args);
      case "get_weather_windows":
        return await this.getWeatherWindows(args);
      case "get_buoy_wave_data":
        return await this.getBuoyWaveData(args);
      case "get_route_wind_field":
        return await this.getRouteWindField(args);
      case "get_route_weather":
        return await this.getRouteWeather(args);
      case "health":
        return await this.checkHealth();
      default:
        throw new Error(`Unknown tool: ${toolName}`);
    }
  }
}

// Start the agent if run directly
if (require.main === module) {
  const agent = new WeatherAgent();
  agent.start().catch(console.error);
}
