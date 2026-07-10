#!/usr/bin/env node
/**
 * build-nav-grid.mjs — build the offline navigable-water grid artifact used
 * by the maritime A* router (OCEAN_ROUTING_REMEDIATION_PLAN §2.3 layer 3,
 * pulled forward by the 2026-07-10 resequencing note).
 *
 * Reads public.land_polygons (migration 026, loaded by
 * scripts/load-land-polygons.mjs) and public.maritime_gateways (migration
 * 026b) and emits a self-contained artifact pair under
 * agents/route/src/data/ so the router needs NO database access at runtime:
 *
 *   nav-grid-v1.bin        global 0.25-degree land-fraction grid (~1.0 MB)
 *   nav-grid-v1.meta.json  dataset version, dims, sha256, gateway portals
 *
 * ── ARTIFACT FORMAT (nav-grid-v1.bin, all integers little-endian) ─────────
 *   offset  0  4 bytes  magic 'NAVG' (ASCII)
 *   offset  4  u8       format version = 1
 *   offset  5  u16      resolution in millidegrees = 250 (0.25 deg cells)
 *   offset  7  u16      width  = 1440 (longitude cells)
 *   offset  9  u16      height =  720 (latitude cells)
 *   offset 11  5 bytes  reserved (zero)
 *   offset 16  width*height u8 cells, row-major starting at lat -90:
 *              row j covers latitude  [-90  + j*0.25, -90  + (j+1)*0.25)
 *              col i covers longitude [-180 + i*0.25, -180 + (i+1)*0.25)
 *              (longitude domain [-180, 180); col 0 adjoins col width-1 —
 *              the router's wraparound topology, plan §2.3)
 *
 *   Cell values (quantized landFraction = land area / cell area, geodesic):
 *     0        no land intersects the cell (open water)
 *     1..254   partial land: round(fraction*255) clamped to [1, 254] so ANY
 *              land presence is nonzero and ONLY 100%-land cells read 255.
 *              A <255 cell therefore contains navigable water at NE-10m
 *              fidelity — this is what keeps straits (Gibraltar, Dover)
 *              passable at 0.25 deg resolution.
 *     255      fully land (impassable; canals through it are expressed as
 *              gateway edges from the meta json, never grid cells)
 * ──────────────────────────────────────────────────────────────────────────
 *
 * Usage:
 *   DATABASE_URL=postgresql://admin:****@localhost:5432/passage_planner \
 *     node scripts/build-nav-grid.mjs            # build + sanity-verify
 *   node scripts/build-nav-grid.mjs --verify-only # probe existing artifact
 *
 * The land-fraction pass is ONE set-based SQL query (generate_series cells
 * joined laterally against land_polygons via its GIST index) — expect a few
 * minutes; timing is reported. No per-cell round-trips from JS.
 *
 * Exit codes: 0 = built (or verified) and all sanity probes pass; 1 = any
 * failure. Sanity probes are fail-loud on purpose — a grid that blocks the
 * Strait of Gibraltar or opens the Panama isthmus must never ship.
 *
 * No new dependencies: uses the repo's existing `pg` package.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(REPO_ROOT, 'agents', 'route', 'src', 'data');
const BIN_PATH = join(OUT_DIR, 'nav-grid-v1.bin');
const META_PATH = join(OUT_DIR, 'nav-grid-v1.meta.json');

const MAGIC = 'NAVG';
const FORMAT_VERSION = 1;
const RESOLUTION_DEG = 0.25;
const RESOLUTION_MILLIDEG = 250;
const WIDTH = 1440; // 360 / 0.25
const HEIGHT = 720; // 180 / 0.25
const HEADER_BYTES = 16;

function log(msg) {
  process.stdout.write(`[build-nav-grid] ${msg}\n`);
}
function fail(msg) {
  process.stderr.write(`[build-nav-grid] ERROR: ${msg}\n`);
  process.exit(1);
}

/** Quantize landFraction [0..1] to the u8 encoding documented above. */
function quantize(frac) {
  if (!(frac > 0)) return 0;
  // Overlapping source polygons could nudge a sum fractionally past 1; treat
  // >=1 as fully land (NE land features do not meaningfully overlap).
  if (frac >= 1) return 255;
  return Math.min(254, Math.max(1, Math.round(frac * 255)));
}

/** Grid indices for a lat/lon probe (row-major from lat -90, lon -180). */
function cellIndex(lat, lon) {
  const j = Math.min(HEIGHT - 1, Math.max(0, Math.floor((lat + 90) / RESOLUTION_DEG)));
  const i = Math.min(WIDTH - 1, Math.max(0, Math.floor((lon + 180) / RESOLUTION_DEG)));
  return { i, j, offset: HEADER_BYTES + j * WIDTH + i };
}

