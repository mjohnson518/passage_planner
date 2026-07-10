/**
 * calculate_route v2 tests — multi-leg engine + automatic land avoidance.
 *
 * PRODUCT DIRECTIVE under test: a sailor must NEVER see an infeasible route
 * for a normal request — the agent routes around land automatically
 * (routing='auto-avoid' is the DEFAULT), demoting failure to input
 * validation (far-inland endpoints) and rare internal errors (which fall
 * back to a direct route flagged with routeAdjustmentFailed).
 *
 * Uses the REAL nav-grid-v1 artifact.
 */

import {
  describe,
  it,
  expect,
  jest,
  beforeEach,
  afterEach,
} from "@jest/globals";

// CacheManager from shared runs in pass-through mode when REDIS_URL is unset.
delete process.env.REDIS_URL;

import { RouteAgent } from "../index";
import { RoutingEngine } from "../routing-engine";
import * as maritimeRouter from "../maritime-router";
import {
  BLOCKED_THRESHOLD,
  landFraction,
  latLonToCell,
  navGrid,
} from "../nav-grid";
import pino from "pino";

type ToolResult = {
  content: Array<{ type: string; text?: string; data?: unknown }>;
  isError?: boolean;
};

const findText = (result: ToolResult): string =>
  (result.content.find((c) => c.type === "text")?.text as string) || "";

const findData = <T = any>(result: ToolResult): T =>
  result.content.find((c) => c.type === "data")?.data as T;

const boston = { startLat: 42.3601, startLon: -71.0589 };
const portland = { endLat: 43.6591, endLon: -70.2568 };
const DEPARTURE = "2026-08-01T12:00:00.000Z";

/** Assert every returned waypoint sits in a passable cell of the real grid. */
function expectWaypointsOffLand(
  waypoints: Array<{ lat: number; lon: number }>,
): void {
  for (const wp of waypoints) {
    const { latIdx, lonIdx } = latLonToCell(wp.lat, wp.lon);
    expect(landFraction(latIdx, lonIdx)).toBeLessThan(BLOCKED_THRESHOLD);
  }
}

