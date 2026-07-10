/**
 * Phase 1 — graded land-crossing policy, geometry building, response mapping,
 * GO/NO-GO forcing, and compare-candidate exclusion. All pure functions from
 * planning-helpers so no agent stack (and no Resend env) is required.
 */
import { describe, it, expect } from "@jest/globals";

import {
  classifyLandCheck,
  buildLandCheckGeometry,
  mapRouteFailureForResponse,
  formatLandPosition,
  deriveGoNoGo,
  rankCompareCandidates,
  LAND_TOTAL_INFEASIBLE_NM,
  LAND_SINGLE_INFEASIBLE_NM,
  LAND_UNCHECKED_WARNING,
  MAX_ROUTE_FALLBACK_NM,
  type LandCheckResult,
  type CompareCandidate,
} from "../../services/planning-helpers";

const ROUTE_INFEASIBLE = "ROUTE_INFEASIBLE";

const crossing = (lengthNm: number, lat = 40.7, lon = -74.0, seg = 0) => ({
  segmentIndex: seg,
  lengthNm,
  lat,
  lon,
});

const result = (over: Partial<LandCheckResult>): LandCheckResult => ({
  status: "clear",
  crossings: [],
  totalCrossingNm: 0,
  ...over,
});

describe("classifyLandCheck — graded policy thresholds", () => {
  it("exposes the decided thresholds (10 nm total / 5 nm single / 50 nm fallback)", () => {
    expect(LAND_TOTAL_INFEASIBLE_NM).toBe(10);
    expect(LAND_SINGLE_INFEASIBLE_NM).toBe(5);
    expect(MAX_ROUTE_FALLBACK_NM).toBe(50);
  });

  it("total crossing > 10 nm ⇒ infeasible even when each crossing is small", () => {
    const { verdict, warnings } = classifyLandCheck(
      result({
        status: "crossing",
        crossings: [crossing(4), crossing(4), crossing(4)],
        totalCrossingNm: 12,
      }),
    );
    expect(verdict).toBe("infeasible");
    expect(warnings.join("\n")).toContain("CRITICAL");
    expect(warnings.join("\n")).toContain("DO NOT DEPART");
  });

  it("any single crossing > 5 nm ⇒ infeasible even when total ≤ 10 nm", () => {
    const { verdict, warnings } = classifyLandCheck(
      result({
        status: "crossing",
        crossings: [crossing(6, 46.6, -26.3)],
        totalCrossingNm: 6,
      }),
    );
    expect(verdict).toBe("infeasible");
    // Warning names the location of the largest crossing.
    expect(warnings[0]).toContain("46.60°N");
    expect(warnings[0]).toContain("26.30°W");
  });

  it("boundary values (exactly 10 total / exactly 5 single) stay clip-warning", () => {
    const { verdict } = classifyLandCheck(
      result({
        status: "crossing",
        crossings: [crossing(5), crossing(5)],
        totalCrossingNm: 10,
      }),
    );
    expect(verdict).toBe("clip-warning");
  });

  it("small clips ⇒ clip-warning verdict with CRITICAL warnings naming each position", () => {
    const { verdict, warnings } = classifyLandCheck(
      result({
        status: "crossing",
        crossings: [crossing(0.8, 41.15, -71.55), crossing(1.2, 36.95, -75.99)],
        totalCrossingNm: 2.0,
      }),
    );
    expect(verdict).toBe("clip-warning");
    expect(warnings).toHaveLength(2);
    for (const w of warnings) {
      expect(w).toContain("🔴 CRITICAL");
      expect(w).toContain("alter course");
      // "DO NOT PROCEED" phrasing so the coherence backstop blocks GO.
      expect(w).toMatch(/DO NOT\s+PROCEED/i);
    }
    expect(warnings[0]).toContain("41.15°N");
    expect(warnings[1]).toContain("75.99°W");
  });

  it("unchecked ⇒ unchecked verdict with the chart-verification warning (never clear)", () => {
    const { verdict, warnings } = classifyLandCheck(
      result({ status: "unchecked", reason: "db down" }),
    );
    expect(verdict).toBe("unchecked");
    expect(warnings).toContain(LAND_UNCHECKED_WARNING);
  });

  it("null/undefined result degrades to unchecked, not clear", () => {
    expect(classifyLandCheck(null).verdict).toBe("unchecked");
    expect(classifyLandCheck(undefined).verdict).toBe("unchecked");
  });

  it("clear with no endpoint findings ⇒ clear verdict, zero warnings", () => {
    const { verdict, warnings } = classifyLandCheck(result({}));
    expect(verdict).toBe("clear");
    expect(warnings).toEqual([]);
  });

  it("endpoint-on-land adds verify-position warnings but NEVER makes a route infeasible", () => {
    const { verdict, warnings } = classifyLandCheck(
      result({
        status: "clear",
        endpointsOnLand: { departure: true, destination: true },
      }),
    );
    expect(verdict).toBe("clear");
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("Departure coordinate appears to be on land");
    expect(warnings[0]).toContain("verify position");
    expect(warnings[1]).toContain(
      "Destination coordinate appears to be on land",
    );
  });

  it("endpoint warnings also surface alongside clip warnings and infeasible verdicts", () => {
    const clip = classifyLandCheck(
      result({
        status: "crossing",
        crossings: [crossing(1)],
        totalCrossingNm: 1,
        endpointsOnLand: { departure: true, destination: false },
      }),
    );
    expect(clip.verdict).toBe("clip-warning");
    expect(clip.warnings.some((w) => w.includes("Departure coordinate"))).toBe(
      true,
    );

    const infeasible = classifyLandCheck(
      result({
        status: "crossing",
        crossings: [crossing(50)],
        totalCrossingNm: 50,
        endpointsOnLand: { departure: false, destination: true },
      }),
    );
    expect(infeasible.verdict).toBe("infeasible");
    expect(
      infeasible.warnings.some((w) => w.includes("Destination coordinate")),
    ).toBe(true);
  });
});