// Sanity probes (task/plan-mandated): a grid failing ANY of these is wrong
// and must not ship — e.g. Gibraltar reading 255 would sever the
// Mediterranean from the Atlantic for every route.
const SANITY_PROBES = [
  { name: 'mid-Atlantic 25N 45W', lat: 25, lon: -45, ok: (v) => v === 0, expect: '0 (open water)' },
  { name: 'Kansas 39N 98W', lat: 39, lon: -98, ok: (v) => v === 255, expect: '255 (fully land)' },
  { name: 'Strait of Gibraltar 35.95N 5.6W', lat: 35.95, lon: -5.6, ok: (v) => v >= 1 && v <= 254, expect: '1..254 (mixed — MUST be passable)' },
  { name: 'Panama isthmus 9.1N 79.7W', lat: 9.1, lon: -79.7, ok: (v) => v >= 250, expect: '>=250 (blocked, needs gateway)' },
  { name: 'Dover Strait 51.0N 1.4E', lat: 51.0, lon: 1.4, ok: (v) => v <= 254, expect: '<=254 (mixed/water)' },
  { name: 'Cape Ann 42.6N 70.6W', lat: 42.6, lon: -70.6, ok: (v) => v >= 1 && v <= 254, expect: '1..254 (mixed)' },
];

function runSanityProbes(artifact) {
  let allOk = true;
  for (const probe of SANITY_PROBES) {
    const { i, j, offset } = cellIndex(probe.lat, probe.lon);
    const value = artifact[offset];
    const pass = probe.ok(value);
    allOk &&= pass;
    log(`sanity ${pass ? 'PASS' : 'FAIL'}: ${probe.name} -> cell(${i},${j}) = ${value} (expected ${probe.expect})`);
  }
  return allOk;
}

function parseHeader(artifact) {
  if (artifact.length < HEADER_BYTES) fail('artifact shorter than 16-byte header');
  const magic = artifact.toString('ascii', 0, 4);
  const version = artifact.readUInt8(4);
  const resMillideg = artifact.readUInt16LE(5);
  const width = artifact.readUInt16LE(7);
  const height = artifact.readUInt16LE(9);
  if (magic !== MAGIC) fail(`bad magic '${magic}' (expected '${MAGIC}')`);
  if (version !== FORMAT_VERSION) fail(`unsupported format version ${version}`);
  if (resMillideg !== RESOLUTION_MILLIDEG || width !== WIDTH || height !== HEIGHT) {
    fail(`unexpected geometry: res=${resMillideg} width=${width} height=${height}`);
  }
  if (artifact.length !== HEADER_BYTES + width * height) {
    fail(`artifact length ${artifact.length} != ${HEADER_BYTES + width * height}`);
  }
}

async function verifyOnly() {
  log(`verifying existing artifact ${BIN_PATH}`);
  const artifact = await readFile(BIN_PATH);
  parseHeader(artifact);
  const sha256 = createHash('sha256').update(artifact).digest('hex');
  log(`artifact ${artifact.length.toLocaleString()} bytes, sha256 ${sha256}`);
  if (!runSanityProbes(artifact)) fail('sanity probes FAILED — artifact must not ship.');
  log('all sanity probes passed.');
}

