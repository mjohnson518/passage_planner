import pino, { Logger } from "pino";
import {
  BLOCKED_THRESHOLD,
  Gateway,
  NavGridData,
  cellCenterOf,
  landFractionOf,
  latLonToCellOf,
  navGrid,
} from "./nav-grid";

/**
 * Maritime A* router — finds a water-only route between two points on the
 * nav-grid artifact (0.25 deg global land-fraction grid).
 *
 * PRODUCT DIRECTIVE: a sailor must never see ROUTE_INFEASIBLE for a normal
 * request. This router rounds headlands and threads canals automatically;
 * failure is reserved for endpoints genuinely far inland and for rare
 * internal errors (both reported via `failed`, decided by the caller).
 *
 * Design notes (SAFETY + performance):
 * - 16-connectivity (8 king + 8 knight moves) for smoother diagonals.
 * - Longitude index WRAPS (circumnavigation is routable); latitude is
 *   clamped and cells with |center lat| > 85 deg are masked non-navigable.
 * - Edge cost = great-circle distance x (1 + 2*landFraction/255): open water
 *   is cheapest, mixed coastal cells are passable but discouraged, cells
 *   >= BLOCKED_THRESHOLD (250) are impassable.
 * - Heuristic = great-circle distance to goal (shorter arc — haversine is
 *   periodic in dLon, so the wraparound arc is handled naturally). Every
 *   edge multiplier is >= 1, so the heuristic is admissible.
 * - Typed arrays (Float32Array/Int32Array/Uint8Array) over the ~1M-cell
 *   domain + binary heap: open-ocean searches complete in tens of ms.
 * - Gateways (Panama/Suez/Kiel from `maritime_gateways` via the grid meta)
 *   are injected as bidirectional edges entrance<->exit at true transit
 *   distance; a vessel with draft > maxDraftM does not get the edge.
 */

export interface WaterRoutePoint {
  lat: number;
  lon: number;
}

export interface WaterRouteOptions {
  /** Vessel draft in metres — filters gateway edges (unknown = all allowed). */
  draftM?: number;
  /** Override grid (unit tests inject small synthetic grids). */
  grid?: NavGridData;
  /** A* expansion budget before giving up (guards worst-case latency). */
  maxExpansions?: number;
  /** Douglas-Peucker simplification tolerance in nm (default 8 — oceanic).
   * FIXED for the whole simplification: it is never widened to satisfy the
   * waypoint cap (the cap follows the route instead — see maxWaypoints). */
  simplifyToleranceNm?: number;
  /** Max waypoints returned per leg. Default scales with the routed leg:
   * max(60, ceil(legDistanceNm / 100)), hard-capped at 300 — a G9-class
   * >7000 nm coastal-heavy leg gets the turn points it needs instead of a
   * corner-cut 60-point degradation. Logged when hit. */
  maxWaypoints?: number;
  /** RETRY LADDER (findWaterRouteResilient) — mask cells whose center lat is
   * above this many degrees NORTH. Clamped to the 80 deg polar mask, so it
   * can only TIGHTEN the search domain, never widen it. */
  maxNorthLatDeg?: number;
  /** As maxNorthLatDeg for the SOUTHERN hemisphere: positive degrees south
   * (e.g. 55 masks cells below 55 S). Clamped to the 80 deg polar mask. */
  maxSouthLatDeg?: number;
  logger?: Logger;
}

export interface WaterRouteResult {
  waypoints: WaterRoutePoint[];
  distanceNm: number;
  snappedStart?: WaterRoutePoint;
  snappedEnd?: WaterRoutePoint;
  usedGateways: string[];
  /**
   * Gateway transit hops in the RETURNED waypoint list: the leg from
   * waypoints[fromIdx] to waypoints[fromIdx+1] is a canal/strait transit
   * (portals are forced anchors, so they always survive simplification).
   * Callers use this to mark the hop so the land check can exempt the
   * designed transit (a canal crossing IS land on the NE-10m polygons) and
   * so no interpolated waypoints are placed mid-isthmus.
   */
  gatewayLegs?: Array<{ fromIdx: number; key: string }>;
  /**
   * Maximum |latitude| in degrees over the returned waypoints (set on every
   * successful result). The SafetyAgent keys its high-latitude / seasonal-ice
   * advisory on this — routes above ~60N / below ~55S carry ice risk the
   * land-fraction grid cannot see.
   */
  maxAbsLatDeg?: number;
  /**
   * Structured worst crossing when `failed` is blocked-crossing — the retry
   * ladder (findWaterRouteResilient) uses its latitude to decide which
   * hemisphere to cap on the next attempt.
   */
  blockedCrossing?: BlockedCrossing;
  failed?: string;
}

export const ROUTER_FAILURES = {
  notLoaded: "nav-grid-not-loaded",
  noWaterNearEndpoint: "no-navigable-water-near-endpoint",
  noPath: "no-water-path-found",
  budgetExceeded: "search-budget-exceeded",
  /** Simplified polyline still crossed land after repair — the failed string
   * is prefixed with this code and names the worst crossing's lat/lon. */
  blockedCrossing: "blocked-crossing",
} as const;

const EARTH_RADIUS_NM = 3440.065;
/**
 * SAFETY — polar mask: cells with |center lat| above this are non-navigable.
 * The land-fraction grid encodes water, NOT ice: with the mask at 85 deg the
 * router sent a Lisbon→Los Angeles deep-draft route (Panama barred) ACROSS
 * the central Arctic at 84.9 N — permanent pack ice, unnavigable by any
 * vessel. 80 deg blocks the transpolar shortcut while keeping every real
 * port reachable (northernmost civilian port, Longyearbyen, is 78.2 N;
 * Antarctic supply routes reach ~78.5 S). Seasonal ice below 80 deg (e.g.
 * the Northwest Passage) is still not modelled — SafetyAgent territory.
 */
