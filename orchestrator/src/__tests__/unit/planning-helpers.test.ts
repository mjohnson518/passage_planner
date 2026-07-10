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

  it("rejects identical departure and destination coordinates", () => {
    const error = validateDepartureSemantics(
      {
        departure: { ...boston },
        destination: { ...boston },
      },
      nowMs,
    );
    expect(error).toBe(
      "Departure and destination are the same point. Loop routes with waypoints arrive in a later release.",
    );
  });

  it("rejects near-identical coordinates within 0.001°", () => {
    const error = validateDepartureSemantics(
      {
        departure: { ...boston },
        destination: {
          latitude: boston.latitude + 0.0005,
          longitude: boston.longitude - 0.0005,
        },
      },
      nowMs,
    );
    expect(error).toBe(
      "Departure and destination are the same point. Loop routes with waypoints arrive in a later release.",
    );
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