async function build() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) fail('DATABASE_URL is required (see usage header).');

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    // Pin the exact coastline snapshot; refuse mixed/empty datasets — the
    // artifact must be attributable to ONE land_polygons load.
    const dsRes = await client.query(
      'SELECT DISTINCT dataset_version FROM public.land_polygons ORDER BY 1'
    );
    if (dsRes.rows.length === 0) fail('land_polygons is empty — run scripts/load-land-polygons.mjs first.');
    if (dsRes.rows.length > 1) {
      fail(`land_polygons holds ${dsRes.rows.length} dataset versions (${dsRes.rows.map((r) => r.dataset_version).join(', ')}) — refusing ambiguous build.`);
    }
    const datasetVersion = dsRes.rows[0].dataset_version;

    const { rows: nowRows } = await client.query('SELECT now() AS db_now');
    const builtAt = nowRows[0].db_now.toISOString();

    const gwRes = await client.query(
      `SELECT key, name, kind, entrance_lat, entrance_lon, exit_lat, exit_lon,
              max_draft_m, transit_nm, notes
         FROM public.maritime_gateways
        ORDER BY key`
    );
    if (gwRes.rows.length === 0) {
      fail('maritime_gateways is empty — apply migration 026b first (its seed is required so the router can thread canals).');
    }
    const gateways = gwRes.rows.map((r) => ({
      key: r.key,
      name: r.name,
      kind: r.kind,
      entrance: { lat: r.entrance_lat, lon: r.entrance_lon },
      exit: { lat: r.exit_lat, lon: r.exit_lon },
      maxDraftM: r.max_draft_m,
      transitNm: r.transit_nm,
      notes: r.notes,
    }));
    log(`dataset ${datasetVersion}; ${gateways.length} gateways (${gateways.map((g) => g.key).join(', ')})`);

    // ONE set-based pass: every 0.25-degree cell envelope, GIST-joined
    // against the subdivided land polygons; landFraction = geodesic area of
    // (cell ∩ land) / geodesic cell area. Cells with no land never appear in
    // the result (inner join) — the grid buffer defaults them to 0 — so only
    // the ~30% land-touching cells pay the intersection cost or the wire
    // transfer. Benchmark: 8 Mediterranean-latitude rows ~2.4 s => full
    // globe a few minutes.
    //
    // The intersection itself runs in PLANAR 4326 (l.geom::geometry), with
    // only the AREAS taken geodesically (::geography). Two reasons:
    //   1. Correctness of the toolchain: geography ST_Intersection reprojects
    //      through _ST_BestSRID, and reprojection does not preserve validity —
    //      Antarctic rows turn self-intersecting in polar stereographic and
    //      GEOS throws TopologyException (observed on this exact dataset).
    //      The loader's ST_MakeValid ran in 4326, so validity is guaranteed
    //      exactly where the planar intersection needs it.
    //   2. Fidelity: Natural Earth edges are defined as straight lines in
    //      lat/lon, so planar clipping follows the dataset's own edge
    //      semantics; at 0.25-degree cell size the geodesic-vs-planar edge
    //      difference is metres — far below NE-10m's own ±1-2 km fidelity.
    // The join predicate stays in geography so the GIST index on land_polygons
    // is used as-is.
    log(`computing land fractions for ${WIDTH}x${HEIGHT} cells (single SQL pass — expect a few minutes)...`);
    const started = Date.now();
    const gridRes = await client.query({
      text: `
        WITH cells AS (
          SELECT gx, gy,
                 ST_MakeEnvelope(
                   -180 + gx * $2::double precision,
                   -90  + gy * $2::double precision,
                   -180 + (gx + 1) * $2::double precision,
                   -90  + (gy + 1) * $2::double precision,
                   4326
                 ) AS cell
          FROM generate_series(0, $3::int - 1) gx,
               generate_series(0, $4::int - 1) gy
        )
        SELECT c.gx, c.gy,
               SUM(ST_Area(ST_Intersection(c.cell, l.geom::geometry)::geography))
                 / ST_Area(c.cell::geography) AS land_fraction
          FROM cells c
          JOIN public.land_polygons l
            ON l.dataset_version = $1
           AND ST_Intersects(l.geom, c.cell::geography)
         GROUP BY c.gx, c.gy, c.cell`,
      values: [datasetVersion, RESOLUTION_DEG, WIDTH, HEIGHT],
    });
    const passSecs = ((Date.now() - started) / 1000).toFixed(1);
    log(`SQL pass done in ${passSecs}s: ${gridRes.rowCount.toLocaleString()} land-touching cells of ${(WIDTH * HEIGHT).toLocaleString()}`);

    const artifact = Buffer.alloc(HEADER_BYTES + WIDTH * HEIGHT, 0);
    artifact.write(MAGIC, 0, 'ascii');
    artifact.writeUInt8(FORMAT_VERSION, 4);
    artifact.writeUInt16LE(RESOLUTION_MILLIDEG, 5);
    artifact.writeUInt16LE(WIDTH, 7);
    artifact.writeUInt16LE(HEIGHT, 9);
    // bytes 11..15 reserved, already zero

    let landCells = 0;
    let mixedCells = 0;
    for (const row of gridRes.rows) {
      const v = quantize(row.land_fraction);
      artifact[HEADER_BYTES + row.gy * WIDTH + row.gx] = v;
      if (v === 255) landCells += 1;
      else if (v > 0) mixedCells += 1;
    }
    const waterCells = WIDTH * HEIGHT - landCells - mixedCells;
    log(`cells: ${waterCells.toLocaleString()} open water / ${mixedCells.toLocaleString()} mixed / ${landCells.toLocaleString()} fully land`);

    const sha256 = createHash('sha256').update(artifact).digest('hex');
    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(BIN_PATH, artifact);
    log(`wrote ${BIN_PATH} (${artifact.length.toLocaleString()} bytes, sha256 ${sha256})`);

    const meta = {
      datasetVersion,
      builtAt,
      resolution: RESOLUTION_DEG,
      dims: { width: WIDTH, height: HEIGHT },
      sha256,
      gateways,
    };
    await writeFile(META_PATH, `${JSON.stringify(meta, null, 2)}\n`);
    log(`wrote ${META_PATH}`);

    if (!runSanityProbes(artifact)) {
      fail('sanity probes FAILED — the artifact was written for inspection but MUST NOT ship.');
    }
    log('all sanity probes passed.');
  } finally {
    await client.end();
  }
}

const main = process.argv.includes('--verify-only') ? verifyOnly : build;
main().catch((err) => fail(err.stack ?? String(err)));