const POLAR_LAT_LIMIT_DEG = 80;
const SNAP_RADIUS_CELLS = 6; // ~90 nm at 0.25 deg cells
const DEFAULT_TOLERANCE_NM = 8;
const DEFAULT_MAX_WAYPOINTS = 60; // floor of the distance-scaled cap
const MAX_WAYPOINTS_HARD_CAP = 300;
const WAYPOINT_CAP_NM_PER_POINT = 100; // one turn point per 100 nm of route
const DEFAULT_MAX_EXPANSIONS = 1_200_000;

/**
 * SAFETY — self-verification of the simplified polyline. Douglas-Peucker at
 * a fixed tolerance can still chord across a blocked cell (a corner cut the
 * raw water-only path rounded). Each returned segment is sampled against the
 * grid at CROSSING_SAMPLE_NM; any contiguous blocked run >= MAX_CROSSING_NM
 * triggers a repair that re-densifies the offending span from the raw path
 * at REPAIR_TOLERANCE_NM. The raw path never crosses blocked cells (corner-
 * cut guards on every A* move), so the repair converges; if it somehow does
 * not, the router FAILS naming the worst crossing rather than returning a
 * route that drives across land.
 */
const CROSSING_SAMPLE_NM = 1;
export const MAX_CROSSING_NM = 5;
const REPAIR_TOLERANCE_NM = 2;
const MIXED_PENALTY = 2; // linear term of the edge multiplier (see mixedFactor)

/**
 * SAFETY — superlinear land-heavy penalty (stint-4 verification finding):
 * with a purely linear mixed-cell cost (max ~3x) the A* coast-hugs through
 * cells that are mostly land (e.g. Salem/Marblehead at 213/255), and the
 * cell-center polyline then crosses real headlands that the authoritative
 * NE-10m polygon check correctly flags (Boston→Portland was ROUTE_INFEASIBLE
 * with a 23.7 nm crossing). The cubic term makes land-heavy cells expensive
 * enough that open water always wins over a headland shortcut, while every
 * cell stays PASSABLE — narrow straits (Gibraltar ≈115 → ~8x) and mandatory
 * harbor cells (endpoint cells are a constant cost for all candidate paths)
 * still work, so no region can become unreachable by this change.
 */
const LAND_HEAVY_PENALTY = 60; // cubic term: + LAND_HEAVY_PENALTY * (frac/255)^3

/** Edge-cost multiplier for a passable cell (frac < NEAR_BLOCKED_THRESHOLD). */
function mixedFactor(frac: number): number {
  const f = frac / 255;
  return 1 + MIXED_PENALTY * f + LAND_HEAVY_PENALTY * f * f * f;
}

/**
 * SAFETY — near-blocked cells: land fraction encodes coverage, NOT water
 * connectivity. A 0.25 deg cell that is 96% land (e.g. the Darién isthmus
 * coast) can contain water on BOTH coasts with no navigable channel between
 * them — treating it as a normal mixed cell lets A* "cross" an isthmus.
 * Cells in [NEAR_BLOCKED_THRESHOLD, BLOCKED_THRESHOLD) therefore cost
 * NEAR_BLOCKED_FACTOR x distance: more than a Cape Horn detour, so they are
 * never used as a shortcut across land, but they remain traversable when
 * they are genuinely the only way in/out (harbor-approach cells like
 * downtown Boston at 246). Verified against the artifact: all gateway
 * portal cells (max Brunsbuettel 221) stay below this threshold.
 */
const NEAR_BLOCKED_THRESHOLD = 240;
const NEAR_BLOCKED_FACTOR = 2000; // one ~15 nm near-blocked hop ≈ 30,000 nm — dearer than ANY real detour

/**
 * 16-connectivity: 8 king moves + 8 knight moves.
 *
 * SAFETY — corner-cut guards: a knight move can jump clean over a
 * one-cell-thick landmass (an isthmus at 0.25 deg is often exactly one
 * blocked cell wide), and a diagonal move can squeeze between two blocked
 * cells touching at a corner. Each move therefore carries `checks` cells:
 *  - diagonal king moves: at least ONE of the two orthogonal cells must be
 *    passable ('any') — there is real water to curve through;
 *  - knight moves: BOTH intermediate cells must be passable ('all') — the
 *    move only smooths a path that plain king moves could already take.
 */
interface NeighborMove {
  di: number; // dLonIdx
  dj: number; // dLatIdx
  checks: ReadonlyArray<readonly [number, number]> | null;
  mode: "any" | "all";
}

function makeMoves(): NeighborMove[] {
  const moves: NeighborMove[] = [];
  // King moves
  for (const [di, dj] of [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
    [-1, -1],
    [-1, 1],
    [1, -1],
    [1, 1],
  ] as const) {
    const diagonal = di !== 0 && dj !== 0;
    moves.push({
      di,
      dj,
      checks: diagonal
        ? [
            [di, 0],
            [0, dj],
          ]
        : null,
      mode: "any",
    });
  }
  // Knight moves: both truncated-half intermediates must be water.
  for (const [di, dj] of [
    [-2, -1],
    [-2, 1],
    [-1, -2],
    [-1, 2],
    [1, -2],
    [1, 2],
    [2, -1],
    [2, 1],
  ] as const) {
    const m1: readonly [number, number] = [
      Math.trunc(di / 2),
      Math.trunc(dj / 2),
    ];
    const m2: readonly [number, number] = [di - m1[0], dj - m1[1]];
    moves.push({ di, dj, checks: [m1, m2], mode: "all" });
  }
  return moves;
}

const NEIGHBOR_MOVES: ReadonlyArray<NeighborMove> = makeMoves();

const defaultLogger: Logger = pino({
  level: process.env.LOG_LEVEL || "info",
  name: "maritime-router",
});

/* ------------------------- spherical helpers ------------------------- */

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/** Great-circle distance in nm (haversine — periodic in dLon, so the
 * shorter arc across the antimeridian is automatic). */
export function greatCircleNm(a: WaterRoutePoint, b: WaterRoutePoint): number {
  const p1 = toRad(a.lat);
  const p2 = toRad(b.lat);
  const sdLat = Math.sin(toRad(b.lat - a.lat) / 2);
  const sdLon = Math.sin(toRad(b.lon - a.lon) / 2);
  const h = sdLat * sdLat + Math.cos(p1) * Math.cos(p2) * sdLon * sdLon;
  return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}

