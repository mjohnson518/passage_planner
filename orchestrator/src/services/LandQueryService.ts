/**
 * LandQueryService — server-side land-crossing detection for planned routes.
 *
 * Calls the `public.route_crosses_land` SQL function (migration 026) which
 * segmentizes the route on the geography type (great-circle chunks) and
 * intersects it against Natural Earth land polygons, returning one row per
 * contiguous crossing with a geodesic length and a representative point.
 *
 * Structure mirrors agents/safety/src/services/HazardQueryService.ts, but
 * this service lives in the orchestrator and REUSES the orchestrator's
 * existing pg pool (SimpleOrchestrator.this.postgres) — never a second pool.
 *
 * SAFETY CONTRACT: this method NEVER throws and NEVER fabricates a 'clear'.
 * Any error, timeout, or missing table degrades to status:'unchecked' with a
 * reason. 'unchecked' ≠ 'clear' — the caller (classifyLandCheck) surfaces a
 * loud "verify against official charts" warning for unchecked routes, while
 * a genuine empty result means the tested track touched no land polygon.
 */
import { Pool, PoolClient } from 'pg';
import { Logger } from 'pino';
import {
  buildLandCheckGeometry,
  type LandCheckResult,
  type LandCrossing,
} from './planning-helpers';

const DEFAULT_TIMEOUT_MS = 5000;
const DATASET_PROBE_TTL_MS = 60_000;

export interface LandQueryOptions {
  /** Per-query DB timeout in ms. Default 5000. */
  timeoutMs?: number;
}

export class LandQueryService {
  private datasetLoadedCache: { loaded: boolean; checkedAt: number } | null = null;

  constructor(
    /** The orchestrator's shared pool; null when DATABASE_URL is unset. */
    private readonly pool: Pool | null,
    private readonly logger: Logger,
  ) {}

