import { describe, it, expect } from "@jest/globals";

import {
  MS_PER_HOUR,
  MS_PER_DAY,
  computeForecastDays,
  tideWindowFor,
  dedupeWarnings,
  selectForecastPeriod,
  validateDepartureSemantics,
  resolveMotoringFraction,
  computeFuelWater,
  extractVerifiedMinClearanceFt,
  countShallowWaterHazards,
  findBlockingCriticalWarnings,
  applyRiskCoherenceBackstop,
  COHERENCE_DOWNGRADE_NOTE,
  SAIL_DEFAULT_MOTORING_FRACTION,
  BLOCKING_WARNING_RE,
  RequestWaypointsSchema,
  RoutingModeSchema,
  draftFeetToMeters,
  formatGatewayLabel,
  buildRouteAdjustmentInfo,
  buildRouteAdjustmentFailedWarning,
  isInlandEndpointError,
  INLAND_ENDPOINT_ERROR_CODE,
  INLAND_ENDPOINT_HTTP_MESSAGE,
  extractSamplingWaypoints,
  deriveGoNoGo,
  COSMETIC_ADJUSTMENT_NM,
  USER_WAYPOINT_MATCH_TOLERANCE_DEG,
  matchesRequestWaypoint,
  mapRouteWaypointsForWire,
  buildRouteWeatherSamples,
  assembleRouteWeatherBlock,
  buildForecastHorizonWarning,
  foldRouteWeatherForRisk,
  ROUTE_WEATHER_SAMPLING_UNAVAILABLE_WARNING,
  type WireRouteWaypoint,
} from "../../services/planning-helpers";

describe("computeForecastDays", () => {
  it("returns the 3-day floor for an imminent short passage", () => {
    expect(computeForecastDays(0, 10)).toBe(3);
  });

  it("covers lead time plus passage duration with one day of slack", () => {
    // Departing in 48h, 60h passage → ceil(108/24)+1 = 6
    expect(computeForecastDays(48, 60)).toBe(6);
  });

  it("clamps to the 16-day Open-Meteo maximum", () => {
    expect(computeForecastDays(24 * 10, 24 * 20)).toBe(16);
  });

  it("treats non-finite inputs as zero (conservative floor, never NaN)", () => {
    expect(computeForecastDays(NaN, NaN)).toBe(3);
    expect(computeForecastDays(-5, Infinity)).toBe(3);
  });
});

describe("tideWindowFor", () => {
  it("brackets the event with [-1 day, +2 days]", () => {
    const eventMs = Date.UTC(2026, 6, 20, 12, 0, 0);
    const window = tideWindowFor(eventMs);
    expect(new Date(window.startDate).getTime()).toBe(eventMs - MS_PER_DAY);
    expect(new Date(window.endDate).getTime()).toBe(eventMs + 2 * MS_PER_DAY);
  });
});

describe("dedupeWarnings", () => {
  it("removes exact duplicates preserving first-occurrence order", () => {
    const input = [
      "⚠️ HAZARD: shoal",
      "Weather unavailable",
      "⚠️ HAZARD: shoal",
      "Tidal data stale",
      "⚠️ HAZARD: shoal",
      "Weather unavailable",
    ];
    expect(dedupeWarnings(input)).toEqual([
      "⚠️ HAZARD: shoal",
      "Weather unavailable",
      "Tidal data stale",
    ]);
  });

  it("never merges non-identical warnings", () => {
    const input = ["Wind 20 kt", "Wind 21 kt", "wind 20 kt"];
    expect(dedupeWarnings(input)).toEqual(input);
  });

  it("handles the empty list", () => {
    expect(dedupeWarnings([])).toEqual([]);
  });
});

describe("selectForecastPeriod", () => {
  const periods = [
    {
      name: "p0",
      startTime: "2026-07-10T00:00:00Z",
      endTime: "2026-07-10T12:00:00Z",
    },
    {
      name: "p1",
      startTime: "2026-07-10T12:00:00Z",
      endTime: "2026-07-11T00:00:00Z",
    },
    {
      name: "p2",
      startTime: "2026-07-11T00:00:00Z",
      endTime: "2026-07-11T12:00:00Z",
    },
  ];

  it("selects the period whose window contains the target", () => {
    const { period, aligned } = selectForecastPeriod(
      periods,
      "2026-07-10T15:00:00Z",
    );
    expect(period.name).toBe("p1");
    expect(aligned).toBe(true);
  });

  it("selects the nearest period when the target is outside all windows", () => {
    const { period, aligned } = selectForecastPeriod(
      periods,
      "2026-07-14T00:00:00Z",
    );
    expect(period.name).toBe("p2");
    expect(aligned).toBe(true);
  });

  it("supports Open-Meteo style `time` fields without endTime", () => {
    const omPeriods = [
      { time: "2026-07-10T00:00:00Z", windSpeed: 10 },
      { time: "2026-07-10T06:00:00Z", windSpeed: 15 },
      { time: "2026-07-10T12:00:00Z", windSpeed: 20 },
    ];
    const { period, aligned } = selectForecastPeriod(
      omPeriods,
      "2026-07-10T07:00:00Z",
    );
    expect(period.windSpeed).toBe(15);
    expect(aligned).toBe(true);
  });

  it("falls back to periods[0] with aligned=false when no time fields exist", () => {
    const bare = [{ conditions: "Fair" }, { conditions: "Rain" }];
    const { period, aligned } = selectForecastPeriod(
      bare,
      "2026-07-10T07:00:00Z",
    );
    expect(period.conditions).toBe("Fair");
    expect(aligned).toBe(false);
  });

  it("falls back to periods[0] with aligned=false when the target is unparseable", () => {
    const { period, aligned } = selectForecastPeriod(periods, "not-a-date");
    expect(period.name).toBe("p0");
    expect(aligned).toBe(false);
  });

  it("returns undefined for an empty period list", () => {
    const { period, aligned } = selectForecastPeriod(
      [],
      "2026-07-10T07:00:00Z",
    );
    expect(period).toBeUndefined();
    expect(aligned).toBe(false);
  });
});

