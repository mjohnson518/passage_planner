/**
 * Maritime A* router tests.
 *
 * Two layers:
 *  1. Hermetic unit tests against tiny synthetic in-memory grids (wraparound,
 *     wall/gap threading, gateway edges + draft filtering, endpoint snap,
 *     unloaded-grid fail-open).
 *  2. Integration tests against the REAL nav-grid-v1 artifact (Gibraltar
 *     transit, Panama gateway/draft behavior, Fiji→Tahiti antimeridian,
 *     endpoint snap + far-inland validation failure).
 *
 * SAFETY: these tests pin the product directive that the router produces
 * water-only routes automatically — never a straight line across land.
 */

import { describe, it, expect } from "@jest/globals";

import {
  MAX_CROSSING_NM,
  POLAR_CORRIDOR_LAT_DEG,
  RETRY_EXPANSION_CEILING,
  findWaterRoute,
  findWaterRouteResilient,
  greatCircleNm,
  ROUTER_FAILURES,
  scaledMaxExpansions,
  worstBlockedCrossing,
} from "../maritime-router";
import {
  BLOCKED_THRESHOLD,
  Gateway,
  NavGridData,
  emptyNavGrid,
  landFraction,
  landFractionOf,
  latLonToCell,
  latLonToCellOf,
  loadNavGrid,
  navGrid,
} from "../nav-grid";

/* ------------------------------------------------------------------ */
/* Synthetic grid helpers                                              */
/* ------------------------------------------------------------------ */

function syntheticGrid(
  opts: {
    width?: number;
    height?: number;
    cellValue?: (
      latIdx: number,
      lonIdx: number,
      center: { lat: number; lon: number },
    ) => number;
    gateways?: Gateway[];
  } = {},
): NavGridData {
  const width = opts.width ?? 72; // 5 deg cells
  const height = opts.height ?? 36;
  const resolutionDeg = 360 / width;
  expect(resolutionDeg).toBe(180 / height); // square cells in degrees
  const cells = new Uint8Array(width * height);
  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      const center = {
        lat: -90 + (j + 0.5) * resolutionDeg,
        lon: -180 + (i + 0.5) * resolutionDeg,
      };
      cells[j * width + i] = opts.cellValue ? opts.cellValue(j, i, center) : 0;
    }
  }
  return {
    loaded: true,
    width,
    height,
    resolutionDeg,
    cells,
    gateways: opts.gateways ?? [],
  };
}

/** Assert every waypoint of a route sits in a passable cell of `grid`. */
function expectAllWaypointsNavigable(
  waypoints: Array<{ lat: number; lon: number }>,
  grid: NavGridData,
): void {
  for (const wp of waypoints) {
    const { latIdx, lonIdx } = latLonToCellOf(grid, wp.lat, wp.lon);
    expect(landFractionOf(grid, latIdx, lonIdx)).toBeLessThan(
      BLOCKED_THRESHOLD,
    );
  }
}

/* ------------------------------------------------------------------ */
/* 1. Hermetic unit tests (synthetic grids)                            */
/* ------------------------------------------------------------------ */