  /**
   * Probes whether public.land_polygons has been seeded. Cached for 60s.
   * Used both by /ready and by checkRouteLand so an unseeded table can NEVER
   * silently return 'clear' (fail-closed life-safety invariant).
   */
  async isDatasetLoaded(timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<boolean> {
    if (!this.pool) return false;
    if (
      this.datasetLoadedCache &&
      Date.now() - this.datasetLoadedCache.checkedAt < DATASET_PROBE_TTL_MS
    ) {
      return this.datasetLoadedCache.loaded;
    }
    let client: PoolClient | undefined;
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
      const { rows } = await client.query(
        `SELECT EXISTS (SELECT 1 FROM public.land_polygons LIMIT 1) AS loaded`,
      );
      await client.query('COMMIT');
      const loaded = Boolean(rows[0]?.loaded);
      this.datasetLoadedCache = { loaded, checkedAt: Date.now() };
      return loaded;
    } catch (error) {
      if (client) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* ignore */
        }
      }
      this.logger.warn({ error }, 'LandQueryService: land_polygons existence probe failed');
      return false;
    } finally {
      if (client) client.release();
    }
  }

  async checkRouteLand(
    waypoints: Array<{
      latitude: number;
      longitude: number;
      /** Leg from this point to the next is a marked gateway (canal) transit —
       * exempt from the crossing test (see buildLandCheckGeometry). */
      gatewayTransitNext?: boolean | string;
    }>,
    opts: LandQueryOptions = {},
  ): Promise<LandCheckResult> {
    const unchecked = (reason: string): LandCheckResult => ({
      status: 'unchecked',
      crossings: [],
      totalCrossingNm: 0,
      reason,
    });

    if (!this.pool) {
      this.logger.warn(
        'LandQueryService: no database pool — land check skipped (unchecked, NOT clear)',
      );
      return unchecked('database_not_configured');
    }

    // GeoJSON is [lon, lat]; legs jumping >180° of longitude are split at the
    // antimeridian into a MultiLineString (with interpolated latitude at ±180)
    // so the planar intersection never tests a false track across the world.
    const geometry = buildLandCheckGeometry(waypoints);
    if (!geometry) {
      return unchecked('insufficient_route_geometry');
    }

    const timeoutMs = Math.max(1, Math.floor(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS));

    // Fail closed when land_polygons table has not been seeded yet — an empty
    // table returning 0 intersections MUST be 'unchecked', NEVER 'clear'.
    const datasetLoaded = await this.isDatasetLoaded(timeoutMs);
    if (!datasetLoaded) {
      this.logger.error(
        "LandQueryService: public.land_polygons is empty or unreadable — degrading to 'unchecked' (run scripts/load-land-polygons.mjs)",
      );
      return unchecked('land_dataset_not_loaded');
    }

    // pool.connect() INSIDE the try — a connection failure must degrade to
    // 'unchecked', never reject unhandled (an unhandled rejection triggers
    // process.exit(1) in index.ts and takes the orchestrator down mid-plan).
    let client: PoolClient | undefined;
    try {
      client = await this.pool.connect();
      // SET LOCAL only applies inside a transaction block; outside one
      // PostgreSQL ignores it with a warning and the timeout is never real.
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);

      const { rows } = await client.query(
        `SELECT segment_index, crossing_length_nm, sample_lat, sample_lon
           FROM public.route_crosses_land($1)`,
        [JSON.stringify(geometry)],
      );

      await client.query('COMMIT');

      const crossings: LandCrossing[] = rows.map((r: any) => ({
        segmentIndex: Number(r.segment_index),
        lengthNm: Number(r.crossing_length_nm),
        lat: Number(r.sample_lat),
        lon: Number(r.sample_lon),
      }));
      const totalCrossingNm = crossings.reduce(
        (sum, c) => sum + (Number.isFinite(c.lengthNm) ? c.lengthNm : 0),
        0,
      );

      const result: LandCheckResult = {
        status: crossings.length > 0 ? 'crossing' : 'clear',
        crossings,
        totalCrossingNm,
      };

      // Cheap endpoint-on-land probe (point-in-polygon on the route's first
      // and last coordinates). Best-effort: its own transaction + catch so a
      // failure here can never degrade a successful crossing check.
      const endpoints = await this.checkEndpointsOnLand(client, waypoints, timeoutMs);
      if (endpoints) {
        result.endpointsOnLand = endpoints;
      }

      return result;
    } catch (error) {
      // Roll back so a timed-out/failed transaction doesn't leak into the
      // pooled connection's next use.
      if (client) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* connection already broken — release() below discards it */
        }
      }
      const reason = error instanceof Error ? error.message : 'unknown_db_error';
      this.logger.error(
        { error, waypointCount: waypoints?.length ?? 0 },
        "LandQueryService: land-crossing query failed — degrading to 'unchecked' (never 'clear')",
      );
      return unchecked(reason);
    } finally {
      if (client) client.release();
    }
  }

  /**
   * Point-in-polygon test for the route's endpoints. Returns undefined on any
   * failure — endpoint findings are advisory warnings only and must never
   * block or degrade the main crossing result.
   */
  private async checkEndpointsOnLand(
    client: PoolClient,
    waypoints: Array<{ latitude: number; longitude: number }>,
    timeoutMs: number,
  ): Promise<{ departure: boolean; destination: boolean } | undefined> {
    const departure = waypoints[0];
    const destination = waypoints[waypoints.length - 1];
    if (
      !Number.isFinite(departure?.latitude) ||
      !Number.isFinite(departure?.longitude) ||
      !Number.isFinite(destination?.latitude) ||
      !Number.isFinite(destination?.longitude)
    ) {
      return undefined;
    }
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
      const { rows } = await client.query(
        `SELECT
           EXISTS(
             SELECT 1 FROM public.land_polygons
              WHERE ST_Intersects(
                geom, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography)
           ) AS departure_on_land,
           EXISTS(
             SELECT 1 FROM public.land_polygons
              WHERE ST_Intersects(
                geom, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography)
           ) AS destination_on_land`,
        [departure.longitude, departure.latitude, destination.longitude, destination.latitude],
      );
      await client.query('COMMIT');
      return {
        departure: rows[0]?.departure_on_land === true,
        destination: rows[0]?.destination_on_land === true,
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* connection already broken */
      }
      this.logger.warn(
        { error },
        'LandQueryService: endpoint-on-land probe failed — omitting endpoint warnings',
      );
      return undefined;
    }
  }
}