function initialBearingRad(a: WaterRoutePoint, b: WaterRoutePoint): number {
  const p1 = toRad(a.lat);
  const p2 = toRad(b.lat);
  const dLon = toRad(b.lon - a.lon);
  const y = Math.sin(dLon) * Math.cos(p2);
  const x =
    Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dLon);
  return Math.atan2(y, x);
}

/** Cross-track (great-circle) distance of point p from segment a->b, in nm. */
function crossTrackNm(
  p: WaterRoutePoint,
  a: WaterRoutePoint,
  b: WaterRoutePoint,
): number {
  const dANm = greatCircleNm(a, p);
  const dABNm = greatCircleNm(a, b);
  if (dABNm < 1e-9) return dANm;
  const d13 = dANm / EARTH_RADIUS_NM; // angular
  const xt = Math.asin(
    Math.min(
      1,
      Math.max(
        -1,
        Math.sin(d13) *
          Math.sin(initialBearingRad(a, p) - initialBearingRad(a, b)),
      ),
    ),
  );
  // Beyond-segment cases: fall back to endpoint distance so DP never treats a
  // point past the endpoints as "on track".
  const at = Math.acos(
    Math.min(1, Math.max(-1, Math.cos(d13) / Math.max(1e-12, Math.cos(xt)))),
  );
  const alongNm = at * EARTH_RADIUS_NM;
  if (alongNm > dABNm) return greatCircleNm(b, p);
  return Math.abs(xt) * EARTH_RADIUS_NM;
}

function toUnitVec(p: WaterRoutePoint): [number, number, number] {
  const lat = toRad(p.lat);
  const lon = toRad(p.lon);
  const c = Math.cos(lat);
  return [c * Math.cos(lon), c * Math.sin(lon), Math.sin(lat)];
}

/** Point at fraction t (0..1) along the great circle a->b (spherical lerp —
 * exact on the sphere, so long oceanic segments sample correctly and the
 * antimeridian needs no special casing). */
function greatCirclePointAt(
  a: WaterRoutePoint,
  b: WaterRoutePoint,
  t: number,
): WaterRoutePoint {
  const va = toUnitVec(a);
  const vb = toUnitVec(b);
  const dot = Math.min(
    1,
    Math.max(-1, va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2]),
  );
  const omega = Math.acos(dot);
  if (omega < 1e-12) return { ...a };
  const s = Math.sin(omega);
  const ka = Math.sin((1 - t) * omega) / s;
  const kb = Math.sin(t * omega) / s;
  const x = ka * va[0] + kb * vb[0];
  const y = ka * va[1] + kb * vb[1];
  const z = ka * va[2] + kb * vb[2];
  return {
    lat: (Math.atan2(z, Math.hypot(x, y)) * 180) / Math.PI,
    lon: (Math.atan2(y, x) * 180) / Math.PI,
  };
}

/** One segment's worst contiguous blocked-cell run (see worstBlockedCrossing). */
export interface BlockedCrossing {
  /** Approximate contiguous land-crossing length along the segment, in nm. */
  runNm: number;
  /** Midpoint of the crossing run. */
  at: WaterRoutePoint;
  /** Index of the segment's FROM waypoint in the supplied list. */
  fromIdx: number;
}

function segmentWorstRun(
  a: WaterRoutePoint,
  b: WaterRoutePoint,
  grid: NavGridData,
  fromIdx: number,
): BlockedCrossing | null {
  const distNm = greatCircleNm(a, b);
  const steps = Math.max(1, Math.ceil(distNm / CROSSING_SAMPLE_NM));
  const stepNm = distNm / steps;
  let worst: BlockedCrossing | null = null;
  let runStart = -1;
  for (let s = 1; s <= steps - 1; s++) {
    const p = greatCirclePointAt(a, b, s / steps);
    const { latIdx, lonIdx } = latLonToCellOf(grid, p.lat, p.lon);
    const blocked = landFractionOf(grid, latIdx, lonIdx) >= BLOCKED_THRESHOLD;
    if (blocked && runStart < 0) runStart = s;
    if (runStart >= 0 && (!blocked || s === steps - 1)) {
      const runEnd = blocked ? s : s - 1;
      const runNm = (runEnd - runStart + 1) * stepNm;
      if (!worst || runNm > worst.runNm) {
        worst = {
          runNm,
          at: greatCirclePointAt(a, b, (runStart + runEnd) / 2 / steps),
          fromIdx,
        };
      }
      runStart = -1;
    }
  }
  return worst;
}

/**
 * Worst contiguous blocked-cell crossing along a waypoint polyline, sampled
 * at ~1 nm against the grid. Gateway transit hops (waypoint indices in
 * `gatewayFromIdxs`) are exempt — a canal crossing IS land by design.
 * Exported so tests and callers can audit any returned route.
 */
export function worstBlockedCrossing(
  waypoints: WaterRoutePoint[],
  grid: NavGridData,
  gatewayFromIdxs: ReadonlySet<number> = new Set(),
): BlockedCrossing | null {
  let worst: BlockedCrossing | null = null;
  for (let k = 0; k < waypoints.length - 1; k++) {
    if (gatewayFromIdxs.has(k)) continue;
    const c = segmentWorstRun(waypoints[k], waypoints[k + 1], grid, k);
    if (c && (!worst || c.runNm > worst.runNm)) worst = c;
  }
  return worst;
}

/* ----------------------------- min-heap ------------------------------ */

class MinHeap {
  private nodes: number[] = [];
  private costs: number[] = [];

  get size(): number {
    return this.nodes.length;
  }

  push(node: number, cost: number): void {
    const nodes = this.nodes;
    const costs = this.costs;
    let i = nodes.length;
    nodes.push(node);
    costs.push(cost);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (costs[parent] <= costs[i]) break;
      [costs[parent], costs[i]] = [costs[i], costs[parent]];
      [nodes[parent], nodes[i]] = [nodes[i], nodes[parent]];
      i = parent;
    }
  }

  pop(): number {
    const nodes = this.nodes;
    const costs = this.costs;
    const top = nodes[0];
    const lastNode = nodes.pop() as number;
    const lastCost = costs.pop() as number;
    if (nodes.length > 0) {
      nodes[0] = lastNode;
      costs[0] = lastCost;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < nodes.length && costs[l] < costs[m]) m = l;
        if (r < nodes.length && costs[r] < costs[m]) m = r;
        if (m === i) break;
        [costs[m], costs[i]] = [costs[i], costs[m]];
        [nodes[m], nodes[i]] = [nodes[i], nodes[m]];
        i = m;
      }
    }
    return top;
  }
}