describe("findWaterRoute (synthetic grids)", () => {
  it("fails cleanly when the grid is not loaded (agent falls back to direct)", () => {
    const result = findWaterRoute(
      { lat: 0, lon: 0 },
      { lat: 10, lon: 10 },
      { grid: emptyNavGrid() },
    );
    expect(result.failed).toBe(ROUTER_FAILURES.notLoaded);
    expect(result.waypoints).toHaveLength(0);
  });

  it("routes open water nearly along the great circle", () => {
    const grid = syntheticGrid();
    const start = { lat: 0, lon: -30 };
    const end = { lat: 0, lon: 30 };
    const result = findWaterRoute(start, end, { grid });

    expect(result.failed).toBeUndefined();
    expect(result.usedGateways).toEqual([]);
    expect(result.waypoints.length).toBeGreaterThanOrEqual(2);
    expect(result.waypoints[0]).toEqual(start);
    expect(result.waypoints[result.waypoints.length - 1]).toEqual(end);

    const direct = greatCircleNm(start, end);
    expect(result.distanceNm).toBeGreaterThanOrEqual(direct * 0.99);
    expect(result.distanceNm).toBeLessThan(direct * 1.1);
  });

  it("crosses the antimeridian the SHORT way (longitude wraparound)", () => {
    const grid = syntheticGrid();
    const start = { lat: 0, lon: 170 };
    const end = { lat: 0, lon: -170 };
    const result = findWaterRoute(start, end, { grid });

    expect(result.failed).toBeUndefined();
    const direct = greatCircleNm(start, end); // ~1200 nm the short way
    expect(direct).toBeLessThan(1300);
    expect(result.distanceNm).toBeLessThan(direct * 1.2); // NOT ~20,000 nm
  });

  it("threads a gap in a meridional wall instead of crossing it", () => {
    // Two-cell-thick wall along lon ~ 0..10 deg (i = 35,36), gap at the
    // equator rows (j = 17,18). Two cells thick so no 16-connectivity move
    // can hop it.
    const grid = syntheticGrid({
      cellValue: (j, i) =>
        (i === 35 || i === 36) && j !== 17 && j !== 18 ? 255 : 0,
    });
    const start = { lat: 20, lon: -30 };
    const end = { lat: 20, lon: 30 };
    const result = findWaterRoute(start, end, { grid });

    expect(result.failed).toBeUndefined();
    expectAllWaypointsNavigable(result.waypoints, grid);
    // The route must dip to the equatorial gap.
    const minLat = Math.min(...result.waypoints.map((p) => p.lat));
    expect(minLat).toBeLessThan(10);
    // And it must be longer than direct (it detoured).
    expect(result.distanceNm).toBeGreaterThan(greatCircleNm(start, end) * 1.05);
  });

  const wallGateway: Gateway = {
    key: "test-canal",
    name: "Test Canal",
    kind: "canal",
    entrance: { lat: 22.5, lon: -17.5 }, // cell i=32
    exit: { lat: 22.5, lon: 17.5 }, // cell i=39
    maxDraftM: 10,
    transitNm: 2000, // >= portal great-circle distance (admissibility)
  };
  const fullWall = (j: number, i: number): number =>
    i === 35 || i === 36 ? 255 : 0;

  it("uses a gateway to cross an otherwise-unbroken wall", () => {
    const grid = syntheticGrid({
      cellValue: fullWall,
      gateways: [wallGateway],
    });
    const result = findWaterRoute(
      { lat: 20, lon: -30 },
      { lat: 20, lon: 30 },
      { grid },
    );

    expect(result.failed).toBeUndefined();
    expect(result.usedGateways).toEqual(["test-canal"]);
    // Gateway portals survive simplification.
    const nearPortal = (
      p: { lat: number; lon: number },
      portal: { lat: number; lon: number },
    ) => Math.abs(p.lat - portal.lat) < 3 && Math.abs(p.lon - portal.lon) < 3;
    expect(
      result.waypoints.some((p) => nearPortal(p, wallGateway.entrance)),
    ).toBe(true);
    expect(result.waypoints.some((p) => nearPortal(p, wallGateway.exit))).toBe(
      true,
    );
    // The transit hop is reported so callers can mark/exempt it: the leg
    // from waypoints[fromIdx] to waypoints[fromIdx+1] joins the portals.
    expect(result.gatewayLegs).toHaveLength(1);
    const leg = result.gatewayLegs![0];
    expect(leg.key).toBe("test-canal");
    expect(
      nearPortal(result.waypoints[leg.fromIdx], wallGateway.entrance),
    ).toBe(true);
    expect(
      nearPortal(result.waypoints[leg.fromIdx + 1], wallGateway.exit),
    ).toBe(true);
  });

  it("reports NO gatewayLegs on a plain open-water route", () => {
    const grid = syntheticGrid();
    const result = findWaterRoute(
      { lat: 0, lon: -30 },
      { lat: 0, lon: 30 },
      { grid },
    );
    expect(result.failed).toBeUndefined();
    expect(result.gatewayLegs).toBeUndefined();
  });

  it("does NOT use a gateway whose maxDraft is exceeded (routes the long way around instead)", () => {
    const grid = syntheticGrid({
      cellValue: fullWall,
      gateways: [wallGateway],
    });
    const start = { lat: 20, lon: -30 };
    const end = { lat: 20, lon: 30 };
    const result = findWaterRoute(start, end, { grid, draftM: 12 }); // > maxDraftM 10

    expect(result.usedGateways).toEqual([]);
    // The single wall only blocks the direct way — the router legitimately
    // circumnavigates WESTWARD (wraparound) instead of using the barred canal.
    expect(result.failed).toBeUndefined();
    expect(result.distanceNm).toBeGreaterThan(greatCircleNm(start, end) * 2);
    expectAllWaypointsNavigable(result.waypoints, grid);
  });

  it("allows the gateway when draft is within its limit", () => {
    const grid = syntheticGrid({
      cellValue: fullWall,
      gateways: [wallGateway],
    });
    const result = findWaterRoute(
      { lat: 20, lon: -30 },
      { lat: 20, lon: 30 },
      { grid, draftM: 9 },
    );
    expect(result.failed).toBeUndefined();
    expect(result.usedGateways).toEqual(["test-canal"]);
  });

  it("snaps a land-locked start point to the nearest navigable cell", () => {
    // Single blocked cell containing the start point.
    const startCell = { j: 22, i: 30 }; // center (22.5, -27.5)
    const grid = syntheticGrid({
      cellValue: (j, i) => (j === startCell.j && i === startCell.i ? 255 : 0),
    });
    const start = { lat: 22.5, lon: -27.5 };
    const end = { lat: 10, lon: 0 };
    const result = findWaterRoute(start, end, { grid });

    expect(result.failed).toBeUndefined();
    expect(result.snappedStart).toBeDefined();
    expect(result.snappedEnd).toBeUndefined();
    // Route starts AT the snapped point, not the land point.
    expect(result.waypoints[0]).toEqual(result.snappedStart);
    expect(result.waypoints[0]).not.toEqual(start);
    // Snap moved at most one ring of 5-deg cells (~300 nm here; the 6-cell
    // radius is calibrated for the production 0.25-deg grid).
    expect(greatCircleNm(start, result.snappedStart!)).toBeLessThan(600);
  });

  it("fails with the endpoint-validation code when no water is within the snap radius", () => {
    // Land everywhere within 8 cells of the start; water elsewhere.
    const startCell = { j: 22, i: 30 };
    const grid = syntheticGrid({
      cellValue: (j, i) =>
        Math.max(Math.abs(j - startCell.j), Math.abs(i - startCell.i)) <= 8
          ? 255
          : 0,
    });
    const result = findWaterRoute(
      { lat: 22.5, lon: -27.5 },
      { lat: -20, lon: 100 },
      { grid },
    );
    expect(result.failed).toBe(ROUTER_FAILURES.noWaterNearEndpoint);
  });

  it("respects the expansion budget (reports failure instead of hanging)", () => {
    const grid = syntheticGrid();
    const result = findWaterRoute(
      { lat: 0, lon: -170 },
      { lat: 0, lon: 170 },
      { grid, maxExpansions: 3 },
    );
    expect(result.failed).toBe(ROUTER_FAILURES.budgetExceeded);
  });

  /**
   * Long-coastal-route scenario: a 1-deg synthetic grid whose only water is a
   * serpentine channel (land on BOTH sides) from ~62S to ~62N. The route is
   * >13,000 nm and needs ~90 turn points at the FIXED 8 nm DP tolerance —
   * the old fixed cap of 60 widened the tolerance (up to ~64 nm on G9-class
   * routes) and corner-cut the bends across land. The cap must now FOLLOW
   * the route: max(60, ceil(routedNm/100)), hard-capped at 300.
   */
  const serpentineGrid = (): NavGridData => {
    const width = 360;
    const height = 180;
    const cells = new Uint8Array(width * height).fill(255);
    for (let j = 0; j < height; j++) {
      const lat = -90 + (j + 0.5) * 1;
      for (let i = 0; i < width; i++) {
        if (Math.abs(lat) > 62) {
          cells[j * width + i] = 0; // open water beyond the channel
          continue;
        }
        const center = 180 + Math.round(10 * Math.sin(j * 0.3));
        if (Math.abs(i - center) <= 2) cells[j * width + i] = 0;
      }
    }
    return {
      loaded: true,
      width,
      height,
      resolutionDeg: 1,
      cells,
      gateways: [],
    };
  };
  const serpentineStart = { lat: -64.5, lon: 0.5 };
  const serpentineEnd = { lat: 64.5, lon: 0.5 };

  it("scales the waypoint cap with route length and keeps every crossing under 5 nm (long coastal route)", () => {
    const grid = serpentineGrid();
    const result = findWaterRoute(serpentineStart, serpentineEnd, { grid });

    expect(result.failed).toBeUndefined();
    expect(result.distanceNm).toBeGreaterThan(10_000);
    // The scaled cap let the route keep MORE than the old fixed 60 points…
    expect(result.waypoints.length).toBeGreaterThan(60);
    // …but never beyond the hard cap.
    expect(result.waypoints.length).toBeLessThanOrEqual(300);
    expectAllWaypointsNavigable(result.waypoints, grid);
    // Every inter-waypoint segment stays essentially on water: worst
    // contiguous land crossing under the 5 nm verification threshold.
    const worst = worstBlockedCrossing(result.waypoints, grid);
    expect(worst?.runNm ?? 0).toBeLessThan(MAX_CROSSING_NM);
  });

  it("repairs corner-cut land crossings when an explicit cap forces even-sampling", () => {
    const grid = serpentineGrid();
    // 60 points cannot describe this channel — even-sampling would chord
    // across the bends. The verify-and-repair pass must re-add turn points
    // rather than return a route that crosses land.
    const result = findWaterRoute(serpentineStart, serpentineEnd, {
      grid,
      maxWaypoints: 60,
    });

    expect(result.failed).toBeUndefined();
    expect(result.waypoints.length).toBeGreaterThan(60); // repair re-added points
    const worst = worstBlockedCrossing(result.waypoints, grid);
    expect(worst?.runNm ?? 0).toBeLessThan(MAX_CROSSING_NM);
  });

  it("worstBlockedCrossing names the blocking area (run length + location)", () => {
    const grid = serpentineGrid();
    // A straight hop across the channel wall at the equator: land from the
    // channel edge (~lon 12) to the continent's far side.
    const a = { lat: 0.5, lon: 8.5 }; // inside the channel (center ~ lon 10)
    const b = { lat: 0.5, lon: 60.5 }; // deep inside the landmass
    const worst = worstBlockedCrossing([a, b], grid);

    expect(worst).not.toBeNull();
    expect(worst!.runNm).toBeGreaterThan(MAX_CROSSING_NM);
    expect(worst!.fromIdx).toBe(0);
    // The crossing midpoint sits on the landmass between the two points.
    expect(worst!.at.lat).toBeCloseTo(0.5, 0);
    expect(worst!.at.lon).toBeGreaterThan(12);
    expect(worst!.at.lon).toBeLessThan(60);
    // Gateway-exempt hops are skipped entirely.
    expect(worstBlockedCrossing([a, b], grid, new Set([0]))).toBeNull();
  });

  it("returns a trivial two-point route when both endpoints share a cell", () => {
    const grid = syntheticGrid();
    const result = findWaterRoute(
      { lat: 1, lon: 1 },
      { lat: 1.5, lon: 1.5 },
      { grid },
    );
    expect(result.failed).toBeUndefined();
    expect(result.waypoints).toHaveLength(2);
    expect(result.distanceNm).toBeCloseTo(
      greatCircleNm({ lat: 1, lon: 1 }, { lat: 1.5, lon: 1.5 }),
      3,
    );
  });

  it("honors maxNorthLatDeg: the capped hemisphere is masked out of the search", () => {
    // Two-cell-thick wall with its ONLY gap in the high Arctic (72.5/77.5 N
    // rows). Uncapped, the router shortcuts through the gap; capped at 55 N
    // it must wrap the long way around instead — and never poke above 55 N.
    const grid = syntheticGrid({
      cellValue: (j, i) =>
        (i === 35 || i === 36) && j !== 32 && j !== 33 ? 255 : 0,
    });
    const start = { lat: 30, lon: -60 };
    const end = { lat: 30, lon: 60 };

    const uncapped = findWaterRoute(start, end, { grid });
    expect(uncapped.failed).toBeUndefined();
    expect(Math.max(...uncapped.waypoints.map((p) => p.lat))).toBeGreaterThan(
      66.5,
    );

    const capped = findWaterRoute(start, end, { grid, maxNorthLatDeg: 55 });
    expect(capped.failed).toBeUndefined();
    for (const wp of capped.waypoints) {
      expect(wp.lat).toBeLessThanOrEqual(55);
    }
    expect(capped.distanceNm).toBeGreaterThan(uncapped.distanceNm);
    expectAllWaypointsNavigable(capped.waypoints, grid);
  });
});

