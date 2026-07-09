/**
 * NOAA Tidal Service — station-filter, cache-poisoning and current-station
 * discovery regression tests. SAFETY-CRITICAL.
 *
 * Pins three P0 defects (docs/OCEAN_ROUTING_REMEDIATION_PLAN.md §P0.2):
 *  (a) The live mdapi returns `tidal: true` as a BOOLEAN (live-verified:
 *      237 boolean, 0 string) — the old `s.tidal === "true"` filter loaded
 *      ZERO stations, disabling the entire tidal subsystem.
 *  (b) The resulting empty station list was cached for 30d (fallback 90d),
 *      so the poisoned cache outlived any code fix. Empty station lists must
 *      never be persisted, and station-list keys are versioned (":v2").
 *  (c) currents_predictions was queried with TIDE station IDs — a disjoint
 *      NOAA namespace ("Wrong Station ID") — so currents could never
 *      populate. Currents must resolve via mdapi type=currentpredictions
 *      discovery.
 *
 * Uses an in-memory fake cache (no Redis dependency) and a stubbed axios
 * client so no test ever reaches the live NOAA API.
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from "@jest/globals";
import { NOAATidalService } from "../NOAATidalService";
import { CacheManager } from "../CacheManager";
import { CircuitBreakerFactory } from "../resilience/circuit-breaker";

/** Minimal in-memory stand-in for CacheManager (JSON round-trip like Redis). */
class FakeCache {
  store = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | null> {
    if (!this.store.has(key)) return null;
    return JSON.parse(JSON.stringify(this.store.get(key))) as T;
  }
  async set(key: string, value: unknown, _ttl?: number): Promise<void> {
    this.store.set(key, value);
  }
  async setWithTTL(key: string, value: unknown, _ttl: number): Promise<void> {
    this.store.set(key, value);
  }
  async getWithMetadata<T>(
    key: string,
  ): Promise<{ value: T; age: number; ttl: number } | null> {
    if (!this.store.has(key)) return null;
    return {
      value: JSON.parse(JSON.stringify(this.store.get(key))) as T,
      age: 0,
      ttl: 999999,
    };
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
  async disconnect(): Promise<void> {}
}

const fakeLogger = () => {
  const log: any = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    trace: jest.fn(),
    fatal: jest.fn(),
  };
  log.child = jest.fn(() => log);
  return log;
};

/**
 * REAL NOAA mdapi shape (live-verified 2026-07): `tidal` is a BOOLEAN and
 * coordinates are numbers under `lat`/`lng`. Do not "fix" this fixture to
 * strings — the whole point is to pin the live payload shape.
 */
const LIVE_MDAPI_TIDE_STATIONS = {
  stations: [
    {
      id: "8443970",
      name: "Boston",
      lat: 42.3539,
      lng: -71.0503,
      timezone: "EST",
      type: "R",
      tidal: true,
      reference_id: "8443970",
    },
    {
      id: "8447386",
      name: "Fall River",
      lat: 41.7043,
      lng: -71.1641,
      timezone: "EST",
      type: "R",
      tidal: true,
      reference_id: "8447386",
    },
    {
      id: "9999999",
      name: "Non-tidal met station",
      lat: 42.0,
      lng: -71.0,
      timezone: "EST",
      type: "R",
      tidal: false,
      reference_id: "9999999",
    },
  ],
};

/** mdapi type=currentpredictions — DISJOINT ID namespace from tide stations. */
const LIVE_MDAPI_CURRENT_STATIONS = {
  stations: [
    {
      id: "BOS1111_14",
      name: "Boston Harbor entrance",
      lat: 42.328,
      lng: -70.972,
    },
    {
      id: "COD0904_1",
      name: "Pollock Rip Channel",
      lat: 41.5459,
      lng: -69.9787,
    },
  ],
};

/** Live currents_predictions payload shape: current_predictions.cp[]. */
const LIVE_CURRENTS_PREDICTIONS = {
  current_predictions: {
    cp: [
      {
        Time: "2026-07-09 00:00",
        Velocity_Major: 1.4,
        meanFloodDir: 295.0,
        meanEbbDir: 112.0,
        Bin: "14",
        Depth: "7.7",
      },
      {
        Time: "2026-07-09 00:06",
        Velocity_Major: -0.8,
        meanFloodDir: 295.0,
        meanEbbDir: 112.0,
        Bin: "14",
        Depth: "7.7",
      },
    ],
  },
};

