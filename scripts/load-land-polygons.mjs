#!/usr/bin/env node
/**
 * load-land-polygons.mjs — populate public.land_polygons (migration 026)
 * with Natural Earth land masses for route_crosses_land() detection.
 *
 * Usage:
 *   DATABASE_URL=postgresql://admin:****@localhost:5432/passage_planner \
 *     node scripts/load-land-polygons.mjs
 *
 * Environment:
 *   DATABASE_URL   (required) PostgreSQL connection string. The target DB
 *                  must already have migration 026_land_polygons.sql applied.
 *   LAND_GEOJSON   (optional) path to a pre-downloaded ne_10m_land.geojson /
 *                  ne_50m_land.geojson — skips the network fetch (air-gapped
 *                  or repeat runs).
 *
 * Behavior:
 *   - Downloads Natural Earth 1:10m land (public domain) as GeoJSON; falls
 *     back to the coarser 1:50m variant with a LOUD warning if 10m fails.
 *   - Streams the download to a temp file, reports byte size + feature count.
 *   - dataset_version = '<dataset>_v<sha256[0..12]>' of the file, so reruns
 *     of identical data are no-ops-with-replacement and audits can pin the
 *     exact coastline snapshot.
 *   - Idempotent: deletes prior rows for the same dataset family
 *     (ne_10m_% / ne_50m_%) before inserting, so stale snapshots can never
 *     double-count in route_crosses_land().
 *   - Per feature: ST_Subdivide(ST_MakeValid(...), 256) — subdivision runs on
 *     geometry (ST_Subdivide is geometry-only), rows are stored ::geography.
 *   - Batched transactions, progress log every 500 features.
 *
 * No new dependencies: uses the repo's existing `pg` package and Node >= 18
 * global fetch.
 */

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';

const NE_BASE =
  'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson';
const PRIMARY = { name: 'ne_10m', url: `${NE_BASE}/ne_10m_land.geojson` };
const FALLBACK = { name: 'ne_50m', url: `${NE_BASE}/ne_50m_land.geojson` };

const BATCH_SIZE = 50; // features per transaction (big features subdivide into many rows)
const PROGRESS_EVERY = 500;
const MAX_SUBDIVIDE_VERTICES = 256; // per migration 026 / plan §2.3

function log(msg) {
  process.stdout.write(`[load-land-polygons] ${msg}\n`);
}
function warn(msg) {
  process.stderr.write(`[load-land-polygons] WARNING: ${msg}\n`);
}
function fail(msg) {
  process.stderr.write(`[load-land-polygons] ERROR: ${msg}\n`);
  process.exit(1);
}

async function downloadToTemp(url, label) {
  const dir = await mkdtemp(join(tmpdir(), 'land-polygons-'));
  const dest = join(dir, `${label}_land.geojson`);
  log(`downloading ${url} ...`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
  }
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
  const { size } = await stat(dest);
  if (size < 1024) {
    throw new Error(`suspiciously small download (${size} bytes) from ${url}`);
  }
  log(`downloaded ${size.toLocaleString()} bytes -> ${dest}`);
  return dest;
}

async function acquireGeojson() {
  const override = process.env.LAND_GEOJSON;
  if (override) {
    log(`using local file from LAND_GEOJSON: ${override}`);
    const name = override.includes('50m') ? FALLBACK.name : PRIMARY.name;
    return { path: override, dataset: name };
  }
  try {
    return { path: await downloadToTemp(PRIMARY.url, PRIMARY.name), dataset: PRIMARY.name };
  } catch (err) {
    warn(`1:10m download failed (${err.message}).`);
    warn('FALLING BACK TO 1:50m LAND — coarser coastline (±5-10 km fidelity).');
    warn('Headland-clip warnings will be less precise; re-run with 10m when possible.');
    return { path: await downloadToTemp(FALLBACK.url, FALLBACK.name), dataset: FALLBACK.name };
  }
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    fail('DATABASE_URL is required (see usage header).');
  }

  const { path: geojsonPath, dataset } = await acquireGeojson();

  const raw = await readFile(geojsonPath, 'utf8');
  if (raw.length === 0) {
    fail(`file ${geojsonPath} is empty (0 bytes) — aborting.`);
  }
  const sha = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  const datasetVersion = `${dataset}_v${sha}`;

  let collection;
  try {
    collection = JSON.parse(raw);
  } catch (err) {
    fail(`invalid JSON in ${geojsonPath}: ${err.message}`);
  }
  const features = (collection.features ?? []).filter(
    (f) => f && f.geometry && (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon')
  );
  if (features.length === 0) {
    fail('no Polygon/MultiPolygon features found — wrong file?');
  }
  log(`dataset ${datasetVersion}: ${features.length.toLocaleString()} land features, ${raw.length.toLocaleString()} bytes`);

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const startedAt = Date.now();

  try {
    // Idempotency: replace ALL prior Natural Earth land snapshots so two
    // versions can never coexist and double-count crossings.
    const del = await client.query(
      `DELETE FROM public.land_polygons
        WHERE dataset_version = $1
           OR dataset_version LIKE 'ne_10m_%'
           OR dataset_version LIKE 'ne_50m_%'`,
      [datasetVersion]
    );
    if (del.rowCount > 0) {
      log(`deleted ${del.rowCount.toLocaleString()} rows from prior load(s)`);
    }

    // ST_Subdivide is geometry-only: parse GeoJSON -> make valid -> keep
    // polygonal parts -> subdivide to <=256 vertices -> store as
    // MULTIPOLYGON geography. Dimension filter drops any point/line debris
    // ST_MakeValid can emit.
    const insertSql = `
      INSERT INTO public.land_polygons (dataset_version, geom)
      SELECT $1, ST_Multi(sub.piece)::geography
        FROM (
          SELECT ST_Subdivide(
                   ST_CollectionExtract(
                     ST_MakeValid(
                       ST_SetSRID(ST_GeomFromGeoJSON($2::text), 4326)
                     ),
                     3
                   ),
                   ${MAX_SUBDIVIDE_VERTICES}
                 ) AS piece
        ) sub
       WHERE ST_Dimension(sub.piece) = 2
         AND NOT ST_IsEmpty(sub.piece)`;

    let inserted = 0;
    for (let i = 0; i < features.length; i += BATCH_SIZE) {
      const batch = features.slice(i, i + BATCH_SIZE);
      await client.query('BEGIN');
      try {
        for (const feature of batch) {
          const res = await client.query(insertSql, [
            datasetVersion,
            JSON.stringify(feature.geometry),
          ]);
          inserted += res.rowCount;
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`batch starting at feature ${i} failed: ${err.message}`);
      }
      const done = Math.min(i + BATCH_SIZE, features.length);
      if (done % PROGRESS_EVERY < BATCH_SIZE || done === features.length) {
        log(`progress: ${done.toLocaleString()}/${features.length.toLocaleString()} features -> ${inserted.toLocaleString()} subdivided rows`);
      }
    }

    const { rows } = await client.query(
      'SELECT COUNT(*)::bigint AS n FROM public.land_polygons WHERE dataset_version = $1',
      [datasetVersion]
    );
    const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
    log(`DONE: ${Number(rows[0].n).toLocaleString()} rows for ${datasetVersion} in ${secs}s`);
  } finally {
    await client.end();
  }
}

main().catch((err) => fail(err.stack ?? String(err)));
