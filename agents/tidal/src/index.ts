import {
  BaseAgent,
  NOAATidalService,
  OpenMeteoTidalService,
  CacheManager,
  loggerRedactOptions,
} from '@passage-planner/shared';
import { Logger } from 'pino';
import pino from 'pino';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

/**
 * SAFETY-CRITICAL: Hard ceiling on how old cached tidal data may be before we
 * refuse to use it. CLAUDE.md mandates rejecting tides >1 day old — predictions
 * can be superseded when NOAA recalibrates a station, and a tidal error that
 * says "high water 14:00" when it's actually 12:30 can ground a boat.
 */
export const MAX_TIDAL_AGE_MS = 24 * 60 * 60 * 1000;

export class StaleTidalError extends Error {
  constructor(
    public readonly ageHours: number,
    public readonly fetchedAt: Date,
  ) {
    super(
      `Tidal data is ${ageHours.toFixed(1)} hours old (max 24). Refusing to return — ` +
        `stale predictions cannot safely drive depth or window decisions. Refresh from NOAA.`,
    );
    this.name = 'StaleTidalError';
  }
}

export function assertTidalFresh(
  fetchedAt: Date | string | number,
  now: number = Date.now(),
): void {
  const fetched = fetchedAt instanceof Date ? fetchedAt : new Date(fetchedAt);
  const ageMs = now - fetched.getTime();
  if (Number.isNaN(ageMs) || ageMs > MAX_TIDAL_AGE_MS) {
    const ageHours = Number.isNaN(ageMs) ? Infinity : ageMs / (60 * 60 * 1000);
    throw new StaleTidalError(ageHours, fetched);
  }
}

export class TidalAgent extends BaseAgent {
  private tidalService: NOAATidalService;
  /**
   * Global modelled-tide fallback for waypoints outside NOAA CO-OPS station
   * coverage (Mediterranean, UK, AU/NZ, SE Asia, Pacific Islands). Modelled
   * tides are ±0.2m of measured for most open coast; the planner surfaces a
   * caveat banner so the user knows to cross-check shoal-water entries.
   */
  private modelledTideService: OpenMeteoTidalService;
  private cache: CacheManager;

  constructor() {
    const logger = pino({
      level: process.env.LOG_LEVEL || 'info',
      transport: {
        target: 'pino-pretty',
        options: { colorize: true },
      },
      ...loggerRedactOptions,
    });

    super(
      {
        name: 'Tidal Analysis Agent',
        version: '2.0.0',
        description: 'Provides real-time tidal predictions and navigation windows using NOAA data',
        healthCheckInterval: 30000,
      },
      logger,
    );

    this.cache = new CacheManager(logger);
    this.tidalService = new NOAATidalService(this.cache, logger);
    this.modelledTideService = new OpenMeteoTidalService(this.cache, logger);

    this.setupTools();
  }

  protected getAgentSpecificHealth(): any {
    return {
      tidalServiceActive: true,
      cacheStatus: 'active',
      lastPredictionTime: new Date(),
    };
  }

