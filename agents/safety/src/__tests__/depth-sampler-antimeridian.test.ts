/**
 * Safety Agent: depth-sampler antimeridian interpolation — LIFE-SAFETY VALIDATION
 *
 * Live-verified defect (stint-3 verification): for Suva (-18.14, 178.44) →
 * Papeete (-17.55, -149.56) the depth sampler interpolated intermediate
 * points LINEARLY IN RAW LONGITUDE, walking the LONG way around the planet —
 * samples landed at ~123.78°E, ~14.44°E, ~40.23°W: the wrong side of the
 * world, the wrong ocean. It failed safe (depth-unverified warnings) but the
 * soundings it did fetch were meaningless for the actual route.
 *
 * Locked-in contract:
 *  - antimeridian-crossing segments sample along the great circle (short way):
 *    every sampled lon in (170, 180] ∪ [-180, -140), every lat in (-20, -16)
 *  - no sample anywhere near the 0–130°E long-way band
 *  - ordinary non-crossing segments still sample between their endpoints
 *    (regression guard — SLERP ≈ linear for short legs)
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from "@jest/globals";

// Mock uuid before importing SafetyAgent
jest.mock("uuid", () => ({
  v4: () => "test-uuid-antimeridian",
}));

// Mock MCP SDK before importing SafetyAgent. Plain class (not
// jest.fn().mockImplementation) to sidestep the known jest-mock version
// mismatch affecting other suites in this package.
jest.mock("@modelcontextprotocol/sdk/server/index.js", () => ({
  Server: class {
    setRequestHandler(): void {}
    async connect(): Promise<void> {}
    async close(): Promise<void> {}
  },
}));

jest.mock("@modelcontextprotocol/sdk/types", () => ({
  ListToolsRequestSchema: { method: "tools/list" },
  CallToolRequestSchema: { method: "tools/call" },
}));

import SafetyAgent from "../index";
import type { DepthResult } from "@passage-planner/shared";

const SUVA = { latitude: -18.14, longitude: 178.44 };
const PAPEETE = { latitude: -17.55, longitude: -149.56 };

function deepSounding(lat: number, lon: number): DepthResult {
  return {
    available: true,
    latitude: lat,
    longitude: lon,
    depth: 3000 / 3.28084,
    depthFeet: 3000,
    source: "NOAA ETOPO",
    confidence: "high",
    timestamp: new Date(),
    chartDatum: "MSL",
  };
}

describe("SafetyAgent: depth sampler crosses the antimeridian the short way", () => {
  let agent: SafetyAgent;
  let sampledPoints: Array<{ latitude: number; longitude: number }>;

  beforeEach(async () => {
    process.env.LOG_LEVEL = "silent";
    process.env.NOAA_API_KEY = "test-key";
    process.env.NODE_ENV = "test";

    agent = new SafetyAgent();
    await agent.initialize();

    sampledPoints = [];

    // Isolate the depth path: stub every other data dependency so the test
    // exercises ONLY the sample-point interpolation logic.
    (agent as any).areaChecker = {
      ensureFreshData: async () => undefined,
      checkRoute: () => new Map(),
    };
    (agent as any).hazardQueryService = {
      piracyAlongRoute: async () => ({ degraded: false, hits: [] }),
    };
    (agent as any).getLowestTidalAdjustment = async () => ({
      tidalHeight: 0,
      stationId: "TEST-001",
      stationName: "Test Station",
      confidence: "high" as const,
    });
    (agent as any).bathymetryService = {
      getDepth: jest.fn(async (latitude: number, longitude: number) => {
        sampledPoints.push({ latitude, longitude });
        return deepSounding(latitude, longitude);
      }),
    };
  });

  afterEach(async () => {
    await agent.shutdown();
  });

  it("Suva → Papeete samples stay on the short (Pacific) side of the planet", async () => {
    await agent.handleToolCall("check_route_safety", {
      route: [SUVA, PAPEETE],
      vessel_draft: 6.5,
    });

    // from + 5 capped intermediates + to
    expect(sampledPoints).toHaveLength(7);

    for (const p of sampledPoints) {
      const shortWayLon =
        (p.longitude > 170 && p.longitude <= 180) ||
        (p.longitude >= -180 && p.longitude < -140);
      expect(shortWayLon).toBe(true);

      // Great-circle latitudes bow slightly poleward of the endpoints but
      // must remain in the passage corridor — never wander toward 0° while
      // circling the wrong way.
      expect(p.latitude).toBeGreaterThan(-20);
      expect(p.latitude).toBeLessThan(-16);

      // Regression: the linear-longitude bug put samples at ~123.78°E,
      // ~14.44°E, ~40.23°W. None may fall in that long-way band.
      expect(p.longitude > -130 && p.longitude < 170).toBe(false);
    }

    // Intermediate samples must progress monotonically eastward across the
    // wrap: unwrapped longitudes strictly increase from 178.44 to -149.56.
    const unwrap = (lon: number) => (lon < 0 ? lon + 360 : lon);
    const unwrapped = sampledPoints.map((p) => unwrap(p.longitude));
    for (let i = 1; i < unwrapped.length; i++) {
      expect(unwrapped[i]).toBeGreaterThan(unwrapped[i - 1]);
    }
    expect(unwrapped[0]).toBeCloseTo(178.44, 4);
    expect(unwrapped[unwrapped.length - 1]).toBeCloseTo(360 - 149.56, 4);

    // Every emitted longitude stays normalized to [-180, 180].
    for (const p of sampledPoints) {
      expect(p.longitude).toBeGreaterThanOrEqual(-180);
      expect(p.longitude).toBeLessThanOrEqual(180);
    }
  });

  it("ordinary non-crossing segment still samples between its endpoints (regression)", async () => {
    // Boston → Provincetown-ish: ~40nm, no antimeridian involved.
    const from = { latitude: 42.3601, longitude: -71.0589 };
    const to = { latitude: 42.05, longitude: -70.19 };

    await agent.handleToolCall("check_route_safety", {
      route: [from, to],
      vessel_draft: 6.5,
    });

    expect(sampledPoints.length).toBeGreaterThan(2);
    for (const p of sampledPoints) {
      expect(p.longitude).toBeGreaterThanOrEqual(from.longitude);
      expect(p.longitude).toBeLessThanOrEqual(to.longitude);
      expect(p.latitude).toBeLessThanOrEqual(from.latitude);
      expect(p.latitude).toBeGreaterThanOrEqual(to.latitude);
    }
  });
});