describe("buildLandCheckGeometry — [lon,lat] order + antimeridian split", () => {
  it("builds a LineString in [lon, lat] order for an ordinary route", () => {
    const geom = buildLandCheckGeometry([
      { latitude: 41.35, longitude: -72.09 },
      { latitude: 41.29, longitude: -72.35 },
    ]);
    expect(geom).toEqual({
      type: "LineString",
      coordinates: [
        [-72.09, 41.35],
        [-72.35, 41.29],
      ],
    });
  });

  it("splits a >180° longitude jump into a MultiLineString cut at ±180", () => {
    const geom = buildLandCheckGeometry([
      { latitude: 20, longitude: 179.5 },
      { latitude: 22, longitude: -179.5 },
    ]);
    expect(geom?.type).toBe("MultiLineString");
    const parts = (geom as any).coordinates as number[][][];
    expect(parts).toHaveLength(2);
    // Eastward across the date line: first part ends at +180, second resumes
    // at -180, latitude interpolated at the midpoint (21).
    expect(parts[0][parts[0].length - 1]).toEqual([180, 21]);
    expect(parts[1][0]).toEqual([-180, 21]);
    expect(parts[1][1]).toEqual([-179.5, 22]);
  });

  it("splits the westward crossing with the boundary signs flipped", () => {
    const geom = buildLandCheckGeometry([
      { latitude: -10, longitude: -179.9 },
      { latitude: -10, longitude: 179.9 },
    ]);
    expect(geom?.type).toBe("MultiLineString");
    const parts = (geom as any).coordinates as number[][][];
    expect(parts[0][parts[0].length - 1]).toEqual([-180, -10]);
    expect(parts[1][0]).toEqual([180, -10]);
  });

  it("returns null for fewer than 2 usable points (caller must go unchecked)", () => {
    expect(buildLandCheckGeometry([])).toBeNull();
    expect(buildLandCheckGeometry([{ latitude: 1, longitude: 1 }])).toBeNull();
    expect(
      buildLandCheckGeometry([
        { latitude: NaN, longitude: 1 },
        { latitude: 2, longitude: 2 },
      ]),
    ).toBeNull();
  });
});

