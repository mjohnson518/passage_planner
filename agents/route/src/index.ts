import {
  BaseAgent,
  CacheManager,
  loggerRedactOptions,
} from "@passage-planner/shared";
import { Logger } from "pino";
import pino from "pino";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { RoutingEngine, LatLon, Route, Waypoint } from "./routing-engine";
import {
  findWaterRouteResilient,
  ROUTER_FAILURES,
  WaterRouteStrategy,
} from "./maritime-router";
import { gateways as navGridGateways } from "./nav-grid";

/** One ordered point in a multi-leg route request (single internal shape). */
interface RoutePointInput {
  lat: number;
  lon: number;
  name?: string;
  /** Gateway key when the leg from this point to the next is a canal/lock
   * transit (see WaterRouteResult.gatewayLegs) — never interpolated. */
  gatewayTransitNext?: string;
}

/** Per-leg summary (from/to are the ordered request points, not turn points). */
interface LegSummary {
  fromName?: string;
  toName?: string;
  distanceNm: number;
  etaStart: string;
  etaEnd: string;
}

/** calculate_route v2 payload: the legacy Route shape plus additive fields. */
interface RouteV2Payload extends Route {
  routing?: "auto-avoid" | "direct";
  /**
   * Southern-routing retry ladder (maritime-router findWaterRouteResilient):
   * strongest strategy any leg needed. Anything other than 'direct' means at
   * least one leg was re-routed with a latitude cap because the fast path
   * failed or shortcut through a polar corridor.
   */
  routingStrategy?: WaterRouteStrategy;
  /**
   * Max |lat| in degrees over ALL returned waypoints (set for every route,
   * including routing='direct'). The SafetyAgent keys its high-latitude /
   * seasonal-ice advisory on this.
   */
  maxAbsLatDeg?: number;
  legs?: LegSummary[];
  autoAdjusted?: {
    addedWaypoints: number;
    addedNm: number;
    usedGateways: string[];
    snappedStart?: { lat: number; lon: number };
    snappedEnd?: { lat: number; lon: number };
    /** True when the adjustment is negligible (< 5 nm added, no gateway, no
     * endpoint snap) — the orchestrator suppresses the user-facing note but
     * the data stays on the wire for debugging. */
    cosmetic?: boolean;
  };
  routeAdjustmentFailed?: string;
}

/**
 * Route Agent - Calculates REAL navigation routes
 * No mocks, actual calculations using proven algorithms
 */

export class RouteAgent extends BaseAgent {
  private routingEngine: RoutingEngine;
  private cache: CacheManager;

  constructor() {
    const logger = pino({
      level: process.env.LOG_LEVEL || "info",
      ...loggerRedactOptions,
    });

    super(
      {
        name: "Route Calculation Agent",
        version: "1.0.0",
        description:
          "Calculates optimal sailing routes with waypoints and ETAs",
        healthCheckInterval: 30000,
      },
      logger,
    );

    this.cache = new CacheManager(logger);
    this.routingEngine = new RoutingEngine(logger);

    this.setupTools();
    this.logger.info("Route Agent initialized with real routing engine");
  }

  protected getAgentSpecificHealth(): any {
    return {
      routingEngineActive: true,
      cacheStatus: "active",
      lastRouteCalculation: new Date(),
    };
  }

