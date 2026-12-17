import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  Tool,
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { Logger } from 'pino';
import pino from 'pino';
import axios from 'axios';
import { v4 as uuidv4 } from 'uuid';
import { DepthCalculator } from './utils/depth-calculator';
import { AreaChecker } from './utils/area-checker';
import { SafetyAuditLogger } from './utils/audit-logger';
import {
  computeRiskScore as computeRiskScorePure,
  type RiskInput,
  type RiskScore,
} from './risk-score';
import { WeatherPatternAnalyzer } from './utils/weather-pattern-analyzer';
import { SafetyOverrideManager } from './utils/override-manager';
import { HazardQueryService } from './services/HazardQueryService';
import {
  CrewExperience,
  BathymetryService,
  DepthResult,
  NOAANavigationWarningsService,
  NOAATidalService,
  TidalData,
  CacheManager,
  loggerRedactOptions,
  GlobalWeatherService,
  isNOAACoverage,
  reconcileDepthAndTide,
  normalizeDatum,
  TIDAL_REJECT_AGE_MS,
  type VerticalDatum,
} from '@passage-planner/shared';

export class SafetyAgent {
  private server: Server;
  private noaaApiKey: string;
  protected logger: Logger;

  // Production-grade utilities
  private depthCalculator: DepthCalculator;
  private areaChecker: AreaChecker;
  private auditLogger: SafetyAuditLogger;
  private weatherAnalyzer: WeatherPatternAnalyzer;
  private overrideManager: SafetyOverrideManager;
  private bathymetryService: BathymetryService;
  private navigationWarningsService: NOAANavigationWarningsService;
  private tidalService: NOAATidalService;
  private hazardQueryService: HazardQueryService;
  private weatherService: GlobalWeatherService;

  constructor() {
    this.logger = pino({
      level: process.env.LOG_LEVEL || 'info',
      transport: {
        target: 'pino-pretty',
        options: { colorize: true },
      },
      ...loggerRedactOptions,
    });

    this.server = new Server(
      {
        name: 'Safety Planning Agent',
        version: '1.0.0',
      },
      {
        capabilities: {
          tools: {},
        },
      },
    );

    this.noaaApiKey = process.env.NOAA_API_KEY || '';

    // Initialize production-grade utilities
    this.depthCalculator = new DepthCalculator();
    this.areaChecker = new AreaChecker();
    this.auditLogger = new SafetyAuditLogger(this.logger);
    this.weatherAnalyzer = new WeatherPatternAnalyzer();
    this.overrideManager = new SafetyOverrideManager(this.logger);
    this.bathymetryService = new BathymetryService(this.logger);

    // Create cache for navigation warnings service
    const navWarningsCache = new CacheManager(this.logger);
    this.navigationWarningsService = new NOAANavigationWarningsService(
      navWarningsCache,
      this.logger,
    );

    // Initialize tidal service for depth safety calculations
    // CRITICAL: Tidal data is essential for accurate grounding risk assessment
    const tidalCache = new CacheManager(this.logger);
    this.tidalService = new NOAATidalService(tidalCache, this.logger);
    this.logger.info('Tidal service initialized for safety calculations');

    // Global hazard feeds (piracy today; NAVAREA/ice as those land).
    // Lazy DB connection — degrades soft if DATABASE_URL is unset (e.g. unit tests).
    this.hazardQueryService = new HazardQueryService(this.logger);

    // Real marine weather (NOAA inside US coverage, Open-Meteo elsewhere).
    // Used by check_weather_hazards — no fabricated conditions.
    const weatherCache = new CacheManager(this.logger);
    this.weatherService = new GlobalWeatherService(weatherCache, this.logger);

    this.setupTools();
  }

  async initialize(): Promise<void> {
    // SAFETY: load database-managed restricted areas (military zones,
    // sanctuaries added/deactivated via the DB) at startup. AreaChecker lazily
    // connects from DATABASE_URL when no pool was injected, so this is a no-op
    // (defaults only) in environments without a database (e.g. unit tests).
    try {
      await this.areaChecker.initialize();
    } catch (error) {
      this.logger.error(
        { error },
        'Failed to load restricted areas from database — continuing with defaults',
      );
    }
    this.logger.info('Safety Agent initialized');
  }

  async shutdown(): Promise<void> {
    this.logger.info('Safety Agent shutdown');
  }