describe("NOAATidalService — station filter & cache poisoning (P0.2)", () => {
  let service: NOAATidalService;
  let cache: FakeCache;
  let logger: ReturnType<typeof fakeLogger>;
  let httpGet: jest.Mock<(...args: any[]) => Promise<any>>;

  beforeEach(() => {
    CircuitBreakerFactory.clearAll();
    cache = new FakeCache();
    logger = fakeLogger();
    service = new NOAATidalService(cache as unknown as CacheManager, logger);
    httpGet = jest.fn<(...args: any[]) => Promise<any>>();
    (service as any).httpClient = { get: httpGet };
  });

  afterEach(() => {
    CircuitBreakerFactory.clearAll();
  });

  it("loads stations from the REAL NOAA payload shape (boolean tidal: true)", async () => {
    httpGet.mockResolvedValue({ data: LIVE_MDAPI_TIDE_STATIONS, status: 200 });

    const stations = await (service as any).getAllStations();

    // Both boolean-true stations load; the tidal:false met station is dropped.
    expect(stations.map((s: any) => s.id)).toEqual(["8443970", "8447386"]);
    expect(stations[0]).toMatchObject({
      id: "8443970",
      name: "Boston",
      lat: 42.3539,
      lon: -71.0503,
    });
  });

  it('still accepts the legacy string form tidal: "true" defensively', async () => {
    httpGet.mockResolvedValue({
      data: {
        stations: [
          {
            id: "8443970",
            name: "Boston",
            lat: "42.3539",
            lng: "-71.0503",
            timezone: "EST",
            type: "R",
            tidal: "true",
          },
        ],
      },
      status: 200,
    });

    const stations = await (service as any).getAllStations();
    expect(stations).toHaveLength(1);
    expect(stations[0].id).toBe("8443970");
  });

  it("NEVER caches an empty station list and logs a warning", async () => {
    httpGet.mockResolvedValue({
      data: { stations: [{ id: "X", tidal: false, lat: 1, lng: 1 }] },
      status: 200,
    });

    const stations = await (service as any).getAllStations();

    expect(stations).toEqual([]);
    expect(cache.store.has("tidal:all_stations:v2")).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ receivedFromNoaa: 1 }),
      expect.stringMatching(/not caching/i),
    );
  });

  it("bypasses poisoned pre-v2 cache entries (empty lists cached under old keys)", async () => {
    // Simulate the production poisoning: the old un-versioned keys hold [].
    cache.store.set("tidal:all_stations", []);
    cache.store.set("tidal:stations:fallback", []);
    cache.store.set("tidal:stations:42.35:-71.05:50", []);

    httpGet.mockResolvedValue({ data: LIVE_MDAPI_TIDE_STATIONS, status: 200 });

    const stations = await service.findNearestStations(42.35, -71.05, 50);

    // Poisoned v1 entries are ignored; a live fetch repopulates under v2 keys.
    expect(stations.length).toBeGreaterThan(0);
    expect(stations[0].id).toBe("8443970");
    expect(cache.store.get("tidal:stations:v2:42.35:-71.05:50")).toBeDefined();
    expect(cache.store.get("tidal:stations:fallback:v2")).toBeDefined();
  });

  it("does not persist an empty nearest-stations result (mid-ocean query)", async () => {
    httpGet.mockResolvedValue({ data: LIVE_MDAPI_TIDE_STATIONS, status: 200 });

    // Middle of the South Atlantic — no station within 50nm.
    const stations = await service.findNearestStations(-30, -20, 50);

    expect(stations).toEqual([]);
    expect(cache.store.has("tidal:stations:v2:-30.00:-20.00:50")).toBe(false);
    // The full (non-empty) station list is still stored for the breaker
    // fallback — only the empty location-filtered result is refused.
    expect(cache.store.get("tidal:stations:fallback:v2")).toBeDefined();
  });

  it("treats an empty circuit-breaker fallback cache as a miss", async () => {
    cache.store.set("tidal:stations:fallback:v2", []);
    const breaker = (service as any).stationsBreaker;
    jest.spyOn(breaker, "fire").mockRejectedValue(new Error("circuit open"));

    await expect(
      service.findNearestStations(42.35, -71.05, 50),
    ).rejects.toThrow(/Unable to find nearby tidal stations/);
  });
});

