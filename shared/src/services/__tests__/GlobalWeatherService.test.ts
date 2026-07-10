/**
 * GlobalWeatherService — provider routing, days forwarding, and provenance
 * carry-through (SAFETY CRITICAL)
 *
 * Pins the remediation contract (§1.4/§1.5):
 * - The caller's `days` horizon is forwarded VERBATIM to whichever provider
 *   answers (NOAA inside coverage, Open-Meteo elsewhere / on fallback).
 * - annotate() carries fetchedAt/issuedAt through UNCHANGED — re-stamping
 *   fetchedAt here would let stale cached data defeat the 1h freshness gate.
 */

import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import pino from "pino";

const noaaGetMarineForecast = jest.fn<(...args: any[]) => Promise<any>>();
const openMeteoGetMarineForecast = jest.fn<(...args: any[]) => Promise<any>>();

// NOTE: plain classes (not jest.fn().mockImplementation) — this suite runs
// under `resetMocks: true`, which wipes mockImplementation on factory-level
// jest.fn constructors before each test, leaving `new NOAAWeatherService()`
// returning a bare mock instance with no getMarineForecast. Plain classes are
// immune to auto-reset; the inner delegate fns are still resettable spies.
jest.mock("../NOAAWeatherService", () => ({
  NOAAWeatherService: class {
    getMarineForecast = (...args: any[]) => noaaGetMarineForecast(...args);
    checkSafetyConditions = async () => ({ safe: true, warnings: [] });
  },
}));

jest.mock("../OpenMeteoWeatherService", () => ({
  OpenMeteoWeatherService: class {
    getMarineForecast = (...args: any[]) => openMeteoGetMarineForecast(...args);
  },
}));

import { GlobalWeatherService, isNOAACoverage } from "../GlobalWeatherService";

const logger = pino({ level: "silent" });
const cacheStub = {} as any;

const BOSTON = { lat: 42.3601, lon: -71.0589 }; // inside NOAA coverage
const MALTA = { lat: 35.9, lon: 14.5 }; // Mediterranean — Open-Meteo only

function makeForecast() {
  const fetchedAt = new Date(Date.now() - 5 * 60_000);
  const issuedAt = new Date(Date.now() - 2 * 3600_000);
  return {
    location: { latitude: 42.36, longitude: -71.06 },
    issuedAt,
    fetchedAt,
    periods: [],
    warnings: [],
    waveHeight: [],
    windData: [],
    visibility: [],
    dataWarnings: ["existing warning"],
  };
}

describe("GlobalWeatherService — days forwarding + provenance", () => {
  let service: GlobalWeatherService;

  beforeEach(() => {
    noaaGetMarineForecast.mockReset();
    openMeteoGetMarineForecast.mockReset();
    service = new GlobalWeatherService(cacheStub, logger);
  });

  it("routes US-coverage coords to NOAA and forwards days=4 verbatim", async () => {
    noaaGetMarineForecast.mockResolvedValue(makeForecast());

    await service.getMarineForecast(BOSTON.lat, BOSTON.lon, 4);

    expect(noaaGetMarineForecast).toHaveBeenCalledWith(
      BOSTON.lat,
      BOSTON.lon,
      4,
    );
    expect(openMeteoGetMarineForecast).not.toHaveBeenCalled();
  });

  it("routes non-US coords to Open-Meteo and forwards days=4 verbatim", async () => {
    openMeteoGetMarineForecast.mockResolvedValue(makeForecast());

    await service.getMarineForecast(MALTA.lat, MALTA.lon, 4);

    expect(openMeteoGetMarineForecast).toHaveBeenCalledWith(
      MALTA.lat,
      MALTA.lon,
      4,
    );
    expect(noaaGetMarineForecast).not.toHaveBeenCalled();
  });

  it("forwards the SAME days to Open-Meteo when NOAA fails inside coverage", async () => {
    noaaGetMarineForecast.mockRejectedValue(new Error("NOAA 404"));
    openMeteoGetMarineForecast.mockResolvedValue(makeForecast());

    const forecast = await service.getMarineForecast(BOSTON.lat, BOSTON.lon, 4);

    expect(openMeteoGetMarineForecast).toHaveBeenCalledWith(
      BOSTON.lat,
      BOSTON.lon,
      4,
    );
    expect(
      forecast.dataWarnings?.some((w) => /OpenMeteo \(NOAA fallback\)/.test(w)),
    ).toBe(true);
  });

  it("annotate() carries fetchedAt and issuedAt through UNCHANGED", async () => {
    const provided = makeForecast();
    noaaGetMarineForecast.mockResolvedValue(provided);

    const forecast = await service.getMarineForecast(BOSTON.lat, BOSTON.lon, 4);

    // Identity, not just equality — proves no re-stamping happened.
    expect(forecast.fetchedAt).toBe(provided.fetchedAt);
    expect(forecast.issuedAt).toBe(provided.issuedAt);
    // Provider transparency appended without dropping prior warnings.
    expect(forecast.dataWarnings).toEqual(["existing warning", "Source: NOAA"]);
  });

  it("throws (refuses to plan) when BOTH providers fail", async () => {
    noaaGetMarineForecast.mockRejectedValue(new Error("NOAA down"));
    openMeteoGetMarineForecast.mockRejectedValue(new Error("Open-Meteo down"));

    await expect(
      service.getMarineForecast(BOSTON.lat, BOSTON.lon, 4),
    ).rejects.toThrow(/do not depart without forecast/);
  });

  it("leaves fetchedAt undefined (fail-safe) when a provider did not stamp it", async () => {
    const provided = makeForecast() as any;
    delete provided.fetchedAt;
    noaaGetMarineForecast.mockResolvedValue(provided);

    const forecast = await service.getMarineForecast(BOSTON.lat, BOSTON.lon, 4);

    // The agent falls back to issuedAt, which is older — errs toward
    // REJECTING borderline-stale data, never accepting it.
    expect(forecast.fetchedAt).toBeUndefined();
    expect(forecast.issuedAt).toBe(provided.issuedAt);
  });
});

describe("isNOAACoverage", () => {
  it("classifies CONUS coastal water as NOAA coverage", () => {
    expect(isNOAACoverage(BOSTON.lat, BOSTON.lon)).toBe(true);
  });

  it("classifies the Mediterranean as outside NOAA coverage", () => {
    expect(isNOAACoverage(MALTA.lat, MALTA.lon)).toBe(false);
  });
});