/* ------------------------------ router ------------------------------- */

interface GatewayEdge {
  to: number;
  costNm: number;
  key: string;
}

function buildRowTables(
  grid: NavGridData,
  northLimitDeg: number,
  southLimitDeg: number,
): {
  cosLat: Float64Array;
  polar: Uint8Array;
} {
  const cosLat = new Float64Array(grid.height);
  const polar = new Uint8Array(grid.height);
  for (let j = 0; j < grid.height; j++) {
    const lat = -90 + (j + 0.5) * grid.resolutionDeg;
    cosLat[j] = Math.cos(toRad(lat));
    polar[j] = lat > northLimitDeg || lat < -southLimitDeg ? 1 : 0;
  }
  return { cosLat, polar };
}

/** Per-hemisphere latitude limit: the caller's retry-ladder cap clamped to
 * the 80 deg hard polar mask (caps can only tighten, never widen). */
function latLimitDeg(cap: number | undefined): number {
  return typeof cap === "number" && Number.isFinite(cap) && cap > 0
    ? Math.min(POLAR_LAT_LIMIT_DEG, cap)
    : POLAR_LAT_LIMIT_DEG;
}

/** Max |lat| in degrees over a waypoint list (undefined when empty). */
function maxAbsLatOf(waypoints: WaterRoutePoint[]): number | undefined {
  if (waypoints.length === 0) return undefined;
  let max = 0;
  for (const p of waypoints) max = Math.max(max, Math.abs(p.lat));
  return max;
}

/**
 * Find a water-only route between two points.
 * Returns `failed` (never throws) when no route can be produced — the caller
 * decides whether that means validation error or direct-route fallback.
 */
