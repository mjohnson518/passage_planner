/**
 * OpenMeteoWeatherService — wave null-tail finite-gating (SAFETY CRITICAL)
 *
 * Live-verified failure mode: Open-Meteo's marine endpoint silently returns
 * null wave rows beyond the wave-model horizon (~day 10). The old mapping
 * (`?? 0`) fabricated 0.0 m flat-calm seas for those hours. These tests lock
 * in the fix: null wave rows must be ABSENT (and flagged), never 0.
 */

import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import pino from "pino";

const mockGet = jest.fn<(...args: any[]) => Promise<any>>();

// The import chain (NOAAWeatherService → noaa-api-client) builds an axios
// instance with axios-retry at module load, so the mock instance must expose
// interceptors/defaults, not just `get`.
jest.mock("axios", () => ({
  __esModule: true,
  default: {
    create: () => ({
      get: (...args: any[]) => mockGet(...args),
      interceptors: {
        request: { use: () => 0, eject: () => undefined },
        response: { use: () => 0, eject: () => undefined },
      },
      defaults: {},
    }),
    get: (...args: any[]) => mockGet(...args),
  },
}));

import {
  OpenMeteoWeatherService,
  clampOpenMeteoForecastDays,
} from "../OpenMeteoWeatherService";

const logger = pino({ level: "silent" });

const cacheStub = {
  get: jest.fn<(...args: any[]) => Promise<any>>().mockResolvedValue(null),
  set: jest.fn<(...args: any[]) => Promise<any>>().mockResolvedValue(undefined),
} as any;

/** Build N hourly ISO timestamps (naive-UTC, as Open-Meteo returns them). */
function hourlyTimes(n: number): string[] {
  const start = Date.UTC(2026, 6, 9, 0, 0, 0);
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(start + i * 3600_000);
    return d.toISOString().slice(0, 16); // "2026-07-09T00:00"
  });
}

function weatherResponse(n: number) {
  const time = hourlyTimes(n);
  return {
    hourly: {
      time,
      temperature_2m: time.map(() => 68),
      precipitation_probability: time.map(() => 10),
      wind_speed_10m: time.map(() => 12),
      wind_direction_10m: time.map(() => 225),
      wind_gusts_10m: time.map(() => 16),
      visibility: time.map(() => 16000),
      weather_code: time.map(() => 0),
    },
  };
}

/** Marine response where wave data nulls out after `validHours`. */
function marineResponse(n: number, validHours: number) {
  const time = hourlyTimes(n);
  const gate = (v: number, i: number) => (i < validHours ? v : null);
  return {
    hourly: {
      time,
      wave_height: time.map((_, i) => gate(1.4, i)),
      wave_direction: time.map((_, i) => gate(200, i)),
      wave_period: time.map((_, i) => gate(7, i)),
      wind_wave_height: time.map((_, i) => gate(0.6, i)),
      swell_wave_height: time.map((_, i) => gate(1.1, i)),
      swell_wave_period: time.map((_, i) => gate(8, i)),
    },
  };
}

function mockEndpoints(weather: any, marine: any) {
  mockGet.mockImplementation((url: any) => {
    if (String(url).includes("marine")) {
      return marine instanceof Error
        ? Promise.reject(marine)
        : Promise.resolve({ data: marine });
    }
    return Promise.resolve({ data: weather });
  });
}

