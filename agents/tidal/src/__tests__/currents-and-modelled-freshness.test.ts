/**
 * TidalAgent — current-station discovery wiring + modelled-tide freshness.
 *
 * SAFETY CRITICAL (docs/OCEAN_ROUTING_REMEDIATION_PLAN.md §P0.2):
 *  - Currents must be resolved via NOAA's current-prediction station
 *    namespace (getCurrentPredictionsNear with coordinates), NEVER by
 *    reusing the tide station ID — NOAA rejects tide IDs with
 *    "Wrong Station ID" and currents would silently never populate.
 *  - The modelled-tide fallback path (no NOAA station within 50nm) must pass
 *    the SAME 24h freshness assertion as station tides. OpenMeteoTidalService
 *    replays its cache with the original fetchedAt, so a stale cached
 *    forecast must be refused, not returned.
 *
 * Follows the mock-before-import pattern of tool-dispatch.test.ts.
 */

import { describe, it, expect, beforeEach, jest } from "@jest/globals";

const mockTidalService = {
  findNearestStations:
    jest.fn<(lat: number, lon: number, radius?: number) => Promise<any[]>>(),
  getTidalPredictions:
    jest.fn<(stationId: string, start: Date, end: Date) => Promise<any>>(),
  calculateTidalWindows: jest.fn<(...args: any[]) => Promise<any>>(),
  getCurrentPredictions: jest.fn<
    (stationId: string, start: Date, hours?: number) => Promise<any[]>
  >(async () => []),
  getCurrentPredictionsNear: jest.fn<
    (lat: number, lon: number, start: Date, hours?: number) => Promise<any[]>
  >(async () => []),
};

const mockModelledService = {
  getTideForecast:
    jest.fn<(lat: number, lon: number, days?: number) => Promise<any>>(),
};

jest.mock("@passage-planner/shared", () => {
  const actual = jest.requireActual("@passage-planner/shared") as any;
  return {
    ...actual,
    CacheManager: jest.fn().mockImplementation(() => ({
      get: jest.fn(async () => null),
      set: jest.fn(async () => {}),
      setWithTTL: jest.fn(async () => {}),
      getWithMetadata: jest.fn(async () => null),
    })),
    NOAATidalService: jest.fn().mockImplementation(() => mockTidalService),
    OpenMeteoTidalService: jest
      .fn()
      .mockImplementation(() => mockModelledService),
  };
});

import { TidalAgent } from "../index";

const okPredictions = () => ({
  station: {
    id: "8443970",
    name: "Boston",
    distance: 2,
    lat: 42.36,
    lon: -71.06,
  },
  predictions: [{ time: new Date(), height: 5, type: "h" }],
  extremes: [
    { time: new Date(), height: 5, type: "high" },
    { time: new Date(Date.now() + 6 * 3600_000), height: 1, type: "low" },
  ],
  currentHeight: 5,
  datum: "MLLW",
  units: "english" as const,
  fetchedAt: new Date(),
});

const modelledForecast = (fetchedAt: Date) => ({
  latitude: 43.5,
  longitude: 7.0,
  predictions: [
    { t: new Date(), v: 0.2, type: "H" },
    { t: new Date(Date.now() + 6 * 3600_000), v: -0.1, type: "L" },
  ],
  source: "OpenMeteo (modelled)",
  fetchedAt,
  modelled: true,
  caveat: "Modelled global tide — cross-check a local tide table.",
});

