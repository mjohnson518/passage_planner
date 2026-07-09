/**
 * BathymetryService — typed no-data outcome (SAFETY CRITICAL)
 *
 * Live-verified failure mode: ETOPO land/NoData grid cells were collapsed to
 * a 0 m depth, which the safety agent read as "vessel will ground" on
 * virtually every plan whose geocoded endpoint sat on a land pixel. These
 * tests lock in the fix: "no data" is a distinct `available: false` outcome —
 * NEVER a 0 (or NaN) depth.
 */

import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import pino from "pino";

const mockGet = jest.fn<(...args: any[]) => Promise<any>>();

jest.mock("axios", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => mockGet(...args),
  },
}));

import { BathymetryService, DepthResult } from "../BathymetryService";

const logger = pino({ level: "silent" });

/** Route calls by endpoint: ETOPO (ngdc.noaa.gov) vs OpenSeaMap fallback. */
function mockSources(opts: { etopo?: any | Error; openSeaMap?: any | Error }) {
  mockGet.mockImplementation((url: any) => {
    const isEtopo = String(url).includes("noaa.gov");
    const payload = isEtopo ? opts.etopo : opts.openSeaMap;
    if (payload instanceof Error) return Promise.reject(payload);
    return Promise.resolve({ data: payload });
  });
}

describe("BathymetryService — no-data vs verified soundings", () => {
  let service: BathymetryService;

  beforeEach(() => {
    mockGet.mockReset();
    service = new BathymetryService(logger);
  });

  it("returns a verified sounding for a negative ETOPO elevation", async () => {
    mockSources({ etopo: { value: "-12.5" } });

    const result = await service.getDepth(42.36, -71.05);

    expect(result.available).toBe(true);
    if (result.available) {
      expect(result.depth).toBeCloseTo(12.5);
      expect(result.depthFeet).toBeCloseTo(12.5 * 3.28084);
      expect(result.confidence).toBe("high");
      expect(result.source).toBe("NOAA ETOPO");
    }
  });

  it("NEVER returns 0 depth for a land/intertidal ETOPO pixel", async () => {
    mockSources({
      etopo: { value: "3.2" }, // land elevation — coarse pixel over a harbor
      openSeaMap: new Error("no coverage"),
    });

    const result = await service.getDepth(43.6591, -70.2568);

    expect(result.available).toBe(false);
    if (!result.available) {
      expect(result.reason).toBe("land_or_intertidal_grid_cell");
      expect(result.confidence).toBe("unknown");
    }
    // Regression guard: no depth fields exist to be misread as 0 ft.
    expect((result as any).depth).toBeUndefined();
    expect((result as any).depthFeet).toBeUndefined();
  });

  it("treats an ETOPO 'NoData' cell as no-data, not 0 ft", async () => {
    mockSources({
      etopo: { value: "NoData" },
      openSeaMap: new Error("no coverage"),
    });

    const result = await service.getDepth(25.0, -45.0);

    expect(result.available).toBe(false);
    if (!result.available) {
      expect(result.reason).toBe("no_data_value");
    }
  });

  it("falls back to an OpenSeaMap sounding when ETOPO reads land", async () => {
    mockSources({
      etopo: { value: "1.0" }, // land pixel
      openSeaMap: { depth: "4.2" }, // crowd-sourced harbor sounding
    });

    const result = await service.getDepth(41.0, -71.0);

    expect(result.available).toBe(true);
    if (result.available) {
      expect(result.depth).toBeCloseTo(4.2);
      expect(result.source).toBe("OpenSeaMap");
    }
  });

  it("returns all_sources_failed when every source errors", async () => {
    mockSources({
      etopo: new Error("timeout"),
      openSeaMap: new Error("timeout"),
    });

    const result = await service.getDepth(10.0, -40.0);

    expect(result.available).toBe(false);
    if (!result.available) {
      expect(result.reason).toBe("all_sources_failed");
      expect(result.source).toBe("none");
    }
  });

  it("rejects non-finite / negative OpenSeaMap depths", async () => {
    mockSources({
      etopo: { value: "NoData" },
      openSeaMap: { depth: "-5" },
    });

    const result = await service.getDepth(11.0, -41.0);

    expect(result.available).toBe(false);
  });

  describe("findMinimumDepthAlongRoute", () => {
    it("counts no-data samples as unknown and keeps the verified minimum", async () => {
      const sounding = (depth: number): DepthResult => ({
        available: true,
        latitude: 0,
        longitude: 0,
        depth,
        depthFeet: depth * 3.28084,
        source: "NOAA ETOPO",
        confidence: "high",
        timestamp: new Date(),
        chartDatum: "MSL",
      });
      const noData: DepthResult = {
        available: false,
        latitude: 0,
        longitude: 0,
        reason: "land_or_intertidal_grid_cell",
        source: "NOAA ETOPO",
        confidence: "unknown",
        timestamp: new Date(),
        chartDatum: "unknown",
      };

      const sequence: DepthResult[] = [noData, sounding(8), sounding(22)];
      let call = 0;
      jest
        .spyOn(service, "getDepth")
        .mockImplementation(async () => sequence[Math.min(call++, 2)]);

      const result = await service.findMinimumDepthAlongRoute(
        [
          { latitude: 42.0, longitude: -71.0 },
          { latitude: 42.01, longitude: -71.0 },
        ],
        1, // one sample per segment + final waypoint
      );

      expect(result.routeAnalysis.unknownSamples).toBe(1);
      expect(result.routeAnalysis.groundingHazards).toBe(0);
      expect(result.minimumDepth.available).toBe(true);
      if (result.minimumDepth.available) {
        expect(result.minimumDepth.depth).toBe(8);
      }
    });

    it("still flags a verified 0 m sounding as a grounding hazard", async () => {
      const awash: DepthResult = {
        available: true,
        latitude: 0,
        longitude: 0,
        depth: 0,
        depthFeet: 0,
        source: "OpenSeaMap",
        confidence: "medium",
        timestamp: new Date(),
        chartDatum: "LAT",
      };
      jest.spyOn(service, "getDepth").mockResolvedValue(awash);

      const result = await service.findMinimumDepthAlongRoute(
        [
          { latitude: 42.0, longitude: -71.0 },
          { latitude: 42.01, longitude: -71.0 },
        ],
        1,
      );

      expect(result.routeAnalysis.groundingHazards).toBeGreaterThan(0);
      expect(result.minimumDepth.available).toBe(true);
      if (result.minimumDepth.available) {
        expect(result.minimumDepth.depth).toBe(0);
      }
    });
  });
});
