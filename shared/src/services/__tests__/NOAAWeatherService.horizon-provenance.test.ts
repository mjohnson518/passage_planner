/**
 * NOAAWeatherService — forecast horizon coverage + fetchedAt provenance
 * (SAFETY CRITICAL)
 *
 * Pins two fixes from the ocean-routing remediation (§1.4/§1.5):
 *
 * 1. HORIZON: a `days=N` request must yield N full days of periods. NWS
 *    publishes half-day periods and the FIRST one is usually a partial
 *    remainder of today, so the slice must take days*2+1 periods — the old
 *    `slice(0, days*2)` shaved up to half a day off the arrival end of the
 *    forecast (the unsafe direction). NOAA self-caps at its ~14 published
 *    periods (~7 days) for larger requests.
 *
 * 2. PROVENANCE: fetchedAt is stamped when the provider is ACTUALLY called,
 *    written into the cached object, and returned AS-IS on cache hits so
 *    cache age counts toward the 1h staleness gate. issuedAt (model-run
 *    time) stays a separate transparency field.
 *
 * Hermetic: NOAA API client is injected as a mock; axios is module-mocked so
 * the internal NDBC buoy fetch fails fast without touching the network.
 */

import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import pino from "pino";

const mockGet = jest.fn<(...args: any[]) => Promise<any>>(() =>
  Promise.reject(new Error("network disabled in unit test")),
);

// NDBCBuoyService (constructed inside NOAAWeatherService) builds an axios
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
  NOAAWeatherService,
  MarineWeatherForecast,
} from "../NOAAWeatherService";
import { CircuitBreakerFactory } from "../resilience/circuit-breaker";

const logger = pino({ level: "silent" });

const HALF_DAY_MS = 12 * 3600_000;
const DAY_MS = 24 * 3600_000;

/**
 * Build `count` NWS half-day periods. The first one is a PARTIAL period
 * (6h remainder of "Tonight") — mirroring what api.weather.gov actually
 * returns and what makes the +1 in the slice necessary.
 */
function nwsPeriods(count: number, start = Date.now()) {
  let cursor = start;
  return Array.from({ length: count }, (_, i) => {
    const periodStart = cursor;
    const periodMs = i === 0 ? HALF_DAY_MS / 2 : HALF_DAY_MS;
    cursor += periodMs;
    return {
      number: i + 1,
      name: i === 0 ? "Tonight" : `Period ${i + 1}`,
      startTime: new Date(periodStart).toISOString(),
      endTime: new Date(cursor).toISOString(),
      isDaytime: i % 2 === 1,
      temperature: 65,
      temperatureUnit: "F",
      windSpeed: "10 to 15 mph",
      windDirection: "SW",
      shortForecast: "Clear",
      detailedForecast: "Clear skies with a light southwest wind.",
      probabilityOfPrecipitation: { value: 10 },
    };
  });
}

function createMockApiClient(periodCount = 14) {
  return {
    getGridPoint: jest.fn<any>(),
    getWeatherForecast: jest.fn<any>(async () => ({
      generatedAt: new Date().toISOString(),
      periods: nwsPeriods(periodCount),
    })),
    getActiveAlerts: jest.fn<any>(async () => []),
    parseWindSpeed: jest.fn<any>(() => 13), // max of "10 to 15 mph" in kt
  };
}

function createCacheStub() {
  return {
    get: jest.fn<(...args: any[]) => Promise<any>>().mockResolvedValue(null),
    getWithMetadata: jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue(null),
    set: jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue(undefined),
    setWithTTL: jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue(undefined),
    delete: jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue(undefined),
  } as any;
}