describe("OpenMeteoWeatherService — wave finite-gating", () => {
  let service: OpenMeteoWeatherService;

  beforeEach(() => {
    mockGet.mockReset();
    cacheStub.get.mockResolvedValue(null);
    service = new OpenMeteoWeatherService(cacheStub, logger);
  });

  it("drops null-tail wave rows instead of fabricating 0.0 m flat calm", async () => {
    const HOURS = 48;
    const VALID = 20;
    mockEndpoints(weatherResponse(HOURS), marineResponse(HOURS, VALID));

    const forecast = await service.getMarineForecast(40.0, -70.0, 2);

    // Only the finite rows survive.
    expect(forecast.waveHeight).toHaveLength(VALID);
    // SAFETY: zero fabricated calm — no 0.0 m heights invented for null rows.
    expect(forecast.waveHeight.every((w) => Number.isFinite(w.height))).toBe(
      true,
    );
    expect(forecast.waveHeight.some((w) => w.height === 0)).toBe(false);
    // Wind/weather series keep full length — only waves are gated.
    expect(forecast.windData).toHaveLength(HOURS);
  });

  it("flags the truncated wave horizon in dataWarnings", async () => {
    mockEndpoints(weatherResponse(48), marineResponse(48, 20));

    const forecast = await service.getMarineForecast(40.1, -70.1, 2);

    expect(
      forecast.dataWarnings?.some((w) => /wave-model horizon/.test(w)),
    ).toBe(true);
    expect(forecast.dataWarnings?.some((w) => /not flat calm/.test(w))).toBe(
      true,
    );
  });

  it("returns absent-and-flagged wave data when ALL wave rows are null", async () => {
    mockEndpoints(weatherResponse(24), marineResponse(24, 0));

    const forecast = await service.getMarineForecast(40.2, -70.2, 1);

    expect(forecast.waveHeight).toHaveLength(0);
    expect(
      forecast.dataWarnings?.some((w) => /no valid wave heights/.test(w)),
    ).toBe(true);
  });

  it("keeps a fully-covered wave series intact with no truncation warning", async () => {
    mockEndpoints(weatherResponse(24), marineResponse(24, 24));

    const forecast = await service.getMarineForecast(40.3, -70.3, 1);

    expect(forecast.waveHeight).toHaveLength(24);
    expect(forecast.waveHeight[0].height).toBeCloseTo(1.4);
    expect(forecast.waveHeight[0].period).toBeCloseTo(7);
    expect(forecast.waveHeight[0].direction).toBeCloseTo(200);
    expect(
      forecast.dataWarnings?.some((w) => /wave-model horizon/.test(w)),
    ).toBe(false);
  });

  it("still warns when the marine endpoint fails entirely (existing behavior)", async () => {
    mockEndpoints(weatherResponse(24), new Error("400 inland point"));

    const forecast = await service.getMarineForecast(40.4, -70.4, 1);

    expect(forecast.waveHeight).toHaveLength(0);
    expect(
      forecast.dataWarnings?.some((w) =>
        /marine wave data unavailable/.test(w),
      ),
    ).toBe(true);
  });
});