  private setupTools() {
    // List available tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: 'get_tidal_stations',
            description: 'Find nearby tidal stations',
            inputSchema: {
              type: 'object',
              properties: {
                latitude: { type: 'number', minimum: -90, maximum: 90 },
                longitude: { type: 'number', minimum: -180, maximum: 180 },
                radius: {
                  type: 'number',
                  minimum: 1,
                  maximum: 100,
                  default: 50,
                },
              },
              required: ['latitude', 'longitude'],
            },
          },
          {
            name: 'get_tides',
            description: 'Get tidal predictions for a location or specific station',
            inputSchema: {
              type: 'object',
              properties: {
                stationId: {
                  type: 'string',
                  description: 'Station ID or "nearest" to auto-find',
                },
                latitude: { type: 'number', minimum: -90, maximum: 90 },
                longitude: { type: 'number', minimum: -180, maximum: 180 },
                startDate: { type: 'string', format: 'date-time' },
                endDate: { type: 'string', format: 'date-time' },
              },
              required: ['startDate', 'endDate'],
            },
          },
          {
            name: 'calculate_tidal_windows',
            description: 'Calculate safe navigation windows based on draft and clearance',
            inputSchema: {
              type: 'object',
              properties: {
                stationId: { type: 'string' },
                startDate: { type: 'string', format: 'date-time' },
                endDate: { type: 'string', format: 'date-time' },
                requiredDepth: {
                  type: 'number',
                  description: 'Required water depth in feet',
                },
                bridgeClearance: {
                  type: 'number',
                  description: 'Required bridge clearance in feet (optional)',
                },
              },
              required: ['stationId', 'startDate', 'endDate', 'requiredDepth'],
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
          case 'get_tidal_stations':
            return await this.getTidalStations(args);

          case 'get_tides':
            return await this.getTides(args);

          case 'calculate_tidal_windows':
            return await this.calculateTidalWindows(args);

          default:
            throw new Error(`Unknown tool: ${name}`);
        }
      } catch (error) {
        this.logger.error({ error, tool: name }, 'Tool execution failed');
        throw error;
      }
    });
  }

  private async getTidalStations(args: any): Promise<any> {
    const { latitude, longitude, radius = 50 } = args;

    try {
      const stations = await this.tidalService.findNearestStations(latitude, longitude, radius);

      return {
        content: [
          {
            type: 'text',
            text: `Found ${stations.length} tidal stations within ${radius}nm of ${latitude.toFixed(2)}°, ${longitude.toFixed(2)}°`,
          },
          {
            type: 'data',
            data: stations,
          },
        ],
      };
    } catch (error) {
      this.logger.error({ error, args }, 'Failed to get tidal stations');
      return {
        content: [
          {
            type: 'text',
            text: `Unable to retrieve tidal stations: ${(error as Error).message}`,
          },
        ],
        isError: true,
      };
    }
  }

  private async getTides(args: any): Promise<any> {
    const { stationId, latitude, longitude, startDate, endDate } = args;

    try {
      // If stationId is 'nearest' or not provided, find nearest station by coordinates
      let resolvedStationId = stationId;
      if (!stationId || stationId === 'nearest') {
        // Use == null (not falsy): latitude 0 (equator) and longitude 0 (prime
        // meridian — English Channel / Bay of Biscay, a common sailing area
        // served by the modelled-tide fallback below) are valid coordinates.
        if (latitude == null || longitude == null) {
          return {
            content: [
              {
                type: 'text',
                text: 'Either stationId or latitude/longitude coordinates are required',
              },
            ],
            isError: true,
          };
        }

        // Find nearest station
        const stations = await this.tidalService.findNearestStations(latitude, longitude, 50);
        if (stations.length === 0) {
          // Outside NOAA coverage — fall back to modelled global tides.
          // Open-Meteo's sea_level_height_msl gives a globally-available
          // tide curve we can convert into highs/lows. We mark the result
          // as `modelled: true` so the planner can show a "modelled tide"
          // caveat. This is the difference between "no tide data" (which
          // forces a safety-margin penalty) and "modelled tide" (usable
          // for open-coast planning with a known accuracy band).
          this.logger.info(
            { latitude, longitude },
            'No NOAA station within 50nm; using modelled global tides',
          );
          const modelled = await this.modelledTideService.getTideForecast(
            latitude,
            longitude,
            Math.max(
              1,
              Math.ceil(
                (new Date(endDate).getTime() - new Date(startDate).getTime()) /
                  (24 * 60 * 60 * 1000),
              ),
            ),
            new Date(startDate),
          );
          // SAFETY CRITICAL: modelled tides must pass the SAME 24h freshness
          // gate as station tides. OpenMeteoTidalService replays its cache
          // with the ORIGINAL fetchedAt, so without this assertion a stale
          // cached forecast would bypass the staleness check that station
          // data goes through below.
          try {
            assertTidalFresh(modelled.fetchedAt);
          } catch (staleError) {
            this.logger.error(
              {
                err: staleError,
                latitude,
                longitude,
                fetchedAt: modelled.fetchedAt,
              },
              'Refusing to return stale modelled tidal predictions',
            );
            return {
              content: [
                {
                  type: 'text',
                  text: `Unable to retrieve tidal predictions: ${(staleError as Error).message}`,
                },
              ],
              isError: true,
            };
          }
          const modelledWarnings: string[] = [];
          if (modelled.predictions.length === 0) {
            // No detectable highs/lows in the modelled series — do NOT present
            // this as "tides look calm". Surface it as unavailable so the
            // planner does not treat absence of data as absence of tide.
            modelledWarnings.push(
              '⚠️ MODELLED TIDE UNAVAILABLE - no high/low water could be resolved for this location; verify tidal conditions from an official tide table before departure',
            );
          }
          return {
            content: [
              {
                type: 'text',
                text:
                  `Modelled global tide forecast for ${latitude.toFixed(2)}°, ${longitude.toFixed(2)}° ` +
                  `(${modelled.predictions.length} highs/lows over the requested window). ${modelled.caveat}`,
              },
              {
                type: 'data',
                data: {
                  station: null,
                  predictions: modelled.predictions.map((p) => ({
                    time: p.t,
                    height: p.v,
                    type: p.type,
                  })),
                  extremes: modelled.predictions.map((p) => ({
                    time: p.t,
                    height: p.v,
                    type: p.type === 'H' ? 'high' : 'low',
                  })),
                  datum: 'MSL',
                  units: 'metric',
                  source: modelled.source,
                  modelled: true,
                  caveat: modelled.caveat,
                  fetchedAt: modelled.fetchedAt,
                  freshnessWarnings: modelledWarnings,
                },
              },
            ],
          };
        }
        resolvedStationId = stations[0].id;
        this.logger.info(
          {
            latitude,
            longitude,
            station: stations[0].name,
          },
          'Found nearest tidal station',
        );
      }

      const predictions = await this.tidalService.getTidalPredictions(
        resolvedStationId,
        new Date(startDate),
        new Date(endDate),
      );

      // SAFETY CRITICAL (CLAUDE.md): hard-reject tidal data older than
      // MAX_TIDAL_AGE_MS (24h). Mirrors the weather-agent contract at
      // agents/weather/src/index.ts. The cache-fallback path can surface a
      // prediction set older than the TTL if the circuit breaker is open and
      // only the 7-day fallback cache hits — in that case, refusing to return
      // stale data is the correct life-safety behavior.
      try {
        assertTidalFresh(predictions.fetchedAt);
      } catch (staleError) {
        this.logger.error(
          {
            err: staleError,
            stationId: resolvedStationId,
            fetchedAt: predictions.fetchedAt,
          },
          'Refusing to return stale tidal predictions',
        );
        return {
          content: [
            {
              type: 'text',
              text: `Unable to retrieve tidal predictions: ${(staleError as Error).message}`,
            },
          ],
          isError: true,
        };
      }

      // Validate tidal data freshness and coverage
      const freshnessWarnings = this.validateTidalFreshness(
        predictions,
        new Date(startDate),
        new Date(endDate),
        latitude,
        longitude,
      );

      // Fetch real tidal-current predictions so the orchestrator's ETA
      // current-adjustment (SimpleOrchestrator.adjustRouteForCurrents reads
      // data.currents) runs on actual NOAA data rather than always falling
      // back to "no current data".
      //
      // NOAA current-prediction stations are a DISJOINT ID namespace from
      // tide stations — querying currents_predictions with a tide station ID
      // gets "Wrong Station ID". So resolve the nearest CURRENT station by
      // coordinates (request coords, falling back to the resolved tide
      // station's position). Degrades to [] when no current station is within
      // range — that's honest "unavailable".
      const durationHours = Math.max(
        1,
        Math.ceil((new Date(endDate).getTime() - new Date(startDate).getTime()) / (1000 * 60 * 60)),
      );
      const currentsLat = latitude ?? predictions.station?.lat;
      const currentsLon = longitude ?? predictions.station?.lon;
      let currents: Awaited<ReturnType<NOAATidalService['getCurrentPredictionsNear']>> = [];
      if (currentsLat != null && currentsLon != null) {
        try {
          currents = await this.tidalService.getCurrentPredictionsNear(
            currentsLat,
            currentsLon,
            new Date(startDate),
            durationHours,
          );
        } catch (currentsError) {
          // Currents are advisory — a lookup failure must not discard the
          // tide predictions, but it is logged, never silently swallowed.
          this.logger.warn(
            { err: currentsError, currentsLat, currentsLon },
            'Current predictions lookup failed; returning tides without currents',
          );
        }
      } else {
        this.logger.info(
          { stationId: resolvedStationId },
          'No coordinates available to resolve a current station; returning tides without currents',
        );
      }

      return {
        content: [
          {
            type: 'text',
            text: this.formatTidalSummary(
              predictions,
              resolvedStationId,
              new Date(startDate),
              new Date(endDate),
            ),
          },
          {
            type: 'data',
            data: {
              ...predictions,
              currents,
              freshnessWarnings,
            },
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Unable to retrieve tidal predictions: ${(error as Error).message}`,
          },
        ],
        isError: true,
      };
    }
  }

  private async calculateTidalWindows(args: any): Promise<any> {
    const { stationId, startDate, endDate, requiredDepth, bridgeClearance } = args;

    try {
      const duration =
        (new Date(endDate).getTime() - new Date(startDate).getTime()) / (1000 * 60 * 60);
      // UNITS: NOAATidalService fetches predictions in `english` (feet) and
      // compares heights directly against these thresholds — so requiredDepth
      // (feet) and bridgeClearance (feet) must be passed in FEET. The previous
      // *0.3048 conversion compared a metres value against feet, approving
      // windows at ~1/3 of the required height — a grounding-critical error.
      //
      // SAFETY MARGIN (CLAUDE.md): required water depth = vesselDraft * 1.2 (20% UKC).
      // When chartedDepth is provided, minimum required tide = requiredWaterDepth - chartedDepth.
      const KEEL_CLEARANCE_FACTOR = 1.2;
      const requiredWaterDepth = requiredDepth * KEEL_CLEARANCE_FACTOR;
      const chartedDepthFt =
        typeof (args as any).chartedDepth === 'number' &&
        Number.isFinite((args as any).chartedDepth)
          ? (args as any).chartedDepth
          : 0;
      const minTideHeight = requiredWaterDepth - chartedDepthFt;

      // Bridge clearance: if airDraft and bridgeMhwClearance are supplied, compute max tide;
      // otherwise preserve explicit bridgeClearance ceiling.
      const airDraftFt = (args as any).airDraft;
      const maxTideHeight =
        bridgeClearance != null && typeof airDraftFt === 'number' && Number.isFinite(airDraftFt)
          ? bridgeClearance - airDraftFt * 1.1
          : bridgeClearance;

      const windows = await this.tidalService.calculateTidalWindows(
        stationId,
        new Date(startDate),
        duration,
        {
          minTideHeight,
          ...(maxTideHeight != null ? { maxTideHeight } : {}),
        },
      );

      return {
        content: [
          {
            type: 'text',
            text:
              windows.length > 0
                ? `Found ${windows.length} safe navigation windows`
                : 'No safe navigation windows found for the specified requirements',
          },
          {
            type: 'data',
            data: windows,
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: `Unable to calculate tidal windows: ${(error as Error).message}`,
          },
        ],
        isError: true,
      };
    }
  }

  /**
   * Validate tidal data freshness and coverage
   * SAFETY CRITICAL: Incomplete tidal data can lead to groundings
   */
  private validateTidalFreshness(
    predictions: any,
    requestedStart: Date,
    requestedEnd: Date,
    latitude?: number,
    longitude?: number,
  ): string[] {
    const warnings: string[] = [];

    if (!predictions) {
      warnings.push(
        '⚠️ TIDAL DATA UNAVAILABLE - verify tidal conditions from official sources before departure',
      );
      return warnings;
    }

    // Check if prediction time range covers requested range
    if (predictions.extremes && predictions.extremes.length > 0) {
      const predictionStart = new Date(predictions.extremes[0].time);
      const predictionEnd = new Date(predictions.extremes[predictions.extremes.length - 1].time);

      if (predictionStart > requestedStart) {
        warnings.push(
          `⚠️ Tidal predictions start at ${predictionStart.toISOString()} but passage starts at ${requestedStart.toISOString()} - early portion not covered`,
        );
      }
      if (predictionEnd < requestedEnd) {
        warnings.push(
          `⚠️ Tidal predictions end at ${predictionEnd.toISOString()} but passage extends to ${requestedEnd.toISOString()} - later portion not covered`,
        );
      }

      // Check for genuine gaps (>14 hours — accommodates both semidiurnal ~6h12m
      // and diurnal ~12h25m tidal regimes without false-positive alarm fatigue).
      for (let i = 1; i < predictions.extremes.length; i++) {
        const prev = new Date(predictions.extremes[i - 1].time);
        const curr = new Date(predictions.extremes[i].time);
        const gapHours = (curr.getTime() - prev.getTime()) / (1000 * 60 * 60);
        if (gapHours > 14) {
          warnings.push(
            `⚠️ Gap of ${Math.round(gapHours)} hours in tidal predictions between ${prev.toISOString()} and ${curr.toISOString()}`,
          );
          break; // Only report the first gap
        }
      }
    } else {
      warnings.push(
        '⚠️ No tidal extremes data available - verify high/low tide times from official sources',
      );
    }

    // Warn if station is distant (lower accuracy)
    if (predictions.station?.distance && predictions.station.distance > 40) {
      warnings.push(
        `⚠️ Nearest tidal station is ${Math.round(predictions.station.distance)}nm away - predictions may have reduced accuracy`,
      );
    }

    return warnings;
  }

  private formatTidalSummary(
    predictions: any,
    stationId: string,
    requestedStart?: Date,
    requestedEnd?: Date,
  ): string {
    // TidalData has no startDate/endDate fields — derive the period from the
    // requested window, falling back to the first/last extreme time. Reading
    // predictions.startDate here previously threw a TypeError on every call,
    // turning get_tides into isError for every production passage plan.
    const extremes = predictions.extremes;
    const asDate = (v: any): Date | null => {
      if (!v) return null;
      const d = v instanceof Date ? v : new Date(v);
      return Number.isNaN(d.getTime()) ? null : d;
    };
    const periodStart = asDate(requestedStart) ?? asDate(extremes?.[0]?.time) ?? null;
    const periodEnd = asDate(requestedEnd) ?? asDate(extremes?.[extremes.length - 1]?.time) ?? null;

    const lines = [`🌊 Tidal Predictions for Station ${stationId}`];
    if (periodStart && periodEnd) {
      lines.push(`Period: ${periodStart.toLocaleDateString()} - ${periodEnd.toLocaleDateString()}`);
    }
    lines.push('');

    if (extremes && extremes.length > 0) {
      lines.push('**Tide Times:**');
      extremes.slice(0, 8).forEach((extreme: any) => {
        const icon = extreme.type === 'high' ? '📈' : '📉';
        const t = asDate(extreme.time);
        lines.push(
          `${icon} ${t ? t.toLocaleString() : 'unknown time'}: ${extreme.height.toFixed(1)}ft (${extreme.type})`,
        );
      });
    }

    if (predictions.currentHeight !== undefined) {
      lines.push('');
      lines.push(`Current Height: ${predictions.currentHeight.toFixed(1)}ft`);
    }

    return lines.join('\n');
  }

  /**
   * Public method to call tools directly (for orchestrator)
   */
  public async callTool(toolName: string, args: any): Promise<any> {
    switch (toolName) {
      case 'get_tidal_stations':
        return await this.getTidalStations(args);
      case 'get_tides':
      case 'get_tide_predictions': // Alias for compatibility
        return await this.getTides(args);
      case 'calculate_tidal_windows':
      case 'find_navigation_windows': // Alias for compatibility
        return await this.calculateTidalWindows(args);
      default:
        throw new Error(`Unknown tool: ${toolName}`);
    }
  }
}

// Start the agent if run directly
if (require.main === module) {
  const agent = new TidalAgent();
  agent.start().catch(console.error);
}