/* ------------------------------------------------------------------ */
/* Retry ladder (findWaterRouteResilient)                              */
/* ------------------------------------------------------------------ */

describe("scaledMaxExpansions (retry expansion budget)", () => {
  it("never shrinks below the caller's base budget", () => {
    expect(scaledMaxExpansions(0, 500)).toBe(500);
    expect(scaledMaxExpansions(1, 1_000_000)).toBe(1_000_000);
  });

  it("scales proportionally with the estimated detour (2.5x GC, 150/nm)", () => {
    expect(scaledMaxExpansions(4000, 1000)).toBe(Math.ceil(4000 * 2.5 * 150));
    expect(scaledMaxExpansions(5000, 1000)).toBeGreaterThan(
      scaledMaxExpansions(4000, 1000),
    );
  });

  it("is hard-capped at the CPU ceiling regardless of distance", () => {
    expect(scaledMaxExpansions(20_000, 1000)).toBe(RETRY_EXPANSION_CEILING);
    expect(scaledMaxExpansions(Number.MAX_SAFE_INTEGER, 1000)).toBe(
      RETRY_EXPANSION_CEILING,
    );
  });

  it("tolerates garbage distances (never NaN, never below base)", () => {
    expect(scaledMaxExpansions(NaN, 700)).toBe(700);
    expect(scaledMaxExpansions(-50, 700)).toBe(700);
  });
});