describe("TidalAgent.getTides — current-station discovery wiring", () => {
  let agent: TidalAgent;

  beforeEach(() => {
    jest.clearAllMocks();
    agent = new TidalAgent();
  });

  it("resolves currents by coordinates via getCurrentPredictionsNear, not the tide station ID", async () => {
    mockTidalService.findNearestStations.mockResolvedValueOnce([
      { id: "8443970", name: "Boston", distance: 2, lat: 42.36, lon: -71.06 },
    ]);
    mockTidalService.getTidalPredictions.mockResolvedValueOnce(okPredictions());
    mockTidalService.getCurrentPredictionsNear.mockResolvedValueOnce([
      {
        time: new Date(),
        velocity: 1.2,
        direction: 295,
        type: "max_flood",
      },
    ]);

    // Fixed timestamps: an exact 12h window pins durationHours to 12
    // (Date.now()-relative strings can straddle a millisecond and ceil to 13).
    const start = new Date();
    const result = await agent.callTool("get_tides", {
      stationId: "nearest",
      latitude: 42.36,
      longitude: -71.06,
      startDate: start.toISOString(),
      endDate: new Date(start.getTime() + 12 * 3600_000).toISOString(),
    });

    expect(result.isError).toBeFalsy();
    // Discovery path: coordinates in, current-station resolution inside.
    expect(mockTidalService.getCurrentPredictionsNear).toHaveBeenCalledWith(
      42.36,
      -71.06,
      expect.any(Date),
      12,
    );
    // Regression pin: the tide-station-ID path must NOT be used for currents.
    expect(mockTidalService.getCurrentPredictions).not.toHaveBeenCalled();

    const data = result.content.find((c: any) => c.type === "data")?.data;
    expect(data.currents).toHaveLength(1);
    expect(data.currents[0].velocity).toBeCloseTo(1.2);
  });

  it("falls back to the tide station's own coordinates when the caller passed only a stationId", async () => {
    mockTidalService.getTidalPredictions.mockResolvedValueOnce(okPredictions());

    const start = new Date();
    const result = await agent.callTool("get_tides", {
      stationId: "8443970",
      startDate: start.toISOString(),
      endDate: new Date(start.getTime() + 6 * 3600_000).toISOString(),
    });

    expect(result.isError).toBeFalsy();
    expect(mockTidalService.getCurrentPredictionsNear).toHaveBeenCalledWith(
      42.36,
      -71.06,
      expect.any(Date),
      6,
    );
  });

  it("skips current discovery (currents: []) when no coordinates are resolvable", async () => {
    const noCoordsStation = {
      ...okPredictions(),
      station: { id: "8443970", name: "Boston", distance: 2 },
    };
    mockTidalService.getTidalPredictions.mockResolvedValueOnce(noCoordsStation);

    const result = await agent.callTool("get_tides", {
      stationId: "8443970",
      startDate: new Date().toISOString(),
      endDate: new Date(Date.now() + 6 * 3600_000).toISOString(),
    });

    expect(result.isError).toBeFalsy();
    expect(mockTidalService.getCurrentPredictionsNear).not.toHaveBeenCalled();
    const data = result.content.find((c: any) => c.type === "data")?.data;
    expect(data.currents).toEqual([]);
  });

  it("still returns tides (without currents) when the currents lookup throws", async () => {
    mockTidalService.getTidalPredictions.mockResolvedValueOnce(okPredictions());
    mockTidalService.getCurrentPredictionsNear.mockRejectedValueOnce(
      new Error("NOAA currents API down"),
    );

    const result = await agent.callTool("get_tides", {
      stationId: "8443970",
      latitude: 42.36,
      longitude: -71.06,
      startDate: new Date().toISOString(),
      endDate: new Date(Date.now() + 6 * 3600_000).toISOString(),
    });

    // Currents are advisory — the tide data must survive.
    expect(result.isError).toBeFalsy();
    const data = result.content.find((c: any) => c.type === "data")?.data;
    expect(data.currents).toEqual([]);
    expect(data.extremes.length).toBeGreaterThan(0);
  });
});

describe("TidalAgent.getTides — modelled-tide freshness gate", () => {
  let agent: TidalAgent;

  const requestOutsideNoaaCoverage = () =>
    agent.callTool("get_tides", {
      stationId: "nearest",
      latitude: 43.5, // Côte d'Azur — no NOAA station
      longitude: 7.0,
      startDate: new Date().toISOString(),
      endDate: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });

  beforeEach(() => {
    jest.clearAllMocks();
    agent = new TidalAgent();
    mockTidalService.findNearestStations.mockResolvedValue([]);
  });

  it("returns fresh modelled tides with the modelled flag intact", async () => {
    mockModelledService.getTideForecast.mockResolvedValueOnce(
      modelledForecast(new Date()),
    );

    const result = await requestOutsideNoaaCoverage();

    expect(result.isError).toBeFalsy();
    const data = result.content.find((c: any) => c.type === "data")?.data;
    expect(data.modelled).toBe(true);
    expect(data.predictions).toHaveLength(2);
  });

  it("REFUSES stale modelled tides (25h old) — same 24h gate as station tides", async () => {
    mockModelledService.getTideForecast.mockResolvedValueOnce(
      modelledForecast(new Date(Date.now() - 25 * 3600_000)),
    );

    const result = await requestOutsideNoaaCoverage();

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/stale|Refusing|25\.\d+ hours/i);
  });

  it("accepts modelled tides fetched 23h ago (inside the gate)", async () => {
    mockModelledService.getTideForecast.mockResolvedValueOnce(
      modelledForecast(new Date(Date.now() - 23 * 3600_000)),
    );

    const result = await requestOutsideNoaaCoverage();

    expect(result.isError).toBeFalsy();
  });
});