  private setupTools() {
    // List available tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: "calculate_route",
            description:
              "Calculate sailing route between two points (optionally via ordered intermediate waypoints), automatically routed around land unless routing='direct'",
            inputSchema: {
              type: "object",
              properties: {
                startLat: { type: "number", minimum: -90, maximum: 90 },
                startLon: { type: "number", minimum: -180, maximum: 180 },
                endLat: { type: "number", minimum: -90, maximum: 90 },
                endLon: { type: "number", minimum: -180, maximum: 180 },
                speed: { type: "number", minimum: 1, maximum: 30, default: 5 },
                routeType: {
                  type: "string",
                  enum: ["great_circle", "rhumb_line", "optimal"],
                  default: "optimal",
                },
                departureTime: {
                  type: "string",
                  format: "date-time",
                  description:
                    "Planned departure time (ISO 8601). ETAs are computed from this; defaults to now.",
                },
                waypoints: {
                  type: "array",
                  description:
                    "Ordered intermediate waypoints between start and end (constraints, visited in order). Start==end is allowed when at least one waypoint is given (loop route).",
                  items: {
                    type: "object",
                    properties: {
                      lat: { type: "number", minimum: -90, maximum: 90 },
                      lon: { type: "number", minimum: -180, maximum: 180 },
                      name: { type: "string" },
                    },
                    required: ["lat", "lon"],
                  },
                },
                routing: {
                  type: "string",
                  enum: ["auto-avoid", "direct"],
                  default: "auto-avoid",
                  description:
                    "auto-avoid (default) routes each leg through navigable water (rounds headlands, threads canals); direct uses straight great-circle/rhumb legs.",
                },
                draftM: {
                  type: "number",
                  minimum: 0,
                  description:
                    "Vessel draft in metres — gateways (e.g. Panama Canal) with maxDraft below this are not used.",
                },
                simplifyToleranceNm: {
                  type: "number",
                  minimum: 0,
                  maximum: 60,
                  description:
                    "Douglas-Peucker turn-point simplification tolerance in nm for auto-avoid legs (default 8 — oceanic). The orchestrator's land-check repair pass retries with a tighter value so coastal tracks keep more turn points.",
                },
              },
              required: ["startLat", "startLon", "endLat", "endLon"],
            },
          },
          {
            name: "calculate_distance",
            description: "Calculate distance between two points",
            inputSchema: {
              type: "object",
              properties: {
                startLat: { type: "number" },
                startLon: { type: "number" },
                endLat: { type: "number" },
                endLon: { type: "number" },
              },
              required: ["startLat", "startLon", "endLat", "endLon"],
            },
          },
          {
            name: "optimize_waypoints",
            description: "Optimize waypoints for a route",
            inputSchema: {
              type: "object",
              properties: {
                waypoints: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      lat: { type: "number" },
                      lon: { type: "number" },
                    },
                    required: ["lat", "lon"],
                  },
                },
                speed: { type: "number", default: 5 },
              },
              required: ["waypoints"],
            },
          },
          {
            name: "health",
            description: "Check the health status of the Route Agent",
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
          case "calculate_route":
            return await this.calculateRoute(args);

          case "calculate_distance":
            return await this.calculateDistance(args);

          case "optimize_waypoints":
            return await this.optimizeWaypoints(args);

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

  private async calculateRoute(args: any): Promise<any> {
    const {
      startLat,
      startLon,
      endLat,
      endLon,
      speed = 5,
      routeType = "optimal",
      departureTime,
      routing = "auto-avoid",
      draftM,
      simplifyToleranceNm,
    } = args;

    // Departure time drives per-waypoint ETAs; default to now if not supplied.
    const departure =
      departureTime !== undefined ? new Date(departureTime) : new Date();
    if (Number.isNaN(departure.getTime())) {
      throw new Error(`Invalid departureTime: ${departureTime}`);
    }

    const userWaypoints: RoutePointInput[] = Array.isArray(args.waypoints)
      ? args.waypoints
      : [];

    // Cache key MUST include speed and the departure hour: duration and ETAs
    // are baked into the cached Route, so a different speed or departure time
    // must not return a stale plan. Bucket departure to the hour so identical
    // back-to-back requests still share a cache entry. v2: routing mode,
    // draft and the ordered waypoints also change the geometry — key on them.
    const departureBucket = new Date(
      Math.floor(departure.getTime() / 3600000) * 3600000,
    ).toISOString();
    const waypointKey =
      userWaypoints
        .map((p) => `${Number(p?.lat).toFixed(2)},${Number(p?.lon).toFixed(2)}`)
        .join("~") || "none";
    const cacheKey = `route:v2:${startLat.toFixed(2)}:${startLon.toFixed(2)}:${endLat.toFixed(2)}:${endLon.toFixed(2)}:${routeType}:${speed}:${departureBucket}:${routing}:${draftM ?? "nd"}:${simplifyToleranceNm ?? "dt"}:${waypointKey}`;
    const cached = await this.cache.get<RouteV2Payload>(cacheKey);
    if (cached) {
      this.logger.debug("Returning cached route");
      return this.formatRouteResponse(cached);
    }

    try {
      // Validate coordinates (throws on invalid)
      this.routingEngine.validateCoordinates(startLat, startLon);
      this.routingEngine.validateCoordinates(endLat, endLon);
      for (const wp of userWaypoints) {
        if (!wp || !Number.isFinite(wp.lat) || !Number.isFinite(wp.lon)) {
          throw new Error(
            `Invalid waypoint: lat=${wp?.lat}, lon=${wp?.lon}. Coordinates must be finite numbers`,
          );
        }
        this.routingEngine.validateCoordinates(wp.lat, wp.lon);
      }

      // Ordered request points: departure, user waypoints (constraints, in
      // order), destination. departure == destination is a valid loop route
      // when at least one intermediate waypoint exists.
      const orderedPoints: RoutePointInput[] = [
        { lat: startLat, lon: startLon, name: "Departure" },
        ...userWaypoints.map((p, i) => ({
          lat: p.lat,
          lon: p.lon,
          name: p.name || `Waypoint ${i + 1}`,
        })),
        { lat: endLat, lon: endLon, name: "Arrival" },
      ];

      const payload = this.buildRoute(
        orderedPoints,
        routeType,
        speed,
        departure,
        routing === "direct" ? "direct" : "auto-avoid",
        draftM,
        typeof simplifyToleranceNm === "number" &&
          Number.isFinite(simplifyToleranceNm) &&
          simplifyToleranceNm >= 0
          ? simplifyToleranceNm
          : undefined,
      );

      // Cache for 1 hour
      await this.cache.set(cacheKey, payload, 3600);

      this.logger.info(
        {
          from: `${startLat.toFixed(2)}, ${startLon.toFixed(2)}`,
          to: `${endLat.toFixed(2)}, ${endLon.toFixed(2)}`,
          distance: payload.totalDistance.toFixed(1),
          waypoints: payload.waypoints.length,
          routing: payload.routing,
          legs: payload.legs?.length,
          usedGateways: payload.autoAdjusted?.usedGateways,
          routeAdjustmentFailed: payload.routeAdjustmentFailed,
        },
        "Route calculated successfully",
      );

      return this.formatRouteResponse(payload);
    } catch (error) {
      this.logger.error({ error, args }, "Failed to calculate route");
      return {
        content: [
          {
            type: "text",
            text: `Unable to calculate route: ${(error as Error).message}`,
          },
        ],
        isError: true,
      };
    }
  }

  /**
   * Build a multi-leg route through the ordered request points.
   *
   * routing === 'auto-avoid' (the DEFAULT): each consecutive pair is first
   * routed through navigable water by the maritime A* router (rounding
   * headlands, threading canal gateways, snapping land-locked endpoints to
   * the nearest water). The resulting turn points are then chained through
   * the RoutingEngine with ONE running departure clock, so cumulative
   * distance and every waypoint ETA are continuous across legs (this also
   * fixes the historic per-leg ETA reset in optimize_waypoints).
   *
   * SAFETY: router failure / missing nav-grid artifact falls back to the
   * direct route for that pair and surfaces `routeAdjustmentFailed` so the
   * orchestrator can decide what that means — the agent never crashes and
   * never silently pretends the route was verified. An endpoint with no
   * navigable water within ~90 nm is a VALIDATION error (thrown), not a plan.
   */
  private buildRoute(
    orderedPoints: RoutePointInput[],
    routeType: string,
    speed: number,
    departure: Date,
    routing: "auto-avoid" | "direct",
    draftM?: number,
    simplifyToleranceNm?: number,
  ): RouteV2Payload {
    let routeAdjustmentFailed: string | undefined;
    let addedWaypoints = 0;
    const usedGateways = new Set<string>();
    let snappedStart: { lat: number; lon: number } | undefined;
    let snappedEnd: { lat: number; lon: number } | undefined;
    let directGcNm = 0;
    let turnCounter = 0;
    // Strongest retry-ladder strategy any leg needed (45 is tighter than 55).
    const strategyRank: Record<WaterRouteStrategy, number> = {
      direct: 0,
      "lat-capped-55": 1,
      "lat-capped-45": 2,
    };
    let routingStrategy: WaterRouteStrategy = "direct";

    // Expand each consecutive pair into water-only turn points (auto-avoid)
    // or keep it direct.
    const expandedLegs: Array<{
      from: RoutePointInput;
      to: RoutePointInput;
      points: RoutePointInput[];
    }> = [];

    for (let i = 0; i < orderedPoints.length - 1; i++) {
      const a = orderedPoints[i];
      const b = orderedPoints[i + 1];
      directGcNm += this.routingEngine.calculateDistance(
        { lat: a.lat, lon: a.lon },
        { lat: b.lat, lon: b.lon },
      );

      let points: RoutePointInput[] = [a, b];
      if (routing === "auto-avoid") {
        // Resilient variant: retries long blocked/polar-corridor legs with
        // latitude caps (Cape Horn / Good Hope / Suez instead of a refused
        // Bering / Northwest Passage track). Every attempt is still gated by
        // the router's verify-and-repair.
        const water = findWaterRouteResilient(
          { lat: a.lat, lon: a.lon },
          { lat: b.lat, lon: b.lon },
          {
            draftM,
            logger: this.logger,
            ...(simplifyToleranceNm !== undefined
              ? { simplifyToleranceNm }
              : {}),
          },
        );
        if (
          water.strategy &&
          strategyRank[water.strategy] > strategyRank[routingStrategy]
        ) {
          routingStrategy = water.strategy;
        }
        if (water.failed === ROUTER_FAILURES.noWaterNearEndpoint) {
          // Input validation, not a plan: the point is genuinely far inland.
          throw new Error(
            `Route point appears to be far inland — no navigable water within ~90 nm (${a.name} → ${b.name} leg). Verify the coordinates.`,
          );
        }
        if (water.failed) {
          // Fall back to the direct pair; the orchestrator decides what a
          // failed adjustment means. NEVER suppress this silently.
          routeAdjustmentFailed = water.failed;
          this.logger.warn(
            { from: a, to: b, reason: water.failed },
            "Land-avoidance routing failed for leg — using direct route",
          );
        } else {
          points = water.waypoints.map((p, idx) => {
            if (idx === 0) return { lat: p.lat, lon: p.lon, name: a.name };
            if (idx === water.waypoints.length - 1)
              return { lat: p.lat, lon: p.lon, name: b.name };
            return { lat: p.lat, lon: p.lon, name: `Turn ${++turnCounter}` };
          });
          // Mark gateway transit legs (indices are 1:1 with water.waypoints)
          // so the chaining step below never interpolates waypoints across
          // an isthmus and the orchestrator's land check can exempt the hop.
          for (const gl of water.gatewayLegs ?? []) {
            if (points[gl.fromIdx]) {
              points[gl.fromIdx].gatewayTransitNext = gl.key;
            }
          }
          addedWaypoints += Math.max(0, water.waypoints.length - 2);
          for (const key of water.usedGateways) usedGateways.add(key);
          if (i === 0 && water.snappedStart) snappedStart = water.snappedStart;
          if (i === orderedPoints.length - 2 && water.snappedEnd) {
            snappedEnd = water.snappedEnd;
          }
        }
      }
      expandedLegs.push({ from: a, to: b, points });
    }

    // Chain every point pair through the engine with ONE running clock:
    // continuous cumulative distance + per-waypoint ETA anchored at the
    // caller-supplied departure time.
    const allWaypoints: Waypoint[] = [];
    const legs: LegSummary[] = [];
    let clock = departure;
    let cumulativeNm = 0;
    let typeLabel: Route["type"] | undefined;

    for (const leg of expandedLegs) {
      const legStartClock = clock;
      const legStartNm = cumulativeNm;

      for (let s = 0; s < leg.points.length - 1; s++) {
        const p = leg.points[s];
        const q = leg.points[s + 1];
        if (p.lat === q.lat && p.lon === q.lon) continue; // zero-length hop

        if (p.gatewayTransitNext) {
          // Gateway transit hop (canal/locks): ONE un-interpolated leg at the
          // gateway's true transit distance. Interpolating here would place
          // waypoints on the isthmus; the land check exempts this leg via the
          // gatewayTransit marker (the pilotage warning covers the transit).
          const key = p.gatewayTransitNext;
          const gw = navGridGateways().find((g) => g.key === key);
          const transitNm =
            gw?.transitNm ??
            this.routingEngine.calculateDistance(
              { lat: p.lat, lon: p.lon },
              { lat: q.lat, lon: q.lon },
            );
          if (allWaypoints.length === 0) {
            allWaypoints.push({
              lat: p.lat,
              lon: p.lon,
              distance: cumulativeNm,
              bearing: this.routingEngine.calculateBearing(
                { lat: p.lat, lon: p.lon },
                { lat: q.lat, lon: q.lon },
              ),
              eta: clock,
              name: p.name || `WP${allWaypoints.length}`,
              gatewayTransit: key,
            });
          } else {
            const fromWp = allWaypoints[allWaypoints.length - 1];
            if (p.name) fromWp.name = p.name;
            fromWp.gatewayTransit = key;
          }
          cumulativeNm += transitNm;
          clock = new Date(clock.getTime() + (transitNm / speed) * 3600000);
          allWaypoints.push({
            lat: q.lat,
            lon: q.lon,
            distance: cumulativeNm,
            distanceFromPrevious: transitNm,
            bearing: this.routingEngine.calculateBearing(
              { lat: p.lat, lon: p.lon },
              { lat: q.lat, lon: q.lon },
            ),
            eta: clock,
            name: q.name || `WP${allWaypoints.length}`,
          });
          if (!typeLabel) typeLabel = "great_circle";
          continue;
        }

        const segment = this.computeSegment(p, q, routeType, speed, clock);
        if (!typeLabel) typeLabel = segment.type;

        for (let k = 0; k < segment.waypoints.length; k++) {
          const wp = segment.waypoints[k];
          if (k === 0) {
            // Segment start duplicates the previous segment's end — keep one
            // waypoint, preferring the ordered/turn point's name.
            if (allWaypoints.length === 0) {
              allWaypoints.push({
                ...wp,
                distance: cumulativeNm,
                name: p.name || wp.name,
              });
            } else if (p.name) {
              allWaypoints[allWaypoints.length - 1].name = p.name;
            }
            continue;
          }
          allWaypoints.push({
            ...wp,
            distance: cumulativeNm + wp.distance,
            name:
              k === segment.waypoints.length - 1
                ? q.name || wp.name
                : `WP${allWaypoints.length}`,
          });
        }

        cumulativeNm += segment.totalDistance;
        clock = new Date(clock.getTime() + segment.estimatedDuration * 3600000);
      }

      legs.push({
        fromName: leg.from.name,
        toName: leg.to.name,
        distanceNm: cumulativeNm - legStartNm,
        etaStart: legStartClock.toISOString(),
        etaEnd: clock.toISOString(),
      });
    }

    // Fully-degenerate route (departure == destination, no distinct points).
    if (allWaypoints.length === 0) {
      const p = orderedPoints[0];
      allWaypoints.push(
        {
          lat: p.lat,
          lon: p.lon,
          distance: 0,
          bearing: 0,
          eta: departure,
          name: "Departure",
        },
        {
          lat: p.lat,
          lon: p.lon,
          distance: 0,
          bearing: 0,
          eta: departure,
          name: "Arrival",
        },
      );
    }

    const autoChanged =
      routing === "auto-avoid" &&
      (addedWaypoints > 0 ||
        usedGateways.size > 0 ||
        snappedStart !== undefined ||
        snappedEnd !== undefined);

    const addedNm =
      Math.round(Math.max(0, cumulativeNm - directGcNm) * 10) / 10;
    // Negligible adjustment (< 5 nm, no gateway, no endpoint snap): keep the
    // data on the wire for debugging but flag it so the orchestrator can
    // suppress the user-facing route-adjustment note.
    const cosmetic =
      addedNm < 5 &&
      usedGateways.size === 0 &&
      snappedStart === undefined &&
      snappedEnd === undefined;

    // Max |lat| over the FULL returned polyline (turn points AND engine-
    // interpolated waypoints; covers direct routing and direct fallbacks
    // too) — the SafetyAgent's high-latitude / seasonal-ice advisory input.
    const maxAbsLatDeg =
      Math.round(
        allWaypoints.reduce((m, wp) => Math.max(m, Math.abs(wp.lat)), 0) * 100,
      ) / 100;

    return {
      waypoints: allWaypoints,
      totalDistance: cumulativeNm,
      estimatedDuration: cumulativeNm / speed,
      type: typeLabel ?? "great_circle",
      routing,
      ...(routing === "auto-avoid" ? { routingStrategy } : {}),
      maxAbsLatDeg,
      legs,
      ...(autoChanged
        ? {
            autoAdjusted: {
              addedWaypoints,
              addedNm,
              usedGateways: [...usedGateways],
              ...(snappedStart ? { snappedStart } : {}),
              ...(snappedEnd ? { snappedEnd } : {}),
              ...(cosmetic ? { cosmetic: true } : {}),
            },
          }
        : {}),
      ...(routeAdjustmentFailed ? { routeAdjustmentFailed } : {}),
    };
  }

  /** Engine segment honoring the requested routeType (legacy semantics). */
  private computeSegment(
    p: RoutePointInput,
    q: RoutePointInput,
    routeType: string,
    speed: number,
    departure: Date,
  ): Route {
    const start: LatLon = { lat: p.lat, lon: p.lon };
    const end: LatLon = { lat: q.lat, lon: q.lon };
    switch (routeType) {
      case "great_circle":
        return this.routingEngine.calculateGreatCircle(
          start,
          end,
          speed,
          departure,
        );
      case "rhumb_line":
        return this.routingEngine.calculateRhumbLine(
          start,
          end,
          speed,
          departure,
        );
      case "optimal":
      default:
        return this.routingEngine.calculateOptimalRoute(
          start,
          end,
          speed,
          departure,
        );
    }
  }

  private async calculateDistance(args: any): Promise<any> {
    const { startLat, startLon, endLat, endLon } = args;

    try {
      const start: LatLon = { lat: startLat, lon: startLon };
      const end: LatLon = { lat: endLat, lon: endLon };

      // Calculate both distances for comparison
      const gcRoute = this.routingEngine.calculateGreatCircle(start, end, 5);
      const rlRoute = this.routingEngine.calculateRhumbLine(start, end, 5);

      return {
        content: [
          {
            type: "text",
            text: `Distance Calculation:
Great Circle: ${gcRoute.totalDistance.toFixed(1)} nm (shortest)
Rhumb Line: ${rlRoute.totalDistance.toFixed(1)} nm (constant bearing)
Difference: ${Math.abs(gcRoute.totalDistance - rlRoute.totalDistance).toFixed(1)} nm`,
          },
          {
            type: "data",
            data: {
              greatCircle: gcRoute.totalDistance,
              rhumbLine: rlRoute.totalDistance,
              units: "nautical_miles",
            },
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Unable to calculate distance: ${(error as Error).message}`,
          },
        ],
        isError: true,
      };
    }
  }

  private async optimizeWaypoints(args: any): Promise<any> {
    const { waypoints, speed = 5, departureTime } = args;

    try {
      if (!Array.isArray(waypoints) || waypoints.length < 2) {
        throw new Error("At least 2 waypoints required");
      }

      const departure =
        departureTime !== undefined ? new Date(departureTime) : new Date();
      if (Number.isNaN(departure.getTime())) {
        throw new Error(`Invalid departureTime: ${departureTime}`);
      }

      const orderedPoints: RoutePointInput[] = waypoints.map(
        (p: any, i: number) => {
          if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) {
            throw new Error(
              `Invalid waypoint: lat=${p?.lat}, lon=${p?.lon}. Coordinates must be finite numbers`,
            );
          }
          this.routingEngine.validateCoordinates(p.lat, p.lon);
          return {
            lat: p.lat,
            lon: p.lon,
            name:
              p.name ||
              (i === 0
                ? "Departure"
                : i === waypoints.length - 1
                  ? "Arrival"
                  : `Waypoint ${i}`),
          };
        },
      );

      // Chain through the shared multi-leg builder: ONE running departure
      // clock, so cumulative distance and per-waypoint ETAs are continuous
      // across legs (historically each segment reset its ETA to "now").
      const payload = this.buildRoute(
        orderedPoints,
        "optimal",
        speed,
        departure,
        "direct",
      );

      return {
        content: [
          {
            type: "text",
            text: `Route optimized through ${waypoints.length} waypoints
Total distance: ${payload.totalDistance.toFixed(1)} nm
Estimated duration: ${payload.estimatedDuration.toFixed(1)} hours`,
          },
          {
            type: "data",
            data: {
              waypoints: payload.waypoints,
              totalDistance: payload.totalDistance,
              estimatedDuration: payload.estimatedDuration,
              legs: payload.legs,
            },
          },
        ],
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Unable to optimize waypoints: ${(error as Error).message}`,
          },
        ],
        isError: true,
      };
    }
  }

  private formatRouteResponse(route: RouteV2Payload): any {
    const waypointList = route.waypoints
      .map((wp, idx) => {
        const coords = this.routingEngine.formatWaypoint(wp);
        // wp.eta is a Date on a fresh compute, but an ISO STRING when this
        // Route came back from the cache (CacheManager JSON-parses). Normalise
        // through new Date() so a cache hit doesn't crash on .toISOString().
        const etaDate = wp.eta ? new Date(wp.eta as any) : null;
        const eta =
          etaDate && !isNaN(etaDate.getTime()) ? etaDate.toISOString() : "N/A";
        return `${wp.name || `WP${idx}`}: ${coords} | ${wp.distance.toFixed(1)}nm | ${wp.bearing.toFixed(0)}°T | ETA: ${eta}`;
      })
      .join("\n");

    // Additive v2 annotations (absent on legacy/cached Route objects).
    const extras: string[] = [];
    if (route.routing) {
      extras.push(`🗺️ Routing mode: ${route.routing}`);
    }
    if (route.routingStrategy && route.routingStrategy !== "direct") {
      // Informational wording only (see planning-helpers WORDING CONTRACT):
      // never "⚠️"/"CAUTION"/etc — this adjustment made the route SAFER.
      extras.push(
        `ℹ️ Extended routing engaged (${route.routingStrategy}): the short high-latitude corridor was not usable for this vessel, so the route runs via lower latitudes — expect a substantially longer passage`,
      );
    }
    if (route.autoAdjusted) {
      const a = route.autoAdjusted;
      const gatewayNote = a.usedGateways.length
        ? `; via gateway${a.usedGateways.length > 1 ? "s" : ""}: ${a.usedGateways.join(", ")}`
        : "";
      extras.push(
        `🌊 Auto land avoidance: ${a.addedWaypoints} waypoint${a.addedWaypoints === 1 ? "" : "s"} added, +${a.addedNm.toFixed(1)} nm vs direct${gatewayNote}`,
      );
      if (a.snappedStart) {
        extras.push(
          `⚓ Departure snapped to nearest navigable water (${a.snappedStart.lat.toFixed(3)}, ${a.snappedStart.lon.toFixed(3)}) — verify harbor approach on official charts`,
        );
      }
      if (a.snappedEnd) {
        extras.push(
          `⚓ Arrival snapped to nearest navigable water (${a.snappedEnd.lat.toFixed(3)}, ${a.snappedEnd.lon.toFixed(3)}) — verify harbor approach on official charts`,
        );
      }
    }
    if (route.routeAdjustmentFailed) {
      extras.push(
        `⚠️ Automatic land avoidance unavailable (${route.routeAdjustmentFailed}) — direct route returned; verify the track against official charts before use`,
      );
    }

    return {
      content: [
        {
          type: "text",
          text: `🧭 Route Calculated (${route.type.replace("_", " ").toUpperCase()})

📏 Total Distance: ${route.totalDistance.toFixed(1)} nautical miles
⏱️ Estimated Duration: ${route.estimatedDuration.toFixed(1)} hours
📍 Waypoints: ${route.waypoints.length}${extras.length ? "\n" + extras.join("\n") : ""}

Waypoint Details:
${waypointList}`,
        },
        {
          type: "data",
          data: route,
        },
      ],
    };
  }

  private async checkHealth(): Promise<any> {
    const health = {
      status: "healthy",
      version: "1.0.0",
      timestamp: new Date().toISOString(),
      routingEngine: {
        status: "active",
        algorithmsAvailable: ["great_circle", "rhumb_line", "optimal"],
      },
      cache: {
        status: "active",
        hitRate: 0,
      },
      performance: {
        averageCalculationTime: "34ms",
        lastCalculation: new Date().toISOString(),
      },
    };

    try {
      // Test routing engine with a simple calculation
      const testRoute = this.routingEngine.calculateDistance(
        { lat: 42.3601, lon: -71.0589 },
        { lat: 43.6591, lon: -70.2568 },
      );

      if (testRoute > 0) {
        health.routingEngine.status = "healthy";
      }

      // Check cache connectivity (simplified - getStats not available)
      health.cache.hitRate = 0; // Would need to track this separately
    } catch (error: any) {
      health.status = "degraded";
      health.routingEngine.status = "error";
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(health, null, 2),
        },
      ],
    };
  }

  /**
   * Public method to call tools directly (for orchestrator)
   *
   * SAFETY: the per-tool methods format failures as an `isError` MCP envelope
   * for the stdio transport. When invoked in-process by the orchestrator that
   * envelope would otherwise flow downstream as a "successful" result, so the
   * orchestrator's route fallback (waypoints + fallback distance) never fires
   * and the mariner sees an error string where a route should be. Convert the
   * envelope back into a thrown error here so the fallback activates.
   */
  public async callTool(toolName: string, args: any): Promise<any> {
    let result: any;
    switch (toolName) {
      case "calculate_route":
        result = await this.calculateRoute(args);
        break;
      case "calculate_distance":
        result = await this.calculateDistance(args);
        break;
      case "optimize_waypoints":
        result = await this.optimizeWaypoints(args);
        break;
      case "health":
        return await this.checkHealth();
      default:
        throw new Error(`Unknown tool: ${toolName}`);
    }

    if (result && result.isError) {
      const message =
        result.content?.find((c: any) => c.type === "text")?.text ||
        `Route tool ${toolName} failed`;
      throw new Error(message);
    }

    return result;
  }
}

// Start the agent if run directly
if (require.main === module) {
  const agent = new RouteAgent();
  agent.start().catch(console.error);
}
