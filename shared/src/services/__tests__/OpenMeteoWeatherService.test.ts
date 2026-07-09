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

import { OpenMeteoWeatherService } from "../OpenMeteoWeatherService";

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
