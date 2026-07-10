/**
 * LandQueryService — mock-pool tests. Verifies the fail-safe contract
 * (error/timeout/no-pool ⇒ 'unchecked', NEVER a false 'clear'), the
 * antimeridian MultiLineString split reaching SQL, the transaction +
 * SET LOCAL statement_timeout wrapping, and the endpoint-on-land probe.
 */
import { describe, it, expect, jest, beforeEach } from "@jest/globals";

import { LandQueryService } from "../LandQueryService";

const silentLogger = {
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
} as any;

type QueryCall = { sql: string; params?: unknown[] };

function makeMockPool(opts: {
  crossingRows?: any[];
  endpointRow?: any;
  failOn?: "connect" | "route" | "endpoint";
}) {
  const calls: QueryCall[] = [];
  const client = {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (/route_crosses_land/.test(sql)) {
        if (opts.failOn === "route") {
          throw new Error('relation "land_polygons" does not exist');
        }
        return { rows: opts.crossingRows ?? [] };
      }
      if (/land_polygons/.test(sql)) {
        if (opts.failOn === "endpoint") {
          throw new Error("endpoint probe timeout");
        }
        return {
          rows: [
            opts.endpointRow ?? {
              departure_on_land: false,
              destination_on_land: false,
            },
          ],
        };
      }
      return { rows: [] }; // BEGIN / SET LOCAL / COMMIT / ROLLBACK
    }),
    release: jest.fn(),
  };
  const pool = {
    connect: jest.fn(async () => {
      if (opts.failOn === "connect") throw new Error("ECONNREFUSED");
      return client;
    }),
  } as any;
  return { pool, client, calls };
}

const route = [
  { latitude: 38.71, longitude: -9.14 },
  { latitude: 33.74, longitude: -118.27 },
];

describe("LandQueryService.checkRouteLand", () => {
  beforeEach(() => jest.clearAllMocks());

  it("returns 'clear' with empty crossings when SQL reports none", async () => {
    const { pool, calls } = makeMockPool({ crossingRows: [] });
    const svc = new LandQueryService(pool, silentLogger);
    const result = await svc.checkRouteLand(route);
    expect(result.status).toBe("clear");
    expect(result.crossings).toEqual([]);
    expect(result.totalCrossingNm).toBe(0);
    // Transaction discipline: BEGIN then SET LOCAL statement_timeout.
    const sqls = calls.map((c) => c.sql);
    expect(sqls[0]).toBe("BEGIN");
    expect(sqls[1]).toMatch(/SET LOCAL statement_timeout/);
    expect(sqls).toContain("COMMIT");
  });

  it("maps crossing rows and sums the geodesic total", async () => {
    const { pool } = makeMockPool({
      crossingRows: [
        {
          segment_index: 0,
          crossing_length_nm: "3.2",
          sample_lat: "40.5",
          sample_lon: "-74.1",
        },
        {
          segment_index: 0,
          crossing_length_nm: 1.3,
          sample_lat: 39.9,
          sample_lon: -75.0,
        },
      ],
    });
    const svc = new LandQueryService(pool, silentLogger);
    const result = await svc.checkRouteLand(route);
    expect(result.status).toBe("crossing");
    expect(result.crossings).toEqual([
      { segmentIndex: 0, lengthNm: 3.2, lat: 40.5, lon: -74.1 },
      { segmentIndex: 0, lengthNm: 1.3, lat: 39.9, lon: -75.0 },
    ]);
    expect(result.totalCrossingNm).toBeCloseTo(4.5);
  });

  it("splits antimeridian-crossing routes into a MultiLineString before SQL", async () => {
    const { pool, calls } = makeMockPool({ crossingRows: [] });
    const svc = new LandQueryService(pool, silentLogger);
    await svc.checkRouteLand([
      { latitude: 20, longitude: 179.5 },
      { latitude: 22, longitude: -179.5 },
    ]);
    const routeCall = calls.find((c) => /route_crosses_land/.test(c.sql));
    expect(routeCall).toBeDefined();
    const geojson = JSON.parse(String(routeCall!.params![0]));
    expect(geojson.type).toBe("MultiLineString");
    expect(geojson.coordinates).toHaveLength(2);
    expect(geojson.coordinates[0][1]).toEqual([180, 21]);
    expect(geojson.coordinates[1][0]).toEqual([-180, 21]);
  });

  it("reports endpoints on land from the point-in-polygon probe", async () => {
    const { pool } = makeMockPool({
      crossingRows: [],
      endpointRow: { departure_on_land: true, destination_on_land: false },
    });
    const svc = new LandQueryService(pool, silentLogger);
    const result = await svc.checkRouteLand(route);
    expect(result.endpointsOnLand).toEqual({
      departure: true,
      destination: false,
    });
  });

  it("endpoint probe failure is non-fatal: crossing result survives, endpoints omitted", async () => {
    const { pool } = makeMockPool({
      crossingRows: [
        {
          segment_index: 0,
          crossing_length_nm: 2,
          sample_lat: 40,
          sample_lon: -74,
        },
      ],
      failOn: "endpoint",
    });
    const svc = new LandQueryService(pool, silentLogger);
    const result = await svc.checkRouteLand(route);
    expect(result.status).toBe("crossing");
    expect(result.endpointsOnLand).toBeUndefined();
  });

  it("SQL error ⇒ 'unchecked' with reason and ROLLBACK — NEVER throws, NEVER 'clear'", async () => {
    const { pool, calls, client } = makeMockPool({ failOn: "route" });
    const svc = new LandQueryService(pool, silentLogger);
    const result = await svc.checkRouteLand(route);
    expect(result.status).toBe("unchecked");
    expect(result.reason).toContain("land_polygons");
    expect(result.crossings).toEqual([]);
    expect(calls.map((c) => c.sql)).toContain("ROLLBACK");
    expect(client.release).toHaveBeenCalled();
  });

  it("connection failure ⇒ 'unchecked', never an unhandled rejection", async () => {
    const { pool } = makeMockPool({ failOn: "connect" });
    const svc = new LandQueryService(pool, silentLogger);
    const result = await svc.checkRouteLand(route);
    expect(result.status).toBe("unchecked");
    expect(result.reason).toBe("ECONNREFUSED");
  });

  it("no pool configured ⇒ 'unchecked' (database_not_configured)", async () => {
    const svc = new LandQueryService(null, silentLogger);
    const result = await svc.checkRouteLand(route);
    expect(result.status).toBe("unchecked");
    expect(result.reason).toBe("database_not_configured");
  });

  it("fewer than 2 usable waypoints ⇒ 'unchecked' (insufficient geometry)", async () => {
    const { pool } = makeMockPool({});
    const svc = new LandQueryService(pool, silentLogger);
    const result = await svc.checkRouteLand([{ latitude: 40, longitude: -74 }]);
    expect(result.status).toBe("unchecked");
    expect(result.reason).toBe("insufficient_route_geometry");
  });
});