export function findWaterRoute(
  start: WaterRoutePoint,
  end: WaterRoutePoint,
  opts: WaterRouteOptions = {},
): WaterRouteResult {
  const grid = opts.grid ?? navGrid;
  const log = opts.logger ?? defaultLogger;
  const empty: WaterRouteResult = {
    waypoints: [],
    distanceNm: 0,
    usedGateways: [],
  };

  if (
    !grid.loaded ||
    grid.cells.length !== grid.width * grid.height ||
    grid.cells.length === 0
  ) {
    return { ...empty, failed: ROUTER_FAILURES.notLoaded };
  }

  const W = grid.width;
  const H = grid.height;
  const cells = grid.cells;
  const { cosLat, polar } = buildRowTables(
    grid,
    latLimitDeg(opts.maxNorthLatDeg),
    latLimitDeg(opts.maxSouthLatDeg),
  );

  const navigable = (j: number, i: number): boolean =>
    j >= 0 && j < H && polar[j] === 0 && cells[j * W + i] < BLOCKED_THRESHOLD;

  /** Snap a point whose cell is blocked to the nearest navigable cell within
   * SNAP_RADIUS_CELLS (Chebyshev rings, nearest by great-circle distance). */
  const snapToWater = (
    p: WaterRoutePoint,
  ): { j: number; i: number; snapped: boolean } | null => {
    const { latIdx: j0, lonIdx: i0 } = latLonToCellOf(grid, p.lat, p.lon);
    if (navigable(j0, i0)) return { j: j0, i: i0, snapped: false };
    for (let r = 1; r <= SNAP_RADIUS_CELLS; r++) {
      let best: { j: number; i: number; d: number } | null = null;
      for (let dj = -r; dj <= r; dj++) {
        for (let di = -r; di <= r; di++) {
          if (Math.max(Math.abs(dj), Math.abs(di)) !== r) continue;
          const j = j0 + dj;
          const i = (((i0 + di) % W) + W) % W;
          if (!navigable(j, i)) continue;
          const d = greatCircleNm(p, cellCenterOf(grid, j, i));
          if (!best || d < best.d) best = { j, i, d };
        }
      }
      if (best) return { j: best.j, i: best.i, snapped: true };
    }
    return null;
  };

  const startCell = snapToWater(start);
  const endCell = snapToWater(end);
  if (!startCell || !endCell) {
    return { ...empty, failed: ROUTER_FAILURES.noWaterNearEndpoint };
  }

  const snappedStart = startCell.snapped
    ? cellCenterOf(grid, startCell.j, startCell.i)
    : undefined;
  const snappedEnd = endCell.snapped
    ? cellCenterOf(grid, endCell.j, endCell.i)
    : undefined;
  const effStart = snappedStart ?? start;
  const effEnd = snappedEnd ?? end;

  const startNode = startCell.j * W + startCell.i;
  const goalNode = endCell.j * W + endCell.i;

  if (startNode === goalNode) {
    const waypoints = [{ ...effStart }, { ...effEnd }];
    return {
      waypoints,
      distanceNm: greatCircleNm(effStart, effEnd),
      snappedStart,
      snappedEnd,
      usedGateways: [],
      maxAbsLatDeg: maxAbsLatOf(waypoints),
    };
  }

  // Gateway edges (draft-filtered, bidirectional, portals must be navigable).
  const gatewayEdges = new Map<number, GatewayEdge[]>();
  const addGatewayEdge = (from: number, to: number, g: Gateway): void => {
    const list = gatewayEdges.get(from) ?? [];
    list.push({ to, costNm: g.transitNm, key: g.key });
    gatewayEdges.set(from, list);
  };
  for (const g of grid.gateways) {
    if (
      opts.draftM !== undefined &&
      g.maxDraftM !== null &&
      opts.draftM > g.maxDraftM
    ) {
      log.debug(
        { gateway: g.key, draftM: opts.draftM, maxDraftM: g.maxDraftM },
        "Gateway excluded by vessel draft",
      );
      continue;
    }
    const e = latLonToCellOf(grid, g.entrance.lat, g.entrance.lon);
    const x = latLonToCellOf(grid, g.exit.lat, g.exit.lon);
    if (!navigable(e.latIdx, e.lonIdx) || !navigable(x.latIdx, x.lonIdx)) {
      log.warn(
        { gateway: g.key },
        "Gateway portal cell not navigable in grid — edge skipped",
      );
      continue;
    }
    const eNode = e.latIdx * W + e.lonIdx;
    const xNode = x.latIdx * W + x.lonIdx;
    addGatewayEdge(eNode, xNode, g);
    addGatewayEdge(xNode, eNode, g);
  }

  // Precomputed haversine terms for the fixed neighbor offsets.
  const res = grid.resolutionDeg;
  const sdLat2 = new Float64Array(3);
  const sdLon2 = new Float64Array(3);
  for (let d = 0; d <= 2; d++) {
    const s1 = Math.sin(toRad(d * res) / 2);
    sdLat2[d] = s1 * s1;
    sdLon2[d] = s1 * s1;
  }

  const goalCenter = cellCenterOf(grid, endCell.j, endCell.i);
  const heuristic = (j: number, i: number): number =>
    greatCircleNm(cellCenterOf(grid, j, i), goalCenter);

  const n = W * H;
  const gScore = new Float32Array(n).fill(Infinity);
  const cameFrom = new Int32Array(n).fill(-1);
  const closed = new Uint8Array(n);
  const heap = new MinHeap();
  const maxExpansions = opts.maxExpansions ?? DEFAULT_MAX_EXPANSIONS;

  gScore[startNode] = 0;
  heap.push(startNode, heuristic(startCell.j, startCell.i));

  const t0 = Date.now();
  let expansions = 0;
  let found = false;

  while (heap.size > 0) {
    const node = heap.pop();
    if (closed[node]) continue;
    closed[node] = 1;
    if (node === goalNode) {
      found = true;
      break;
    }
    expansions++;
    if (expansions > maxExpansions) {
      log.warn(
        { expansions, maxExpansions, start, end },
        "Maritime A* expansion budget exceeded",
      );
      return {
        ...empty,
        snappedStart,
        snappedEnd,
        failed: ROUTER_FAILURES.budgetExceeded,
      };
    }

    const j = Math.floor(node / W);
    const i = node - j * W;
    const g = gScore[node];

    for (let k = 0; k < NEIGHBOR_MOVES.length; k++) {
      const move = NEIGHBOR_MOVES[k];
      const di = move.di;
      const dj = move.dj;
      const nj = j + dj;
      if (nj < 0 || nj >= H || polar[nj] === 1) continue;
      const ni = (((i + di) % W) + W) % W; // longitude wraps — circumnavigation
      const frac = cells[nj * W + ni];
      if (frac >= BLOCKED_THRESHOLD) continue;
      const neighbor = nj * W + ni;
      if (closed[neighbor]) continue;

      // Corner-cut guard (see NEIGHBOR_MOVES): never hop over land.
      if (move.checks) {
        let passable = 0;
        for (const [cdi, cdj] of move.checks) {
          const cj = j + cdj;
          if (cj < 0 || cj >= H) continue;
          const ci = (((i + cdi) % W) + W) % W;
          if (cells[cj * W + ci] < BLOCKED_THRESHOLD) passable++;
        }
        if (
          move.mode === "all" ? passable < move.checks.length : passable === 0
        ) {
          continue;
        }
      }

      // Haversine between cell centers using precomputed row cosines.
      const h =
        sdLat2[Math.abs(dj)] + cosLat[j] * cosLat[nj] * sdLon2[Math.abs(di)];
      const distNm = 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(h)));
      const factor =
        frac >= NEAR_BLOCKED_THRESHOLD
          ? NEAR_BLOCKED_FACTOR
          : mixedFactor(frac);
      const cost = distNm * factor;
      const tentative = g + cost;
      if (tentative < gScore[neighbor]) {
        gScore[neighbor] = tentative;
        cameFrom[neighbor] = node;
        heap.push(neighbor, tentative + heuristic(nj, ni));
      }
    }

    const extra = gatewayEdges.get(node);
    if (extra) {
      for (const edge of extra) {
        if (closed[edge.to]) continue;
        const tentative = g + edge.costNm;
        if (tentative < gScore[edge.to]) {
          gScore[edge.to] = tentative;
          cameFrom[edge.to] = node;
          const tj = Math.floor(edge.to / W);
          heap.push(edge.to, tentative + heuristic(tj, edge.to - tj * W));
        }
      }
    }
  }

  if (!found) {
    log.warn({ start, end, expansions }, "Maritime A* found no water path");
    return {
      ...empty,
      snappedStart,
      snappedEnd,
      failed: ROUTER_FAILURES.noPath,
    };
  }

  // Reconstruct path (start -> goal).
  const pathNodes: number[] = [];
  for (let node = goalNode; node !== -1; node = cameFrom[node])
    pathNodes.push(node);
  pathNodes.reverse();

  // Points: real endpoints at the ends, cell centers between; note gateway
  // segments so they are never simplified away and are costed at transit nm.
  const pts: WaterRoutePoint[] = pathNodes.map((node, idx) => {
    if (idx === 0) return { ...effStart };
    if (idx === pathNodes.length - 1) return { ...effEnd };
    const j = Math.floor(node / W);
    return cellCenterOf(grid, j, node - j * W);
  });

  const isGatewaySegment = (idx: number): GatewayEdge | undefined =>
    gatewayEdges.get(pathNodes[idx])?.find((e) => e.to === pathNodes[idx + 1]);

  const forced = new Uint8Array(pts.length);
  forced[0] = 1;
  forced[pts.length - 1] = 1;
  const usedGateways: string[] = [];
  for (let idx = 0; idx < pathNodes.length - 1; idx++) {
    const edge = isGatewaySegment(idx);
    if (edge) {
      forced[idx] = 1;
      forced[idx + 1] = 1;
      if (!usedGateways.includes(edge.key)) usedGateways.push(edge.key);
    }
  }

  // Douglas-Peucker over one span [a, b] of the raw path: marks kept interior
  // points in `keep`. Reused by full simplification AND crossing repair.
  const dpKeep = (
    a: number,
    b: number,
    tolNm: number,
    keep: Uint8Array,
  ): void => {
    const stack: Array<[number, number]> = [[a, b]];
    while (stack.length > 0) {
      const [x, y] = stack.pop() as [number, number];
      if (y - x < 2) continue;
      let worst = -1;
      let worstDev = tolNm;
      for (let k = x + 1; k < y; k++) {
        const dev = crossTrackNm(pts[k], pts[x], pts[y]);
        if (dev > worstDev) {
          worstDev = dev;
          worst = k;
        }
      }
      if (worst >= 0) {
        keep[worst] = 1;
        stack.push([x, worst], [worst, y]);
      }
    }
  };

  const collectKept = (keep: Uint8Array): number[] => {
    const kept: number[] = [];
    for (let idx = 0; idx < pts.length; idx++) if (keep[idx]) kept.push(idx);
    return kept;
  };

  // Douglas-Peucker simplification between forced anchors.
  const simplify = (tolNm: number): number[] => {
    const keep = new Uint8Array(pts.length);
    const anchors: number[] = [];
    for (let idx = 0; idx < pts.length; idx++) {
      if (forced[idx]) {
        keep[idx] = 1;
        anchors.push(idx);
      }
    }
    for (let a = 0; a < anchors.length - 1; a++) {
      dpKeep(anchors[a], anchors[a + 1], tolNm, keep);
    }
    return collectKept(keep);
  };

  // Raw path distance (gateway hops at true transit nm) — drives the cap.
  let rawNm = 0;
  for (let idx = 0; idx < pathNodes.length - 1; idx++) {
    const gw = isGatewaySegment(idx);
    rawNm += gw ? gw.costNm : greatCircleNm(pts[idx], pts[idx + 1]);
  }

  // The waypoint cap FOLLOWS the route: one turn point per 100 nm of routed
  // distance (floor 60, hard cap 300). The DP tolerance is FIXED — it is
  // never widened to satisfy the cap. (G9-class >7000 nm coastal-heavy legs
  // previously widened to ~64 nm and corner-cut peninsulas into 17 nm land
  // crossings — honest-but-avoidable ROUTE_INFEASIBLE downstream.)
  const maxWaypoints =
    opts.maxWaypoints ??
    Math.min(
      MAX_WAYPOINTS_HARD_CAP,
      Math.max(
        DEFAULT_MAX_WAYPOINTS,
        Math.ceil(rawNm / WAYPOINT_CAP_NM_PER_POINT),
      ),
    );
  const tol = opts.simplifyToleranceNm ?? DEFAULT_TOLERANCE_NM;
  let kept = simplify(tol);
  if (kept.length > maxWaypoints) {
    // Even-sample the non-forced points down to budget; forced always
    // survive, and the crossing verify-and-repair below re-adds any point
    // whose removal made a segment cut across land.
    log.warn(
      {
        kept: kept.length,
        maxWaypoints,
        toleranceNm: tol,
        rawNm: Math.round(rawNm),
      },
      "Waypoint cap hit — even-sampling turn points (crossings re-verified)",
    );
    const forcedKept = kept.filter((idx) => forced[idx]);
    const others = kept.filter((idx) => !forced[idx]);
    const budget = Math.max(0, maxWaypoints - forcedKept.length);
    const sampled: number[] = [];
    for (let s = 0; s < budget; s++) {
      sampled.push(others[Math.floor((s * others.length) / budget)]);
    }
    kept = [...new Set([...forcedKept, ...sampled])].sort((x, y) => x - y);
  }

  // SAFETY — verify-and-repair: sample every returned segment against the
  // grid; re-densify (from the raw water-only path, tight tolerance) any
  // span that chords across blocked cells. Fail loudly — naming the worst
  // crossing — rather than return a route that drives across land.
  const keptGatewayFromIdxs = (keptIdx: number[]): Set<number> => {
    const set = new Set<number>();
    for (let k = 0; k < keptIdx.length - 1; k++) {
      if (keptIdx[k + 1] === keptIdx[k] + 1 && isGatewaySegment(keptIdx[k])) {
        set.add(k);
      }
    }
    return set;
  };
  let crossing = worstBlockedCrossing(
    kept.map((idx) => pts[idx]),
    grid,
    keptGatewayFromIdxs(kept),
  );
  if (crossing && crossing.runNm >= MAX_CROSSING_NM) {
    const gatewaySet = keptGatewayFromIdxs(kept);
    const keep = new Uint8Array(pts.length);
    for (const idx of kept) keep[idx] = 1;
    let repairedSpans = 0;
    for (let k = 0; k < kept.length - 1; k++) {
      if (gatewaySet.has(k)) continue;
      const c = segmentWorstRun(pts[kept[k]], pts[kept[k + 1]], grid, k);
      if (c && c.runNm >= MAX_CROSSING_NM) {
        dpKeep(kept[k], kept[k + 1], REPAIR_TOLERANCE_NM, keep);
        repairedSpans++;
      }
    }
    kept = collectKept(keep);
    crossing = worstBlockedCrossing(
      kept.map((idx) => pts[idx]),
      grid,
      keptGatewayFromIdxs(kept),
    );
    if (crossing && crossing.runNm >= MAX_CROSSING_NM) {
      log.error(
        { start, end, crossing, repairedSpans },
        "Simplified route still crosses land after repair — failing rather than returning it",
      );
      return {
        ...empty,
        snappedStart,
        snappedEnd,
        blockedCrossing: crossing,
        failed: `${ROUTER_FAILURES.blockedCrossing}: ~${crossing.runNm.toFixed(1)} nm land crossing near ${crossing.at.lat.toFixed(2)}, ${crossing.at.lon.toFixed(2)}`,
      };
    }
    log.warn(
      { repairedSpans, waypoints: kept.length, maxWaypoints },
      "Corner-cut land crossings repaired by re-densifying from the raw water path",
    );
  }

  // Distance along the simplified route; gateway hops cost true transit nm.
  // Record each surviving gateway hop's position in the returned waypoint
  // list so callers can mark the transit legs (land-check exemption).
  let distanceNm = 0;
  const gatewayLegs: Array<{ fromIdx: number; key: string }> = [];
  for (let k = 0; k < kept.length - 1; k++) {
    const ia = kept[k];
    const ib = kept[k + 1];
    const gw = ib === ia + 1 ? isGatewaySegment(ia) : undefined;
    if (gw) gatewayLegs.push({ fromIdx: k, key: gw.key });
    distanceNm += gw ? gw.costNm : greatCircleNm(pts[ia], pts[ib]);
  }

  log.debug(
    {
      start,
      end,
      expansions,
      ms: Date.now() - t0,
      rawPoints: pts.length,
      waypoints: kept.length,
      distanceNm: Math.round(distanceNm * 10) / 10,
      usedGateways,
    },
    "Maritime A* route found",
  );

  const keptWaypoints = kept.map((idx) => pts[idx]);
  return {
    waypoints: keptWaypoints,
    distanceNm,
    snappedStart,
    snappedEnd,
    usedGateways,
    maxAbsLatDeg: maxAbsLatOf(keptWaypoints),
    ...(gatewayLegs.length > 0 ? { gatewayLegs } : {}),
  };
}

