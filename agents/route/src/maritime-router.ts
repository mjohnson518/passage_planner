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

function buildRowTables(grid: NavGridData): {
  cosLat: Float64Array;
  polar: Uint8Array;
} {
  const cosLat = new Float64Array(grid.height);
  const polar = new Uint8Array(grid.height);
  for (let j = 0; j < grid.height; j++) {
    const lat = -90 + (j + 0.5) * grid.resolutionDeg;
    cosLat[j] = Math.cos(toRad(lat));
    polar[j] = Math.abs(lat) > POLAR_LAT_LIMIT_DEG ? 1 : 0;
  }
  return { cosLat, polar };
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
  const { cosLat, polar } = buildRowTables(grid);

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
    return {
      waypoints: [{ ...effStart }, { ...effEnd }],
      distanceNm: greatCircleNm(effStart, effEnd),
      snappedStart,
      snappedEnd,
      usedGateways: [],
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

  return {
    waypoints: kept.map((idx) => pts[idx]),
    distanceNm,
    snappedStart,
    snappedEnd,
    usedGateways,
    ...(gatewayLegs.length > 0 ? { gatewayLegs } : {}),
  };
}