describe("OpenMeteoWeatherService — forecast horizon (days) forwarding", () => {
  let service: OpenMeteoWeatherService;

  beforeEach(() => {
    mockGet.mockReset();
    cacheStub.get.mockResolvedValue(null);
    service = new OpenMeteoWeatherService(cacheStub, logger);
  });

  it("forwards days=4 as forecast_days=4 to BOTH the weather and marine endpoints", async () => {
    // Pins the Boston→Portland smoke failure: a +48h departure with ~20h
    // passage needs a 4-day horizon; the provider request must carry it.
    mockEndpoints(weatherResponse(96), marineResponse(96, 96));

    await service.getMarineForecast(42.36, -71.06, 4);

    const calls = mockGet.mock.calls as Array<[unknown, { params?: any }]>;
    expect(calls).toHaveLength(2);
    const marineCall = calls.find(([url]) => String(url).includes("marine"));
    const weatherCall = calls.find(([url]) => !String(url).includes("marine"));
    expect(marineCall?.[1]?.params?.forecast_days).toBe(4);
    expect(weatherCall?.[1]?.params?.forecast_days).toBe(4);
  });

  it("clamps an over-horizon request to Open-Meteo's 16-day API maximum on the wire", async () => {
    mockEndpoints(weatherResponse(24), marineResponse(24, 24));

    await service.getMarineForecast(42.36, -71.06, 20);

    const calls = mockGet.mock.calls as Array<[unknown, { params?: any }]>;
    for (const [, cfg] of calls) {
      expect(cfg?.params?.forecast_days).toBe(16);
    }
  });

  describe("clampOpenMeteoForecastDays", () => {
    it("passes in-range integer horizons through unchanged", () => {
      expect(clampOpenMeteoForecastDays(4)).toBe(4);
      expect(clampOpenMeteoForecastDays(1)).toBe(1);
      expect(clampOpenMeteoForecastDays(16)).toBe(16);
    });

    it("rounds fractional horizons UP — shortening coverage is the unsafe direction", () => {
      expect(clampOpenMeteoForecastDays(3.2)).toBe(4);
    });

    it("clamps out-of-range values into the API's 1..16 window", () => {
      expect(clampOpenMeteoForecastDays(0)).toBe(1);
      expect(clampOpenMeteoForecastDays(-5)).toBe(1);
      expect(clampOpenMeteoForecastDays(17)).toBe(16);
      expect(clampOpenMeteoForecastDays(100)).toBe(16);
    });

    it("falls back to the 7-day default for non-finite input", () => {
      expect(clampOpenMeteoForecastDays(NaN)).toBe(7);
      expect(clampOpenMeteoForecastDays(Infinity)).toBe(7);
    });
  });
});

describe("OpenMeteoWeatherService — fetchedAt provenance", () => {
  let service: OpenMeteoWeatherService;

  beforeEach(() => {
    mockGet.mockReset();
    cacheStub.get.mockResolvedValue(null);
    cacheStub.set.mockClear();
    service = new OpenMeteoWeatherService(cacheStub, logger);
  });

  it("stamps fetchedAt at provider-fetch time on a fresh fetch (and caches it)", async () => {
    mockEndpoints(weatherResponse(24), marineResponse(24, 24));

    const before = Date.now();
    const forecast = await service.getMarineForecast(40.5, -70.5, 2);
    const after = Date.now();

    expect(forecast.fetchedAt).toBeInstanceOf(Date);
    expect(forecast.fetchedAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(forecast.fetchedAt!.getTime()).toBeLessThanOrEqual(after);
    // issuedAt remains a separate (model-run) transparency field.
    expect(forecast.issuedAt).toBeInstanceOf(Date);

    // The fetch-time stamp is written INTO the cached object, so later cache
    // hits age against the ORIGINAL fetch — that is the point of the gate.
    const cachedValue = (cacheStub.set.mock.calls[0] ?? [])[1];
    expect(cachedValue?.fetchedAt).toBe(forecast.fetchedAt);
  });

  it("returns the ORIGINAL fetchedAt on a cache hit — cache age counts toward staleness", async () => {
    const originalFetchedAt = new Date(Date.now() - 45 * 60_000).toISOString();
    const originalIssuedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
    // Simulate a JSON round-trip through Redis: Dates become ISO strings.
    cacheStub.get.mockResolvedValue({
      location: { latitude: 40.6, longitude: -70.6 },
      issuedAt: originalIssuedAt,
      fetchedAt: originalFetchedAt,
      periods: [],
      warnings: [],
      waveHeight: [],
      windData: [],
      visibility: [],
    });

    const forecast = await service.getMarineForecast(40.6, -70.6, 4);

    // No provider call happened…
    expect(mockGet).not.toHaveBeenCalled();
    // …and fetchedAt was NOT restamped: it is the original fetch time,
    // rehydrated to a real Date.
    expect(forecast.fetchedAt).toBeInstanceOf(Date);
    expect(forecast.fetchedAt!.toISOString()).toBe(originalFetchedAt);
    // issuedAt (model-run time) is likewise untouched.
    expect(forecast.issuedAt.toISOString()).toBe(originalIssuedAt);
  });
});