describe("mapRouteFailureForResponse — W2 wire shape", () => {
  it("maps internal crossings to {label, lengthNm} + totalLandNm", () => {
    const mapped = mapRouteFailureForResponse({
      reason:
        "Planned route crosses land for ≈42.0 nm — not navigable as planned",
      crossings: [crossing(42, 46.6, -26.3)],
      totalCrossingNm: 42,
    });
    expect(mapped).toEqual({
      reason:
        "Planned route crosses land for ≈42.0 nm — not navigable as planned",
      crossings: [{ label: "near 46.60°N, 26.30°W", lengthNm: 42 }],
      totalLandNm: 42,
    });
  });

  it("returns null for feasible plans", () => {
    expect(mapRouteFailureForResponse(null)).toBeNull();
    expect(mapRouteFailureForResponse(undefined)).toBeNull();
  });
});

describe("formatLandPosition", () => {
  it("formats hemispheres correctly", () => {
    expect(formatLandPosition(40.71, -74.01)).toBe("40.71°N, 74.01°W");
    expect(formatLandPosition(-33.86, 151.21)).toBe("33.86°S, 151.21°E");
  });
  it("never throws on non-finite input", () => {
    expect(formatLandPosition(NaN, 0)).toBe("unknown position");
  });
});

describe("deriveGoNoGo — ROUTE_INFEASIBLE forcing", () => {
  it("forces NO-GO/critical/Poor for infeasible plans even with zero warnings", () => {
    expect(deriveGoNoGo([], false, true)).toEqual({
      goNoGo: "NO-GO",
      overallRisk: "critical",
      safetyScore: "Poor",
    });
  });

  it("keeps the existing conservative string-matching for feasible plans", () => {
    expect(deriveGoNoGo([], false, false).goNoGo).toBe("GO");
    expect(deriveGoNoGo(["🔴 CRITICAL: thing"], false, false).goNoGo).toBe(
      "NO-GO",
    );
    expect(deriveGoNoGo(["⚠️ minor note"], false, false).goNoGo).toBe(
      "CAUTION",
    );
    expect(deriveGoNoGo([], true, false).goNoGo).toBe("NO-GO");
  });
});

describe("rankCompareCandidates — ROUTE_INFEASIBLE exclusion", () => {
  const okCandidate = (
    riskStatus: string,
    score: number,
    planStatus?: string,
  ): CompareCandidate => ({
    departureTime: "2026-07-11T10:00:00Z",
    status: "ok",
    plan: {
      status: planStatus,
      riskScore: { status: riskStatus, score },
      summary: { estimatedArrival: "2026-07-12T10:00:00Z" },
    },
  });

  it("an infeasible candidate can never win best window, even with the top score", () => {
    const candidates = [
      okCandidate("GO", 95, ROUTE_INFEASIBLE), // best score but crosses land
      okCandidate("CAUTION", 60, "OK"),
    ];
    const { bestIndex, notes } = rankCompareCandidates(
      candidates,
      ROUTE_INFEASIBLE,
    );
    expect(bestIndex).toBe(1);
    expect(notes.some((n) => n.includes("excluded"))).toBe(true);
  });

  it("all candidates infeasible ⇒ no best window and an explicit summary note", () => {
    const candidates = [
      okCandidate("GO", 95, ROUTE_INFEASIBLE),
      okCandidate("GO", 90, ROUTE_INFEASIBLE),
    ];
    const { bestIndex, notes } = rankCompareCandidates(
      candidates,
      ROUTE_INFEASIBLE,
    );
    expect(bestIndex).toBeNull();
    expect(notes.some((n) => n.includes("not navigable as planned"))).toBe(
      true,
    );
  });

  it("all candidates errored ⇒ null best index (pre-existing behavior)", () => {
    const candidates: CompareCandidate[] = [
      { departureTime: "t", status: "error", error: "boom" },
    ];
    expect(rankCompareCandidates(candidates, ROUTE_INFEASIBLE).bestIndex).toBe(
      null,
    );
  });

  it("feasible ranking unchanged: GO beats CAUTION, higher score wins ties", () => {
    const candidates = [
      okCandidate("CAUTION", 70, "OK"),
      okCandidate("GO", 80, "OK"),
      okCandidate("GO", 85, "OK"),
    ];
    expect(rankCompareCandidates(candidates, ROUTE_INFEASIBLE).bestIndex).toBe(
      2,
    );
  });
});