/* ------------------------ retry ladder (resilient) ------------------------ */

/**
 * SAFETY — southern-routing retry ladder for long, constrained routes.
 *
 * Verified live failure mode (G9, Lisbon → Los Angeles at 16.8 m draft):
 * Panama's gateway edge is draft-filtered away, so A* takes the
 * geodesic-shorter NORTHERN corridor. Depending on simplification that
 * either (a) fails verify-and-repair on Aleutian/Bering-area crossings, or
 * (b) "succeeds" through the Northwest Passage at ~74.6 N — water on the
 * 0.25 deg land-fraction grid, but seasonal pack ice and uncharted narrows
 * in reality, which the orchestrator's precise NE-10m land check then
 * refuses. Either way the mariner gets ROUTE_INFEASIBLE while a legal
 * ~13,000 nm Cape Horn / Good Hope / Suez route exists: the great-circle
 * heuristic never pushes the search south on its own.
 *
 * The ladder (each attempt's output is still gated by findWaterRoute's
 * verify-and-repair; the 80 deg hard polar mask remains the outer bound and
 * gateway draft filtering is untouched):
 *   attempt 1 — findWaterRoute as-is (fast path; almost every route).
 *   attempt 2 — on a retryable failure (blocked-crossing / no-path /
 *     budget-exceeded) or a polar-corridor shortcut (route apex above
 *     ~66.5 deg between non-polar endpoints) with direct GC > 3000 nm:
 *     re-run with the FAILING hemisphere's latitude capped at 55, then 45
 *     (caps below the failing latitude only), with the expansion budget
 *     scaled to the expected detour length.
 *   attempt 3 — both-hemisphere squeeze at 45 deg as a last resort.
 * If every capped attempt fails, the FIRST result is returned unchanged —
 * an honest failure naming the real blocking area, or (endpoints genuinely
 * polar / no legal detour) the original route with maxAbsLatDeg set so the
 * SafetyAgent's high-latitude ice advisory fires.
 */
