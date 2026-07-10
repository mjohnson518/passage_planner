/**
 * WeatherAgent — forecast-horizon forwarding + fetchedAt provenance envelope
 * (SAFETY CRITICAL — ocean-routing remediation §1.4/§1.5, Phase 0 P0.3/P0.4)
 *
 * Pins the agent-side half of the horizon/provenance chain:
 *
 * 1. HORIZON: the caller's `days` argument must be forwarded VERBATIM to
 *    GlobalWeatherService.getMarineForecast — the stint-1 smoke test showed a
 *    Boston→Portland +48h departure (days=4) coming back with only 3 days of
 *    forecast, leaving the arrival day uncovered. The tool schema must allow
 *    up to 16 days (Open-Meteo's max; NOAA self-caps at ~7d downstream).
 *
 * 2. PROVENANCE: the response envelope must carry metadata.fetchedAt (when
 *    the provider was ACTUALLY called — preserved across cache hits) so the
 *    orchestrator's stale-gate can age forecasts by fetch time, plus
 *    issuedAt (model-run time) as a separate transparency field. When a
 *    provider failed to stamp fetchedAt, the agent falls back to issuedAt —
 *    older, so it fails toward rejection, never acceptance.
 *
 * Hermetic: GlobalWeatherService (the service the production agent actually
 * uses) is mocked at the package boundary. The ListTools schema pin invokes
 * the registered handler via the MCP Server's internal request-handler map
 * (keyed by method string) rather than mocking the Server module — the
 * workspaces carry separate @modelcontextprotocol/sdk copies (agents/base vs
 * agents/weather), so a module mock here would never intercept BaseAgent's
 * Server import.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals";

// ── Mutable forecast state + call capture ───────────────────────────────────
const FETCHED_AT = new Date(Date.now() - 5 * 60_000); // 5 min ago (fresh)
const ISSUED_AT = new Date(Date.now() - 2 * 3600_000); // model run 2h ago

function buildForecast(overrides: Record<string, unknown> = {}) {
  const start = new Date();
  return {
    location: { latitude: 42.36, longitude: -71.06, name: "Boston" },
    issuedAt: ISSUED_AT,
    fetchedAt: FETCHED_AT,
    periods: [
      {
        startTime: start,
        endTime: new Date(start.getTime() + 12 * 3600_000),
        temperature: 68,
        temperatureUnit: "F",
        windSpeed: "10 to 15 kt",
        windDirection: "SW",
        shortForecast: "Partly Cloudy",
        detailedForecast: "Partly cloudy. SW wind 10 to 15 kt.",
        precipitationChance: 10,
        isDaytime: true,
      },
    ],
    warnings: [],
    waveHeight: [],
    windData: [{ time: start, speed: 12, gusts: 18, direction: 225 }],
    visibility: [],
    ...overrides,
  };
}

const serviceState = {
  forecast: buildForecast() as Record<string, unknown>,
};
const getMarineForecastMock = jest.fn(
  async (_lat: number, _lon: number, _days?: number) => serviceState.forecast,
);
const checkSafetyConditionsMock = jest.fn(async () => ({
  safe: true,
  warnings: [],
}));

jest.mock("@passage-planner/shared", () => {
  const actual = jest.requireActual("@passage-planner/shared") as Record<
    string,
    unknown
  >;
  return {
    ...actual,
    CacheManager: jest.fn().mockImplementation(() => ({
      get: jest.fn(async () => null),
      set: jest.fn(async () => {}),
      setWithTTL: jest.fn(async () => {}),
      getWithMetadata: jest.fn(async () => null),
      delete: jest.fn(async () => {}),
    })),
    // The production agent's weather provider — mock THIS, not
    // NOAAWeatherService, so no test ever touches the network.
    GlobalWeatherService: jest.fn().mockImplementation(() => ({
      getMarineForecast: getMarineForecastMock,
      checkSafetyConditions: checkSafetyConditionsMock,
    })),
    NDBCBuoyService: jest.fn().mockImplementation(() => ({
      getWaveDataForRoute: jest.fn(async () => ({
        buoys: [],
        worstConditions: null,
        overallHazard: { level: "unknown" },
        coverage: "none",
      })),
    })),
    GribService: jest.fn().mockImplementation(() => ({
      getRouteWindField: jest.fn(async () => ({
        source: "unavailable",
        waypoints: [],
        worstCase: { maxWindSpeed: 0, maxWaveHeight: 0, minPressure: 0 },
      })),
    })),
    CircuitBreakerFactory: {
      create: jest.fn((_name: string, fn: (...args: unknown[]) => unknown) => ({
        fire: fn,
      })),
      getState: jest.fn(() => "CLOSED"),
      getMetrics: jest.fn(() => ({ failures: 0, successes: 10 })),
    },
  };
});

import { WeatherAgent } from "../index";

/**
 * Invoke the agent's registered MCP list_tools handler through the Server's
 * internal handler map (Protocol._requestHandlers, keyed by method literal).
 */
async function listTools(agent: WeatherAgent) {
  const handlers = (agent as any).server?._requestHandlers as
    | Map<string, (req: unknown, extra: unknown) => Promise<unknown>>
    | undefined;
  const handler = handlers?.get("tools/list");
  expect(handler).toBeDefined();
  return (await handler!({ method: "tools/list", params: {} }, {})) as {
    tools: Array<{ name: string; inputSchema: any }>;
  };
}

