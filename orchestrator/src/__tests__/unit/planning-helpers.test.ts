import { describe, it, expect } from "@jest/globals";

import {
  MS_PER_HOUR,
  MS_PER_DAY,
  computeForecastDays,
  tideWindowFor,
  dedupeWarnings,
  selectForecastPeriod,
  validateDepartureSemantics,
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