describe("calculate_route v2 (auto-avoid default)", () => {
  let agent: RouteAgent;

  beforeEach(() => {
    agent = new RouteAgent();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("GOLDEN Cape Ann: Boston → Portland stays off the 42.5N/-70.9W landmass", async () => {
    const result = (await agent.callTool("calculate_route", {
      ...boston,
      ...portland,
      speed: 6,
      departureTime: DEPARTURE,
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const data = findData(result);

    expect(data.routing).toBe("auto-avoid");
    // Direct GC (~98 nm) clips Cape Ann; the auto route must round it.
    expect(data.autoAdjusted).toBeDefined();
    expect(data.autoAdjusted.addedWaypoints).toBeGreaterThanOrEqual(1);
    expect(data.totalDistance).toBeGreaterThanOrEqual(85);
    expect(data.totalDistance).toBeLessThanOrEqual(130);
    // Every returned waypoint (turn points AND engine-interpolated) is in a
    // navigable cell.
    expectWaypointsOffLand(data.waypoints);
    // Legs summary present and consistent.
    expect(data.legs).toHaveLength(1);
    expect(data.legs[0].fromName).toBe("Departure");
    expect(data.legs[0].toName).toBe("Arrival");
    expect(data.legs[0].distanceNm).toBeCloseTo(data.totalDistance, 5);
  });

  it("keeps ETAs continuous and monotonic across multiple legs (single running clock)", async () => {
    const result = (await agent.callTool("calculate_route", {
      ...boston,
      ...portland,
      speed: 6,
      departureTime: DEPARTURE,
      waypoints: [{ lat: 42.3, lon: -70.3, name: "Stellwagen" }],
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const data = findData(result);

    expect(data.legs).toHaveLength(2);
    expect(data.legs[0].etaStart).toBe(DEPARTURE);
    // Leg boundary is continuous — no per-leg ETA reset.
    expect(data.legs[0].etaEnd).toBe(data.legs[1].etaStart);

    const etas = data.waypoints.map((w: any) => new Date(w.eta).getTime());
    expect(etas[0]).toBe(new Date(DEPARTURE).getTime());
    for (let i = 1; i < etas.length; i++) {
      expect(etas[i]).toBeGreaterThanOrEqual(etas[i - 1]);
    }
    expect(etas[etas.length - 1]).toBe(new Date(data.legs[1].etaEnd).getTime());

    // Cumulative distance is continuous too.
    const dists = data.waypoints.map((w: any) => w.distance);
    for (let i = 1; i < dists.length; i++) {
      expect(dists[i]).toBeGreaterThanOrEqual(dists[i - 1]);
    }
    expect(dists[dists.length - 1]).toBeCloseTo(data.totalDistance, 5);

    // The user waypoint is honored as a named constraint.
    expect(data.waypoints.some((w: any) => w.name === "Stellwagen")).toBe(true);
  });

  it("routes through the Panama Canal gateway end-to-end (agent level)", async () => {
    const result = (await agent.callTool("calculate_route", {
      startLat: 9.8,
      startLon: -79.9,
      endLat: 8.5,
      endLon: -79.4,
      speed: 7,
      draftM: 2.1,
      departureTime: DEPARTURE,
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const data = findData(result);
    expect(data.autoAdjusted.usedGateways).toEqual(["panama"]);
    expect(data.totalDistance).toBeLessThan(300);
    expect(findText(result)).toMatch(/via gateway.*panama/);

    // The canal hop is marked on its FROM waypoint so the orchestrator's
    // land check can exempt exactly that leg (canal = land on NE-10m).
    const marked = data.waypoints.filter((w: any) => w.gatewayTransit);
    expect(marked).toHaveLength(1);
    expect(marked[0].gatewayTransit).toBe("panama");
    const fromIdx = data.waypoints.indexOf(marked[0]);
    const toWp = data.waypoints[fromIdx + 1];
    // Portal-to-portal, with NO interpolated waypoints inside the isthmus.
    expect(Math.abs(marked[0].lat - 9.36)).toBeLessThan(0.3);
    expect(Math.abs(marked[0].lon - -79.92)).toBeLessThan(0.3);
    expect(Math.abs(toWp.lat - 8.93)).toBeLessThan(0.3);
    expect(Math.abs(toWp.lon - -79.56)).toBeLessThan(0.3);
  });

  it("supports loop routes (departure == destination with a user waypoint)", async () => {
    const result = (await agent.callTool("calculate_route", {
      startLat: 42.3,
      startLon: -70.5,
      endLat: 42.3,
      endLon: -70.5,
      speed: 6,
      departureTime: DEPARTURE,
      waypoints: [{ lat: 43.0, lon: -69.5 }],
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const data = findData(result);
    expect(data.totalDistance).toBeGreaterThan(100); // out and back
    expect(data.legs).toHaveLength(2);
    const first = data.waypoints[0];
    const last = data.waypoints[data.waypoints.length - 1];
    expect(first.lat).toBeCloseTo(last.lat, 6);
    expect(first.lon).toBeCloseTo(last.lon, 6);
  });

  it("rejects a far-inland endpoint as a VALIDATION error, not a plan", async () => {
    await expect(
      agent.callTool("calculate_route", {
        startLat: 33.749,
        startLon: -84.388, // Atlanta — no navigable water within ~90 nm
        ...portland,
        speed: 6,
      }),
    ).rejects.toThrow(/far inland/i);
  });

  it("falls back to a direct route with routeAdjustmentFailed when the router fails internally", async () => {
    jest.spyOn(maritimeRouter, "findWaterRouteResilient").mockReturnValue({
      waypoints: [],
      distanceNm: 0,
      usedGateways: [],
      failed: "no-water-path-found",
      strategy: "direct",
      attempts: 1,
    });

    const result = (await agent.callTool("calculate_route", {
      ...boston,
      ...portland,
      speed: 6,
      departureTime: DEPARTURE,
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const data = findData(result);
    expect(data.routeAdjustmentFailed).toBe("no-water-path-found");
    expect(data.totalDistance).toBeGreaterThan(80); // direct route produced (~85.6 nm GC)
    expect(data.autoAdjusted).toBeUndefined();
    // The degradation is surfaced loudly, never suppressed.
    expect(findText(result)).toMatch(/Automatic land avoidance unavailable/);
  });

  it("surfaces endpoint snapping for a land-locked start (harbor-approach note)", async () => {
    const result = (await agent.callTool("calculate_route", {
      startLat: 28.54,
      startLon: -81.38, // Orlando — fully-land cell, coast within ~30 nm
      endLat: 28.5,
      endLon: -79.5,
      speed: 6,
      departureTime: DEPARTURE,
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const data = findData(result);
    expect(data.autoAdjusted.snappedStart).toBeDefined();
    expect(findText(result)).toMatch(/snapped to nearest navigable water/);
  });

  it("routing='direct' preserves the legacy single-pair behavior exactly", async () => {
    const result = (await agent.callTool("calculate_route", {
      ...boston,
      ...portland,
      speed: 5,
      routeType: "optimal",
      routing: "direct",
      departureTime: DEPARTURE,
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const data = findData(result);
    expect(data.routing).toBe("direct");
    expect(data.autoAdjusted).toBeUndefined();
    expect(data.routeAdjustmentFailed).toBeUndefined();

    // Identical to what the engine produces standalone (old behavior).
    const engine = new RoutingEngine(pino({ level: "silent" }));
    const expected = engine.calculateOptimalRoute(
      { lat: boston.startLat, lon: boston.startLon },
      { lat: portland.endLat, lon: portland.endLon },
      5,
      new Date(DEPARTURE),
    );
    expect(data.totalDistance).toBeCloseTo(expected.totalDistance, 6);
    expect(data.type).toBe(expected.type);
    expect(data.waypoints).toHaveLength(expected.waypoints.length);
    for (let i = 0; i < expected.waypoints.length; i++) {
      expect(data.waypoints[i].lat).toBeCloseTo(expected.waypoints[i].lat, 9);
      expect(data.waypoints[i].lon).toBeCloseTo(expected.waypoints[i].lon, 9);
      expect(data.waypoints[i].distance).toBeCloseTo(
        expected.waypoints[i].distance,
        6,
      );
      expect(new Date(data.waypoints[i].eta).getTime()).toBe(
        expected.waypoints[i].eta!.getTime(),
      );
    }
  });

  it("routing='direct' honors ordered user waypoints with a running clock", async () => {
    const result = (await agent.callTool("calculate_route", {
      ...boston,
      ...portland,
      speed: 6,
      routing: "direct",
      departureTime: DEPARTURE,
      waypoints: [
        { lat: 42.3, lon: -70.3 },
        { lat: 43.0, lon: -69.9 },
      ],
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const data = findData(result);
    expect(data.legs).toHaveLength(3);
    for (let i = 1; i < data.legs.length; i++) {
      expect(data.legs[i].etaStart).toBe(data.legs[i - 1].etaEnd);
    }
    const etas = data.waypoints.map((w: any) => new Date(w.eta).getTime());
    for (let i = 1; i < etas.length; i++) {
      expect(etas[i]).toBeGreaterThanOrEqual(etas[i - 1]);
    }
  });

  it("flags a negligible auto-adjustment as cosmetic (suppression signal for the orchestrator)", async () => {
    // Router returns one extra turn point almost on the direct track:
    // addedNm < 5, no gateway, no snap → cosmetic=true, data kept on wire.
    jest.spyOn(maritimeRouter, "findWaterRouteResilient").mockReturnValue({
      waypoints: [
        { lat: boston.startLat, lon: boston.startLon },
        { lat: 43.01, lon: -70.66 }, // ~on the Boston→Portland great circle
        { lat: portland.endLat, lon: portland.endLon },
      ],
      distanceNm: 86,
      usedGateways: [],
      strategy: "direct",
      attempts: 1,
    });

    const result = (await agent.callTool("calculate_route", {
      ...boston,
      ...portland,
      speed: 6,
      departureTime: DEPARTURE,
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const data = findData(result);
    expect(data.autoAdjusted).toBeDefined();
    expect(data.autoAdjusted.addedWaypoints).toBe(1);
    expect(data.autoAdjusted.addedNm).toBeLessThan(5);
    expect(data.autoAdjusted.cosmetic).toBe(true);
  });

  it("does NOT flag cosmetic when the endpoint was snapped, even for a tiny detour", async () => {
    jest.spyOn(maritimeRouter, "findWaterRouteResilient").mockReturnValue({
      waypoints: [
        { lat: 42.37, lon: -71.05 },
        { lat: portland.endLat, lon: portland.endLon },
      ],
      distanceNm: 86,
      usedGateways: [],
      snappedStart: { lat: 42.37, lon: -71.05 },
      strategy: "direct",
      attempts: 1,
    });

    const result = (await agent.callTool("calculate_route", {
      ...boston,
      ...portland,
      speed: 6,
      departureTime: DEPARTURE,
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const data = findData(result);
    expect(data.autoAdjusted).toBeDefined();
    expect(data.autoAdjusted.snappedStart).toBeDefined();
    expect(data.autoAdjusted.cosmetic).toBeUndefined();
  });

  it("G9: Lisbon → Los Angeles at 16.8 m draft (Panama barred) yields a legal water route end-to-end", async () => {
    const result = (await agent.callTool("calculate_route", {
      startLat: 38.69,
      startLon: -9.42,
      endLat: 33.71,
      endLon: -118.27,
      speed: 8,
      draftM: 16.8, // > Panama's 15.2 m
      departureTime: DEPARTURE,
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const data = findData(result);

    // Retry ladder (findWaterRouteResilient): the polar-corridor shortcut
    // (NW Passage at ~74.6 N) is refused and the legal southern route
    // (Cape Horn / Good Hope class, ~2.5x the 4930 nm GC) materializes.
    expect(data.routeAdjustmentFailed).toBeUndefined();
    expect(data.routingStrategy).toMatch(/^lat-capped-(55|45)$/);
    expect(data.autoAdjusted).toBeDefined();
    expect(data.autoAdjusted.usedGateways).not.toContain("panama");
    expect(data.autoAdjusted.cosmetic).toBeUndefined(); // thousands of nm added
    expect(data.totalDistance).toBeGreaterThan(11_000);
    expect(data.totalDistance).toBeLessThan(17_000);
    // High-latitude advisory input for the SafetyAgent: apex plausible for
    // Cape Horn (~56 S) / Good Hope (~35 S) — never a polar corridor.
    expect(data.maxAbsLatDeg).toBeGreaterThan(30);
    expect(data.maxAbsLatDeg).toBeLessThan(60);

    // No corner-cut land crossings ≥ 5 nm anywhere on the full returned
    // polyline (turn points AND engine-interpolated waypoints), and never
    // across the central Arctic pack (polar mask at 80 deg).
    const gatewayIdxs = new Set<number>(
      data.waypoints
        .map((w: any, i: number) => (w.gatewayTransit ? i : -1))
        .filter((i: number) => i >= 0),
    );
    const worst = maritimeRouter.worstBlockedCrossing(
      data.waypoints.map((w: any) => ({ lat: w.lat, lon: w.lon })),
      navGrid,
      gatewayIdxs,
    );
    expect(worst?.runNm ?? 0).toBeLessThan(maritimeRouter.MAX_CROSSING_NM);
    for (const wp of data.waypoints) {
      expect(Math.abs(wp.lat)).toBeLessThan(80);
    }
  }, 30_000);

  it("rejects malformed intermediate waypoints", async () => {
    await expect(
      agent.callTool("calculate_route", {
        ...boston,
        ...portland,
        waypoints: [{ lat: 999, lon: -70 }],
      }),
    ).rejects.toThrow(/latitude/i);

    await expect(
      agent.callTool("calculate_route", {
        ...boston,
        ...portland,
        waypoints: [{ lon: -70 }],
      }),
    ).rejects.toThrow(/finite/i);
  });
});

describe("optimize_waypoints v2 (ETA-reset fix)", () => {
  let agent: RouteAgent;

  beforeEach(() => {
    agent = new RouteAgent();
  });

  it("chains cumulative distance and ETAs from the caller-supplied departure", async () => {
    const result = (await agent.callTool("optimize_waypoints", {
      waypoints: [
        { lat: 42.36, lon: -71.06 }, // Boston
        { lat: 41.31, lon: -72.92 }, // New Haven
        { lat: 40.71, lon: -74.01 }, // New York
      ],
      speed: 6,
      departureTime: DEPARTURE,
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const data = findData(result);

    const etas = data.waypoints.map((w: any) => new Date(w.eta).getTime());
    expect(etas[0]).toBe(new Date(DEPARTURE).getTime());
    for (let i = 1; i < etas.length; i++) {
      expect(etas[i]).toBeGreaterThanOrEqual(etas[i - 1]); // no per-leg reset
    }

    const dists = data.waypoints.map((w: any) => w.distance);
    for (let i = 1; i < dists.length; i++) {
      expect(dists[i]).toBeGreaterThanOrEqual(dists[i - 1]); // cumulative, not per-segment
    }
    expect(dists[dists.length - 1]).toBeCloseTo(data.totalDistance, 5);
    expect(data.legs).toHaveLength(2);
  });
});