type ToolResult = {
  content: Array<{ type: string; text?: string; data?: any }>;
  metadata?: { fetchedAt?: string; issuedAt?: string; requestedDays?: number };
  isError?: boolean;
};

describe("WeatherAgent — days horizon forwarding (§1.4)", () => {
  let agent: WeatherAgent;

  beforeEach(() => {
    serviceState.forecast = buildForecast();
    getMarineForecastMock.mockClear();
    checkSafetyConditionsMock.mockClear();
    agent = new WeatherAgent();
  });

  it("get_marine_weather forwards the caller's days=4 verbatim to the provider", async () => {
    await agent.callTool("get_marine_weather", {
      latitude: 42.36,
      longitude: -71.06,
      days: 4,
    });
    expect(getMarineForecastMock).toHaveBeenCalledWith(42.36, -71.06, 4);
  });

  it("get_marine_weather defaults to days=7 when the caller omits it", async () => {
    await agent.callTool("get_marine_weather", {
      latitude: 42.36,
      longitude: -71.06,
    });
    expect(getMarineForecastMock).toHaveBeenCalledWith(42.36, -71.06, 7);
  });

  it("check_weather_safety forwards the caller's days so the verdict covers the arrival day", async () => {
    await agent.callTool("check_weather_safety", {
      latitude: 42.36,
      longitude: -71.06,
      days: 5,
    });
    expect(getMarineForecastMock).toHaveBeenCalledWith(42.36, -71.06, 5);
  });

  it("tool schema allows days up to 16 (Open-Meteo max; NOAA self-caps ~7d)", async () => {
    const { tools } = await listTools(agent);
    const marine = tools.find((t) => t.name === "get_marine_weather");
    expect(marine?.inputSchema?.properties?.days?.maximum).toBe(16);
    expect(marine?.inputSchema?.properties?.days?.minimum).toBe(1);
    const safety = tools.find((t) => t.name === "check_weather_safety");
    expect(safety?.inputSchema?.properties?.days?.maximum).toBe(16);
  });
});

describe("WeatherAgent — fetchedAt provenance envelope (§1.5)", () => {
  let agent: WeatherAgent;

  beforeEach(() => {
    serviceState.forecast = buildForecast();
    getMarineForecastMock.mockClear();
    agent = new WeatherAgent();
  });

  it("exposes metadata.fetchedAt / issuedAt / requestedDays for the orchestrator's stale-gate", async () => {
    const result = (await agent.callTool("get_marine_weather", {
      latitude: 42.36,
      longitude: -71.06,
      days: 4,
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    expect(result.metadata?.fetchedAt).toBe(FETCHED_AT.toISOString());
    // issuedAt (model-run time) is preserved UNCHANGED as a separate field.
    expect(result.metadata?.issuedAt).toBe(ISSUED_AT.toISOString());
    expect(result.metadata?.requestedDays).toBe(4);

    // The structured data block carries the same provenance for consumers
    // that read the forecast object directly.
    const dataItem = result.content.find((c) => c.type === "data");
    expect(new Date(dataItem?.data?.fetchedAt).toISOString()).toBe(
      FETCHED_AT.toISOString(),
    );
    expect(new Date(dataItem?.data?.issuedAt).toISOString()).toBe(
      ISSUED_AT.toISOString(),
    );
  });

  it("falls back to issuedAt for metadata.fetchedAt when a provider did not stamp it (fail-safe: older, rejects sooner)", async () => {
    // issuedAt must be fresh here or the freshness gate (correctly) errors.
    const freshIssued = new Date(Date.now() - 10 * 60_000);
    serviceState.forecast = buildForecast({
      fetchedAt: undefined,
      issuedAt: freshIssued,
    });

    const result = (await agent.callTool("get_marine_weather", {
      latitude: 42.36,
      longitude: -71.06,
      days: 4,
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    expect(result.metadata?.fetchedAt).toBe(freshIssued.toISOString());
  });

  it("rejects a forecast whose fetchedAt is >1h old — cache age counts toward staleness", async () => {
    serviceState.forecast = buildForecast({
      fetchedAt: new Date(Date.now() - 2 * 3600_000), // fetched 2h ago
      issuedAt: new Date(), // model run "fresh" — must NOT rescue stale fetch
    });

    const result = (await agent.callTool("get_marine_weather", {
      latitude: 42.36,
      longitude: -71.06,
      days: 4,
    })) as ToolResult;

    expect(result.isError).toBe(true);
    const text = result.content.find((c) => c.type === "text")?.text ?? "";
    expect(text).toMatch(/stale|minutes old/i);
  });

  it("a fresh fetchedAt with an old model run passes the gate and surfaces a transparency warning", async () => {
    serviceState.forecast = buildForecast({
      fetchedAt: new Date(), // just fetched
      issuedAt: new Date(Date.now() - 3 * 3600_000), // latest run is 3h old
    });

    const result = (await agent.callTool("get_marine_weather", {
      latitude: 42.36,
      longitude: -71.06,
      days: 4,
    })) as ToolResult;

    expect(result.isError).not.toBe(true);
    const dataItem = result.content.find((c) => c.type === "data");
    const warnings: string[] = dataItem?.data?.dataWarnings ?? [];
    expect(warnings.some((w) => /model run is .*old/i.test(w))).toBe(true);
  });
});