describe("NOAAWeatherService — horizon (days) coverage", () => {
  let cache: ReturnType<typeof createCacheStub>;
  let mockClient: ReturnType<typeof createMockApiClient>;
  let service: NOAAWeatherService;

  beforeEach(() => {
    CircuitBreakerFactory.clearAll();
    cache = createCacheStub();
    mockClient = createMockApiClient();
    service = new NOAAWeatherService(cache, logger, mockClient as any);
  });

  it("days=4 returns periods covering the FULL 4-day horizon (days*2+1 slice)", async () => {
    const forecast = await service.getMarineForecast(42.3601, -71.0589, 4);

    // 4 days of half-day periods + 1 to absorb the partial first period.
    expect(forecast.periods).toHaveLength(9);

    const first = forecast.periods[0];
    const last = forecast.periods[forecast.periods.length - 1];
    const coveredMs = last.endTime.getTime() - first.startTime.getTime();
    // SAFETY: coverage must reach at least 4 x 24h from the start of the
    // forecast — the arrival day of a +48h departure / ~20h passage.
    expect(coveredMs).toBeGreaterThanOrEqual(4 * DAY_MS);
  });

  it("self-caps at NWS's published horizon (~14 periods) when more days are requested", async () => {
    const forecast = await service.getMarineForecast(42.3601, -71.0589, 10);

    // 10 days would need 21 periods; NWS only publishes 14 (~7 days).
    // The service returns everything available rather than erroring.
    expect(forecast.periods).toHaveLength(14);
  });
});

describe("NOAAWeatherService — fetchedAt provenance", () => {
  let cache: ReturnType<typeof createCacheStub>;
  let mockClient: ReturnType<typeof createMockApiClient>;
  let service: NOAAWeatherService;

  beforeEach(() => {
    CircuitBreakerFactory.clearAll();
    cache = createCacheStub();
    mockClient = createMockApiClient();
    service = new NOAAWeatherService(cache, logger, mockClient as any);
  });

  it("stamps fetchedAt at provider-fetch time and writes it into the cached object", async () => {
    const before = Date.now();
    const forecast = await service.getMarineForecast(42.3601, -71.0589, 4);
    const after = Date.now();

    expect(forecast.fetchedAt).toBeInstanceOf(Date);
    expect(forecast.fetchedAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(forecast.fetchedAt!.getTime()).toBeLessThanOrEqual(after);

    // issuedAt is the model-run time (generatedAt) — a separate field.
    expect(forecast.issuedAt).toBeInstanceOf(Date);

    // The primary cache write carries the SAME fetchedAt, so later cache
    // hits age against the original fetch time.
    const primaryWrite = cache.setWithTTL.mock.calls.find(([key]: any[]) =>
      String(key).startsWith("weather:forecast:42.3601"),
    );
    expect(primaryWrite).toBeDefined();
    expect((primaryWrite![1] as MarineWeatherForecast).fetchedAt).toBe(
      forecast.fetchedAt,
    );
  });

  it("returns the ORIGINAL fetchedAt on a cache hit — never restamps cached data", async () => {
    const originalFetchedAt = new Date(Date.now() - 45 * 60_000).toISOString();
    const originalIssuedAt = new Date(Date.now() - 3 * 3600_000).toISOString();
    // Simulate the JSON round-trip through Redis: Dates become ISO strings.
    cache.getWithMetadata.mockResolvedValue({
      value: {
        location: { latitude: 42.3601, longitude: -71.0589 },
        issuedAt: originalIssuedAt,
        fetchedAt: originalFetchedAt,
        periods: [],
        warnings: [],
        waveHeight: [],
        windData: [],
        visibility: [],
      },
      age: 2700,
      ttl: 900,
    });

    const forecast = await service.getMarineForecast(42.3601, -71.0589, 4);

    // No provider call happened…
    expect(mockClient.getWeatherForecast).not.toHaveBeenCalled();
    // …and fetchedAt is the ORIGINAL fetch time, rehydrated to a real Date —
    // a 45-minute-old cache entry reads as 45 minutes old to the 1h gate.
    expect(forecast.fetchedAt).toBeInstanceOf(Date);
    expect(forecast.fetchedAt!.toISOString()).toBe(originalFetchedAt);
    // issuedAt (model-run time) is likewise preserved untouched.
    expect(forecast.issuedAt.toISOString()).toBe(originalIssuedAt);
  });
});