export type WaterRouteStrategy = "direct" | "lat-capped-55" | "lat-capped-45";

export interface ResilientWaterRouteResult extends WaterRouteResult {
  /** Which ladder rung produced the returned result. */
  strategy: WaterRouteStrategy;
  /** Total findWaterRoute invocations (1 = ladder never entered). */
  attempts: number;
}

/** Ladder entry gate: below this direct-GC distance a lat-capped detour
 * (~2x GC) is never the right answer — fail honestly instead. */
export const LADDER_MIN_GC_NM = 3000;

/**
 * Polar-corridor threshold (Arctic/Antarctic circles): a route whose apex
 * exceeds this between non-polar endpoints is a transpolar SHORTCUT through
 * waters the grid cannot vouch for (seasonal ice is not modelled) — prefer
 * a verified lower-latitude route when one exists.
 */
export const POLAR_CORRIDOR_LAT_DEG = 66.5;

/** Ladder latitude caps, tried tightest-last. 55 keeps Kiel (54.4 N) and
 * Cape Horn (56 S is on the UNCAPPED side); 45 is the tropic-ward squeeze. */
const RETRY_LAT_CAPS: ReadonlyArray<55 | 45> = [55, 45];

/** Endpoints (plus snap slack: 6 cells = 1.5 deg) must sit below a cap for
 * the capped attempt to be runnable at all. */
const ENDPOINT_CAP_MARGIN_DEG = 2;

/** Detour budget model: a Horn/Good Hope detour is ~2x the direct GC —
 * budget for 2.5x, at ~150 expansions per estimated nm (0.25 deg cells are
 * ~15 nm; A* explores well beyond the final path). */
const RETRY_DETOUR_FACTOR = 2.5;
const RETRY_EXPANSIONS_PER_NM = 150;

/** Hard ceiling on any retry's expansion budget — bounds worst-case CPU to
 * a couple of seconds per attempt (the real grid has ~1M cells, so this
 * ceiling can never be the difference between finding and missing a route
 * on the production artifact). */
export const RETRY_EXPANSION_CEILING = 2_500_000;

/**
 * Expansion budget for a ladder retry: scales with the estimated detour
 * length, never below the caller's/default budget, hard-capped at
 * RETRY_EXPANSION_CEILING. Pure — unit-tested directly.
 */
export function scaledMaxExpansions(
  directGcNm: number,
  base: number = DEFAULT_MAX_EXPANSIONS,
): number {
  const gc = Number.isFinite(directGcNm) ? Math.max(0, directGcNm) : 0;
  const scaled = Math.ceil(gc * RETRY_DETOUR_FACTOR * RETRY_EXPANSIONS_PER_NM);
  return Math.min(RETRY_EXPANSION_CEILING, Math.max(base, scaled));
}

