/**
 * WeatherAgent — get_route_weather: time-aligned route weather with honest
 * horizon labeling (SAFETY CRITICAL — ocean-routing remediation §2.4, Phase 4)
 *
 * Invariant 2: never present forecast-grade confidence beyond the horizon.
 * These tests pin the tool's three-way status contract:
 * - 'forecast'        — the sample's ETA hour exists in real fetched data;
 * - 'beyond-horizon'  — the ETA is past ALL provider data (no fabricated
 *                       numbers, only horizonEndIso);
 * - 'unavailable'     — the cell fetch failed or returned stale data.
 * Plus the wave-shorter-than-wind case (waveM null + 'beyond-wave-horizon',
 * NEVER 0), 0.5° cell dedup, the time-weighted coverage fraction with
 * firstBeyondIso, the 60-sample cap, and the 3..16 days clamp.
 *
 * Hermetic: GlobalWeatherService is mocked at the package boundary exactly
 * like horizon-provenance.test.ts — no network, no Redis.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals";

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Build a forecast whose wind series is hourly for `windHours` hours from
 * `startMs` (speed = hour index, gusts = index + 5, so nearest-hour indexing
 * is directly observable) and whose wave series covers only the first
 * `waveHours` hours (height = 1 + i * 0.01) — mirroring Open-Meteo's real
 * wind-16d / waves-10d split. Wave entries are finite-gated at parse time in
 * production, so the builder simply stops emitting them at the wave horizon.
 */
function buildRouteForecast(opts: {
  startMs: number;
  windHours: number;
  waveHours: number;
  source?: string;
  fetchedAt?: Date;
}) {
  const { startMs, windHours, waveHours } = opts;
  const windData = Array.from({ length: windHours }, (_, i) => ({
    time: new Date(startMs + i * HOUR_MS),
    speed: i,
    gusts: i + 5,
    direction: 225,
  }));
  const waveHeight = Array.from(
    { length: Math.min(waveHours, windHours) },
    (_, i) => ({
      time: new Date(startMs + i * HOUR_MS),
      height: 1 + i * 0.01,
      period: 8,
      direction: 200,
    }),
  );
  return {
    location: { latitude: 42.36, longitude: -71.06 },
    issuedAt: new Date(startMs),
    fetchedAt: opts.fetchedAt ?? new Date(),
    periods: [],
    warnings: [],
    waveHeight,
    windData,
    visibility: [],
    dataWarnings: [`Source: ${opts.source ?? "NOAA"}`],
  };
}