describe("validateDepartureSemantics", () => {
  const nowMs = Date.UTC(2026, 6, 9, 12, 0, 0);
  const boston = { latitude: 42.3601, longitude: -71.0589 };
  const portland = { latitude: 43.6591, longitude: -70.2568 };

  it("rejects a departure time more than 24h in the past", () => {
    const error = validateDepartureSemantics(
      {
        departure: {
          ...boston,
          time: new Date(nowMs - 25 * MS_PER_HOUR).toISOString(),
        },
        destination: portland,
      },
      nowMs,
    );
    expect(error).toBe(
      "Departure time is in the past — choose a future departure",
    );
  });

  it("accepts a departure time less than 24h in the past (timezone slack)", () => {
    const error = validateDepartureSemantics(
      {
        departure: {
          ...boston,
          time: new Date(nowMs - 23 * MS_PER_HOUR).toISOString(),
        },
        destination: portland,
      },
      nowMs,
    );
    expect(error).toBeNull();
  });

  it("accepts a future departure and a missing departure time", () => {
    expect(
      validateDepartureSemantics(
        {
          departure: {
            ...boston,
            time: new Date(nowMs + 48 * MS_PER_HOUR).toISOString(),
          },
          destination: portland,
        },
        nowMs,
      ),
    ).toBeNull();
    expect(
      validateDepartureSemantics(
        { departure: { ...boston }, destination: portland },
        nowMs,
      ),
    ).toBeNull();
  });

  it("rejects identical departure and destination coordinates without waypoints", () => {
    const error = validateDepartureSemantics(
      {
        departure: { ...boston },
        destination: { ...boston },
      },
      nowMs,
    );
    expect(error).toBe(
      "Departure and destination are the same point — add at least one intermediate waypoint to plan a loop route.",
    );
  });

  it("rejects near-identical coordinates within 0.001° without waypoints", () => {
    const error = validateDepartureSemantics(
      {
        departure: { ...boston },
        destination: {
          latitude: boston.latitude + 0.0005,
          longitude: boston.longitude - 0.0005,
        },
        waypoints: [],
      },
      nowMs,
    );
    expect(error).toBe(
      "Departure and destination are the same point — add at least one intermediate waypoint to plan a loop route.",
    );
  });

  it("accepts departure == destination as a loop route when ≥1 waypoint is supplied", () => {
    const error = validateDepartureSemantics(
      {
        departure: { ...boston },
        destination: { ...boston },
        waypoints: [{ latitude: 42.5, longitude: -70.5 }],
      },
      nowMs,
    );
    expect(error).toBeNull();
  });

  it("accepts distinct points just outside the 0.001° tolerance", () => {
    const error = validateDepartureSemantics(
      {
        departure: { ...boston },
        destination: {
          latitude: boston.latitude + 0.002,
          longitude: boston.longitude,
        },
      },
      nowMs,
    );
    expect(error).toBeNull();
  });
});

describe("resolveMotoringFraction", () => {
  it("defaults sailboats to 30% engine time", () => {
    expect(resolveMotoringFraction("sailboat")).toBe(
      SAIL_DEFAULT_MOTORING_FRACTION,
    );
    expect(resolveMotoringFraction("Ketch")).toBe(0.3);
  });

  it("honors a valid override for sailing vessels", () => {
    expect(resolveMotoringFraction("sailboat", 0.6)).toBe(0.6);
    expect(resolveMotoringFraction("sailboat", 0)).toBe(0);
    expect(resolveMotoringFraction("sailboat", 1)).toBe(1);
  });

  it("ignores out-of-range or non-finite overrides (conservative default)", () => {
    expect(resolveMotoringFraction("sailboat", 1.5)).toBe(0.3);
    expect(resolveMotoringFraction("sailboat", -0.1)).toBe(0.3);
    expect(resolveMotoringFraction("sailboat", NaN)).toBe(0.3);
  });

  it("pins non-sail and unknown vessel types to 100% — a powerboat cannot understate fuel burn via override", () => {
    expect(resolveMotoringFraction("powerboat")).toBe(1.0);
    expect(resolveMotoringFraction("trawler", 0.3)).toBe(1.0);
    expect(resolveMotoringFraction(undefined)).toBe(1.0);
  });
});