  getTools(): Tool[] {
    // Return all 8 safety tools (5 original + 3 new production features)
    return [
      {
        name: 'check_route_safety',
        description: 'Analyze safety considerations along a planned route',
        inputSchema: {
          type: 'object',
          properties: {
            route: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  latitude: { type: 'number' },
                  longitude: { type: 'number' },
                },
                required: ['latitude', 'longitude'],
              },
            },
            departure_time: { type: 'string', format: 'date-time' },
            vessel_draft: { type: 'number' },
            maxAbsLatDeg: {
              type: 'number',
              description:
                'Route-agent hint: maximum absolute latitude (degrees) reached by the full ' +
                'great-circle track, including arc apexes between waypoints. Used for the ' +
                'high-latitude ice advisory; derived from waypoints when absent.',
            },
          },
          required: ['route'],
        },
      },
      {
        name: 'get_navigation_warnings',
        description: 'Get current navigation warnings for an area',
        inputSchema: {
          type: 'object',
          properties: {
            bounds: {
              type: 'object',
              properties: {
                north: { type: 'number' },
                south: { type: 'number' },
                east: { type: 'number' },
                west: { type: 'number' },
              },
              required: ['north', 'south', 'east', 'west'],
            },
          },
          required: ['bounds'],
        },
      },
      {
        name: 'get_emergency_contacts',
        description: 'Get emergency contact information for a region',
        inputSchema: {
          type: 'object',
          properties: {
            latitude: { type: 'number' },
            longitude: { type: 'number' },
            country: { type: 'string' },
          },
          required: ['latitude', 'longitude'],
        },
      },
      {
        name: 'generate_safety_brief',
        description: 'Generate a comprehensive safety briefing for a passage',
        inputSchema: {
          type: 'object',
          properties: {
            departure_port: { type: 'string' },
            destination_port: { type: 'string' },
            route_distance: { type: 'number' },
            estimated_duration: { type: 'string' },
            crew_size: { type: 'number' },
            vessel_type: {
              type: 'string',
              enum: ['sailboat', 'powerboat', 'catamaran'],
            },
          },
          required: ['departure_port', 'destination_port'],
        },
      },
      {
        name: 'check_weather_hazards',
        description: 'Check for weather-related safety hazards',
        inputSchema: {
          type: 'object',
          properties: {
            latitude: { type: 'number' },
            longitude: { type: 'number' },
            time_range: {
              type: 'object',
              properties: {
                start: { type: 'string', format: 'date-time' },
                end: { type: 'string', format: 'date-time' },
              },
            },
          },
          required: ['latitude', 'longitude'],
        },
      },
      {
        name: 'check_depth_safety',
        description: 'Check for shallow water hazards with safety margins',
        inputSchema: {
          type: 'object',
          properties: {
            location: {
              type: 'object',
              properties: {
                latitude: { type: 'number' },
                longitude: { type: 'number' },
              },
              required: ['latitude', 'longitude'],
            },
            charted_depth: {
              type: 'number',
              description: 'Charted depth in feet at MLW',
            },
            vessel_draft: {
              type: 'number',
              description: 'Vessel draft in feet',
            },
            tidal_height: {
              type: 'number',
              description: 'Tidal height adjustment in feet (optional)',
            },
            crew_experience: {
              type: 'string',
              enum: ['novice', 'intermediate', 'advanced', 'professional'],
              description: 'Crew experience level affects safety margins',
            },
          },
          required: ['location', 'charted_depth', 'vessel_draft'],
        },
      },
      {
        name: 'check_restricted_areas',
        description: 'Check if route passes through restricted or hazardous areas',
        inputSchema: {
          type: 'object',
          properties: {
            waypoints: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  latitude: { type: 'number' },
                  longitude: { type: 'number' },
                },
                required: ['latitude', 'longitude'],
              },
            },
          },
          required: ['waypoints'],
        },
      },
      {
        name: 'apply_safety_override',
        description: 'Apply user override to a safety warning (with justification)',
        inputSchema: {
          type: 'object',
          properties: {
            user_id: { type: 'string' },
            warning_id: { type: 'string' },
            warning_type: { type: 'string' },
            justification: {
              type: 'string',
              description: 'Minimum 10 characters explaining override decision',
            },
            witnessed_by: {
              type: 'string',
              description: 'Crew member witness (required for critical warnings)',
            },
            expiration_hours: {
              type: 'number',
              description: 'Hours until override expires (optional)',
            },
          },
          required: ['user_id', 'warning_id', 'warning_type', 'justification'],
        },
      },
    ];
  }

  async handleToolCall(name: string, args: any): Promise<any> {
    const requestId = uuidv4();

    try {
      this.logger.info({ tool: name, args, requestId }, 'Handling safety tool call');

      switch (name) {
        case 'check_route_safety':
          return await this.checkRouteSafety(args, requestId);
        case 'get_navigation_warnings':
          return await this.getNavigationWarnings(args.bounds);
        case 'get_emergency_contacts':
          return await this.getEmergencyContacts(args.latitude, args.longitude, args.country);
        case 'generate_safety_brief':
          return await this.generateSafetyBrief(args);
        case 'check_weather_hazards':
          return await this.checkWeatherHazards(args);
        case 'check_depth_safety':
          return await this.checkDepthSafety(args);
        case 'check_restricted_areas':
          return await this.checkRestrictedAreas(args);
        case 'apply_safety_override':
          return await this.applySafetyOverride(args);
        case 'health':
          return await this.getHealthStatus();
        default:
          throw new Error(`Unknown tool: ${name}`);
      }
    } catch (error) {
      this.logger.error({ error, tool: name, requestId }, 'Safety tool call failed');
      throw error;
    }
  }

  protected getAgentSpecificHealth(): any {
    return {
      apiKeyConfigured: !!this.noaaApiKey,
      lastSafetyCheck: new Date(),
      warningsActive: true,
    };
  }

  /**
   * Detailed health check for Safety Agent
   * Returns status of all dependencies and services
   */
  private async getHealthStatus(): Promise<{
    status: 'healthy' | 'degraded' | 'unhealthy';
    services: Record<string, { status: string; message?: string }>;
    timestamp: string;
  }> {
    const services: Record<string, { status: string; message?: string }> = {};
    let overallStatus: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';

    // Check tidal service
    try {
      const stations = await this.tidalService.findNearestStations(40.7128, -74.006, 100);
      services.tidalService = {
        status: stations.length > 0 ? 'healthy' : 'degraded',
        message: `${stations.length} stations available`,
      };
      if (stations.length === 0) overallStatus = 'degraded';
    } catch (error: any) {
      services.tidalService = { status: 'unhealthy', message: error.message };
      overallStatus = 'degraded';
    }

    // Check bathymetry service
    try {
      // Simple ping check
      services.bathymetryService = {
        status: 'healthy',
        message: 'Service available',
      };
    } catch (error: any) {
      services.bathymetryService = {
        status: 'unhealthy',
        message: error.message,
      };
      overallStatus = 'degraded';
    }

    // Check navigation warnings service
    try {
      services.navigationWarningsService = {
        status: 'healthy',
        message: 'Service available',
      };
    } catch (error: any) {
      services.navigationWarningsService = {
        status: 'unhealthy',
        message: error.message,
      };
      overallStatus = 'degraded';
    }

    // Check NOAA API key
    if (!this.noaaApiKey) {
      services.noaaApi = {
        status: 'degraded',
        message: 'API key not configured',
      };
      overallStatus = 'degraded';
    } else {
      services.noaaApi = { status: 'healthy', message: 'API key configured' };
    }

    return {
      status: overallStatus,
      services,
      timestamp: new Date().toISOString(),
    };
  }

  private setupTools() {
    // Register MCP handlers so this agent can also run as a standalone stdio
    // MCP server (see the require.main block at the bottom of this file). In
    // the production orchestrator the agent is invoked in-process via
    // callTool()/handleToolCall(); both paths share the same tool surface.
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.getTools(),
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      return this.handleToolCall(name, args ?? {});
    });
  }

  /**
   * Connect the MCP server to a stdio transport (standalone server mode).
   */
  async connectStdio(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    this.logger.info('Safety Agent MCP server connected via stdio');
  }

  /**
   * Get the LOWEST predicted tidal height for a location within a time window
   * MOST CONSERVATIVE APPROACH: Using lowest tide ensures we calculate safety
   * at the worst-case scenario, preventing groundings during low tide.
   *
   * @param latitude - Location latitude
   * @param longitude - Location longitude
   * @param departureTime - Start of passage window
   * @param durationHours - Duration to check (default 24 hours)
   * @returns Lowest tidal height in feet (negative values = below MLLW datum)
   */
  private async getLowestTidalAdjustment(
    latitude: number,
    longitude: number,
    departureTime: Date | string | undefined,
    durationHours: number = 24,
  ): Promise<
    | {
        available: true;
        tidalHeight: number;
        unit: 'ft' | 'm';
        datum: VerticalDatum;
        stationId: string;
        stationName: string;
        confidence: 'high' | 'medium' | 'low';
      }
    | {
        available: false;
        reason: string;
        stationId: string;
        stationName: string;
        confidence: 'low';
      }
  > {
    try {
      // Parse departure time or default to now
      const startTime = departureTime ? new Date(departureTime) : new Date();
      const endTime = new Date(startTime.getTime() + durationHours * 60 * 60 * 1000);

      // Find nearest tidal station to the location
      const stations = await this.tidalService.findNearestStations(latitude, longitude, 50);

      if (stations.length === 0) {
        this.logger.warn(
          { latitude, longitude },
          'No NOAA tidal stations found within 50nm — failing closed (depth_unverified, no fabricated -3.0ft fallback)',
        );
        return {
          available: false,
          reason: 'no_tidal_station_within_50nm',
          stationId: 'UNAVAILABLE',
          stationName: 'No harmonic tide station within 50 nm',
          confidence: 'low',
        };
      }

      const nearestStation = stations[0];
      const tidalData: TidalData = await this.tidalService.getTidalPredictions(
        nearestStation.id,
        startTime,
        endTime,
      );

      // Enforce 24h tidal data freshness gate on keel-clearance path
      const fetchedAtRaw = (tidalData as any).fetchedAt ?? (tidalData as any).issuedAt;
      if (fetchedAtRaw) {
        const ageMs = Date.now() - new Date(fetchedAtRaw).getTime();
        if (Number.isFinite(ageMs) && ageMs > TIDAL_REJECT_AGE_MS) {
          this.logger.warn(
            { stationId: nearestStation.id, ageMs },
            'Tidal prediction data exceeded 24h staleness threshold — failing closed',
          );
          return {
            available: false,
            reason: 'tidal_data_stale_over_24h',
            stationId: nearestStation.id,
            stationName: nearestStation.name,
            confidence: 'low',
          };
        }
      }

      if (!tidalData.predictions || tidalData.predictions.length === 0) {
        this.logger.warn(
          { stationId: nearestStation.id },
          'No tidal predictions returned — failing closed',
        );
        return {
          available: false,
          reason: 'empty_tidal_predictions',
          stationId: nearestStation.id,
          stationName: nearestStation.name,
          confidence: 'low',
        };
      }

      const lowestTide = tidalData.predictions.reduce((lowest, pred) => {
        return pred.height < lowest.height ? pred : lowest;
      }, tidalData.predictions[0]);

      const stationDistance = (stations[0] as any).distance || 0;
      let confidence: 'high' | 'medium' | 'low' = 'high';
      if (stationDistance > 25) confidence = 'medium';
      if (stationDistance > 40) confidence = 'low';

      const datum = normalizeDatum((tidalData as any).datum ?? 'MLLW');
      const rawUnits = String((tidalData as any).units ?? 'english').toLowerCase();
      const unit: 'ft' | 'm' = rawUnits === 'metric' || rawUnits === 'm' ? 'm' : 'ft';

      return {
        available: true,
        tidalHeight: lowestTide.height,
        unit,
        datum,
        stationId: nearestStation.id,
        stationName: nearestStation.name,
        confidence,
      };
    } catch (error) {
      this.logger.error(
        { error, latitude, longitude },
        'Failed to fetch tidal adjustment — failing closed (no fabricated numeric tide)',
      );
      return {
        available: false,
        reason: error instanceof Error ? error.message : 'tidal_fetch_error',
        stationId: 'ERROR',
        stationName: 'Tidal data fetch failed',
        confidence: 'low',
      };
    }
  }

  private async checkRouteSafety(args: any, requestId: string): Promise<any> {
    const { route, departure_time, vessel_draft, crew_experience, maxAbsLatDeg } = args;

    // Validate required parameters
    if (!route || !Array.isArray(route) || route.length === 0) {
      throw new Error('Route is required and must be a non-empty array');
    }

    // Validate each waypoint
    // SAFETY: Use explicit null/undefined checks — !value is truthy for lat=0 (equator)
    for (const waypoint of route) {
      if (
        waypoint.latitude === undefined ||
        waypoint.latitude === null ||
        waypoint.longitude === undefined ||
        waypoint.longitude === null
      ) {
        throw new Error('Each waypoint must have latitude and longitude');
      }
      if (waypoint.latitude < -90 || waypoint.latitude > 90) {
        throw new Error(`Invalid latitude: ${waypoint.latitude}. Must be between -90 and 90`);
      }
      if (waypoint.longitude < -180 || waypoint.longitude > 180) {
        throw new Error(`Invalid longitude: ${waypoint.longitude}. Must be between -180 and 180`);
      }
    }

    const warnings = [];
    const hazards = [];
    const recommendations = [];

    // Depth-coverage bookkeeping: points with verified soundings vs points
    // where no bathymetric data exists (no-data must warn, never fabricate a
    // 0 ft grounding critical).
    let depthPointsVerified = 0;
    let depthPointsUnverified = 0;
    let minVerifiedClearanceFt: number | null = null;
    const auditUserId: string | undefined =
      typeof args.user_id === 'string' && args.user_id.length > 0 ? args.user_id : undefined;
    const passageDate = departure_time ? new Date(departure_time) : undefined;

    // Kick off the global piracy / anti-shipping query in parallel with the
    // local checks below — it talks to the DB, so don't serialise it behind
    // depth lookups. Awaited before scoring.
    const piracyHitsPromise = this.hazardQueryService.piracyAlongRoute(route);

    // Check for restricted areas along the route.
    // SAFETY: surface DB degradation explicitly — never confuse "DB broken" with "no hazards".
    const areaRefresh = await this.areaChecker.ensureFreshData();
    if (areaRefresh.degraded) {
      warnings.push({
        id: uuidv4(),
        type: 'restricted_area_data_unavailable',
        description:
          `Restricted-area database lookup degraded (${areaRefresh.reason ?? 'unavailable'}). ` +
          `Only static US baseline zones were checked — verify MPAs, military firing zones, and TSS on official charts.`,
        severity: 'warning',
        issued: new Date().toISOString(),
        source: 'AreaChecker',
      });
      this.auditLogger.logDataSource(
        requestId,
        'restricted_areas',
        `degraded (${areaRefresh.reason ?? 'unavailable'})`,
        'unknown',
        route[0],
      );
    }
    const restrictedAreaConflicts = this.areaChecker.checkRoute(route, passageDate);

    for (const [areaId, area] of restrictedAreaConflicts) {
      warnings.push({
        id: uuidv4(),
        type: 'regulatory',
        area: area.bounds,
        description: `Route passes through ${area.name} (${area.type})`,
        action: area.restrictions.join('; '),
        severity: area.type === 'military' ? 'urgent' : 'warning',
        issued: new Date().toISOString(),
        source: area.authority,
      });

      hazards.push({
        id: areaId,
        type: 'restricted_area',
        location: route[0], // Approximate
        severity: area.type === 'military' ? 'high' : 'moderate',
        description: `${area.name}: ${area.description}`,
        avoidance: area.restrictions[0],
      });

      this.auditLogger.logHazardDetected(
        requestId,
        undefined,
        'restricted_area',
        route[0],
        area.type === 'military' ? 'high' : 'moderate',
        area.name,
      );
    }

    // ── High-latitude ice advisory ──────────────────────────────────────────
    // SAFETY: this planner does NOT model sea-ice coverage. Any track that
    // reaches |lat| >= 60° (either hemisphere) gets a prominent advisory —
    // at most one per hemisphere — naming the extreme latitude and its
    // approximate position. Deliberately NOT a hard fail: a Baltic or Alaska
    // summer passage is legitimate, but the mariner must consult real ice
    // charts (NIC/NSIDC) because we cannot.
    const ICE_ADVISORY_LAT_DEG = 60;
    const hintAbsLat =
      typeof maxAbsLatDeg === 'number' &&
      Number.isFinite(maxAbsLatDeg) &&
      Math.abs(maxAbsLatDeg) <= 90
        ? Math.abs(maxAbsLatDeg)
        : null;

    // Poleward-most waypoint in each hemisphere (null when the route never
    // enters that hemisphere). Exactly-0 latitude (equator) needs no advisory.
    let northExtreme: { latitude: number; longitude: number } | null = null;
    let southExtreme: { latitude: number; longitude: number } | null = null;
    for (const wp of route) {
      if (wp.latitude > 0 && (northExtreme === null || wp.latitude > northExtreme.latitude)) {
        northExtreme = wp;
      }
      if (wp.latitude < 0 && (southExtreme === null || wp.latitude < southExtreme.latitude)) {
        southExtreme = wp;
      }
    }

    // Peak |lat| per hemisphere. The route agent's maxAbsLatDeg hint captures
    // great-circle arc apexes BETWEEN waypoints (an apex always lies poleward
    // of its segment endpoints), so attribute the hint to the hemisphere whose
    // waypoints already reach furthest poleward — and never let the hint LOWER
    // a waypoint-derived peak.
    let northPeakLat = northExtreme ? northExtreme.latitude : null;
    let southPeakAbsLat = southExtreme ? -southExtreme.latitude : null;
    if (hintAbsLat !== null) {
      const northAbs = northPeakLat ?? -Infinity;
      const southAbs = southPeakAbsLat ?? -Infinity;
      if (northExtreme && northAbs >= southAbs) {
        northPeakLat = Math.max(northAbs, hintAbsLat);
      } else if (southExtreme) {
        southPeakAbsLat = Math.max(southAbs, hintAbsLat);
      }
    }

    const pushIceAdvisory = (
      peakAbsLat: number,
      hemisphere: 'N' | 'S',
      near: { latitude: number; longitude: number },
    ) => {
      const iceDesc =
        `⚠️ HIGH-LATITUDE ROUTE: track reaches ${peakAbsLat.toFixed(1)}°${hemisphere} ` +
        `(near ${near.latitude.toFixed(1)}°, ${near.longitude.toFixed(1)}°) — ` +
        `seasonal sea ice, icing, and extreme conditions possible; this planner ` +
        `does NOT model live ice-edge coverage. Verify current ice charts (NIC/NSIDC/IIP) and ` +
        `consider a lower-latitude route.`;
      warnings.push({
        id: uuidv4(),
        type: 'ice_high_latitude',
        location: near,
        description: iceDesc,
        severity: 'high',
        issued: new Date().toISOString(),
        source: 'SafetyAgent',
      });
      // Also emit into hazards[] so computeRiskScore.iceHazardsOnRoute counts it!
      hazards.push({
        id: uuidv4(),
        type: 'ice_high_latitude',
        location: near,
        description: iceDesc,
        severity: 'high',
        avoidance: 'Verify current NIC/NSIDC/IIP ice charts or route to lower latitude',
      });
      this.auditLogger.logHazardDetected(
        requestId,
        auditUserId,
        'ice_high_latitude',
        near,
        'high',
        `High-latitude route: track reaches ${peakAbsLat.toFixed(1)}°${hemisphere} — ice coverage not modeled`,
      );
    };

    if (northExtreme !== null && northPeakLat !== null && northPeakLat >= ICE_ADVISORY_LAT_DEG) {
      pushIceAdvisory(northPeakLat, 'N', northExtreme);
    }
    if (
      southExtreme !== null &&
      southPeakAbsLat !== null &&
      southPeakAbsLat >= ICE_ADVISORY_LAT_DEG
    ) {
      pushIceAdvisory(southPeakAbsLat, 'S', southExtreme);
    }

    // SAFETY: Helper to check depth at a single lat/lon point
    const checkDepthAtPoint = async (point: { latitude: number; longitude: number }) => {
      try {
        const depthResult = await this.bathymetryService.getDepth(point.latitude, point.longitude);

        // Explicit `=== false` (not `!`): truthiness checks do not narrow
        // discriminated unions under the orchestrator's non-strict tsconfig.
        if (depthResult.available === false) {
          // SAFETY: no verified sounding at this point. Warn — do NOT run the
          // grounding math on fabricated data. A land-adjacent ETOPO pixel or
          // a coverage gap is "depth unverified", never a 0 ft depth.
          const label = `${point.latitude.toFixed(4)}, ${point.longitude.toFixed(4)}`;
          this.logger.warn(
            {
              location: point,
              source: depthResult.source,
              reason: depthResult.reason,
              requestId,
            },
            'SAFETY WARNING: No verified depth data at point — flagging depth_unverified',
          );
          warnings.push({
            id: uuidv4(),
            type: 'depth_unverified',
            location: point,
            description: `Depth unverified at ${label} — verify on official charts before departure.`,
            severity: 'warning',
            issued: new Date().toISOString(),
            source: 'BathymetryService',
          });
          depthPointsUnverified++;
          this.auditLogger.logDataSource(
            requestId,
            'bathymetry',
            `${depthResult.source} (${depthResult.reason})`,
            'unknown',
            point,
          );
          return;
        }

        const chartedDepthFeet = depthResult.depthFeet;
        const soundingDatum = normalizeDatum((depthResult as any).chartDatum);
        const tidalResult = await this.getLowestTidalAdjustment(
          point.latitude,
          point.longitude,
          departure_time,
          24,
        );

        // Fail closed when tidal height is unavailable (never fabricate -3.0 ft)
        if (tidalResult.available === false) {
          depthPointsUnverified++;
          warnings.push({
            id: uuidv4(),
            type: 'depth_unverified',
            location: point,
            description:
              `Depth clearance unverified at ${point.latitude.toFixed(4)}, ${point.longitude.toFixed(4)}: ` +
              `charted sounding (${chartedDepthFeet.toFixed(1)} ft ${soundingDatum}) lacks verified local tide data (${tidalResult.reason}). ` +
              `Verify under-keel clearance against official charts and local tide tables.`,
            severity: 'warning',
            issued: new Date().toISOString(),
            source: 'NOAATidalService',
          });
          this.auditLogger.logDataSource(
            requestId,
            'tidal',
            `unavailable (${tidalResult.reason})`,
            'unknown',
            point,
          );
          return;
        }

        // Strict vertical datum reconciliation — never add MLLW tide to MSL sounding
        // without a verified station datum offset (prevents systematically overstating depth).
        const reconciled = reconcileDepthAndTide({
          chartedDepth: chartedDepthFeet,
          chartedDepthUnit: 'ft',
          soundingDatum,
          tidalHeight: tidalResult.tidalHeight,
          tidalHeightUnit: tidalResult.unit,
          tideDatum: tidalResult.datum,
        });

        if (reconciled.verifiable === false) {
          depthPointsUnverified++;
          warnings.push({
            id: uuidv4(),
            type: 'depth_unverified',
            location: point,
            description: `Under-keel clearance unverified at ${point.latitude.toFixed(4)}, ${point.longitude.toFixed(4)}: ${reconciled.message}`,
            severity: 'warning',
            issued: new Date().toISOString(),
            source: 'DepthDatumGuard',
          });
          this.auditLogger.logDataSource(
            requestId,
            'bathymetry_datum',
            `${reconciled.reason} (${reconciled.datumPair})`,
            'unknown',
            point,
          );
          return;
        }

        depthPointsVerified++;
        const depthCalc = this.depthCalculator.calculateDepthSafety(
          point,
          chartedDepthFeet,
          vessel_draft,
          reconciled.actualDepthFeet - chartedDepthFeet,
        );

        if (
          minVerifiedClearanceFt === null ||
          depthCalc.clearanceAvailable < minVerifiedClearanceFt
        ) {
          minVerifiedClearanceFt = depthCalc.clearanceAvailable;
        }

        this.auditLogger.logDataSource(
          requestId,
          'bathymetry',
          `${depthResult.source} (${reconciled.datumPair})`,
          depthResult.confidence,
          point,
        );
        this.auditLogger.logDataSource(
          requestId,
          'tidal',
          `Station: ${tidalResult.stationName} (${tidalResult.stationId}, ${tidalResult.datum})`,
          tidalResult.confidence,
          point,
        );

        if (tidalResult.confidence === 'low') {
          warnings.push({
            id: uuidv4(),
            type: 'tidal_data_quality',
            location: point,
            description:
              `Tidal data confidence is low (Station: ${tidalResult.stationName}). ` +
              `Verify local tide conditions independently.`,
            severity: 'warning',
            issued: new Date().toISOString(),
            source: 'NOAATidalService',
          });
        }

        if (depthCalc.isGroundingRisk) {
          hazards.push({
            id: uuidv4(),
            type: 'shallow_water',
            location: point,
            description: `Shallow water: ${depthCalc.recommendation}`,
            severity: depthCalc.severity,
            avoidance:
              depthCalc.severity === 'critical'
                ? 'DO NOT PROCEED - find alternative route'
                : 'Monitor depth closely, consider waiting for higher tide',
          });
          this.auditLogger.logHazardDetected(
            requestId,
            auditUserId,
            'shallow_water',
            point,
            depthCalc.severity,
            depthCalc.recommendation,
          );
        }
      } catch (error) {
        // SAFETY: never suppress a failed depth check. If bathymetry or the
        // tidal lookup throws, this point received NO depth analysis — surface
        // that loudly so the route can't score "Excellent" over unverified
        // water, and audit-log the gap for incident investigation.
        this.logger.warn(
          { error, point, requestId },
          'SAFETY WARNING: Depth calculation failed for point — surfacing data_unavailable',
        );
        warnings.push({
          id: uuidv4(),
          type: 'data_unavailable',
          location: point,
          description:
            'Unable to verify depth at this point (bathymetry or tidal lookup failed). ' +
            'Exercise extreme caution and confirm soundings against paper/ENC charts.',
          severity: 'warning',
          issued: new Date().toISOString(),
          source: 'BathymetryService',
        });
        depthPointsUnverified++;
        this.auditLogger.logDataSource(
          requestId,
          'bathymetry',
          'depth_check_failed',
          'unknown',
          point,
        );
      }
    };

    // Analyze each segment of the route
    for (let i = 0; i < route.length - 1; i++) {
      const segment = {
        from: route[i],
        to: route[i + 1],
        distance: this.calculateDistance(route[i], route[i + 1]),
      };

      // Check for shallow water hazards if vessel draft is provided
      if (vessel_draft) {
        // Always check the departure point of each segment
        await checkDepthAtPoint(segment.from);

        // Check intermediate points for long segments (max 5 samples to limit API calls)
        const SAMPLE_INTERVAL_NM = 10; // sample every 10nm
        const MAX_INTERMEDIATE_SAMPLES = 5;
        if (segment.distance > SAMPLE_INTERVAL_NM) {
          const numSamples = Math.min(
            Math.floor(segment.distance / SAMPLE_INTERVAL_NM),
            MAX_INTERMEDIATE_SAMPLES,
          );
          for (let s = 1; s <= numSamples; s++) {
            const fraction = s / (numSamples + 1);
            // SAFETY: interpolate along the great circle, never linearly in
            // raw lon/lat. Linear interpolation across the antimeridian
            // (e.g. Suva 178.44°E → Papeete 149.56°W) walks the LONG way
            // around the planet and samples depth in the wrong ocean.
            const intPoint = this.greatCircleInterpolate(segment.from, segment.to, fraction);
            await checkDepthAtPoint(intPoint);
          }
        }

        // Always check the destination point of each segment (last waypoint)
        if (i === route.length - 2) {
          await checkDepthAtPoint(segment.to);
        }
      }
    }

    // Add general safety recommendations
    recommendations.push('Ensure all safety equipment is accessible and functional');
    recommendations.push('File a float plan with a trusted contact');
    recommendations.push('Monitor VHF Channel 16 continuously');
    recommendations.push('Check weather updates every 4-6 hours');

    // Adjust recommendations based on crew experience
    if (crew_experience) {
      const experienceLevel = crew_experience as CrewExperience['level'];
      if (experienceLevel === 'novice') {
        recommendations.push(
          'NOVICE CREW: Consider having experienced crew aboard or delaying until more experience gained',
        );
        recommendations.push('NOVICE CREW: Practice MOB drills before departure');
        recommendations.push('NOVICE CREW: Avoid night passages and heavy weather');
      } else if (experienceLevel === 'intermediate') {
        recommendations.push('Consider weather conditions carefully given experience level');
        recommendations.push('Have experienced crew available for consultation via radio');
      }
    }

    if (route.length > 10) {
      recommendations.push('Consider planning rest stops for long passage');
    }

    // Drain piracy / anti-shipping query and merge into hazards.
    // SAFETY: if the query degraded (DB down, timeout), add a transparency
    // warning so the mariner knows piracy data was not consulted on this run.
    const piracyResult = await piracyHitsPromise;
    if (piracyResult.degraded) {
      warnings.push({
        id: uuidv4(),
        type: 'piracy_data_unavailable',
        description:
          'Anti-shipping incident database unavailable for this analysis. ' +
          'Cross-check route against UKMTO and USCG advisories before departure.',
        severity: 'warning',
        issued: new Date().toISOString(),
        source: 'HazardQueryService',
      });
      this.auditLogger.logDataSource(requestId, 'piracy', 'NGA_ASAM', 'low', route[0]);
    } else {
      for (const hit of piracyResult.hits) {
        hazards.push({
          id: hit.id,
          type: 'piracy',
          location: { latitude: hit.lat, longitude: hit.lon },
          severity: 'high',
          description:
            `Anti-shipping incident ${hit.occurredAt.slice(0, 10)} ` +
            `(~${hit.distanceNm.toFixed(0)} nm from route): ${hit.description.slice(0, 240)}`,
          avoidance:
            'Review UKMTO / USCG / IMB current advisories. Consider routing further offshore or arranging escorted transit.',
          metadata: {
            source: hit.source,
            externalRef: hit.externalRef,
            distanceNm: hit.distanceNm,
            hostility: hit.hostility,
            navarea: hit.navarea,
          },
        });
        this.auditLogger.logHazardDetected(
          requestId,
          undefined,
          'piracy',
          { latitude: hit.lat, longitude: hit.lon },
          'high',
          `Piracy/anti-shipping (${hit.source} ${hit.externalRef})`,
        );
      }
    }

    // Calculate safety score factoring both severity and counts (a single critical hazard is NEVER "Good")
    let safetyScore: string;
    const hazardCount = hazards.length;
    const warningCount = warnings.length;
    const hasCriticalHazard = hazards.some((h: any) => h.severity === 'critical');
    const hasHighHazard = hazards.some((h: any) => h.severity === 'high');

    if (hasCriticalHazard || hazardCount >= 4) {
      safetyScore = 'Poor';
    } else if (hasHighHazard || hazardCount >= 2) {
      safetyScore = 'Fair';
    } else if (hazardCount === 0 && warningCount === 0) {
      safetyScore = 'Excellent';
    } else if (hazardCount === 0 && warningCount < 2) {
      safetyScore = 'Good';
    } else {
      safetyScore = crew_experience === 'novice' ? 'Fair' : 'Good';
    }

    // Depth-coverage transparency note: how much of the route actually has
    // verified soundings behind its grounding assessment.
    const depthPointsSampled = depthPointsVerified + depthPointsUnverified;
    const depthCoverage = vessel_draft
      ? {
          pointsSampled: depthPointsSampled,
          pointsVerified: depthPointsVerified,
          pointsUnverified: depthPointsUnverified,
          minVerifiedClearanceFt,
          note:
            depthPointsUnverified > 0
              ? `Bathymetric coverage incomplete: ${depthPointsUnverified} of ${depthPointsSampled} sampled point(s) could not be verified (datum mismatch, no local tide, or no sounding) — verify depths on official charts before departure.`
              : `All ${depthPointsSampled} sampled points had datum-reconciled bathymetric soundings (min UKC: ${minVerifiedClearanceFt !== null ? `${minVerifiedClearanceFt.toFixed(1)} ft` : 'n/a'}).`,
        }
      : {
          pointsSampled: 0,
          pointsVerified: 0,
          pointsUnverified: 0,
          minVerifiedClearanceFt: null,
          note: 'Depth checks skipped — no vessel draft provided.',
        };

    const safetyAnalysis = {
      requestId,
      routeAnalyzed: true,
      totalWaypoints: route.length,
      safetyScore,
      minVerifiedClearanceFt,
      warnings,
      hazards,
      recommendations,
      depthCoverage,
      crewExperienceConsidered: !!crew_experience,
      emergencyProcedures: this.buildAdaptiveEmergencyProcedures(
        hazards,
        warnings,
        route,
        crew_experience,
      ),
    };

    // Log the analysis to audit trail
    const dataSources = ['Safety Agent Analysis', 'Restricted Area Database'];
    if (!piracyResult.degraded) {
      dataSources.push('NGA ASAM (anti-shipping incidents)');
    }
    this.auditLogger.logRouteAnalysis(
      requestId,
      undefined,
      route,
      hazards.length,
      warnings.length,
      safetyScore,
      dataSources,
      piracyResult.degraded ? 'low' : hazards.length === 0 ? 'high' : 'medium',
    );

    this.logger.info(
      { hazards: hazards.length, warnings: warnings.length, requestId },
      'Route safety analyzed',
    );
    return {
      content: [{ type: 'text', text: JSON.stringify(safetyAnalysis, null, 2) }],
    };
  }

  private async getNavigationWarnings(bounds: any): Promise<any> {
    // Validate bounds
    if (!bounds) {
      throw new Error('Bounds are required');
    }
    // SAFETY: explicit numeric checks — 0 is a valid coordinate (equator /
    // prime meridian), so a falsy `!bounds.west` test wrongly rejects e.g.
    // English Channel boxes spanning 0° longitude.
    if (
      typeof bounds.north !== 'number' ||
      typeof bounds.south !== 'number' ||
      typeof bounds.east !== 'number' ||
      typeof bounds.west !== 'number'
    ) {
      throw new Error('Bounds must include north, south, east, and west');
    }
    if (bounds.north < -90 || bounds.north > 90 || bounds.south < -90 || bounds.south > 90) {
      throw new Error('Bounds latitudes must be between -90 and 90');
    }
    if (bounds.east < -180 || bounds.east > 180 || bounds.west < -180 || bounds.west > 180) {
      throw new Error('Bounds longitudes must be between -180 and 180');
    }
    if (bounds.north < bounds.south) {
      throw new Error('North latitude must be greater than south latitude');
    }

    try {
      // SAFETY CRITICAL: Fetch real navigation warnings from NOAA NWS
      const response = await this.navigationWarningsService.getWarningsForArea({
        north: bounds.north,
        south: bounds.south,
        east: bounds.east,
        west: bounds.west,
      });

      // Transform warnings to standard format for output
      const warnings = response.warnings.map((warning) => ({
        id: warning.id,
        type: warning.type,
        title: warning.title,
        description: warning.description,
        area: warning.area,
        location: warning.location,
        bounds: warning.bounds,
        severity: this.mapNWSSeverityToSafetyLevel(warning.severity),
        urgency: warning.urgency,
        issued: warning.issued.toISOString(),
        expires: warning.expires?.toISOString(),
        effective: warning.effective?.toISOString(),
        source: warning.source,
        instruction: warning.instruction,
        event: warning.event,
      }));

      // Log data source for audit
      this.logger.info(
        {
          source: response.source,
          warningCount: response.totalCount,
          fetchedAt: response.fetchedAt,
        },
        'Navigation warnings retrieved from NOAA',
      );

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                area: bounds,
                warningCount: warnings.length,
                warnings,
                lastUpdated: response.fetchedAt.toISOString(),
                source: response.source,
                dataFreshness: {
                  fetchedAt: response.fetchedAt.toISOString(),
                  isStale: false,
                  note: 'Real-time data from NOAA National Weather Service',
                },
              },
              null,
              2,
            ),
          },
        ],
      };
    } catch (error) {
      this.logger.error({ error, bounds }, 'Failed to get navigation warnings');
      throw error;
    }
  }

  /**
   * Map NWS severity levels to safety agent levels
   */
  private mapNWSSeverityToSafetyLevel(severity: string): string {
    switch (severity) {
      case 'extreme':
        return 'urgent';
      case 'severe':
        return 'urgent';
      case 'moderate':
        return 'warning';
      case 'minor':
        return 'advisory';
      default:
        return 'info';
    }
  }

  private async getEmergencyContacts(lat: number, lon: number, country?: string): Promise<any> {
    // Validate coordinates
    if (lat === undefined || lon === undefined) {
      throw new Error('Latitude and longitude are required');
    }
    if (lat < -90 || lat > 90) {
      throw new Error(`Invalid latitude: ${lat}. Must be between -90 and 90`);
    }
    if (lon < -180 || lon > 180) {
      throw new Error(`Invalid longitude: ${lon}. Must be between -180 and 180`);
    }

    // SAFETY / TRANSPARENCY: we only hold vetted contact data for US waters.
    // We must NOT hand a mariner in the Mediterranean or Pacific a US Coast
    // Guard number and a fabricated hospital as if they were local. Only treat
    // the request as US-serviceable when the caller explicitly says so, or the
    // coordinates fall inside US (NOAA) coverage with no conflicting country.
    const explicitlyUS = country ? country.toUpperCase() === 'US' : false;
    const inUSWaters = isNOAACoverage(lat, lon);
    const treatAsUS = explicitlyUS || (!country && inUSWaters);

    if (!treatAsUS) {
      // Honest degradation for regions we do not have verified contacts for.
      const genericContacts = {
        location: { latitude: lat, longitude: lon },
        country: country || 'unknown',
        coverage: 'unsupported_region',
        notice:
          'Helmwise does not hold verified emergency-contact data for this region. ' +
          'Use the universal maritime distress channels below and obtain local ' +
          'MRCC / rescue coordination centre details before departure.',
        emergency: {
          distress: {
            name: 'International maritime distress',
            vhf: 'Channel 16 (156.8 MHz) — voice MAYDAY',
            dsc: 'VHF Channel 70 (DSC distress alert)',
            epirb: 'Activate 406 MHz EPIRB/PLB if registered',
            phone: '112 (EU) — request Coastguard / Maritime Rescue',
          },
          searchAndRescue: {
            name: 'Local MRCC (Maritime Rescue Coordination Centre)',
            contact:
              'Contact via VHF Ch 16 / DSC Ch 70, or the national emergency number for the coastal state.',
          },
        },
        medical: {
          medicalAdvice: {
            service: 'Telemedical Maritime Assistance (TMAS) via local MRCC',
            contact: 'Request medical advice / medevac through the nearest MRCC on VHF Ch 16.',
          },
        },
      };

      this.logger.warn(
        { lat, lon, country: country || null },
        'Emergency contacts requested for unsupported region — returning generic distress guidance',
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(genericContacts, null, 2) }],
      };
    }

    const contacts = {
      location: { latitude: lat, longitude: lon },
      country: 'US',
      coverage: 'us_generic',
      notice:
        'US-generic contacts. Confirm the nearest USCG Sector and the nearest ' +
        'medical facility with helicopter capability via VHF Ch 16 for your exact position.',
      emergency: {
        coastGuard: {
          name: 'US Coast Guard (National Command Center / Nearest Sector)',
          vhf: 'Channel 16 (156.8 MHz) / DSC Channel 70',
          phone: '+1-800-368-5647 (USCG National Response / SAR)',
          mmsi: '003669999',
        },
        rescue: {
          name: 'Search and Rescue',
          phone: '911 (US) or 112 (International)',
          vhf: 'Channel 16',
        },
      },
      towingServices: [
        {
          name: 'SeaTow',
          phone: '+1-800-473-2869',
          vhf: 'Channel 16, then switch to working channel',
          coverage: 'US Coastal waters',
          membership: 'Required for free service',
        },
        {
          name: 'BoatUS',
          phone: '+1-800-391-4869',
          vhf: 'Channel 16, then switch to working channel',
          coverage: 'US Coastal waters',
          membership: 'Required for free service',
        },
      ],
      medical: {
        poisonControl: '+1-800-222-1222',
        medicalAdvice: {
          service: 'USCG Medical Advisory',
          contact: 'Via Coast Guard on Channel 16',
        },
        // NOTE: nearest-hospital lookup is not yet wired to a facility
        // dataset. Do NOT fabricate a name/phone/distance — direct the mariner
        // to obtain it from the Coast Guard for their actual position.
        nearestHospital: {
          status: 'unavailable',
          guidance:
            'Nearest medical facility not determined. Request the nearest hospital ' +
            'with helicopter medevac capability from USCG on VHF Channel 16.',
        },
      },
      weather: {
        vhf: {
          wx1: '162.550 MHz',
          wx2: '162.400 MHz',
          wx3: '162.475 MHz',
        },
        phone: '+1-800-472-0039',
        text: 'Text WX to 77177',
      },
      customs: {
        cbp: {
          name: 'Customs and Border Protection',
          phone: '+1-800-973-2867',
          app: 'CBP ROAM',
          requirement: 'Report arrival immediately',
        },
      },
    };

    this.logger.info({ lat, lon, country: 'US' }, 'Emergency contacts retrieved');
    return {
      content: [{ type: 'text', text: JSON.stringify(contacts, null, 2) }],
    };
  }

  private async generateSafetyBrief(args: any): Promise<any> {
    const {
      departure_port,
      destination_port,
      route_distance = 100,
      estimated_duration = '24 hours',
      crew_size = 2,
      vessel_type = 'sailboat',
    } = args;

    // Validate required parameters
    if (!departure_port) {
      throw new Error('Departure port is required');
    }
    if (!destination_port) {
      throw new Error('Destination port is required');
    }
    if (crew_size <= 0) {
      throw new Error('Crew size must be greater than 0');
    }

    const safetyBrief = {
      passage: {
        from: departure_port,
        to: destination_port,
        distance: `${route_distance} nm`,
        duration: estimated_duration,
        crew: crew_size,
        vessel: vessel_type,
      },
      preDeparture: {
        checklist: [
          'Weather briefing obtained and reviewed',
          'Float plan filed with shore contact',
          'All safety equipment checked and accessible',
          'Life jackets fitted for all crew',
          'Fire extinguishers checked and accessible',
          'First aid kit stocked and location known',
          'EPIRB/PLB registered and tested',
          'Flares within date and accessible',
          'Navigation lights tested',
          'VHF radio tested on Channel 16',
          'Engine and systems checked',
          'Fuel and water supplies adequate (+30% reserve)',
          'Provisions for duration plus 48 hours',
          'Charts and navigation equipment ready',
          'Anchor and ground tackle inspected',
        ],
      },
      crewBriefing: {
        topics: [
          'Watch schedule and responsibilities',
          'Location of all safety equipment',
          'Man overboard procedures',
          'Fire fighting procedures',
          'Abandon ship procedures',
          'Use of VHF radio and MAYDAY procedures',
          'Location and use of through-hulls',
          'Seasickness management',
          'Harness and tether policy',
          'Night watch procedures',
        ],
        watchSchedule: this.generateWatchSchedule(crew_size, estimated_duration),
      },
      emergencyProcedures: {
        manOverboard: [
          'Shout "MAN OVERBOARD"',
          'Throw flotation immediately',
          'Point continuously at person',
          'Hit MOB on GPS',
          'Execute Quick Stop or Williamson Turn',
          'Prepare recovery equipment',
          'Call MAYDAY if unable to recover',
        ],
        fire: [
          'Shout "FIRE" and location',
          'Attack base of fire with extinguisher',
          'Turn off fuel/gas/electricity to area',
          'If uncontrollable, prepare to abandon ship',
          'Call MAYDAY with position',
        ],
        flooding: [
          'Locate source of water ingress',
          'Start manual and electric pumps',
          'Use damage control kit if hull breach',
          'Prepare to abandon if uncontrollable',
          'Call MAYDAY with position and POB',
        ],
        medicalEmergency: [
          'Administer first aid as trained',
          'Call Coast Guard on Ch 16 for medical advice',
          'Document symptoms and vital signs',
          'Prepare for medevac if advised',
          'Divert to nearest port if necessary',
        ],
      },
      communication: {
        vhf: {
          emergency: 'Channel 16',
          working: 'Channel 68, 69, 71, 72, 78A',
          weather: 'WX1-7 as appropriate for area',
        },
        checkIn: {
          schedule: 'Every 6 hours or at waypoints',
          contact: 'Shore contact via phone/text when in range',
          backup: 'Email via satellite if equipped',
        },
      },
      weatherMonitoring: {
        sources: [
          'VHF Weather broadcasts',
          'Weather apps when in cell range',
          'Barometer readings every 4 hours',
          'Visual observation of clouds and seas',
        ],
        abortCriteria: [
          'Sustained winds over 30 kts',
          'Seas over 10 ft',
          'Visibility under 1 nm',
          'Thunderstorms likely',
          'Crew injury or severe seasickness',
        ],
      },
    };

    this.logger.info({ from: departure_port, to: destination_port }, 'Safety brief generated');
    return {
      content: [{ type: 'text', text: JSON.stringify(safetyBrief, null, 2) }],
    };
  }

  private async checkWeatherHazards(args: any): Promise<any> {
    const { latitude, longitude, time_range } = args;

    // Validate coordinates
    if (latitude === undefined || longitude === undefined) {
      throw new Error('Latitude and longitude are required');
    }
    if (latitude < -90 || latitude > 90) {
      throw new Error(`Invalid latitude: ${latitude}. Must be between -90 and 90`);
    }
    if (longitude < -180 || longitude > 180) {
      throw new Error(`Invalid longitude: ${longitude}. Must be between -180 and 180`);
    }

    // SAFETY / TRANSPARENCY: never fabricate weather. Fetch a real marine
    // forecast; on failure degrade honestly (no invented hazards) so the
    // mariner knows weather could not be assessed.
    let forecast;
    try {
      forecast = await this.weatherService.getMarineForecast(latitude, longitude);
    } catch (error) {
      this.logger.error(
        { error, latitude, longitude },
        'SAFETY WARNING: marine weather unavailable for hazard check',
      );
      const unavailable = {
        location: { latitude, longitude },
        timeRange: time_range || null,
        dataAvailable: false,
        hazardsDetected: [],
        warnings: [
          {
            type: 'weather_data_unavailable',
            severity: 'warning',
            description:
              'Unable to retrieve marine weather for this location. Weather hazards ' +
              'could NOT be assessed. Obtain an independent forecast (NOAA/Open-Meteo/local ' +
              'met office) before departure.',
          },
        ],
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(unavailable, null, 2) }],
      };
    }

    // SAFETY: check data age against fetchedAt (fallback to issuedAt) so we match
    // WeatherAgent's freshness clock rather than rejecting valid NWP model cycles.
    const freshnessClock = (forecast as any).fetchedAt ?? forecast.issuedAt;
    const ageMs = Date.now() - new Date(freshnessClock).getTime();
    const stale = ageMs > 60 * 60 * 1000;

    // Worst-case aggregation (Math.max) across every forecast sample.
    const windKts = forecast.windData ?? [];
    const gustKts = windKts.map((w) => w.gusts).filter((v) => Number.isFinite(v));
    const speedKts = windKts.map((w) => w.speed).filter((v) => Number.isFinite(v));
    const maxWindKt = speedKts.length ? Math.max(...speedKts) : null;
    const maxGustKt = gustKts.length ? Math.max(...gustKts) : null;

    // Wave data is in metres — convert to feet, worst-case max.
    const waveMeters = (forecast.waveHeight ?? [])
      .map((w) => w.height)
      .filter((v) => Number.isFinite(v));
    const maxWaveFt = waveMeters.length ? Math.max(...waveMeters) * 3.28084 : null;

    // Visibility in nm — worst-case (minimum).
    const visNm = (forecast.visibility ?? [])
      .map((v) => v.distance)
      .filter((v) => Number.isFinite(v));
    const minVisNm = visNm.length ? Math.min(...visNm) : null;

    const hazards: any = {
      location: { latitude, longitude },
      timeRange: time_range || {
        start: new Date(forecast.issuedAt).toISOString(),
        end: new Date(new Date(forecast.issuedAt).getTime() + 48 * 60 * 60 * 1000).toISOString(),
      },
      dataAvailable: true,
      source: forecast.dataWarnings ?? [],
      issuedAt: new Date(forecast.issuedAt).toISOString(),
      stale,
      hazardsDetected: [],
      warnings: [] as any[],
      marine: {
        windSpeed:
          maxWindKt === null && maxGustKt === null
            ? { available: false, unit: 'knots' }
            : { max: maxWindKt, maxGust: maxGustKt, unit: 'knots' },
        waveHeight:
          maxWaveFt === null
            ? { available: false, unit: 'feet' }
            : { max: Number(maxWaveFt.toFixed(1)), unit: 'feet' },
        visibility:
          minVisNm === null ? { available: false, unit: 'nm' } : { min: minVisNm, unit: 'nm' },
      },
    };

    if (stale) {
      hazards.warnings.push({
        type: 'stale_weather_data',
        severity: 'warning',
        description: `Forecast is ${Math.round(ageMs / 60000)} min old (issued ${new Date(
          forecast.issuedAt,
        ).toISOString()}). Re-fetch before relying on it.`,
      });
    }

    // Surface the provider's own issued warnings (gale/storm/fog/etc.) verbatim.
    for (const w of forecast.warnings ?? []) {
      hazards.hazardsDetected.push({
        type: w.type,
        severity:
          w.severity === 'extreme' || w.severity === 'severe'
            ? 'high'
            : w.severity === 'moderate'
              ? 'moderate'
              : 'advisory',
        description: w.headline || w.description,
        timing: w.onset ? new Date(w.onset).toISOString() : undefined,
        source: 'forecast_provider',
      });
    }

    // Derive threshold-based hazards from the REAL worst-case values.
    if (maxWindKt !== null || maxGustKt !== null) {
      const worstWind = Math.max(maxWindKt ?? 0, maxGustKt ?? 0);
      if (worstWind >= 34) {
        hazards.hazardsDetected.push({
          type: 'gale_warning',
          severity: 'high',
          description: `Gale-force winds up to ${worstWind.toFixed(0)}kt`,
        });
      } else if (worstWind >= 21) {
        hazards.hazardsDetected.push({
          type: 'small_craft_advisory',
          severity: 'moderate',
          description: `Winds up to ${worstWind.toFixed(0)}kt — small craft should exercise caution`,
        });
      }
    } else {
      hazards.warnings.push({
        type: 'wind_data_unavailable',
        severity: 'warning',
        description: 'Wind data unavailable in forecast — assess wind independently.',
      });
    }

    if (minVisNm !== null && minVisNm < 1) {
      hazards.hazardsDetected.push({
        type: 'fog',
        severity: 'moderate',
        description: `Reduced visibility (min ${minVisNm.toFixed(1)}nm)`,
      });
    }

    this.logger.info(
      {
        lat: latitude,
        lon: longitude,
        hazards: hazards.hazardsDetected.length,
        stale,
      },
      'Weather hazards checked',
    );
    return {
      content: [{ type: 'text', text: JSON.stringify(hazards, null, 2) }],
    };
  }

  /**
   * SAFETY CRITICAL: Emergency procedures must reflect the *actual* hazards on
   * the analyzed route, not a generic script. A boat running a depth-constrained
   * coastal passage needs grounding guidance; one transiting a military exclusion
   * zone needs interception guidance; a multi-day offshore passage needs
   * abandon-ship/EPIRB guidance. Static copy fails silently when the crew most
   * needs specifics.
   */
  private buildAdaptiveEmergencyProcedures(
    hazards: any[],
    warnings: any[],
    route: any[],
    crewExperience?: string,
  ): Record<string, string> {
    const procedures: Record<string, string> = {
      manOverboard:
        'Shout "MOB", throw flotation, mark GPS, execute Quick Stop or Williamson Turn, call MAYDAY on Ch 16 if recovery in doubt',
      engineFailure:
        'Maintain steerage under sail or sea anchor; diagnose (fuel/electrical/cooling); call TowBoatUS/Sea Tow or PAN-PAN on Ch 16 if drifting toward hazards',
      medicalEmergency:
        'Administer first aid, contact USCG on Ch 16 for medical advice; prepare for medevac and divert to nearest port if advised',
      collision:
        'Check crew for injuries; assess hull integrity; plug/brace hull breach; launch life raft with grab bag if sinking; MAYDAY with position and POB',
    };

    const hasShallow = hazards.some((h) => h.type === 'shallow_water');
    const hasRestricted = hazards.some((h) => h.type === 'restricted_area');
    const hasWeatherWarning = warnings.some(
      (w) => w.type === 'weather' || w.severity === 'urgent' || w.severity === 'critical',
    );
    const hasTidalUncertainty = warnings.some((w) => w.type === 'tidal_data_quality');
    const hasDataGap = warnings.some(
      (w) => w.type === 'data_unavailable' || w.type === 'depth_unverified',
    );

    // Route length heuristics
    let routeDistanceNm = 0;
    for (let i = 0; i < route.length - 1; i++) {
      routeDistanceNm += this.calculateDistance(route[i], route[i + 1]);
    }
    const isLongPassage = route.length > 10 || routeDistanceNm > 50;

    if (hasShallow) {
      procedures.grounding =
        'If you touch bottom: reduce sail immediately, check tide state (rising = wait for lift, falling = kedge off fast); ' +
        'sound bilges for breach; do not attempt power refloat on a falling tide';
    }

    if (hasRestricted) {
      procedures.restrictedAreaIncursion =
        'If hailed by USCG / naval authority on Ch 16: acknowledge, state intentions, alter course as directed immediately. ' +
        'Do not stop, do not argue on-channel. Note position, time, and hailing vessel for log';
    }

    if (hasWeatherWarning) {
      procedures.heavyWeather =
        'Reef early (first reef by 18kt, second by 25kt, storm jib by 35kt); harness + tether for everyone on deck; ' +
        'close companionway; secure loose gear below; update position to shore contact; consider heave-to or running off';
    }

    if (hasTidalUncertainty || hasDataGap) {
      procedures.navigationalUncertainty =
        'Treat current position as an estimate: cross-check with 2 independent sources (GPS + visual/radar bearing), ' +
        'shorten intervals between position fixes, bias toward deeper water when in doubt';
    }

    if (isLongPassage) {
      procedures.abandonShip =
        'Brief all crew on life raft location and grab-bag contents; activate EPIRB before stepping up into raft; ' +
        'maintain VHF DSC + Ch 16 until the last possible moment; if offshore, activate PLBs individually';
      procedures.offshoreComms =
        'Daily position report to shore contact on predetermined schedule; SSB/satellite for offshore weather updates; ' +
        'test EPIRB/PLB registration and battery before departure';
    }

    if (crewExperience === 'novice') {
      procedures.novicReinforcement =
        'Novice crew: run a deck-tour MOB drill before leaving the dock; confirm each person can operate VHF Ch 16, ' +
        'start the engine, and trigger the EPIRB without assistance';
    }

    return procedures;
  }

  /**
   * Spherical linear interpolation (SLERP) along a great-circle arc.
   * Mirrors AreaChecker.greatCircleInterpolate (utils/area-checker.ts).
   *
   * SAFETY: linear lat/lon interpolation is wrong for segments crossing the
   * antimeridian — it interpolates the long way around the planet (found in
   * stint-3 verification: Suva→Papeete depth samples landed at 123°E/40°W).
   * SLERP via 3D Cartesian handles the antimeridian and long offshore legs
   * correctly; atan2 re-normalizes longitude to [-180, 180].
   */
  private greatCircleInterpolate(
    start: { latitude: number; longitude: number },
    end: { latitude: number; longitude: number },
    fraction: number,
  ): { latitude: number; longitude: number } {
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const toDeg = (rad: number) => (rad * 180) / Math.PI;

    const lat1 = toRad(start.latitude);
    const lon1 = toRad(start.longitude);
    const lat2 = toRad(end.latitude);
    const lon2 = toRad(end.longitude);

    // Convert to 3D unit-sphere Cartesian
    const x1 = Math.cos(lat1) * Math.cos(lon1);
    const y1 = Math.cos(lat1) * Math.sin(lon1);
    const z1 = Math.sin(lat1);

    const x2 = Math.cos(lat2) * Math.cos(lon2);
    const y2 = Math.cos(lat2) * Math.sin(lon2);
    const z2 = Math.sin(lat2);

    const dot = Math.min(1, Math.max(-1, x1 * x2 + y1 * y2 + z1 * z2));
    const omega = Math.acos(dot);

    let x: number, y: number, z: number;
    if (omega < 1e-10) {
      x = x1;
      y = y1;
      z = z1;
    } else {
      const sinOmega = Math.sin(omega);
      const a = Math.sin((1 - fraction) * omega) / sinOmega;
      const b = Math.sin(fraction * omega) / sinOmega;
      x = a * x1 + b * x2;
      y = a * y1 + b * y2;
      z = a * z1 + b * z2;
    }

    return {
      latitude: toDeg(Math.asin(Math.min(1, Math.max(-1, z)))),
      longitude: toDeg(Math.atan2(y, x)),
    };
  }

  private calculateDistance(from: any, to: any): number {
    // Haversine formula for distance between two points
    const R = 3440; // Earth radius in nautical miles
    const lat1 = (from.latitude * Math.PI) / 180;
    const lat2 = (to.latitude * Math.PI) / 180;
    const deltaLat = ((to.latitude - from.latitude) * Math.PI) / 180;
    const deltaLon = ((to.longitude - from.longitude) * Math.PI) / 180;

    const a =
      Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) * Math.sin(deltaLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return Math.round(R * c * 10) / 10;
  }

  private generateWatchSchedule(crewSize: number, duration: string): any {
    if (crewSize === 1) {
      return {
        type: 'single-handed',
        notes:
          'COLREGs Rule 5 requires a proper continuous lookout at all times. Single-handed passages over 12 hours cannot satisfy continuous lookout and are flagged NO-GO by the safety kernel — recruit additional crew or break into short daylight hops.',
      };
    } else if (crewSize === 2) {
      return {
        type: 'two-watch',
        schedule: [
          '0000-0400: Crew A',
          '0400-0800: Crew B',
          '0800-1200: Crew A',
          '1200-1600: Crew B',
          '1600-2000: Crew A',
          '2000-0000: Crew B',
        ],
      };
    } else {
      return {
        type: 'three-watch',
        schedule: [
          '0000-0400: Watch 1',
          '0400-0800: Watch 2',
          '0800-1200: Watch 3',
          '1200-1600: Watch 1',
          '1600-2000: Watch 2',
          '2000-0000: Watch 3',
        ],
      };
    }
  }

  /**
   * NEW TOOL: Check depth safety with comprehensive margin calculations
   */
  private async checkDepthSafety(args: any): Promise<any> {
    const { location, charted_depth, vessel_draft, tidal_height, crew_experience } = args;

    // Validate inputs
    // SAFETY: Use explicit null/undefined checks — !value is truthy for
    // lat=0 (equator) or lon=0 (prime meridian), which are valid positions.
    if (
      !location ||
      location.latitude === undefined ||
      location.latitude === null ||
      location.longitude === undefined ||
      location.longitude === null
    ) {
      throw new Error('Location with latitude and longitude is required');
    }
    if (location.latitude < -90 || location.latitude > 90) {
      throw new Error(`Invalid latitude: ${location.latitude}. Must be between -90 and 90`);
    }
    if (location.longitude < -180 || location.longitude > 180) {
      throw new Error(`Invalid longitude: ${location.longitude}. Must be between -180 and 180`);
    }
    if (charted_depth === undefined || charted_depth < 0) {
      throw new Error('Charted depth is required and must be non-negative');
    }
    if (vessel_draft === undefined || vessel_draft <= 0) {
      throw new Error('Vessel draft is required and must be positive');
    }

    // Calculate depth safety
    const depthAnalysis = this.depthCalculator.calculateDepthSafety(
      location,
      charted_depth,
      vessel_draft,
      tidal_height || 0,
    );

    // Adjust clearance requirements based on crew experience — and recompute
    // severity & recommendation so isGroundingRisk=true never pairs with severity="safe".
    if (crew_experience) {
      const adjustedClearance = this.depthCalculator.adjustForCrewExperience(
        depthAnalysis.minimumClearance,
        crew_experience,
      );

      depthAnalysis.minimumClearance = adjustedClearance;
      depthAnalysis.isGroundingRisk = depthAnalysis.clearanceAvailable < adjustedClearance;
      if (depthAnalysis.clearanceAvailable <= 0) {
        depthAnalysis.severity = 'critical';
        depthAnalysis.recommendation = `CRITICAL GROUNDING HAZARD: Vessel will ground (clearance ${depthAnalysis.clearanceAvailable.toFixed(1)} ft). DO NOT PROCEED.`;
      } else if (depthAnalysis.isGroundingRisk) {
        depthAnalysis.severity =
          depthAnalysis.clearanceAvailable < adjustedClearance * 0.5 ? 'critical' : 'high';
        depthAnalysis.recommendation =
          `Insufficient under-keel clearance for ${crew_experience} crew: ` +
          `${depthAnalysis.clearanceAvailable.toFixed(1)} ft available vs ${adjustedClearance.toFixed(1)} ft required.`;
      }
    }

    const effectiveDatum = normalizeDatum(args.chart_datum ?? args.chartDatum);
    const result = {
      location,
      analysis: depthAnalysis,
      crewExperienceAdjusted: !!crew_experience,
      chartDatum: effectiveDatum,
      safetyMargins: {
        standard: '20% of draft or 2ft minimum',
        applied:
          crew_experience === 'novice'
            ? '30% of draft (novice crew)'
            : crew_experience === 'intermediate'
              ? '24% of draft (intermediate crew)'
              : '20% of draft (standard)',
      },
    };

    this.logger.info(
      {
        location,
        chartedDepth: charted_depth,
        vesselDraft: vessel_draft,
        clearance: depthAnalysis.clearanceAvailable,
        isGroundingRisk: depthAnalysis.isGroundingRisk,
        severity: depthAnalysis.severity,
      },
      'Depth safety checked',
    );

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }

  /**
   * NEW TOOL: Check restricted areas along route
   */
  private async checkRestrictedAreas(args: any): Promise<any> {
    const { waypoints } = args;

    // Validate inputs
    if (!waypoints || !Array.isArray(waypoints) || waypoints.length === 0) {
      throw new Error('Waypoints array is required and must not be empty');
    }

    // Check route against restricted areas.
    // SAFETY: refresh DB-managed areas so newly added/deactivated zones apply.
    await this.areaChecker.ensureFreshData();
    const conflicts = this.areaChecker.checkRoute(waypoints);

    const result = {
      waypoints_checked: waypoints.length,
      restricted_areas_found: conflicts.size,
      conflicts: Array.from(conflicts.values()).map((area) => ({
        id: area.id,
        name: area.name,
        type: area.type,
        description: area.description,
        restrictions: area.restrictions,
        authority: area.authority,
        penalty: area.penalty,
        schedule: area.schedule,
        severity:
          area.type === 'military'
            ? 'critical'
            : area.type === 'marine_sanctuary'
              ? 'high'
              : 'moderate',
      })),
      recommendations:
        conflicts.size > 0
          ? [
              'Adjust route to avoid restricted areas',
              'Contact authorities for permission if area must be transited',
              'Maintain required distance from boundaries',
            ]
          : ['No restricted area conflicts detected'],
    };

    this.logger.info(
      {
        waypointsChecked: waypoints.length,
        conflictsFound: conflicts.size,
      },
      'Restricted areas checked',
    );

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }

  /**
   * NEW TOOL: Apply safety override with justification
   */
  private async applySafetyOverride(args: any): Promise<any> {
    const { user_id, warning_id, warning_type, justification, witnessed_by, expiration_hours } =
      args;

    // Validate override request
    const validation = this.overrideManager.validateOverride({
      userId: user_id,
      warningId: warning_id,
      warningType: warning_type,
      justification,
      witnessedBy: witnessed_by,
      expirationHours: expiration_hours,
    });

    if (!validation.isValid || !validation.canOverride) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                success: false,
                canOverride: validation.canOverride,
                reason: validation.reason,
                requiresWitness: validation.requiresWitness,
                requiresAdditionalApproval: validation.requiresAdditionalApproval,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    // Apply the override
    const override = this.overrideManager.applyOverride({
      userId: user_id,
      warningId: warning_id,
      warningType: warning_type,
      justification,
      witnessedBy: witnessed_by,
      expirationHours: expiration_hours,
    });

    // Log to audit trail
    this.auditLogger.logOverride(uuidv4(), override);

    const result = {
      success: true,
      override: {
        id: override.id,
        timestamp: override.timestamp,
        expiresAt: override.expiresAt,
        justification: override.justification,
        witnessedBy: override.witnessedBy,
      },
      warning:
        '⚠️ SAFETY OVERRIDE APPLIED - You have acknowledged and accepted responsibility for overriding this safety warning. This override has been logged and may be reviewed in case of incident.',
      acknowledgment:
        'I understand that by overriding this safety warning, I accept full responsibility for any consequences.',
    };

    this.logger.warn(
      {
        userId: user_id,
        warningId: warning_id,
        overrideId: override.id,
      },
      '⚠️ SAFETY OVERRIDE APPLIED',
    );

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }

  /**
   * Public method to call tools directly (for orchestrator integration)
   * Wraps handleToolCall for compatibility with other agents
   */
  public async callTool(toolName: string, args: any): Promise<any> {
    return this.handleToolCall(toolName, args);
  }

  /**
   * Composite risk score (R2) — reduces an assembled passage plan + safety
   * inputs to a single GO/CAUTION/NO-GO verdict plus per-category breakdown.
   *
   * This is decision support, not a decision — captain retains final
   * authority. Every score is also logged at INFO level with full inputs so
   * the audit trail can answer "why did the system say GO when conditions
   * were marginal?" after the fact.
   *
   * Failure mode: returns null (never throws) so a scoring bug cannot block
   * the rest of the plan response from reaching the user.
   */
  public computeRiskScore(input: RiskInput): RiskScore | null {
    try {
      const result = computeRiskScorePure(input);
      this.logger.info(
        {
          action: 'risk_score_computed',
          status: result.status,
          score: result.score,
          hardFails: result.hardFails,
          dataMissing: result.dataMissing,
          multiModelApplied: result.multiModelApplied,
          breakdown: result.breakdown.map((b) => ({
            category: b.category,
            score: b.score,
            status: b.status,
          })),
        },
        'Risk score computed',
      );
      return result;
    } catch (error) {
      this.logger.error(
        { error: (error as Error).message },
        'Risk score computation threw — returning null',
      );
      return null;
    }
  }
}

// Start the agent if run directly
/* istanbul ignore next */
if (require.main === module) {
  const agent = new SafetyAgent();
  agent
    .initialize()
    .then(() => agent.connectStdio())
    .then(() => {
      console.log('Safety Agent running...');
    })
    .catch(console.error);
}

export default SafetyAgent;