const serviceState: {
  factory: (lat: number, lon: number, days?: number) => any;
} = {
  factory: () => {
    throw new Error("factory not set");
  },
};
const getMarineForecastMock = jest.fn(
  async (lat: number, lon: number, days?: number) =>
    serviceState.factory(lat, lon, days),
);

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
    // The production agent's weather provider — mock THIS at the package
    // boundary so no test ever touches the network.
    GlobalWeatherService: jest.fn().mockImplementation(() => ({
      getMarineForecast: getMarineForecastMock,
      checkSafetyConditions: jest.fn(async () => ({
        safe: true,
        warnings: [],
      })),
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

type RouteSampleOut = {
  lat: number;
  lon: number;
  etaIso: string;
  status: "forecast" | "beyond-horizon" | "unavailable";
  windKt?: number;
  gustKt?: number;
  waveM?: number | null;
  waveStatus?: "forecast" | "beyond-wave-horizon";
  source?: "noaa" | "openmeteo";
  fetchedAt?: string;
  horizonEndIso?: string;
};

type RouteWeatherResult = {
  content: Array<{ type: string; text?: string; data?: any }>;
  metadata?: {
    requestedDays?: number;
    sampleCount?: number;
    uniqueCells?: number;
  };
  isError?: boolean;
};

function dataOf(result: RouteWeatherResult): {
  samples: RouteSampleOut[];
  coverage: { fraction: number; firstBeyondIso?: string };
} {
  const item = result.content.find((c) => c.type === "data");
  expect(item).toBeDefined();
  return item!.data;
}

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

describe("WeatherAgent — get_route_weather status derivation (§2.4)", () => {
  let agent: WeatherAgent;
  let startMs: number;

  beforeEach(() => {
    startMs = Date.now();
    // Default: wind 16d hourly, waves 10d — Open-Meteo-shaped horizons.
    serviceState.factory = () =>
      buildRouteForecast({ startMs, windHours: 16 * 24, waveHours: 10 * 24 });
    getMarineForecastMock.mockClear();
    agent = new WeatherAgent();
  });

  it("marks an in-horizon sample 'forecast' and indexes wind/waves to the nearest hour", async () => {
    const eta = new Date(startMs + 5 * HOUR_MS + 10 * 60_000); // hour 5 (+10min)
    const result = (await agent.callTool("get_route_weather", {
      samples: [{ lat: 42.36, lon: -71.06, etaIso: eta.toISOString() }],
    })) as RouteWeatherResult;

    expect(result.isError).not.toBe(true);
    const { samples, coverage } = dataOf(result);
    expect(samples).toHaveLength(1);
    const s = samples[0];
    expect(s.status).toBe("forecast");
    expect(s.windKt).toBe(5); // nearest hourly entry (speed = hour index)
    expect(s.gustKt).toBe(10); // index + 5
    expect(s.waveM).toBeCloseTo(1 + 5 * 0.01, 6);
    expect(s.waveStatus).toBe("forecast");
    expect(s.source).toBe("noaa");
    expect(s.fetchedAt).toBeDefined();
    expect(s.horizonEndIso).toBe(
      new Date(startMs + (16 * 24 - 1) * HOUR_MS).toISOString(),
    );
    expect(coverage.fraction).toBe(1);
    expect(coverage.firstBeyondIso).toBeUndefined();
  });

  it("wind covers but waves do not ⇒ status 'forecast', waveM null (NEVER 0), waveStatus 'beyond-wave-horizon'", async () => {
    const eta = new Date(startMs + 12 * DAY_MS); // inside 16d wind, past 10d waves
    const result = (await agent.callTool("get_route_weather", {
      samples: [{ lat: 42.36, lon: -71.06, etaIso: eta.toISOString() }],
    })) as RouteWeatherResult;

    const { samples } = dataOf(result);
    const s = samples[0];
    expect(s.status).toBe("forecast");
    expect(s.windKt).toBe(12 * 24); // nearest wind hour still real data
    expect(s.waveM).toBeNull(); // null, never fabricated as flat calm
    expect(s.waveM).not.toBe(0);
    expect(s.waveStatus).toBe("beyond-wave-horizon");
  });

  it("marks a sample past ALL provider data 'beyond-horizon' with no fabricated numbers", async () => {
    const eta = new Date(startMs + 20 * DAY_MS); // past 16d wind horizon
    const result = (await agent.callTool("get_route_weather", {
      samples: [{ lat: 42.36, lon: -71.06, etaIso: eta.toISOString() }],
    })) as RouteWeatherResult;

    const { samples, coverage } = dataOf(result);
    const s = samples[0];
    expect(s.status).toBe("beyond-horizon");
    expect(s.windKt).toBeUndefined();
    expect(s.gustKt).toBeUndefined();
    expect(s.waveM).toBeUndefined();
    expect(s.horizonEndIso).toBe(
      new Date(startMs + (16 * 24 - 1) * HOUR_MS).toISOString(),
    );
    expect(coverage.fraction).toBe(0);
    expect(coverage.firstBeyondIso).toBe(eta.toISOString());
    // The human-readable summary must say UNKNOWN, not calm.
    const text = result.content.find((c) => c.type === "text")?.text ?? "";
    expect(text).toMatch(/UNKNOWN, not calm/);
  });

  it("marks samples 'unavailable' when the cell fetch fails — fail-honest, not fail-calm", async () => {
    serviceState.factory = () => {
      throw new Error("provider down");
    };
    const eta = new Date(startMs + 6 * HOUR_MS);
    const result = (await agent.callTool("get_route_weather", {
      samples: [{ lat: 42.36, lon: -71.06, etaIso: eta.toISOString() }],
    })) as RouteWeatherResult;

    expect(result.isError).not.toBe(true); // degraded data, not a tool error
    const { samples, coverage } = dataOf(result);
    expect(samples[0].status).toBe("unavailable");
    expect(samples[0].windKt).toBeUndefined();
    expect(coverage.fraction).toBe(0);
    expect(coverage.firstBeyondIso).toBe(eta.toISOString());
  });

  it("treats a stale cell fetch (>1h old) as 'unavailable' — stale data must not masquerade as coverage", async () => {
    serviceState.factory = () =>
      buildRouteForecast({
        startMs,
        windHours: 16 * 24,
        waveHours: 10 * 24,
        fetchedAt: new Date(Date.now() - 2 * HOUR_MS),
      });
    const result = (await agent.callTool("get_route_weather", {
      samples: [
        {
          lat: 42.36,
          lon: -71.06,
          etaIso: new Date(startMs + 6 * HOUR_MS).toISOString(),
        },
      ],
    })) as RouteWeatherResult;

    const { samples } = dataOf(result);
    expect(samples[0].status).toBe("unavailable");
  });

  it("maps the Open-Meteo provenance annotation to source 'openmeteo'", async () => {
    serviceState.factory = () =>
      buildRouteForecast({
        startMs,
        windHours: 16 * 24,
        waveHours: 10 * 24,
        source: "OpenMeteo (NOAA fallback)",
      });
    const result = (await agent.callTool("get_route_weather", {
      samples: [
        {
          lat: 42.36,
          lon: -71.06,
          etaIso: new Date(startMs + HOUR_MS).toISOString(),
        },
      ],
    })) as RouteWeatherResult;

    expect(dataOf(result).samples[0].source).toBe("openmeteo");
  });
});

describe("WeatherAgent — get_route_weather cell dedup + days clamp", () => {
  let agent: WeatherAgent;
  let startMs: number;

  beforeEach(() => {
    startMs = Date.now();
    serviceState.factory = () =>
      buildRouteForecast({ startMs, windHours: 16 * 24, waveHours: 10 * 24 });
    getMarineForecastMock.mockClear();
    agent = new WeatherAgent();
  });

  it("two samples 0.2° apart share one 0.5° cell ⇒ exactly one provider fetch", async () => {
    const etaIso = new Date(startMs + 2 * HOUR_MS).toISOString();
    const result = (await agent.callTool("get_route_weather", {
      samples: [
        { lat: 42.3, lon: -71.06, etaIso },
        { lat: 42.5, lon: -71.06, etaIso }, // 0.2° north — same 0.5° cell
      ],
    })) as RouteWeatherResult;

    expect(getMarineForecastMock).toHaveBeenCalledTimes(1);
    // Fetch goes to the cell-rounded coordinate.
    expect(getMarineForecastMock).toHaveBeenCalledWith(42.5, -71, 3);
    expect(result.metadata?.uniqueCells).toBe(1);
    const { samples } = dataOf(result);
    expect(samples.every((s) => s.status === "forecast")).toBe(true);
  });

  it("samples in distinct cells fetch once per cell", async () => {
    const etaIso = new Date(startMs + 2 * HOUR_MS).toISOString();
    const result = (await agent.callTool("get_route_weather", {
      samples: [
        { lat: 42.3, lon: -71.06, etaIso },
        { lat: 44.1, lon: -68.2, etaIso },
      ],
    })) as RouteWeatherResult;

    expect(getMarineForecastMock).toHaveBeenCalledTimes(2);
    expect(result.metadata?.uniqueCells).toBe(2);
  });

  it("requests days = ceil(max ETA lead) clamped to 3..16", async () => {
    // Max ETA 30 days out ⇒ clamp to 16.
    await agent.callTool("get_route_weather", {
      samples: [
        {
          lat: 42.36,
          lon: -71.06,
          etaIso: new Date(startMs + 30 * DAY_MS).toISOString(),
        },
      ],
    });
    expect(getMarineForecastMock).toHaveBeenLastCalledWith(
      expect.any(Number),
      expect.any(Number),
      16,
    );

    // Max ETA 1 day out ⇒ clamp up to 3.
    await agent.callTool("get_route_weather", {
      samples: [
        {
          lat: 42.36,
          lon: -71.06,
          etaIso: new Date(startMs + 1 * DAY_MS).toISOString(),
        },
      ],
    });
    expect(getMarineForecastMock).toHaveBeenLastCalledWith(
      expect.any(Number),
      expect.any(Number),
      3,
    );
  });
});

describe("WeatherAgent — get_route_weather coverage math", () => {
  let agent: WeatherAgent;
  let startMs: number;

  beforeEach(() => {
    startMs = Date.now();
    getMarineForecastMock.mockClear();
    agent = new WeatherAgent();
  });

  it("time-weights coverage per consecutive pair (covered iff BOTH ends 'forecast') and reports firstBeyondIso", async () => {
    // Wind horizon = +48h; samples at +0h, +24h, +72h.
    serviceState.factory = () =>
      buildRouteForecast({ startMs, windHours: 49, waveHours: 49 });
    const etas = [0, 24 * HOUR_MS, 72 * HOUR_MS].map((d) =>
      new Date(startMs + d).toISOString(),
    );
    const result = (await agent.callTool("get_route_weather", {
      samples: etas.map((etaIso) => ({ lat: 42.36, lon: -71.06, etaIso })),
    })) as RouteWeatherResult;

    const { samples, coverage } = dataOf(result);
    expect(samples.map((s) => s.status)).toEqual([
      "forecast",
      "forecast",
      "beyond-horizon",
    ]);
    // Interval 1 (0→24h) covered, interval 2 (24→72h) not ⇒ 24/72.
    expect(coverage.fraction).toBeCloseTo(24 / 72, 10);
    expect(coverage.firstBeyondIso).toBe(etas[2]);
  });

  it("an 'unavailable' endpoint uncovers its intervals and sets firstBeyondIso", async () => {
    // First cell resolves, second cell (different 0.5° cell) fails.
    serviceState.factory = (lat: number) => {
      if (lat > 43) throw new Error("provider down");
      return buildRouteForecast({
        startMs,
        windHours: 16 * 24,
        waveHours: 10 * 24,
      });
    };
    const etas = [0, 12 * HOUR_MS].map((d) =>
      new Date(startMs + d).toISOString(),
    );
    const result = (await agent.callTool("get_route_weather", {
      samples: [
        { lat: 42.36, lon: -71.06, etaIso: etas[0] },
        { lat: 44.1, lon: -68.2, etaIso: etas[1] },
      ],
    })) as RouteWeatherResult;

    const { samples, coverage } = dataOf(result);
    expect(samples[0].status).toBe("forecast");
    expect(samples[1].status).toBe("unavailable");
    expect(coverage.fraction).toBe(0);
    expect(coverage.firstBeyondIso).toBe(etas[1]);
  });
});

describe("WeatherAgent — get_route_weather validation + schema", () => {
  let agent: WeatherAgent;

  beforeEach(() => {
    serviceState.factory = () =>
      buildRouteForecast({
        startMs: Date.now(),
        windHours: 16 * 24,
        waveHours: 10 * 24,
      });
    getMarineForecastMock.mockClear();
    agent = new WeatherAgent();
  });

  it("rejects more than 60 samples", async () => {
    const etaIso = new Date().toISOString();
    const samples = Array.from({ length: 61 }, (_, i) => ({
      lat: 40 + i * 0.1,
      lon: -70,
      etaIso,
    }));
    const result = (await agent.callTool("get_route_weather", {
      samples,
    })) as RouteWeatherResult;

    expect(result.isError).toBe(true);
    const text = result.content.find((c) => c.type === "text")?.text ?? "";
    expect(text).toMatch(/maximum of 60/i);
    expect(getMarineForecastMock).not.toHaveBeenCalled();
  });

  it("rejects a missing samples array, bad coordinates, and unparseable ETAs", async () => {
    const noSamples = (await agent.callTool(
      "get_route_weather",
      {},
    )) as RouteWeatherResult;
    expect(noSamples.isError).toBe(true);

    const badLat = (await agent.callTool("get_route_weather", {
      samples: [{ lat: 95, lon: -70, etaIso: new Date().toISOString() }],
    })) as RouteWeatherResult;
    expect(badLat.isError).toBe(true);

    const badEta = (await agent.callTool("get_route_weather", {
      samples: [{ lat: 42, lon: -70, etaIso: "not-a-date" }],
    })) as RouteWeatherResult;
    expect(badEta.isError).toBe(true);
    expect(getMarineForecastMock).not.toHaveBeenCalled();
  });

  it("registers the tool in ListTools with the 60-sample cap", async () => {
    const { tools } = await listTools(agent);
    const tool = tools.find((t) => t.name === "get_route_weather");
    expect(tool).toBeDefined();
    expect(tool?.inputSchema?.properties?.samples?.maxItems).toBe(60);
    expect(tool?.inputSchema?.required).toContain("samples");
  });
});