describe("computeFuelWater", () => {
  const sailVessel = {
    type: "sailboat",
    fuelCapacity: 200, // litres
    fuelRatePerHour: 4, // → 50 h endurance
    waterCapacity: 300, // litres
    waterRatePerDay: 20, // → 15 d endurance
  };

  it("computes the shared-contract block from the BUFFERED duration and motoring model", () => {
    const { fuelWater, warnings } = computeFuelWater(sailVessel, 48);
    expect(fuelWater).not.toBeNull();
    // 48 h × 0.3 motoring = 14.4 engine-hours planned
    expect(fuelWater!.fuelHoursPlanned).toBeCloseTo(14.4);
    expect(fuelWater!.fuelHoursAvailable).toBeCloseTo(50);
    expect(fuelWater!.waterDaysPlanned).toBeCloseTo(2);
    expect(fuelWater!.waterDaysAvailable).toBeCloseTo(15);
    expect(fuelWater!.assumptions).toEqual({
      motoringFraction: 0.3,
      usedBufferedDuration: true,
    });
    // 50 h ≥ 14.4 × 1.3 and 15 d ≥ 2 × 1.3 — no warnings
    expect(warnings).toEqual([]);
  });

  it("emits the CRITICAL do-not-depart fuel warning stating the motoring assumption", () => {
    // 48 h × 0.3 = 14.4 h planned; ×1.3 = 18.72 h required > 10 h aboard
    const { warnings } = computeFuelWater(
      { ...sailVessel, fuelCapacity: 40 }, // 40/4 = 10 h endurance
      48,
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("🔴 CRITICAL: Insufficient fuel");
    expect(warnings[0]).toContain("30% reserve");
    expect(warnings[0]).toContain("engine use ~30% of passage time");
    expect(warnings[0]).toContain("adjust motoringFraction if you motor more");
    expect(warnings[0]).toContain("DO NOT depart without additional fuel");
  });

  it("emits the CRITICAL water warning against the buffered duration", () => {
    // 96 h → 4 d planned; ×1.3 = 5.2 d required > 60/20 = 3 d aboard
    const { warnings } = computeFuelWater(
      { ...sailVessel, waterCapacity: 60 },
      96,
    );
    expect(warnings.some((w) => w.includes("Insufficient water"))).toBe(true);
    expect(
      warnings.some((w) =>
        w.includes("DO NOT depart without additional water"),
      ),
    ).toBe(true);
  });

  it("plans 100% engine time for powerboats", () => {
    const { fuelWater } = computeFuelWater(
      { type: "powerboat", fuelCapacity: 200, fuelRatePerHour: 4 },
      48,
    );
    expect(fuelWater!.fuelHoursPlanned).toBeCloseTo(48);
    expect(fuelWater!.assumptions.motoringFraction).toBe(1.0);
  });

  it("returns null (reserves honestly unknown) when tankage fields are absent or incomplete", () => {
    expect(computeFuelWater(undefined, 48).fuelWater).toBeNull();
    expect(computeFuelWater({ type: "sailboat" }, 48).fuelWater).toBeNull();
    // Incomplete pair: capacity without a burn rate is not computable
    expect(
      computeFuelWater({ type: "sailboat", fuelCapacity: 200 }, 48).fuelWater,
    ).toBeNull();
  });

  it("omits an incomplete pair while keeping the complete one", () => {
    const { fuelWater } = computeFuelWater(
      { type: "sailboat", fuelCapacity: 200, fuelRatePerHour: 4 },
      48,
    );
    expect(fuelWater!.fuelHoursPlanned).toBeDefined();
    expect(fuelWater!.waterDaysPlanned).toBeUndefined();
    expect(fuelWater!.waterDaysAvailable).toBeUndefined();
  });

  it("returns null for a non-positive or non-finite duration", () => {
    expect(computeFuelWater(sailVessel, 0).fuelWater).toBeNull();
    expect(computeFuelWater(sailVessel, NaN).fuelWater).toBeNull();
  });
});

describe("extractVerifiedMinClearanceFt", () => {
  const shallow = (description: string, severity = "high") => ({
    type: "shallow_water",
    severity,
    description: `Shallow water: ${description}`,
  });

  it("parses the 'Only X.Xft clearance' critical form", () => {
    expect(
      extractVerifiedMinClearanceFt([
        shallow(
          "CRITICAL: Only 0.5ft clearance under keel. Extreme grounding risk.",
          "critical",
        ),
      ]),
    ).toBeCloseTo(0.5);
  });

  it("parses the 'Clearance X.Xft is below…' high-risk form", () => {
    expect(
      extractVerifiedMinClearanceFt([
        shallow(
          "HIGH RISK: Clearance 1.5ft is below recommended minimum 2.0ft.",
        ),
      ]),
    ).toBeCloseTo(1.5);
  });

  it("derives NEGATIVE clearance from the will-ground form (actual depth − draft)", () => {
    expect(
      extractVerifiedMinClearanceFt([
        shallow(
          "CRITICAL: Vessel will ground! Charted depth (10.0ft + 1.0ft tide = 11.0ft) is less than vessel draft (12.0ft). DO NOT PROCEED.",
          "critical",
        ),
      ]),
    ).toBeCloseTo(-1.0);
  });

  it("takes the minimum across multiple hazards", () => {
    expect(
      extractVerifiedMinClearanceFt([
        shallow(
          "HIGH RISK: Clearance 1.8ft is below recommended minimum 2.0ft.",
        ),
        shallow("CRITICAL: Only 0.4ft clearance under keel.", "critical"),
      ]),
    ).toBeCloseTo(0.4);
  });

  it("returns undefined for non-shallow hazards or unparseable text — never fabricates", () => {
    expect(extractVerifiedMinClearanceFt([])).toBeUndefined();
    expect(
      extractVerifiedMinClearanceFt([
        { type: "restricted_area", description: "Clearance 1.5ft is" },
        shallow("depth data mangled beyond recognition"),
      ]),
    ).toBeUndefined();
  });
});

describe("countShallowWaterHazards", () => {
  it("buckets critical/severe/high as critical and moderate/low as moderate", () => {
    const counts = countShallowWaterHazards([
      { type: "shallow_water", severity: "critical" },
      { type: "shallow_water", severity: "high" },
      { type: "shallow_water", severity: "moderate" },
      { type: "shallow_water", severity: "low" },
      { type: "restricted_area", severity: "critical" }, // ignored
    ]);
    expect(counts).toEqual({ critical: 2, moderate: 2 });
  });

  it("fails safe: an unclassifiable shallow-water severity counts as critical", () => {
    expect(countShallowWaterHazards([{ type: "shallow_water" }])).toEqual({
      critical: 1,
      moderate: 0,
    });
  });
});

describe("risk-score coherence backstop (invariant 3)", () => {
  const goScore = () => ({
    status: "GO",
    breakdown: [
      { category: "weather", contributors: [] as string[] },
      { category: "hazards", contributors: [] as string[] },
    ],
  });

  it("matches CRITICAL do-not-depart/proceed warnings only", () => {
    expect(
      findBlockingCriticalWarnings([
        "🔴 CRITICAL: Insufficient fuel … DO NOT depart without additional fuel.",
        "⚠️ HAZARD: Shallow water … DO NOT PROCEED - find alternative route",
        "⚠️ Weather data is 45 minutes old and approaching staleness.",
        "ℹ️ Forecast model run is 4h old — normal for NOAA forecast cadence",
      ]),
    ).toHaveLength(2);
    expect(findBlockingCriticalWarnings(undefined)).toEqual([]);
  });

  it("downgrades a GO to CAUTION and appends the contributor note", () => {
    const score = goScore();
    const causes = applyRiskCoherenceBackstop(score, [
      "🔴 CRITICAL: Insufficient water … DO NOT depart without additional water.",
    ]);
    expect(causes).toHaveLength(1);
    expect(score.status).toBe("CAUTION");
    const hazardsCat = score.breakdown.find((b) => b.category === "hazards")!;
    expect(hazardsCat.contributors).toContain(COHERENCE_DOWNGRADE_NOTE);
  });

  it("never touches a CAUTION or NO-GO verdict", () => {
    const caution = { status: "CAUTION", breakdown: [] };
    expect(
      applyRiskCoherenceBackstop(caution, ["🔴 CRITICAL: DO NOT depart"]),
    ).toBeNull();
    expect(caution.status).toBe("CAUTION");
    const nogo = { status: "NO-GO", breakdown: [] };
    expect(
      applyRiskCoherenceBackstop(nogo, ["🔴 CRITICAL: DO NOT PROCEED"]),
    ).toBeNull();
    expect(nogo.status).toBe("NO-GO");
  });

  it("leaves a coherent GO untouched", () => {
    const score = goScore();
    expect(
      applyRiskCoherenceBackstop(score, [
        "⚠️ Weather data is 45 minutes old and approaching staleness.",
      ]),
    ).toBeNull();
    expect(score.status).toBe("GO");
  });
});

// ---------------------------------------------------------------------------
// Phase 2/3 — auto-avoid request schema, draft units, routeAdjustment
// surfacing, inland-endpoint validation mapping
// ---------------------------------------------------------------------------

describe("RequestWaypointsSchema / RoutingModeSchema", () => {
  it("routing defaults to 'auto-avoid' when absent", () => {
    expect(RoutingModeSchema.parse(undefined)).toBe("auto-avoid");
  });

  it("routing accepts 'direct' and rejects unknown modes", () => {
    expect(RoutingModeSchema.parse("direct")).toBe("direct");
    expect(RoutingModeSchema.safeParse("teleport").success).toBe(false);
  });

  it("waypoints are optional and validate lat/lon bounds", () => {
    expect(RequestWaypointsSchema.parse(undefined)).toBeUndefined();
    const ok = RequestWaypointsSchema.safeParse([
      { latitude: 41.5, longitude: -70.7, name: "Canal east" },
    ]);
    expect(ok.success).toBe(true);
    expect(
      RequestWaypointsSchema.safeParse([{ latitude: 91, longitude: 0 }])
        .success,
    ).toBe(false);
    expect(
      RequestWaypointsSchema.safeParse([{ latitude: 0, longitude: -181 }])
        .success,
    ).toBe(false);
  });

  it("caps the waypoint list at 200", () => {
    const many = Array.from({ length: 201 }, (_, i) => ({
      latitude: 40 + i * 0.01,
      longitude: -70,
    }));
    expect(RequestWaypointsSchema.safeParse(many).success).toBe(false);
    expect(RequestWaypointsSchema.safeParse(many.slice(0, 200)).success).toBe(
      true,
    );
  });
});

describe("draftFeetToMeters (UNITS DECISION: product draft is FEET)", () => {
  it("converts feet to metres exactly (1 ft = 0.3048 m)", () => {
    expect(draftFeetToMeters(6)).toBeCloseTo(1.8288, 6);
    expect(draftFeetToMeters(20)).toBeCloseTo(6.096, 6);
  });

  it("returns undefined for absent/zero/negative/non-finite drafts (router applies no gate)", () => {
    expect(draftFeetToMeters(undefined)).toBeUndefined();
    expect(draftFeetToMeters(null)).toBeUndefined();
    expect(draftFeetToMeters(0)).toBeUndefined();
    expect(draftFeetToMeters(-3)).toBeUndefined();
    expect(draftFeetToMeters(Number.NaN)).toBeUndefined();
  });
});

describe("buildRouteAdjustmentInfo", () => {
  const full = {
    addedWaypoints: 3,
    addedNm: 12.4,
    usedGateways: ["panama"],
    snappedStart: { lat: 28.4, lon: -80.6 },
  };

  it("returns null block and no warnings when the route was not adjusted", () => {
    expect(buildRouteAdjustmentInfo(null)).toEqual({
      routeAdjustment: null,
      warnings: [],
      cosmetic: false,
    });
    expect(buildRouteAdjustmentInfo(undefined).routeAdjustment).toBeNull();
    expect(buildRouteAdjustmentInfo(undefined).cosmetic).toBe(false);
  });

  it("builds the frontend RouteAdjustment wire shape exactly", () => {
    const { routeAdjustment } = buildRouteAdjustmentInfo(full);
    expect(routeAdjustment).toEqual({
      addedWaypoints: 3,
      addedNm: 12.4,
      usedGateways: ["panama"],
      snapped: true,
      note: "Verify the adjusted track against official charts before departure.",
    });
  });

  it("emits the ℹ️ headline with waypoint count and added distance", () => {
    const { warnings } = buildRouteAdjustmentInfo(full);
    expect(warnings[0]).toBe(
      "ℹ️ Route automatically adjusted to stay in navigable water (+3 waypoints, +12.4 nm)",
    );
    // 5.8 nm: above the cosmetic threshold so the note is emitted.
    const single = buildRouteAdjustmentInfo({
      addedWaypoints: 1,
      addedNm: 5.8,
      usedGateways: [],
    });
    expect(single.warnings[0]).toContain("(+1 waypoint, +5.8 nm)");
    expect(single.routeAdjustment?.snapped).toBe(false);
  });

  it("adds a pilotage line per gateway and a chart-verify line when snapped", () => {
    const { warnings } = buildRouteAdjustmentInfo(full);
    expect(warnings).toContain(
      "ℹ️ Route transits the Panama Canal — pilotage/booking may be required; check transit requirements before departure",
    );
    expect(warnings).toContain(
      "ℹ️ Departure/destination moved to the nearest navigable water — verify the final harbor approach on official charts",
    );
  });

  it("INFO CONTRACT: never emits wording that trips the coherence backstop or deriveGoNoGo", () => {
    const { warnings } = buildRouteAdjustmentInfo({
      addedWaypoints: 7,
      addedNm: 210.3,
      usedGateways: ["panama", "suez", "kiel", "corinth"],
      snappedStart: { lat: 1, lon: 2 },
      snappedEnd: { lat: 3, lon: 4 },
    });
    for (const w of warnings) {
      expect(w).not.toMatch(BLOCKING_WARNING_RE);
      for (const trigger of [
        "CRITICAL",
        "GALE",
        "ROUGH SEAS",
        "DANGEROUS",
        "REJECTED",
        "NO-GO",
        "⚠️",
        "HAZARD",
        "CAUTION",
      ]) {
        expect(w).not.toContain(trigger);
      }
    }
    // End-to-end guard: a plan whose ONLY warnings are adjustment notes
    // must still derive GO (informational, not caution/critical).
    expect(deriveGoNoGo(warnings, false, false).goNoGo).toBe("GO");
  });

  it("degrades unknown gateway keys honestly", () => {
    expect(formatGatewayLabel("panama")).toBe("Panama Canal");
    expect(formatGatewayLabel("corinth")).toBe("corinth gateway");
  });

  it("sanitises non-finite numbers and non-string gateways", () => {
    const { routeAdjustment, warnings } = buildRouteAdjustmentInfo({
      addedWaypoints: Number.NaN,
      addedNm: undefined as unknown as number,
      usedGateways: [null, "", "kiel"] as unknown as string[],
    });
    expect(routeAdjustment).toEqual(
      expect.objectContaining({
        addedWaypoints: 0,
        addedNm: 0,
        usedGateways: ["kiel"],
        snapped: false,
      }),
    );
    expect(warnings[0]).toContain("(+0 waypoints, +0.0 nm)");
    expect(warnings[1]).toContain("Kiel Canal");
  });
});

describe("buildRouteAdjustmentInfo — cosmetic suppression (stint 5)", () => {
  it("suppresses the note when the route agent flags cosmetic=true", () => {
    // addedNm 12 is ABOVE the local threshold — only the flag triggers here,
    // proving the flag path works independently of belt-and-braces.
    const out = buildRouteAdjustmentInfo({
      addedWaypoints: 2,
      addedNm: 12.0,
      usedGateways: [],
      cosmetic: true,
    });
    expect(out).toEqual({
      routeAdjustment: null,
      warnings: [],
      cosmetic: true,
    });
  });

  it("belt-and-braces: suppresses <5 nm gateway-less unsnapped adjustments even without the flag (older cached payloads)", () => {
    const out = buildRouteAdjustmentInfo({
      addedWaypoints: 4,
      addedNm: 3.2,
      usedGateways: [],
    });
    expect(out.routeAdjustment).toBeNull();
    expect(out.warnings).toEqual([]);
    expect(out.cosmetic).toBe(true);
  });

  it(`emits at exactly ${COSMETIC_ADJUSTMENT_NM} nm (threshold is strictly less-than)`, () => {
    const out = buildRouteAdjustmentInfo({
      addedWaypoints: 2,
      addedNm: COSMETIC_ADJUSTMENT_NM,
      usedGateways: [],
    });
    expect(out.cosmetic).toBe(false);
    expect(out.routeAdjustment?.addedNm).toBe(COSMETIC_ADJUSTMENT_NM);
  });

  it("SAFETY: never suppresses a gateway transit, even flagged cosmetic with tiny added nm", () => {
    const out = buildRouteAdjustmentInfo({
      addedWaypoints: 1,
      addedNm: 0.4,
      usedGateways: ["panama"],
      cosmetic: true,
    });
    expect(out.cosmetic).toBe(false);
    expect(out.routeAdjustment?.usedGateways).toEqual(["panama"]);
    expect(out.warnings.some((w) => w.includes("Panama Canal"))).toBe(true);
  });

  it("SAFETY: never suppresses an endpoint snap, even flagged cosmetic with tiny added nm", () => {
    const out = buildRouteAdjustmentInfo({
      addedWaypoints: 1,
      addedNm: 0.4,
      usedGateways: [],
      snappedEnd: { lat: 41.5, lon: -70.7 },
      cosmetic: true,
    });
    expect(out.cosmetic).toBe(false);
    expect(out.routeAdjustment?.snapped).toBe(true);
    expect(
      out.warnings.some((w) => w.includes("nearest navigable water")),
    ).toBe(true);
  });
});

describe("matchesRequestWaypoint (0.05° user-waypoint matcher)", () => {
  const reqs = [{ latitude: 41.0, longitude: -70.0 }];

  it("matches within the tolerance on both axes", () => {
    expect(matchesRequestWaypoint(41.04, -70.04, reqs)).toBe(true);
    expect(
      matchesRequestWaypoint(41 + USER_WAYPOINT_MATCH_TOLERANCE_DEG, -70, reqs),
    ).toBe(true);
  });

  it("rejects when either axis exceeds the tolerance", () => {
    expect(matchesRequestWaypoint(41.06, -70.0, reqs)).toBe(false);
    expect(matchesRequestWaypoint(41.0, -70.06, reqs)).toBe(false);
  });

  it("wraps longitude across the antimeridian", () => {
    const dateline = [{ latitude: 52.0, longitude: -179.99 }];
    expect(matchesRequestWaypoint(52.0, 179.98, dateline)).toBe(true);
    expect(matchesRequestWaypoint(52.0, 179.9, dateline)).toBe(false);
  });

  it("returns false for an empty request list", () => {
    expect(matchesRequestWaypoint(41, -70, [])).toBe(false);
  });
});

describe("mapRouteWaypointsForWire (stint-5 wire contract)", () => {
  it("returns [] for missing/non-array input", () => {
    expect(mapRouteWaypointsForWire(undefined)).toEqual([]);
    expect(mapRouteWaypointsForWire(null)).toEqual([]);
    expect(mapRouteWaypointsForWire({ not: "an array" })).toEqual([]);
  });

  it("derives departure/destination by position and computed for the middle", () => {
    const wps = mapRouteWaypointsForWire([
      { lat: 41.0, lon: -70.0, name: "Start" },
      { lat: 41.5, lon: -69.5 },
      { lat: 42.0, lon: -69.0, name: "End" },
    ]);
    expect(wps.map((w) => w.kind)).toEqual([
      "departure",
      "computed-waypoint",
      "destination",
    ]);
    expect(wps[0].name).toBe("Start");
    expect(wps[1].name).toBeUndefined();
  });

  it("accepts both {latitude,longitude} and {lat,lon|lng} shapes and drops non-finite coords", () => {
    const wps = mapRouteWaypointsForWire([
      { latitude: 41.0, longitude: -70.0 },
      { lat: "not-a-number", lon: -69.5 },
      { lat: 41.5, lng: -69.4 },
      { latitude: 42.0, longitude: -69.0 },
    ]);
    expect(wps).toHaveLength(3);
    expect(wps[1]).toEqual(
      expect.objectContaining({ latitude: 41.5, longitude: -69.4 }),
    );
  });

  it("normalizes eta from Date AND ISO string to ISO; omits invalid values", () => {
    const iso = "2026-07-12T06:00:00.000Z";
    const wps = mapRouteWaypointsForWire([
      { lat: 41, lon: -70, eta: new Date(iso) },
      { lat: 41.5, lon: -69.5, eta: iso },
      { lat: 41.7, lon: -69.3, eta: "not a date" },
      { lat: 42, lon: -69 },
    ]);
    expect(wps[0].eta).toBe(iso);
    expect(wps[1].eta).toBe(iso);
    expect(wps[2].eta).toBeUndefined();
    expect(wps[3].eta).toBeUndefined();
  });

  it("maps distanceFromPrevious→distanceFromPreviousNm and distance→cumulativeDistanceNm", () => {
    const wps = mapRouteWaypointsForWire([
      { lat: 41, lon: -70, distance: 0 },
      { lat: 41.5, lon: -69.5, distance: 42.5, distanceFromPrevious: 42.5 },
      { lat: 42, lon: -69, distance: 80.1, distanceFromPrevious: 37.6 },
    ]);
    expect(wps[0].cumulativeDistanceNm).toBe(0);
    expect(wps[0].distanceFromPreviousNm).toBeUndefined(); // no previous leg
    expect(wps[1]).toEqual(
      expect.objectContaining({
        distanceFromPreviousNm: 42.5,
        cumulativeDistanceNm: 42.5,
      }),
    );
    expect(wps[2].distanceFromPreviousNm).toBe(37.6);
  });

  it("derives leg nm from cumulative deltas when distanceFromPrevious is absent, clamped ≥0", () => {
    const wps = mapRouteWaypointsForWire([
      { lat: 41, lon: -70, distance: 0 },
      { lat: 41.5, lon: -69.5, distance: 42.5 },
      { lat: 41.7, lon: -69.3 }, // no cumulative — leg unknowable, omit
      { lat: 42, lon: -69, distance: 80 },
    ]);
    expect(wps[1].distanceFromPreviousNm).toBe(42.5);
    expect(wps[2].distanceFromPreviousNm).toBeUndefined();
    expect(wps[3].distanceFromPreviousNm).toBeUndefined();
  });

  it("labels the gateway entry anchor AND its exit portal anchor 'gateway', with gatewayTransitNext on the entry", () => {
    const wps = mapRouteWaypointsForWire([
      { lat: 26.0, lon: -78.0 },
      { lat: 9.35, lon: -79.9, gatewayTransit: "panama" },
      { lat: 8.9, lon: -79.5 },
      { lat: 0.0, lon: -90.0 },
      { lat: -33.0, lon: -110.0 },
    ]);
    expect(wps[1].kind).toBe("gateway");
    expect(wps[1].gatewayTransitNext).toBe("panama");
    expect(wps[2].kind).toBe("gateway"); // portal anchor at the transit exit
    expect(wps[2].gatewayTransitNext).toBeUndefined();
    expect(wps[3].kind).toBe("computed-waypoint");
  });

  it("labels routed points matching a REQUEST waypoint within 0.05° 'user-waypoint'", () => {
    const request = [{ latitude: 41.5, longitude: -69.5, name: "My mark" }];
    const wps = mapRouteWaypointsForWire(
      [
        { lat: 41.0, lon: -70.0 },
        { lat: 41.52, lon: -69.53 }, // within 0.05° of the request mark
        { lat: 41.58, lon: -69.4 }, // 0.08° off — computed
        { lat: 42.0, lon: -69.0 },
      ],
      request,
    );
    expect(wps[1].kind).toBe("user-waypoint");
    expect(wps[2].kind).toBe("computed-waypoint");
  });

  it("endpoints keep departure/destination kind even when they coincide with a request waypoint (loop route)", () => {
    const request = [{ latitude: 41.0, longitude: -70.0 }];
    const wps = mapRouteWaypointsForWire(
      [
        { lat: 41.0, lon: -70.0 },
        { lat: 41.0, lon: -70.001 },
        { lat: 41.0, lon: -70.0 },
      ],
      request,
    );
    expect(wps[0].kind).toBe("departure");
    expect(wps[1].kind).toBe("user-waypoint");
    expect(wps[2].kind).toBe("destination");
  });

  it("gateway marker outranks a user-waypoint match (pilotage visibility wins)", () => {
    const request = [{ latitude: 9.35, longitude: -79.9 }];
    const wps = mapRouteWaypointsForWire(
      [
        { lat: 26.0, lon: -78.0 },
        { lat: 9.35, lon: -79.9, gatewayTransit: "panama" },
        { lat: 8.9, lon: -79.5 },
        { lat: -33.0, lon: -110.0 },
      ],
      request,
    );
    expect(wps[1].kind).toBe("gateway");
    expect(wps[1].gatewayTransitNext).toBe("panama");
  });

  it("round-trips a realistic route-agent waypoint (cached ISO eta) into the exact wire shape", () => {
    const wire: WireRouteWaypoint[] = mapRouteWaypointsForWire(
      [
        {
          lat: 41.0,
          lon: -70.0,
          distance: 0,
          bearing: 90,
          eta: "2026-07-12T06:00:00.000Z",
          name: "Departure",
        },
        {
          lat: 41.2,
          lon: -69.4,
          distance: 28.6,
          distanceFromPrevious: 28.6,
          bearing: 88,
          eta: "2026-07-12T11:43:00.000Z",
          name: "Turn 1",
        },
        {
          lat: 41.3,
          lon: -68.9,
          distance: 51.4,
          distanceFromPrevious: 22.8,
          bearing: 87,
          eta: "2026-07-12T16:16:00.000Z",
          name: "Arrival",
        },
      ],
      [],
    );
    expect(wire).toEqual([
      {
        name: "Departure",
        latitude: 41.0,
        longitude: -70.0,
        eta: "2026-07-12T06:00:00.000Z",
        cumulativeDistanceNm: 0,
        kind: "departure",
      },
      {
        name: "Turn 1",
        latitude: 41.2,
        longitude: -69.4,
        eta: "2026-07-12T11:43:00.000Z",
        distanceFromPreviousNm: 28.6,
        cumulativeDistanceNm: 28.6,
        kind: "computed-waypoint",
      },
      {
        name: "Arrival",
        latitude: 41.3,
        longitude: -68.9,
        eta: "2026-07-12T16:16:00.000Z",
        distanceFromPreviousNm: 22.8,
        cumulativeDistanceNm: 51.4,
        kind: "destination",
      },
    ]);
  });
});

describe("buildRouteAdjustmentFailedWarning", () => {
  it("is ⚠️ caution tier (not critical) and names the cause", () => {
    const w = buildRouteAdjustmentFailedWarning("nav-grid-not-loaded");
    expect(w).toBe(
      "⚠️ Automatic land avoidance unavailable (nav-grid-not-loaded) — route is direct great-circle; verify the track against official charts before departure.",
    );
    expect(w).not.toMatch(BLOCKING_WARNING_RE);
    expect(w).not.toContain("CRITICAL");
    // Caution tier: deriveGoNoGo must downgrade to CAUTION, never NO-GO.
    expect(deriveGoNoGo([w], false, false).goNoGo).toBe("CAUTION");
  });

  it("omits the parenthetical when no reason is given", () => {
    expect(buildRouteAdjustmentFailedWarning()).toContain(
      "unavailable — route is direct great-circle",
    );
  });
});

describe("isInlandEndpointError (HTTP 400 mapping)", () => {
  it("matches the tagged error code", () => {
    const e = new Error("anything");
    (e as any).code = INLAND_ENDPOINT_ERROR_CODE;
    expect(isInlandEndpointError(e)).toBe(true);
  });

  it("matches the route agent's thrown message (via callTool envelope)", () => {
    expect(
      isInlandEndpointError(
        new Error(
          "Unable to calculate route: Route point appears to be far inland — no navigable water within ~90 nm (Departure → Arrival leg). Verify the coordinates.",
        ),
      ),
    ).toBe(true);
  });

  it("does not match timeouts, generic failures, or nullish values", () => {
    expect(isInlandEndpointError(new Error("Route calculation timeout"))).toBe(
      false,
    );
    expect(isInlandEndpointError(new Error("no-water-path-found"))).toBe(false);
    expect(isInlandEndpointError(null)).toBe(false);
    expect(isInlandEndpointError(undefined)).toBe(false);
  });

  it("exposes an actionable HTTP message", () => {
    expect(INLAND_ENDPOINT_HTTP_MESSAGE).toContain("far inland");
    expect(INLAND_ENDPOINT_HTTP_MESSAGE).toContain("verify coordinates");
  });
});

describe("extractSamplingWaypoints", () => {
  const fallback = [
    { latitude: 42.36, longitude: -71.06 },
    { latitude: 43.66, longitude: -70.26 },
  ];

  it("extracts {lat,lon} waypoints from the route agent's MCP data envelope", () => {
    const result = {
      content: [
        { type: "text", text: "🧭 Route Calculated" },
        {
          type: "data",
          data: {
            waypoints: [
              { lat: 42.36, lon: -71.06, name: "Departure" },
              { lat: 42.4, lon: -70.4, name: "Turn 1" },
              { lat: 43.66, lon: -70.26, name: "Arrival" },
            ],
          },
        },
      ],
    };
    expect(extractSamplingWaypoints(result, fallback)).toEqual([
      { latitude: 42.36, longitude: -71.06 },
      { latitude: 42.4, longitude: -70.4 },
      { latitude: 43.66, longitude: -70.26 },
    ]);
  });

  it("handles the flat fallback-route shape ({latitude,longitude})", () => {
    const flat = { waypoints: fallback, totalDistance: 85 };
    expect(extractSamplingWaypoints(flat, [])).toEqual(fallback);
  });

  it("returns the fallback when the route carries <2 usable waypoints", () => {
    expect(extractSamplingWaypoints(null, fallback)).toBe(fallback);
    expect(extractSamplingWaypoints({ waypoints: [] }, fallback)).toBe(
      fallback,
    );
    expect(
      extractSamplingWaypoints(
        {
          waypoints: [
            { lat: "x", lon: null },
            { lat: 1, lon: 2 },
          ],
        },
        fallback,
      ),
    ).toBe(fallback);
  });
});

// ---------------------------------------------------------------------------
// Stint 6 — time-aligned along-route weather (plan §2.4 / Phase 4)
// ---------------------------------------------------------------------------

describe("buildRouteWeatherSamples", () => {
  const T0 = Date.UTC(2026, 6, 15, 12, 0, 0);
  const hrs = (h: number) => new Date(T0 + h * MS_PER_HOUR).toISOString();

  it("returns [] for fewer than 2 usable waypoints", () => {
    expect(buildRouteWeatherSamples(undefined)).toEqual([]);
    expect(buildRouteWeatherSamples([])).toEqual([]);
    expect(
      buildRouteWeatherSamples([{ lat: 42, lon: -70, eta: hrs(0) }]),
    ).toEqual([]);
  });

  it("returns [] when the first or last waypoint has no parseable ETA (cannot time-align)", () => {
    expect(
      buildRouteWeatherSamples([
        { lat: 0, lon: 0 },
        { lat: 1, lon: 0, eta: hrs(10) },
      ]),
    ).toEqual([]);
    expect(
      buildRouteWeatherSamples([
        { lat: 0, lon: 0, eta: hrs(0) },
        { lat: 1, lon: 0, eta: "not-a-date" },
      ]),
    ).toEqual([]);
  });

  it("keeps the exact first and last waypoints on a short route (2 samples)", () => {
    const samples = buildRouteWeatherSamples([
      { lat: 42.36, lon: -71.06, eta: hrs(0) },
      { lat: 43.66, lon: -70.26, eta: hrs(18) },
    ]);
    expect(samples).toHaveLength(2);
    expect(samples[0]).toEqual({
      lat: 42.36,
      lon: -71.06,
      etaIso: hrs(0),
      legIndex: 0,
    });
    expect(samples[samples.length - 1]).toMatchObject({
      lat: 43.66,
      lon: -70.26,
      etaIso: hrs(18),
    });
  });

  it("spaces samples ~every 200 nm when distance yields more samples than time", () => {
    // Meridian run: 30° of latitude ≈ 1801 nm (haversine, R=3440.065) in
    // 100 h. ceil(1801/200)=10 distance intervals > ceil(100/24)=5 time
    // intervals ⇒ distance governs ⇒ 11 samples.
    const wps = [0, 5, 10, 15, 20, 25, 30].map((lat, i) => ({
      lat,
      lon: 0,
      eta: hrs((100 * i) / 6),
    }));
    const samples = buildRouteWeatherSamples(wps);
    expect(samples).toHaveLength(11); // 10 intervals + 1
    expect(samples[0].lat).toBe(0);
    expect(samples[10].lat).toBe(30);
    for (let i = 1; i < samples.length; i++) {
      const dNm = Math.abs(samples[i].lat - samples[i - 1].lat) * 60;
      expect(dNm).toBeLessThanOrEqual(200 + 1e-6);
    }
    // legIndex carried and non-decreasing
    for (let i = 1; i < samples.length; i++) {
      expect(samples[i].legIndex).toBeGreaterThanOrEqual(
        samples[i - 1].legIndex,
      );
    }
  });

  it("spaces samples ~every 24 h when time yields more samples than distance", () => {
    // Slow drift: 120 nm over 240 h → time governs (10 intervals vs 1).
    const samples = buildRouteWeatherSamples([
      { lat: 0, lon: 0, eta: hrs(0) },
      { lat: 2, lon: 0, eta: hrs(240) },
    ]);
    expect(samples).toHaveLength(11);
    for (let i = 1; i < samples.length; i++) {
      const dtHr =
        (new Date(samples[i].etaIso).getTime() -
          new Date(samples[i - 1].etaIso).getTime()) /
        MS_PER_HOUR;
      expect(dtHr).toBeCloseTo(24, 5);
    }
    expect(samples[10]).toMatchObject({ lat: 2, lon: 0, etaIso: hrs(240) });
  });

  it("thins evenly to the 60-sample cap, always keeping first and last", () => {
    // 100° of latitude worth of legs = 12000 nm → 60 raw intervals; ETA span
    // 100 days → 100 time intervals. Both exceed the cap of 59 intervals.
    const wps = Array.from({ length: 101 }, (_, i) => ({
      lat: i - 50,
      lon: 10,
      eta: hrs(i * 24),
    }));
    const samples = buildRouteWeatherSamples(wps);
    expect(samples.length).toBeLessThanOrEqual(60);
    expect(samples[0]).toMatchObject({ lat: -50, lon: 10, etaIso: hrs(0) });
    expect(samples[samples.length - 1]).toMatchObject({
      lat: 50,
      lon: 10,
      etaIso: hrs(2400),
    });
  });

  it("never places a sample strictly inside a gateway-transit leg (snaps to the exit)", () => {
    // Leg 0 is a marked canal transit 300 nm long; a 180 nm target falls
    // inside it and must snap to the exit waypoint instead of mid-canal.
    const samples = buildRouteWeatherSamples([
      { lat: 0, lon: 0, eta: hrs(0), gatewayTransit: "kiel" },
      { lat: 0, lon: 5, eta: hrs(30) },
      { lat: 0, lon: 6, eta: hrs(36) },
    ]);
    for (const s of samples) {
      const strictlyInsideCanal = s.lon > 0 && s.lon < 5;
      expect(strictlyInsideCanal).toBe(false);
    }
    expect(samples.some((s) => s.lon === 5)).toBe(true);
    expect(samples[0]).toMatchObject({ lat: 0, lon: 0 });
    expect(samples[samples.length - 1]).toMatchObject({ lat: 0, lon: 6 });
  });

  it("interpolates missing INTERIOR ETAs by distance and keeps ETAs monotonic", () => {
    const samples = buildRouteWeatherSamples([
      { lat: 0, lon: 0, eta: hrs(0) },
      { lat: 2, lon: 0 }, // no ETA — halfway by distance ⇒ hour 20
      { lat: 4, lon: 0, eta: hrs(40) },
    ]);
    expect(samples.length).toBeGreaterThanOrEqual(2);
    let prevMs = -Infinity;
    for (const s of samples) {
      const ms = new Date(s.etaIso).getTime();
      expect(ms).toBeGreaterThanOrEqual(prevMs);
      prevMs = ms;
    }
    const mid = samples.find((s) => s.lat === 2);
    expect(mid).toBeDefined();
    expect(mid!.etaIso).toBe(hrs(20));
  });

  it("interpolates longitude across the antimeridian without spanning the globe", () => {
    const samples = buildRouteWeatherSamples([
      { lat: 0, lon: 178, eta: hrs(0) },
      { lat: 0, lon: -178, eta: hrs(48) },
    ]);
    for (const s of samples) {
      expect(Math.abs(s.lon)).toBeGreaterThanOrEqual(178 - 1e-9);
      expect(Math.abs(s.lon)).toBeLessThanOrEqual(180);
    }
  });
});

describe("assembleRouteWeatherBlock", () => {
  const requested = [
    { lat: 40, lon: -70, etaIso: "2026-07-15T12:00:00.000Z", legIndex: 0 },
    { lat: 41, lon: -68, etaIso: "2026-07-16T12:00:00.000Z", legIndex: 2 },
    { lat: 42, lon: -66, etaIso: "2026-07-17T12:00:00.000Z", legIndex: 4 },
  ];
  const envelope = (data: any) => ({
    content: [
      { type: "text", text: "Route weather" },
      { type: "data", data },
    ],
  });

  it("returns null on tool failure, isError, missing payload, or bad coverage", () => {
    expect(assembleRouteWeatherBlock(requested, null)).toBeNull();
    expect(
      assembleRouteWeatherBlock(requested, { isError: true, content: [] }),
    ).toBeNull();
    expect(
      assembleRouteWeatherBlock(requested, { content: [{ type: "text" }] }),
    ).toBeNull();
    expect(
      assembleRouteWeatherBlock(
        requested,
        envelope({ samples: [], coverage: { fraction: 1 } }),
      ),
    ).toBeNull();
    expect(
      assembleRouteWeatherBlock(
        requested,
        envelope({
          samples: [{ lat: 40, lon: -70, etaIso: "x", status: "forecast" }],
          coverage: { fraction: "not-a-number" },
        }),
      ),
    ).toBeNull();
  });

  it("zips legIndex back onto the wire samples and computes covered-only worstCase", () => {
    const block = assembleRouteWeatherBlock(
      requested,
      envelope({
        samples: [
          {
            lat: 40,
            lon: -70,
            etaIso: requested[0].etaIso,
            status: "forecast",
            windKt: 12,
            gustKt: 18,
            waveM: 1.2,
            waveStatus: "forecast",
            source: "noaa",
            fetchedAt: "2026-07-15T11:00:00.000Z",
            horizonEndIso: "2026-07-22T12:00:00.000Z",
          },
          {
            lat: 41,
            lon: -68,
            etaIso: requested[1].etaIso,
            status: "forecast",
            windKt: 25,
            gustKt: 34,
            waveM: null,
            waveStatus: "beyond-wave-horizon",
            source: "openmeteo",
            horizonEndIso: "2026-07-24T12:00:00.000Z",
          },
          {
            lat: 42,
            lon: -66,
            etaIso: requested[2].etaIso,
            status: "beyond-horizon",
            horizonEndIso: "2026-07-24T12:00:00.000Z",
          },
        ],
        coverage: { fraction: 0.5, firstBeyondIso: requested[2].etaIso },
      }),
    );
    expect(block).not.toBeNull();
    expect(block!.samples.map((s) => s.legIndex)).toEqual([0, 2, 4]);
    expect(block!.samples[0]).toMatchObject({
      status: "forecast",
      windKt: 12,
      waveM: 1.2,
      waveStatus: "forecast",
      source: "noaa",
    });
    // Wave-blind wind-covered sample keeps waveM null — NEVER 0.
    expect(block!.samples[1].waveM).toBeNull();
    expect(block!.samples[1].waveStatus).toBe("beyond-wave-horizon");
    // Beyond-horizon sample carries no fabricated numbers.
    expect(block!.samples[2].windKt).toBeUndefined();
    expect(block!.samples[2].waveM).toBeUndefined();
    // worstCase over covered samples only, basis marked.
    expect(block!.worstCase).toEqual({
      basis: "covered-samples-only",
      maxWindKt: 25,
      maxGustKt: 34,
      maxWaveM: 1.2,
    });
    expect(block!.coverage).toEqual({
      fraction: 0.5,
      firstBeyondIso: requested[2].etaIso,
    });
  });

  it("degrades unknown statuses to 'unavailable' and clamps coverage into 0..1", () => {
    const block = assembleRouteWeatherBlock(
      requested,
      envelope({
        samples: [
          {
            lat: 40,
            lon: -70,
            etaIso: requested[0].etaIso,
            status: "totally-novel-status",
            windKt: 99,
          },
        ],
        coverage: { fraction: 1.7 },
      }),
    );
    expect(block!.samples[0].status).toBe("unavailable");
    expect(block!.samples[0].windKt).toBeUndefined();
    expect(block!.coverage.fraction).toBe(1);
    expect(block!.worstCase).toEqual({ basis: "covered-samples-only" });
  });

  it("nulls contradictory wave data (finite waveM with beyond-wave-horizon status)", () => {
    const block = assembleRouteWeatherBlock(
      requested,
      envelope({
        samples: [
          {
            lat: 40,
            lon: -70,
            etaIso: requested[0].etaIso,
            status: "forecast",
            windKt: 10,
            waveM: 2.5,
            waveStatus: "beyond-wave-horizon",
          },
        ],
        coverage: { fraction: 1 },
      }),
    );
    expect(block!.samples[0].waveM).toBeNull();
    expect(block!.worstCase.maxWaveM).toBeUndefined();
  });
});

describe("buildForecastHorizonWarning", () => {
  const sample = (
    status: "forecast" | "beyond-horizon",
    etaIso: string,
    horizonEndIso?: string,
  ) => ({
    lat: 0,
    lon: 0,
    etaIso,
    legIndex: 0,
    status,
    ...(horizonEndIso ? { horizonEndIso } : {}),
  });
  const block = (fraction: number, samples: any[], firstBeyondIso?: string) =>
    ({
      samples,
      coverage: { fraction, ...(firstBeyondIso ? { firstBeyondIso } : {}) },
      worstCase: { basis: "covered-samples-only" as const },
    }) as any;

  it("returns null for full coverage or absent routeWeather", () => {
    expect(buildForecastHorizonWarning(null)).toBeNull();
    expect(buildForecastHorizonWarning(undefined)).toBeNull();
    expect(
      buildForecastHorizonWarning(
        block(1, [sample("forecast", "2026-07-15T12:00:00.000Z")]),
      ),
    ).toBeNull();
  });

  it("emits an INFO-tier line (no ⚠️) at coverage ≥ 0.8", () => {
    const w = buildForecastHorizonWarning(
      block(0.85, [
        sample(
          "forecast",
          "2026-07-15T12:00:00.000Z",
          "2026-07-23T12:00:00.000Z",
        ),
        sample("beyond-horizon", "2026-07-25T12:00:00.000Z"),
      ]),
    );
    expect(w).toContain("⏳ Forecast horizon");
    expect(w).toContain("85%");
    expect(w).toContain("(through 2026-07-23)");
    expect(w).toContain("UNKNOWN");
    expect(w!.startsWith("⚠️")).toBe(false);
  });

  it("emits a ⚠️-tier line below 0.8 coverage", () => {
    const w = buildForecastHorizonWarning(
      block(
        0.4,
        [sample("beyond-horizon", "2026-07-25T12:00:00.000Z")],
        "2026-07-25T12:00:00.000Z",
      ),
    );
    expect(w!.startsWith("⚠️ ")).toBe(true);
    expect(w).toContain("40%");
    // No covered horizonEndIso — falls back to firstBeyondIso for the date.
    expect(w).toContain("(through 2026-07-25)");
  });

  it("never rounds partial coverage up to 100% (honesty guard)", () => {
    const w = buildForecastHorizonWarning(
      block(0.999, [sample("beyond-horizon", "2026-07-25T12:00:00.000Z")]),
    );
    expect(w).toContain("99%");
    expect(w).not.toContain("100%");
  });

  it("never contains blocking/critical wording (coherence backstop safety)", () => {
    for (const fraction of [0.05, 0.5, 0.79, 0.8, 0.99]) {
      const w = buildForecastHorizonWarning(
        block(fraction, [sample("beyond-horizon", "2026-07-25T12:00:00.000Z")]),
      );
      expect(w).not.toBeNull();
      expect(BLOCKING_WARNING_RE.test(w!)).toBe(false);
      expect(w).not.toContain("CRITICAL");
      expect(w).not.toContain("NO-GO");
    }
    // The sampling-unavailable warning must be equally non-blocking.
    expect(
      BLOCKING_WARNING_RE.test(ROUTE_WEATHER_SAMPLING_UNAVAILABLE_WARNING),
    ).toBe(false);
    expect(ROUTE_WEATHER_SAMPLING_UNAVAILABLE_WARNING).not.toContain(
      "CRITICAL",
    );
  });
});

describe("foldRouteWeatherForRisk", () => {
  it("returns {} when routeWeather is absent (legacy behavior unchanged)", () => {
    expect(foldRouteWeatherForRisk(null)).toEqual({});
    expect(foldRouteWeatherForRisk(undefined)).toEqual({});
  });

  it("maps covered worst-case wind/gust (kt) and converts waves m → ft", () => {
    const fold = foldRouteWeatherForRisk({
      samples: [],
      coverage: { fraction: 0.6, firstBeyondIso: "2026-07-20T00:00:00.000Z" },
      worstCase: {
        basis: "covered-samples-only",
        maxWindKt: 28,
        maxGustKt: 41,
        maxWaveM: 3,
      },
    });
    expect(fold.maxWindKt).toBe(28);
    expect(fold.maxGustKt).toBe(41);
    expect(fold.maxWaveFt).toBeCloseTo(9.84252, 4);
    expect(fold.forecastCoverage).toBe(0.6);
    expect(fold.firstBeyondIso).toBe("2026-07-20T00:00:00.000Z");
  });

  it("omits absent worst-case fields and clamps coverage into 0..1", () => {
    const fold = foldRouteWeatherForRisk({
      samples: [],
      coverage: { fraction: 1.4 },
      worstCase: { basis: "covered-samples-only" },
    });
    expect(fold.maxWindKt).toBeUndefined();
    expect(fold.maxGustKt).toBeUndefined();
    expect(fold.maxWaveFt).toBeUndefined();
    expect(fold.forecastCoverage).toBe(1);
    expect(fold.firstBeyondIso).toBeUndefined();
  });
});