describe("findWaterRouteResilient (retry ladder, synthetic grids)", () => {
  it("open-water routes take the fast path: strategy 'direct', ONE attempt", () => {
    const grid = syntheticGrid();
    const result = findWaterRouteResilient(
      { lat: 0, lon: -30 },
      { lat: 0, lon: 30 },
      { grid },
    );
    expect(result.failed).toBeUndefined();
    expect(result.strategy).toBe("direct");
    expect(result.attempts).toBe(1);
    expect(result.maxAbsLatDeg).toBeDefined();
    expect(result.maxAbsLatDeg!).toBeLessThan(10);
  });

  it("re-routes a polar-corridor shortcut through the capped ladder (lat-capped-55)", () => {
    // The only break in the wall is in the high Arctic: the fast path
    // shortcuts through it (grid says water; reality says seasonal pack
    // ice). The ladder must produce the legal lower-latitude route instead.
    const grid = syntheticGrid({
      cellValue: (j, i) =>
        (i === 35 || i === 36) && j !== 32 && j !== 33 ? 255 : 0,
    });
    const start = { lat: 30, lon: -60 };
    const end = { lat: 30, lon: 60 }; // direct GC ~5,800 nm (> 3,000 nm gate)

    const result = findWaterRouteResilient(start, end, { grid });

    expect(result.failed).toBeUndefined();
    expect(result.strategy).toBe("lat-capped-55");
    expect(result.attempts).toBe(2);
    for (const wp of result.waypoints) {
      expect(Math.abs(wp.lat)).toBeLessThanOrEqual(55);
    }
    expect(result.maxAbsLatDeg!).toBeLessThanOrEqual(55);
    // The legal route is the long way around — far beyond the direct GC.
    expect(result.distanceNm).toBeGreaterThan(greatCircleNm(start, end) * 1.5);
    expectAllWaypointsNavigable(result.waypoints, grid);
  });

  it("returns the ORIGINAL polar route when no lower-latitude alternative exists (advisory, not infeasible)", () => {
    // TWO Arctic-gapped walls (one at lon ~0, one at the antimeridian): the
    // only water connection between the hemispheres is polar, in BOTH
    // directions. Every capped rung must fail, and the ladder must fall back
    // to the fast-path polar route — honest maxAbsLatDeg lets the
    // SafetyAgent's high-latitude ice advisory fire instead of refusing a
    // route that is genuinely the only one.
    const grid = syntheticGrid({
      cellValue: (j, i) =>
        (i === 35 || i === 36 || i === 0 || i === 71) && j !== 32 && j !== 33
          ? 255
          : 0,
    });
    const start = { lat: 30, lon: -60 };
    const end = { lat: 30, lon: 60 };

    const result = findWaterRouteResilient(start, end, { grid });

    expect(result.failed).toBeUndefined();
    expect(result.strategy).toBe("direct"); // returned route IS the fast-path one
    expect(result.attempts).toBeGreaterThan(1); // …but the ladder was tried
    expect(result.maxAbsLatDeg!).toBeGreaterThan(POLAR_CORRIDOR_LAT_DEG);
    expectAllWaypointsNavigable(result.waypoints, grid);
  });

  it("does NOT ladder a route whose ENDPOINT is genuinely polar (high-latitude port)", () => {
    const grid = syntheticGrid();
    const result = findWaterRouteResilient(
      { lat: 70, lon: 0 }, // the port itself is above the polar circle
      { lat: 0, lon: 0 },
      { grid },
    );
    expect(result.failed).toBeUndefined();
    expect(result.strategy).toBe("direct");
    expect(result.attempts).toBe(1);
    expect(result.maxAbsLatDeg!).toBeGreaterThan(POLAR_CORRIDOR_LAT_DEG);
  });

  it("returns non-retryable failures immediately (unloaded grid; far-inland endpoint)", () => {
    const unloaded = findWaterRouteResilient(
      { lat: 0, lon: 0 },
      { lat: 10, lon: 10 },
      { grid: emptyNavGrid() },
    );
    expect(unloaded.failed).toBe(ROUTER_FAILURES.notLoaded);
    expect(unloaded.strategy).toBe("direct");
    expect(unloaded.attempts).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* 2. Integration tests — REAL nav-grid-v1 artifact                    */
/* ------------------------------------------------------------------ */

describe("nav-grid artifact loader", () => {
  it("loads the real artifact with gateways", () => {
    expect(navGrid.loaded).toBe(true);
    expect(navGrid.width).toBe(1440);
    expect(navGrid.height).toBe(720);
    expect(navGrid.resolutionDeg).toBeCloseTo(0.25, 6);
    expect(navGrid.gateways.map((g) => g.key).sort()).toEqual([
      "kiel",
      "panama",
      "suez",
    ]);
  });

  it("reads known cells correctly (mid-Atlantic water, Kansas land, Gibraltar mixed)", () => {
    const atlantic = latLonToCell(25, -45);
    expect(landFraction(atlantic.latIdx, atlantic.lonIdx)).toBe(0);

    const kansas = latLonToCell(39, -98);
    expect(landFraction(kansas.latIdx, kansas.lonIdx)).toBe(255);

    const gibraltar = latLonToCell(35.95, -5.6);
    const v = landFraction(gibraltar.latIdx, gibraltar.lonIdx);
    expect(v).toBeGreaterThanOrEqual(1);
    expect(v).toBeLessThan(BLOCKED_THRESHOLD); // the strait MUST be passable
  });

  it("degrades to loaded=false on a corrupt artifact (never throws)", () => {
    // The meta JSON is not a valid NAVG binary — bad magic.
    const grid = loadNavGrid(
      `${__dirname}/../data/nav-grid-v1.meta.json`,
      `${__dirname}/../data/nav-grid-v1.meta.json`,
    );
    expect(grid.loaded).toBe(false);

    const missing = loadNavGrid(`${__dirname}/no-such-file.bin`);
    expect(missing.loaded).toBe(false);
  });
});

describe("findWaterRoute (real artifact)", () => {
  it("transits the Strait of Gibraltar (Med → Atlantic) without any gateway", () => {
    const med = { lat: 36.2, lon: -4.5 };
    const atlantic = { lat: 35.8, lon: -7.5 };
    const result = findWaterRoute(med, atlantic);

    expect(result.failed).toBeUndefined();
    expect(result.usedGateways).toEqual([]);
    expectAllWaypointsNavigable(result.waypoints, navGrid);
    // The only water path passes through the strait (~35.95N, -5.6W).
    const throughStrait = result.waypoints.some(
      (p) => Math.abs(p.lat - 35.95) < 0.8 && Math.abs(p.lon - -5.6) < 0.8,
    );
    expect(throughStrait).toBe(true);
    expect(result.distanceNm).toBeLessThan(greatCircleNm(med, atlantic) * 1.6);
  });

  const caribbean = { lat: 9.8, lon: -79.9 };
  const pacific = { lat: 8.5, lon: -79.4 };

  it("routes Caribbean → Pacific THROUGH the Panama Canal gateway", () => {
    const result = findWaterRoute(caribbean, pacific);

    expect(result.failed).toBeUndefined();
    expect(result.usedGateways).toEqual(["panama"]);
    expect(result.distanceNm).toBeLessThan(300); // approach + 40 nm transit + approach
    expectAllWaypointsNavigable(result.waypoints, navGrid);
    // Both portals present in the returned turn points.
    const near = (p: { lat: number; lon: number }, lat: number, lon: number) =>
      Math.abs(p.lat - lat) < 0.3 && Math.abs(p.lon - lon) < 0.3;
    expect(result.waypoints.some((p) => near(p, 9.36, -79.92))).toBe(true);
    expect(result.waypoints.some((p) => near(p, 8.93, -79.56))).toBe(true);
    // The canal hop is reported for land-check exemption / no-interpolation.
    expect(result.gatewayLegs).toBeDefined();
    expect(result.gatewayLegs!.map((l) => l.key)).toContain("panama");
    const panamaLeg = result.gatewayLegs!.find((l) => l.key === "panama")!;
    expect(near(result.waypoints[panamaLeg.fromIdx], 9.36, -79.92)).toBe(true);
    expect(near(result.waypoints[panamaLeg.fromIdx + 1], 8.93, -79.56)).toBe(
      true,
    );
  });

  it("is BLOCKED by the isthmus when the gateway is removed (no straight line across land)", () => {
    const noGateways: NavGridData = { ...navGrid, gateways: [] };
    const result = findWaterRoute(caribbean, pacific, {
      grid: noGateways,
      maxExpansions: 300_000,
    });

    expect(result.usedGateways).toEqual([]);
    // Either the search gives up inside the budget or it found the
    // continent-rounding route (Cape Horn) — thousands of nm, never ~50.
    if (result.failed) {
      expect([
        ROUTER_FAILURES.budgetExceeded,
        ROUTER_FAILURES.noPath,
      ]).toContain(result.failed);
    } else {
      expect(result.distanceNm).toBeGreaterThan(3000);
    }
  });

  it("does NOT route a 20 m-draft vessel through Panama (maxDraft 15.2 m)", () => {
    const result = findWaterRoute(caribbean, pacific, {
      draftM: 20,
      maxExpansions: 300_000,
    });

    expect(result.usedGateways).not.toContain("panama");
    if (!result.failed) {
      // Horn-ward long route
      expect(result.distanceNm).toBeGreaterThan(3000);
    }
  });

  it("routes Fiji → Tahiti across the antimeridian the short way", () => {
    const fiji = { lat: -18.5, lon: 178.0 };
    const tahiti = { lat: -17.4, lon: -149.9 };
    const result = findWaterRoute(fiji, tahiti);

    expect(result.failed).toBeUndefined();
    const direct = greatCircleNm(fiji, tahiti);
    expect(result.distanceNm).toBeLessThan(direct * 1.35);
    expectAllWaypointsNavigable(result.waypoints, navGrid);
  });

  it("snaps an inland-but-coastal start (Orlando) to water within 90 nm", () => {
    const orlando = { lat: 28.54, lon: -81.38 }; // fully-land cell
    const offshore = { lat: 28.5, lon: -79.5 };
    const result = findWaterRoute(orlando, offshore);

    expect(result.failed).toBeUndefined();
    expect(result.snappedStart).toBeDefined();
    expect(greatCircleNm(orlando, result.snappedStart!)).toBeLessThanOrEqual(
      90,
    );
    expect(result.waypoints[0]).toEqual(result.snappedStart);
  });

  it("fails endpoint validation for a far-inland point (Atlanta)", () => {
    const result = findWaterRoute(
      { lat: 33.749, lon: -84.388 },
      { lat: 28.5, lon: -79.5 },
    );
    expect(result.failed).toBe(ROUTER_FAILURES.noWaterNearEndpoint);
  });

  it("G9: deep-draft Lisbon → Los Angeles (Panama barred) routes on legal water — or fails naming the blocking area", () => {
    const lisbon = { lat: 38.69, lon: -9.42 };
    const la = { lat: 33.71, lon: -118.27 };
    // draft 16.8 m > Panama's 15.2 m — the canal edge must not be used.
    const result = findWaterRoute(lisbon, la, { draftM: 16.8 });

    if (result.failed) {
      // Only acceptable as an HONEST failure that names the blocking area.
      expect(result.failed).toMatch(
        /blocked-crossing: ~[\d.]+ nm land crossing near -?[\d.]+, -?[\d.]+/,
      );
      return;
    }
    expect(result.usedGateways).not.toContain("panama");
    expect(result.distanceNm).toBeGreaterThan(greatCircleNm(lisbon, la));
    expect(result.distanceNm).toBeLessThan(20_000);
    expectAllWaypointsNavigable(result.waypoints, navGrid);
    // Fixed 8 nm tolerance + distance-scaled cap: no corner-cut peninsulas
    // (the old 60-cap widened tolerance to ~64 nm here → 17 nm crossings at
    // Sintra/Alaska → honest-but-avoidable ROUTE_INFEASIBLE downstream).
    const gwIdx = new Set((result.gatewayLegs ?? []).map((l) => l.fromIdx));
    const worst = worstBlockedCrossing(result.waypoints, navGrid, gwIdx);
    expect(worst?.runNm ?? 0).toBeLessThan(MAX_CROSSING_NM);
    // SAFETY: never across the central Arctic pack ice (polar mask 80 deg —
    // with the old 85 deg mask this exact route ran at 84.9 N).
    for (const wp of result.waypoints) {
      expect(Math.abs(wp.lat)).toBeLessThan(80);
    }
  }, 30_000);

  it("keeps a leg's turn points within the 60-waypoint cap", () => {
    // Long, coast-hugging leg: Boston → Miami.
    const result = findWaterRoute(
      { lat: 42.3601, lon: -71.0589 },
      { lat: 25.76, lon: -80.13 },
    );
    expect(result.failed).toBeUndefined();
    expect(result.waypoints.length).toBeLessThanOrEqual(60);
    expectAllWaypointsNavigable(result.waypoints, navGrid);
  });

  it("G9 resilient: deep-draft Lisbon → LA retries SOUTH — a legal Cape Horn/Good Hope-class route materializes", () => {
    const lisbon = { lat: 38.69, lon: -9.42 };
    const la = { lat: 33.71, lon: -118.27 };
    // draft 16.8 m > Panama's 15.2 m: the fast path shortcuts through the
    // Northwest Passage (~74.6 N — pack ice the grid cannot see, refused by
    // the orchestrator's precise land check). The ladder must materialize
    // the legal ~12,500 nm southern route instead.
    const result = findWaterRouteResilient(lisbon, la, { draftM: 16.8 });

    expect(result.failed).toBeUndefined();
    expect(result.strategy).toMatch(/^lat-capped-(55|45)$/);
    expect(result.attempts).toBeGreaterThan(1);
    expect(result.usedGateways).not.toContain("panama");
    expect(result.distanceNm).toBeGreaterThan(11_000);
    expect(result.distanceNm).toBeLessThan(17_000);
    // Apex plausible for Cape Horn (~56 S) or Good Hope (~35 S) — never a
    // polar corridor.
    expect(result.maxAbsLatDeg!).toBeGreaterThan(30);
    expect(result.maxAbsLatDeg!).toBeLessThan(60);
    expectAllWaypointsNavigable(result.waypoints, navGrid);
    // Verify-and-repair gated the capped attempt too: every crossing < 5 nm.
    const gwIdx = new Set((result.gatewayLegs ?? []).map((l) => l.fromIdx));
    const worst = worstBlockedCrossing(result.waypoints, navGrid, gwIdx);
    expect(worst?.runNm ?? 0).toBeLessThan(MAX_CROSSING_NM);
  }, 60_000);

  it("resilient: a normal coastal route (Boston → Portland) NEVER enters the ladder", () => {
    const result = findWaterRouteResilient(
      { lat: 42.3601, lon: -71.0589 },
      { lat: 43.6591, lon: -70.2568 },
    );
    expect(result.failed).toBeUndefined();
    expect(result.strategy).toBe("direct");
    expect(result.attempts).toBe(1); // ladder-entry counter: fast path only
    expect(result.maxAbsLatDeg!).toBeLessThan(45);
  });
});
