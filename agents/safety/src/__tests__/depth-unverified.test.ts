/**
 * Safety Agent: depth no-data handling (A3) — LIFE-SAFETY VALIDATION
 *
 * Live-verified defect: BathymetryService collapsed land/NoData grid cells to
 * a 0 ft depth, so check_route_safety emitted "CRITICAL: Vessel will ground!"
 * on virtually every plan whose geocoded endpoint sat on a land pixel —
 * flooding plans with false criticals and destroying the NO-GO signal.
 *
 * Locked-in contract:
 *  - no-data      ⇒ "Depth unverified …" WARNING (severity: warning, never
 *                   critical) + depthCoverage transparency note
 *  - real shallow ⇒ still a critical shallow_water hazard (regression guard)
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
  v4: () => "test-uuid-depth-a3",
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

const ROUTE = [
  { latitude: 42.3601, longitude: -71.0589 }, // Boston
  { latitude: 42.4, longitude: -71.0 },
];

function sounding(depthFeet: number): DepthResult {
  return {
    available: true,
    latitude: 42.36,
    longitude: -71.05,
    depth: depthFeet / 3.28084,
    depthFeet,
    source: "NOAA ETOPO",
    confidence: "high",
    timestamp: new Date(),
    chartDatum: "MSL",
  };
}

const NO_DATA: DepthResult = {
  available: false,
  latitude: 42.36,
  longitude: -71.05,
  reason: "land_or_intertidal_grid_cell",
  source: "NOAA ETOPO",
  confidence: "unknown",
  timestamp: new Date(),
  chartDatum: "unknown",
};

describe("SafetyAgent: depth no-data vs genuine shallow (A3)", () => {
  let agent: SafetyAgent;

  beforeEach(async () => {
    process.env.LOG_LEVEL = "silent";
    process.env.NOAA_API_KEY = "test-key";
    process.env.NODE_ENV = "test";

    agent = new SafetyAgent();
    await agent.initialize();

    // Isolate the depth path: stub every other data dependency so the test
    // exercises ONLY the bathymetry-handling logic.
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
  });

  afterEach(async () => {
    await agent.shutdown();
  });

  async function analyze(draft = 6.0) {
    const result = await agent.handleToolCall("check_route_safety", {
      route: ROUTE,
      vessel_draft: draft,
    });
    return JSON.parse(result.content[0].text);
  }

  it('no-data ⇒ "Depth unverified" WARNING, never a grounding critical', async () => {
    (agent as any).bathymetryService = {
      getDepth: jest.fn(async () => NO_DATA),
    };

    const response = await analyze();

    // No fabricated grounding hazard.
    const shallow = response.hazards.filter(
      (h: any) => h.type === "shallow_water",
    );
    expect(shallow).toHaveLength(0);
    expect(response.hazards.some((h: any) => h.severity === "critical")).toBe(
      false,
    );

    // Explicit unverified-depth warning, severity warning.
    const unverified = response.warnings.filter(
      (w: any) => w.type === "depth_unverified",
    );
    expect(unverified.length).toBeGreaterThan(0);
    for (const w of unverified) {
      expect(w.severity).toBe("warning");
      expect(w.description).toMatch(
        /^Depth unverified at .+ — verify on official charts before departure\.$/,
      );
    }

    // depthCoverage transparency note.
    expect(response.depthCoverage).toBeDefined();
    expect(response.depthCoverage.pointsVerified).toBe(0);
    expect(response.depthCoverage.pointsUnverified).toBeGreaterThan(0);
    expect(response.depthCoverage.note).toMatch(/coverage incomplete/i);
  });

  it("genuine shallow sounding ⇒ STILL a critical shallow_water hazard (regression guard)", async () => {
    // 4 ft verified sounding under a 6 ft draft: clearance is negative.
    (agent as any).bathymetryService = {
      getDepth: jest.fn(async () => sounding(4.0)),
    };

    const response = await analyze(6.0);

    const shallow = response.hazards.filter(
      (h: any) => h.type === "shallow_water",
    );
    expect(shallow.length).toBeGreaterThan(0);
    expect(shallow.some((h: any) => h.severity === "critical")).toBe(true);
    expect(shallow.some((h: any) => /DO NOT PROCEED/.test(h.avoidance))).toBe(
      true,
    );

    // Verified points are counted as verified, not unverified.
    expect(response.depthCoverage.pointsVerified).toBeGreaterThan(0);
    expect(response.depthCoverage.pointsUnverified).toBe(0);
  });

  it("deep verified soundings ⇒ no depth warnings and full coverage note", async () => {
    (agent as any).bathymetryService = {
      getDepth: jest.fn(async () => sounding(60.0)),
    };

    const response = await analyze(6.0);

    expect(
      response.hazards.filter((h: any) => h.type === "shallow_water"),
    ).toHaveLength(0);
    expect(
      response.warnings.filter((w: any) => w.type === "depth_unverified"),
    ).toHaveLength(0);
    expect(response.depthCoverage.pointsUnverified).toBe(0);
    expect(response.depthCoverage.note).toMatch(
      /verified bathymetric soundings/,
    );
  });

  it("reports depth checks skipped when no vessel draft is provided", async () => {
    (agent as any).bathymetryService = {
      getDepth: jest.fn(async () => NO_DATA),
    };

    const result = await agent.handleToolCall("check_route_safety", {
      route: ROUTE,
    });
    const response = JSON.parse(result.content[0].text);

    expect(response.depthCoverage.pointsSampled).toBe(0);
    expect(response.depthCoverage.note).toMatch(/no vessel draft/i);
    expect((agent as any).bathymetryService.getDepth).not.toHaveBeenCalled();
  });
});
