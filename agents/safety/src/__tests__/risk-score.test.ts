import { computeRiskScore, type RiskInput } from "../risk-score";

// Base "boring" passage that should clearly come back GO. Tests then mutate
// one field at a time to exercise specific transitions.
function baseInput(): RiskInput {
  return {
    vessel: {
      name: "Antares",
      lengthOverallFt: 35,
      cruiseSpeedKt: 6,
      draftFt: 5,
      maxWindKt: 30,
      maxWaveFt: 10,
    },
    crew: { size: 3, experience: "advanced" },
    passage: { distanceNm: 60, durationHr: 10 },
    weather: {
      maxWindKt: 12,
      maxGustKt: 16,
      maxWaveFt: 3,
      minVisibilityNm: 10,
      issuedAt: new Date(),
      available: true,
    },
    depth: { minClearanceFt: 12, available: true },
    hazards: {
      activePiracyOnRoute: false,
      restrictedAreasOnRoute: 0,
      iceHazardsOnRoute: 0,
      navWarningsCount: 0,
      available: true,
    },
    reserves: {
      fuelHoursPlanned: 10,
      fuelHoursAvailable: 25,
      waterDaysPlanned: 1,
      waterDaysAvailable: 3,
      available: true,
    },
  };
}

describe("computeRiskScore", () => {
  describe("happy path", () => {
    it("returns GO for benign conditions in a capable vessel", () => {
      const r = computeRiskScore(baseInput());
      expect(r.status).toBe("GO");
      expect(r.score).toBeGreaterThanOrEqual(75);
      expect(r.hardFails).toHaveLength(0);
      expect(r.breakdown.find((b) => b.category === "weather")?.status).toBe(
        "good",
      );
    });

    it("includes safety disclaimers on every output", () => {
      const r = computeRiskScore(baseInput());
      expect(r.disclaimers.length).toBeGreaterThan(0);
      expect(r.disclaimers.some((d) => /captain/i.test(d))).toBe(true);
    });

    it("breakdown weights sum to 1.0", () => {
      const r = computeRiskScore(baseInput());
      const total = r.breakdown.reduce((s, b) => s + b.weight, 0);
      expect(total).toBeCloseTo(1.0, 5);
    });
  });

  describe("CAUTION transitions", () => {
    it("drops to CAUTION when gusts approach vessel limit", () => {
      const i = baseInput();
      i.weather.maxGustKt = 27; // 90% of 30 kt limit
      const r = computeRiskScore(i);
      expect(["CAUTION", "NO-GO"]).toContain(r.status);
    });

    it("drops to CAUTION when visibility is reduced", () => {
      const i = baseInput();
      i.weather.minVisibilityNm = 2;
      const r = computeRiskScore(i);
      expect(["CAUTION", "GO"]).toContain(r.status);
      const wx = r.breakdown.find((b) => b.category === "weather");
      expect(wx?.contributors.some((c) => /[Vv]isibility/.test(c))).toBe(true);
    });

    it("drops to CAUTION when crew is appropriate but small for long passage", () => {
      const i = baseInput();
      i.crew.size = 2;
      i.passage.durationHr = 60;
      const r = computeRiskScore(i);
      const crew = r.breakdown.find((b) => b.category === "crew");
      expect(crew!.score).toBeLessThan(80);
    });
  });

  describe("NO-GO via hard fails", () => {
    it("gust above vessel limit triggers NO-GO immediately", () => {
      const i = baseInput();
      i.weather.maxGustKt = 35; // > 30 kt limit
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
      expect(r.hardFails.some((m) => /[Gg]ust/.test(m))).toBe(true);
    });

    it("wave above vessel limit triggers NO-GO", () => {
      const i = baseInput();
      i.weather.maxWaveFt = 12; // > 10 ft limit
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
      expect(r.hardFails.some((m) => /[Ww]ave/.test(m))).toBe(true);
    });

    it("wave > 0.6 × LOA triggers NO-GO even without explicit limit", () => {
      const i = baseInput();
      i.vessel.maxWaveFt = undefined;
      i.weather.maxWaveFt = 25; // > 0.6 × 35 ft LOA = 21 ft
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
    });

    it("active piracy on route triggers NO-GO", () => {
      const i = baseInput();
      i.hazards.activePiracyOnRoute = true;
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
      expect(r.hardFails.some((m) => /piracy/i.test(m))).toBe(true);
    });

    it("fuel reserve below 130% of need triggers NO-GO", () => {
      const i = baseInput();
      i.reserves.fuelHoursAvailable = 10; // 100% — below 130%
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
      expect(r.hardFails.some((m) => /[Ff]uel/.test(m))).toBe(true);
    });

    it("water reserve below 130% triggers NO-GO", () => {
      const i = baseInput();
      i.reserves.waterDaysAvailable = 1; // 100% — below 130%
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
      expect(r.hardFails.some((m) => /[Ww]ater/.test(m))).toBe(true);
    });

    it("visibility below 0.5 nm triggers NO-GO", () => {
      const i = baseInput();
      i.weather.minVisibilityNm = 0.3;
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
      expect(r.hardFails.some((m) => /[Vv]isibility/.test(m))).toBe(true);
    });

    it("stale weather (>1h old) triggers NO-GO", () => {
      const i = baseInput();
      i.weather.issuedAt = new Date(Date.now() - 90 * 60 * 1000);
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
      expect(r.hardFails.some((m) => /[Ww]eather data/.test(m))).toBe(true);
    });

    it("solo crew on overnight passage triggers NO-GO", () => {
      const i = baseInput();
      i.crew.size = 1;
      i.passage.durationHr = 24;
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
      expect(r.hardFails.some((m) => /[Cc]rew/.test(m))).toBe(true);
    });
  });

  describe("missing-data conservatism", () => {
    it("defaults weather to score 30 (unknown) when data unavailable", () => {
      const i = baseInput();
      i.weather.available = false;
      i.weather.maxWindKt = undefined;
      i.weather.maxGustKt = undefined;
      i.weather.maxWaveFt = undefined;
      const r = computeRiskScore(i);
      const wx = r.breakdown.find((b) => b.category === "weather");
      expect(wx!.score).toBe(30);
      expect(wx!.status).toBe("unknown");
      expect(r.dataMissing).toContain("weather forecast");
    });

    it("missing depth data → unknown / score 50, never asserts safety", () => {
      const i = baseInput();
      i.depth.available = false;
      i.depth.minClearanceFt = undefined;
      const r = computeRiskScore(i);
      const d = r.breakdown.find((b) => b.category === "depth");
      expect(d!.score).toBe(50);
      expect(d!.status).toBe("unknown");
    });
  });

  describe("multi-model uplift (R1 → R2 link)", () => {
    it("divergent model disagreement lowers the weather score", () => {
      const base = computeRiskScore(baseInput());
      const wxBase = base.breakdown.find((b) => b.category === "weather")!;

      const withDivergent = computeRiskScore({
        ...baseInput(),
        modelDisagreement: {
          windStatus: "divergent",
          waveStatus: "divergent",
        },
      });
      const wxDiv = withDivergent.breakdown.find(
        (b) => b.category === "weather",
      )!;
      expect(wxDiv.score).toBeLessThan(wxBase.score);
      expect(withDivergent.multiModelApplied).toBe(true);
    });

    it("mild model disagreement applies a smaller penalty than divergent", () => {
      const mild = computeRiskScore({
        ...baseInput(),
        modelDisagreement: { windStatus: "mild" },
      });
      const div = computeRiskScore({
        ...baseInput(),
        modelDisagreement: { windStatus: "divergent" },
      });
      const mildWx = mild.breakdown.find((b) => b.category === "weather")!;
      const divWx = div.breakdown.find((b) => b.category === "weather")!;
      expect(mildWx.score).toBeGreaterThan(divWx.score);
    });
  });

  describe("marginal-conditions rule", () => {
    it("gusts at 90% of vessel limit return CAUTION, never GO", () => {
      const i = baseInput();
      i.weather.maxGustKt = 27; // 90% of 30 kt limit → weather marginal
      const r = computeRiskScore(i);
      expect(r.status).toBe("CAUTION");
    });

    it("any non-good category caps the verdict at CAUTION even with a high aggregate", () => {
      const i = baseInput();
      i.depth.available = false; // depth → unknown(50); everything else good
      const r = computeRiskScore(i);
      expect(r.score).toBeGreaterThanOrEqual(75); // aggregate alone would be GO
      expect(r.status).toBe("CAUTION");
    });
  });

  describe("shallow-water / grounding verdict integrity", () => {
    it("critical shallow_water hazard is a hard fail → NO-GO", () => {
      const i = baseInput();
      i.hazards.shallowWaterCriticalCount = 1;
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
      expect(r.hardFails.some((m) => /shallow-water|ground/i.test(m))).toBe(
        true,
      );
    });

    it("critical shallow_water drives both depth and hazards categories down", () => {
      const i = baseInput();
      i.hazards.shallowWaterCriticalCount = 2;
      const r = computeRiskScore(i);
      const depth = r.breakdown.find((b) => b.category === "depth")!;
      const hazards = r.breakdown.find((b) => b.category === "hazards")!;
      expect(depth.status).toBe("poor");
      expect(hazards.score).toBeLessThanOrEqual(20);
      expect(hazards.contributors.some((c) => /shallow-water/i.test(c))).toBe(
        true,
      );
    });

    it("critical shallow_water forces NO-GO even when the hazard feed later degraded", () => {
      const i = baseInput();
      i.hazards.available = false;
      i.hazards.shallowWaterCriticalCount = 1;
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
    });

    it("moderate shallow_water penalizes the hazards category without a hard fail", () => {
      const i = baseInput();
      i.hazards.shallowWaterModerateCount = 2;
      const r = computeRiskScore(i);
      expect(r.hardFails).toHaveLength(0);
      const hazards = r.breakdown.find((b) => b.category === "hazards")!;
      expect(hazards.score).toBeLessThan(100);
      expect(hazards.contributors.some((c) => /shallow-water/i.test(c))).toBe(
        true,
      );
    });

    it("negative verified clearance (vessel grounds) is a hard fail → NO-GO", () => {
      const i = baseInput();
      i.depth.minClearanceFt = -0.5;
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
      expect(r.hardFails.some((m) => /ground/i.test(m))).toBe(true);
    });
  });

  describe("depth honesty (three input states)", () => {
    it("verified clearance below the 2 ft absolute floor scores poor → NO-GO", () => {
      const i = baseInput();
      // draft 5 ft: 20% = 1 ft, but the absolute floor is 2 ft.
      i.depth.minClearanceFt = 1.5;
      const r = computeRiskScore(i);
      const depth = r.breakdown.find((b) => b.category === "depth")!;
      expect(depth.status).toBe("poor");
      expect(r.status).toBe("NO-GO");
    });

    it("explicit unverified depth → unknown category, CAUTION, chart disclaimer", () => {
      const i = baseInput();
      i.depth.minClearanceFt = undefined;
      i.depth.unverifiedPointsCount = 3;
      i.depth.pointsSampledCount = 8;
      const r = computeRiskScore(i);
      const depth = r.breakdown.find((b) => b.category === "depth")!;
      expect(depth.status).toBe("unknown");
      expect(depth.score).toBeLessThanOrEqual(50);
      expect(depth.contributors.some((c) => /official charts/i.test(c))).toBe(
        true,
      );
      expect(r.dataMissing).toContain("verified depth soundings");
      expect(r.status).toBe("CAUTION");
    });

    it("comfortable verified clearance with unverified gaps can never score good", () => {
      const i = baseInput();
      i.depth.minClearanceFt = 12; // comfortable on its own
      i.depth.unverifiedPointsCount = 1;
      i.depth.pointsSampledCount = 8;
      const r = computeRiskScore(i);
      const depth = r.breakdown.find((b) => b.category === "depth")!;
      expect(depth.status).not.toBe("good");
      expect(depth.contributors.some((c) => /official charts/i.test(c))).toBe(
        true,
      );
      expect(r.status).not.toBe("GO");
    });

    it("fully verified comfortable clearance still scores good → GO", () => {
      const i = baseInput();
      i.depth.unverifiedPointsCount = 0;
      i.depth.pointsSampledCount = 8;
      const r = computeRiskScore(i);
      const depth = r.breakdown.find((b) => b.category === "depth")!;
      expect(depth.status).toBe("good");
      expect(r.status).toBe("GO");
    });
  });

  describe("reserves contract (plan.fuelWater)", () => {
    it("shortfall against the 130% rule on contract fields → NO-GO hard fail", () => {
      const i = baseInput();
      // Motoring model: 12 h buffered × 0.3 motoringFraction = 3.6 h planned.
      i.reserves.fuelHoursPlanned = 3.6;
      i.reserves.fuelHoursAvailable = 4; // < 3.6 × 1.3 = 4.68
      const r = computeRiskScore(i);
      expect(r.status).toBe("NO-GO");
      expect(r.hardFails.some((m) => /[Ff]uel/.test(m))).toBe(true);
    });

    it("exactly 130% of planned use is NOT a hard fail", () => {
      const i = baseInput();
      i.reserves.fuelHoursPlanned = 10;
      i.reserves.fuelHoursAvailable = 13; // exactly 130%
      i.reserves.waterDaysPlanned = 2;
      i.reserves.waterDaysAvailable = 2.6; // exactly 130%
      const r = computeRiskScore(i);
      expect(r.hardFails).toHaveLength(0);
    });

    it("reserves not entered stays neutral unknown (score 60), not a failure", () => {
      const i = baseInput();
      i.reserves = { available: false };
      const r = computeRiskScore(i);
      const res = r.breakdown.find((b) => b.category === "reserves")!;
      expect(res.score).toBe(60);
      expect(res.status).toBe("unknown");
      expect(r.hardFails).toHaveLength(0);
    });
  });

  describe("forecast-coverage cap (stint 6 / Invariant 2)", () => {
    it("coverage 0.3 caps weather at marginal with the honest contributor, even with perfect covered-sample weather", () => {
      const i = baseInput(); // covered samples are benign — weather would be "good"
      i.weather.forecastCoverage = 0.3;
      i.weather.firstBeyondIso = "2026-07-13T06:00:00Z";
      const r = computeRiskScore(i);
      const wx = r.breakdown.find((b) => b.category === "weather")!;
      expect(wx.status).not.toBe("good"); // at BEST marginal
      expect(wx.status).toBe("marginal");
      expect(
        wx.contributors.some((c) =>
          /Forecast covers only 30% of the passage — conditions beyond 2026-07-13 are unknown, not calm\./.test(
            c,
          ),
        ),
      ).toBe(true);
      // Marginal weather caps the verdict: never GO on a mostly-unknown passage.
      expect(r.status).not.toBe("GO");
      expect(["CAUTION", "NO-GO"]).toContain(r.status);
    });

    it("a good 3-day forecast on a 50-day passage must NOT yield GO", () => {
      const i = baseInput();
      i.passage.distanceNm = 7200;
      i.passage.durationHr = 1200; // ~50 days
      i.weather.forecastCoverage = 0.06; // 3 of 50 days covered
      const r = computeRiskScore(i);
      expect(r.status).not.toBe("GO");
      const wx = r.breakdown.find((b) => b.category === "weather")!;
      expect(wx.status).not.toBe("good");
      expect(wx.contributors.some((c) => /unknown, not calm/.test(c))).toBe(
        true,
      );
    });

    it("missing firstBeyondIso falls back to a generic horizon phrase, never a fabricated date", () => {
      const i = baseInput();
      i.weather.forecastCoverage = 0.5;
      const r = computeRiskScore(i);
      const wx = r.breakdown.find((b) => b.category === "weather")!;
      expect(
        wx.contributors.some((c) =>
          /Forecast covers only 50% of the passage — conditions beyond the forecast horizon are unknown, not calm\./.test(
            c,
          ),
        ),
      ).toBe(true);
    });

    it("the cap composes with adverse conditions — it never RAISES an already-bad weather score", () => {
      const bad = baseInput();
      bad.weather.maxGustKt = 27; // 90% of limit → heavy penalty on its own
      bad.weather.minVisibilityNm = 0.8; // dangerously low (not hard-fail)
      const uncapped = computeRiskScore(bad);
      const uncappedWx = uncapped.breakdown.find(
        (b) => b.category === "weather",
      )!;

      const capped = baseInput();
      capped.weather.maxGustKt = 27;
      capped.weather.minVisibilityNm = 0.8;
      capped.weather.forecastCoverage = 0.3;
      const r = computeRiskScore(capped);
      const wx = r.breakdown.find((b) => b.category === "weather")!;
      expect(wx.score).toBeLessThanOrEqual(uncappedWx.score);
      expect(wx.status).not.toBe("good");
    });

    it("coverage 0.9 leaves scoring unchanged — no cap, no coverage contributor", () => {
      const base = computeRiskScore(baseInput());
      const i = baseInput();
      i.weather.forecastCoverage = 0.9;
      const r = computeRiskScore(i);
      const wx = r.breakdown.find((b) => b.category === "weather")!;
      const wxBase = base.breakdown.find((b) => b.category === "weather")!;
      expect(wx.score).toBe(wxBase.score);
      expect(wx.status).toBe("good");
      expect(wx.contributors.some((c) => /Forecast covers only/.test(c))).toBe(
        false,
      );
      expect(r.status).toBe("GO");
    });

    it("absent forecastCoverage keeps legacy endpoint-only behavior (GO)", () => {
      const r = computeRiskScore(baseInput());
      expect(r.status).toBe("GO");
      const wx = r.breakdown.find((b) => b.category === "weather")!;
      expect(wx.contributors.some((c) => /Forecast covers only/.test(c))).toBe(
        false,
      );
    });
  });

  describe("category bounds", () => {
    it("each category score is in [0, 100]", () => {
      const r = computeRiskScore(baseInput());
      for (const b of r.breakdown) {
        expect(b.score).toBeGreaterThanOrEqual(0);
        expect(b.score).toBeLessThanOrEqual(100);
      }
    });
    it("aggregate is in [0, 100]", () => {
      const r = computeRiskScore(baseInput());
      expect(r.score).toBeGreaterThanOrEqual(0);
      expect(r.score).toBeLessThanOrEqual(100);
    });
  });
});