describe("NOAATidalService — current-station discovery (P0.2)", () => {
  let service: NOAATidalService;
  let cache: FakeCache;
  let logger: ReturnType<typeof fakeLogger>;
  let httpGet: jest.Mock<(...args: any[]) => Promise<any>>;

  /** Route stubbed responses by request signature (mdapi vs datagetter). */
  const routeRequests = (
    currentsPayload: unknown = LIVE_CURRENTS_PREDICTIONS,
  ) => {
    httpGet.mockImplementation(async (url: any, config?: any) => {
      const params = config?.params ?? {};
      if (String(url).includes("mdapi")) {
        if (params.type === "currentpredictions") {
          return { data: LIVE_MDAPI_CURRENT_STATIONS, status: 200 };
        }
        return { data: LIVE_MDAPI_TIDE_STATIONS, status: 200 };
      }
      return { data: currentsPayload, status: 200 };
    });
  };

  beforeEach(() => {
    CircuitBreakerFactory.clearAll();
    cache = new FakeCache();
    logger = fakeLogger();
    service = new NOAATidalService(cache as unknown as CacheManager, logger);
    httpGet = jest.fn<(...args: any[]) => Promise<any>>();
    (service as any).httpClient = { get: httpGet };
  });

  afterEach(() => {
    CircuitBreakerFactory.clearAll();
  });

  it("resolves currents via the CURRENT-station namespace, never a tide ID", async () => {
    routeRequests();

    const currents = await service.getCurrentPredictionsNear(
      42.36,
      -71.05,
      new Date("2026-07-09T00:00:00Z"),
      24,
    );

    // The datagetter call must use the discovered current-station ID.
    const datagetterCall = httpGet.mock.calls.find(
      ([, config]: any[]) => config?.params?.product === "currents_predictions",
    ) as any[];
    expect(datagetterCall).toBeDefined();
    expect(datagetterCall[1].params.station).toBe("BOS1111_14");
    // Regression pin: the tide station ID must never reach the currents API.
    expect(datagetterCall[1].params.station).not.toBe("8443970");

    expect(currents).toHaveLength(2);
  });

  it("parses the live cp[] payload: magnitude velocity + flood/ebb direction", async () => {
    routeRequests();

    const currents = await service.getCurrentPredictionsNear(
      42.36,
      -71.05,
      new Date("2026-07-09T00:00:00Z"),
      24,
    );

    // Flooding sample: positive Velocity_Major → flood direction.
    expect(currents[0].velocity).toBeCloseTo(1.4);
    expect(currents[0].direction).toBeCloseTo(295.0);
    expect(currents[0].type).toBe("max_flood");
    expect(currents[0].time.toISOString()).toBe("2026-07-09T00:00:00.000Z");

    // Ebbing sample: NEGATIVE Velocity_Major → magnitude speed + ebb
    // direction. A signed -0.8 would be understated by worst-case Math.max
    // consumers downstream — grounding/ETA hazard.
    expect(currents[1].velocity).toBeCloseTo(0.8);
    expect(currents[1].direction).toBeCloseTo(112.0);
    expect(currents[1].type).toBe("max_ebb");
  });

  it("returns [] with a logged reason when no current station is within 50nm", async () => {
    routeRequests();

    // Bermuda — ~600nm from the nearest fixture current station.
    const currents = await service.getCurrentPredictionsNear(
      32.3,
      -64.78,
      new Date("2026-07-09T00:00:00Z"),
      24,
    );

    expect(currents).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ lat: 32.3, lon: -64.78 }),
      expect.stringMatching(/No NOAA current-prediction stations/i),
    );
    // No datagetter call should have been attempted.
    expect(
      httpGet.mock.calls.some(
        ([, config]: any[]) =>
          config?.params?.product === "currents_predictions",
      ),
    ).toBe(false);
  });

  it("logs the NOAA error message instead of swallowing it (still fails safe to [])", async () => {
    routeRequests({ error: { message: "Wrong Station ID" } });

    const currents = await service.getCurrentPredictionsNear(
      42.36,
      -71.05,
      new Date("2026-07-09T00:00:00Z"),
      24,
    );

    expect(currents).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ noaaError: "Wrong Station ID" }),
      expect.any(String),
    );
  });

  it("never caches an empty current-station list", async () => {
    httpGet.mockResolvedValue({ data: { stations: [] }, status: 200 });

    const stations = await (service as any).getAllCurrentStations();

    expect(stations).toEqual([]);
    expect(cache.store.has("tidal:current_stations:v2")).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ receivedFromNoaa: 0 }),
      expect.stringMatching(/not caching/i),
    );
  });

  it("caches a non-empty current-station list and reuses it", async () => {
    routeRequests();

    await service.findNearestCurrentStations(42.36, -71.05, 50);
    expect(cache.store.get("tidal:current_stations:v2")).toHaveLength(2);

    httpGet.mockClear();
    const second = await service.findNearestCurrentStations(42.36, -71.05, 50);
    expect(second[0].id).toBe("BOS1111_14");
    // Served from cache — no second mdapi round-trip.
    expect(httpGet).not.toHaveBeenCalled();
  });
});