/** Signed latitude of the great-circle arc's extreme-|lat| point (sampled) —
 * fallback hemisphere hint when a failure carries no crossing location. */
function gcExtremeLat(a: WaterRoutePoint, b: WaterRoutePoint): number {
  const SAMPLES = 32;
  let extreme = a.lat;
  for (let s = 1; s <= SAMPLES; s++) {
    const p = greatCirclePointAt(a, b, s / SAMPLES);
    if (Math.abs(p.lat) > Math.abs(extreme)) extreme = p.lat;
  }
  if (Math.abs(b.lat) > Math.abs(extreme)) extreme = b.lat;
  return extreme;
}

/** Signed latitude of the waypoint with the greatest |lat| (0 when empty). */
function apexLat(waypoints: WaterRoutePoint[]): number {
  let apex = 0;
  for (const p of waypoints) if (Math.abs(p.lat) > Math.abs(apex)) apex = p.lat;
  return apex;
}

/**
 * findWaterRoute wrapped in the southern-routing retry ladder (see the
 * section comment above). This is what the RouteAgent calls; findWaterRoute
 * keeps its exact contract for direct callers and tests.
 */
export function findWaterRouteResilient(
  start: WaterRoutePoint,
  end: WaterRoutePoint,
  opts: WaterRouteOptions = {},
): ResilientWaterRouteResult {
  const log = opts.logger ?? defaultLogger;
  let attempts = 1;
  const first = findWaterRoute(start, end, opts);

  // Non-retryable failures: no grid, or an endpoint genuinely far inland —
  // no latitude cap can change either verdict.
  const retryableFailure =
    first.failed !== undefined &&
    first.failed !== ROUTER_FAILURES.notLoaded &&
    first.failed !== ROUTER_FAILURES.noWaterNearEndpoint;

  // Polar-corridor shortcut: a "successful" route whose apex is beyond the
  // polar circles between non-polar endpoints (e.g. the Northwest Passage at
  // 74.6 N on G9). The grid says water; reality says seasonal pack ice.
  const firstApex = apexLat(first.waypoints);
  const endpointMaxAbsLat = Math.max(Math.abs(start.lat), Math.abs(end.lat));
  const polarShortcut =
    first.failed === undefined &&
    Math.abs(firstApex) > POLAR_CORRIDOR_LAT_DEG &&
    endpointMaxAbsLat <= POLAR_CORRIDOR_LAT_DEG;

  const gcNm = greatCircleNm(start, end);
  if ((!retryableFailure && !polarShortcut) || gcNm <= LADDER_MIN_GC_NM) {
    return { ...first, strategy: "direct", attempts };
  }

  // Failing latitude (signed): the worst blocked crossing when we have one,
  // else the polar apex, else the GC arc's extreme latitude (budget/no-path
  // failures carry no location).
  const failLat =
    first.blockedCrossing?.at.lat ??
    (polarShortcut ? firstApex : gcExtremeLat(start, end));
  const north = failLat >= 0;

  // Attempt 2: failing-side caps strictly below the failing latitude.
  // Attempt 3: both-hemisphere squeeze at 45 as the last resort.
  const ladder: Array<{ cap: 55 | 45; both: boolean }> = RETRY_LAT_CAPS.filter(
    (cap) => cap < Math.abs(failLat),
  ).map((cap) => ({ cap, both: false }));
  ladder.push({ cap: 45, both: true });

  const budget = scaledMaxExpansions(
    gcNm,
    opts.maxExpansions ?? DEFAULT_MAX_EXPANSIONS,
  );
  const tried = new Set<string>();
  for (const rung of ladder) {
    const capNorth = north || rung.both;
    const capSouth = !north || rung.both;
    // The capped hemisphere must still contain the endpoints (with snap
    // slack) — otherwise the attempt cannot even snap to water.
    const sideEndpointMax = Math.max(
      capNorth ? Math.max(start.lat, end.lat) : 0,
      capSouth ? Math.max(-start.lat, -end.lat) : 0,
    );
    if (sideEndpointMax > rung.cap - ENDPOINT_CAP_MARGIN_DEG) continue;

    const capOpts: WaterRouteOptions = {
      ...opts,
      maxExpansions: budget,
      ...(capNorth ? { maxNorthLatDeg: rung.cap } : {}),
      ...(capSouth ? { maxSouthLatDeg: rung.cap } : {}),
    };
    const signature = `${capOpts.maxNorthLatDeg ?? ""}:${capOpts.maxSouthLatDeg ?? ""}`;
    if (tried.has(signature)) continue;
    tried.add(signature);

    attempts++;
    const strategy: WaterRouteStrategy = `lat-capped-${rung.cap}`;
    log.warn(
      {
        start,
        end,
        strategy,
        capNorth: capNorth ? rung.cap : undefined,
        capSouth: capSouth ? rung.cap : undefined,
        failLat: Math.round(failLat * 100) / 100,
        reason: first.failed ?? "polar-corridor-shortcut",
        maxExpansions: budget,
        attempt: attempts,
      },
      "Routing retry ladder: re-running A* with latitude cap",
    );
    const retry = findWaterRoute(start, end, capOpts);
    if (retry.failed === undefined) {
      log.info(
        {
          start,
          end,
          strategy,
          attempts,
          distanceNm: Math.round(retry.distanceNm),
          maxAbsLatDeg: retry.maxAbsLatDeg,
          usedGateways: retry.usedGateways,
        },
        "Routing retry ladder produced a legal lower-latitude route",
      );
      return { ...retry, strategy, attempts };
    }
    log.warn(
      { start, end, strategy, failed: retry.failed },
      "Routing retry ladder attempt failed",
    );
  }

  // Every rung failed: return the FIRST result unchanged — an honest failure
  // naming the real blocking area, or (no legal detour exists) the original
  // polar route with maxAbsLatDeg set so the ice advisory fires downstream.
  if (polarShortcut) {
    log.warn(
      { start, end, apexLatDeg: Math.round(firstApex * 10) / 10, attempts },
      "No lower-latitude alternative found — returning polar-corridor route (high-latitude advisory applies)",
    );
  }
  return { ...first, strategy: "direct", attempts };
}
