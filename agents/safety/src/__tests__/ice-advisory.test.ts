/**
 * Safety Agent: High-latitude ice advisory (stint 6)
 *
 * PURPOSE: The planner does NOT model sea-ice coverage. Any track reaching
 * |lat| >= 60° must carry a prominent, honest advisory (severity "high",
 * type "ice_high_latitude") naming the extreme latitude and its approximate
 * position — at most one per hemisphere. NOT a hard fail: Baltic / Alaska
 * summer passages are legitimate, but the mariner must consult real ice
 * charts (NIC/NSIDC) because we cannot.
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
  v4: () => "test-uuid-12345",
}));

// Mock MCP SDK before importing SafetyAgent. Plain class (not
// jest.fn().mockImplementation) to sidestep the known jest-mock version
// mismatch affecting other suites in this package (resetMocks wipes
// factory-set implementations).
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

async function checkRoute(agent: SafetyAgent, args: any): Promise<any> {
  const result = await agent.handleToolCall("check_route_safety", args);
  return JSON.parse(result.content[0].text);
}

function iceWarnings(response: any): any[] {
  return response.warnings.filter((w: any) => w.type === "ice_high_latitude");
}

describe("SafetyAgent: high-latitude ice advisory", () => {
  let agent: SafetyAgent;

  beforeEach(async () => {
    process.env.LOG_LEVEL = "silent";
    process.env.NOAA_API_KEY = "test-key";
    process.env.NODE_ENV = "test";

    agent = new SafetyAgent();
    await agent.initialize();
  });

  afterEach(async () => {
    await agent.shutdown();
  });

  describe("threshold behavior (fires at 61N, not 59N)", () => {
    it("fires a severity-high advisory when a waypoint reaches 61°N", async () => {
      const response = await checkRoute(agent, {
        route: [
          { latitude: 61.0, longitude: -5.0 },
          { latitude: 61.0, longitude: -10.0 },
        ],
      });

      const ice = iceWarnings(response);
      expect(ice).toHaveLength(1);
      expect(ice[0].severity).toBe("high");
      expect(ice[0].description).toContain("HIGH-LATITUDE ROUTE");
      expect(ice[0].description).toMatch(/61\.0°N/);
      expect(ice[0].description).toContain("does NOT model ice coverage");
      expect(ice[0].description).toContain("NIC/NSIDC");
    });

    it("does NOT fire for a track topping out at 59°N", async () => {
      const response = await checkRoute(agent, {
        route: [
          { latitude: 59.0, longitude: -5.0 },
          { latitude: 58.0, longitude: -10.0 },
        ],
      });

      expect(iceWarnings(response)).toHaveLength(0);
    });

    it("names the approximate position of the poleward-most waypoint", async () => {
      const response = await checkRoute(agent, {
        route: [
          { latitude: 62.0, longitude: -30.0 },
          { latitude: 65.0, longitude: -35.0 },
          { latitude: 61.0, longitude: -40.0 },
        ],
      });

      const ice = iceWarnings(response);
      expect(ice).toHaveLength(1);
      expect(ice[0].description).toMatch(/65\.0°N/);
      expect(ice[0].description).toContain("near 65.0°, -35.0°");
      expect(ice[0].location).toEqual({ latitude: 65.0, longitude: -35.0 });
    });
  });

  describe("one warning per hemisphere (dedupe)", () => {
    it("multiple high-latitude waypoints in one hemisphere yield exactly ONE advisory", async () => {
      const response = await checkRoute(agent, {
        route: [
          { latitude: 61.0, longitude: -20.0 },
          { latitude: 66.5, longitude: -25.0 },
          { latitude: 63.0, longitude: -30.0 },
          { latitude: 64.0, longitude: -35.0 },
        ],
      });

      const ice = iceWarnings(response);
      expect(ice).toHaveLength(1);
      expect(ice[0].description).toMatch(/66\.5°N/);
    });

    it("a route reaching both polar regions gets one advisory PER hemisphere", async () => {
      const response = await checkRoute(agent, {
        route: [
          { latitude: 65.0, longitude: -30.0 },
          { latitude: 0.1, longitude: -25.0 },
          { latitude: -64.0, longitude: -60.0 },
        ],
      });

      const ice = iceWarnings(response);
      expect(ice).toHaveLength(2);
      const north = ice.find((w: any) => /°N/.test(w.description));
      const south = ice.find((w: any) => /°S/.test(w.description));
      expect(north).toBeDefined();
      expect(south).toBeDefined();
      expect(north.description).toMatch(/65\.0°N/);
      expect(south.description).toMatch(/64\.0°S/);
    });
  });

  describe("southern hemisphere", () => {
    it("fires for a Southern Ocean track (Cape Horn latitudes)", async () => {
      const response = await checkRoute(agent, {
        route: [
          { latitude: -61.0, longitude: -60.0 },
          { latitude: -63.0, longitude: -65.0 },
        ],
      });

      const ice = iceWarnings(response);
      expect(ice).toHaveLength(1);
      expect(ice[0].severity).toBe("high");
      expect(ice[0].description).toMatch(/63\.0°S/);
      expect(ice[0].location).toEqual({ latitude: -63.0, longitude: -65.0 });
    });

    it("does NOT fire at -55° (Cape Horn proper stays advisory-free)", async () => {
      const response = await checkRoute(agent, {
        route: [
          { latitude: -55.0, longitude: -65.0 },
          { latitude: -56.5, longitude: -70.0 },
        ],
      });

      expect(iceWarnings(response)).toHaveLength(0);
    });
  });

  describe("maxAbsLatDeg hint vs waypoint-derived", () => {
    it("fires from the hint when waypoints stay below 60° but the great-circle apex does not", async () => {
      // Waypoints top out at 55°N, but the route agent reports the arc apex at 63.2°N.
      const response = await checkRoute(agent, {
        route: [
          { latitude: 55.0, longitude: -30.0 },
          { latitude: 52.0, longitude: -40.0 },
        ],
        maxAbsLatDeg: 63.2,
      });

      const ice = iceWarnings(response);
      expect(ice).toHaveLength(1);
      expect(ice[0].description).toMatch(/63\.2°N/);
    });

    it("attributes the hint to the southern hemisphere when the route is southern", async () => {
      const response = await checkRoute(agent, {
        route: [
          { latitude: -58.0, longitude: -60.0 },
          { latitude: -55.0, longitude: -70.0 },
        ],
        maxAbsLatDeg: 62.0,
      });

      const ice = iceWarnings(response);
      expect(ice).toHaveLength(1);
      expect(ice[0].description).toMatch(/62\.0°S/);
    });

    it("a hint LOWER than the derived waypoint peak never suppresses the advisory", async () => {
      const response = await checkRoute(agent, {
        route: [
          { latitude: 61.0, longitude: -5.0 },
          { latitude: 58.0, longitude: -10.0 },
        ],
        maxAbsLatDeg: 45.0, // stale/wrong hint — waypoints say 61°N
      });

      const ice = iceWarnings(response);
      expect(ice).toHaveLength(1);
      expect(ice[0].description).toMatch(/61\.0°N/);
    });

    it("ignores an out-of-range hint (|lat| > 90) instead of fabricating an advisory", async () => {
      const response = await checkRoute(agent, {
        route: [
          { latitude: 59.0, longitude: -5.0 },
          { latitude: 58.0, longitude: -10.0 },
        ],
        maxAbsLatDeg: 120,
      });

      expect(iceWarnings(response)).toHaveLength(0);
    });
  });

  describe("advisory, not a hard block", () => {
    it("still analyzes the route and returns a safety score", async () => {
      const response = await checkRoute(agent, {
        route: [
          { latitude: 61.0, longitude: -5.0 },
          { latitude: 62.0, longitude: -10.0 },
        ],
      });

      expect(response.routeAnalyzed).toBe(true);
      expect(response.safetyScore).toBeDefined();
      // The advisory counts as a warning, so a high-latitude route can never
      // score "Excellent" (which requires zero warnings).
      expect(response.safetyScore).not.toBe("Excellent");
    });
  });
});
