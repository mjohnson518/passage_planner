/**
 * Stint-2 frontend follow-ups:
 *
 * 1. DetailsTabPanel — the "Departure Date & Time" section now has an actual
 *    time-of-day input feeding formData.departureTime (which handleSubmit
 *    passes to combineDeparture), and picking "today" defaults the time to
 *    the next full hour so a bare calendar pick doesn't land at local
 *    midnight (already in the past) and trip the past-departure guard.
 *
 * 2. DepartureComparisonCards — cards render exclusively from the MAPPED
 *    candidate.analysis shape, never the raw internal candidate.plan (now
 *    typed unknown). Sole exception: riskScore may fall back to the raw
 *    plan's verbatim riskScore block because the backend compare mapper does
 *    not yet forward it onto analysis.
 */
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";

// lucide-react ships untranspiled ESM which jest's transformIgnorePatterns
// does not cover — mock every icon with an inert svg.
jest.mock("lucide-react", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const ReactLib = require("react");
  const MockIcon = (props: { className?: string }) =>
    ReactLib.createElement("svg", {
      "data-testid": "lucide-mock",
      className: props.className,
    });
  return new Proxy(
    {},
    {
      get: (_target, name) => (name === "__esModule" ? true : MockIcon),
    },
  );
});

import { Tabs } from "../../components/ui/tabs";
import {
  DetailsTabPanel,
  applyDepartureDateChange,
  defaultDepartureTimeForToday,
  isSameLocalDay,
} from "../../planner/_components/DetailsTabPanel";
import { combineDeparture } from "../../planner/_components/usePlannerState";
import { DepartureComparisonCards } from "../../components/planner/DepartureComparisonCards";
import type { PlannerFormData } from "../../planner/_components/planner-form-types";
import type {
  CompareResponse,
  PassagePlanningResponse,
} from "../../../lib/services/passagePlanningService";

// ---------------------------------------------------------------------------
// DetailsTabPanel — time-of-day input
// ---------------------------------------------------------------------------

const baseForm = (
  overrides: Partial<PlannerFormData> = {},
): PlannerFormData => ({
  departure: "",
  destination: "",
  departureCoords: { latitude: 0, longitude: 0 },
  destinationCoords: { latitude: 0, longitude: 0 },
  departureDate: new Date(2030, 0, 15, 0, 0, 0, 0),
  boat: "",
  cruiseSpeed: 6,
  maxSpeed: 8,
  draft: 0,
  fuelCapacity: 0,
  fuelRate: 0,
  waterCapacity: 0,
  crewSize: 2,
  checklist: {},
  waypoints: [],
  ...overrides,
});

/** Renders the panel with real state and exposes the latest formData. */
let latestFormData: PlannerFormData;
function Harness({ initial }: { initial?: Partial<PlannerFormData> }) {
  const [formData, setFormData] = useState<PlannerFormData>(baseForm(initial));
  latestFormData = formData;
  return (
    <Tabs value="details">
      <DetailsTabPanel formData={formData} setFormData={setFormData} />
    </Tabs>
  );
}

describe("DetailsTabPanel — departure time input", () => {
  it("renders a time input bound to formData.departureTime", () => {
    render(<Harness initial={{ departureTime: "09:30" }} />);
    const input = screen.getByTestId(
      "planner-departure-time",
    ) as HTMLInputElement;
    expect(input.type).toBe("time");
    expect(input.value).toBe("09:30");
    expect(screen.getByLabelText(/departure time/i)).toBe(input);
  });

  it("updates formData.departureTime and feeds combineDeparture", () => {
    render(<Harness />);
    const input = screen.getByTestId("planner-departure-time");

    fireEvent.change(input, { target: { value: "14:30" } });

    expect(latestFormData.departureTime).toBe("14:30");
    // The exact combination handleSubmit performs before submitting.
    const combined = combineDeparture(
      latestFormData.departureDate,
      latestFormData.departureTime,
    );
    expect(combined.getTime()).toBe(
      new Date(2030, 0, 15, 14, 30, 0, 0).getTime(),
    );
  });

  it("labels date and time honestly (no date-only picker behind a combined label)", () => {
    render(<Harness />);
    expect(screen.getByText(/departure date \*/i)).toBeInTheDocument();
    expect(screen.getByText(/departure time \(local\)/i)).toBeInTheDocument();
    expect(screen.getByText(/departs at local midnight/i)).toBeInTheDocument();
  });
});

describe("applyDepartureDateChange — next-full-hour default for today", () => {
  const now = new Date(2030, 0, 15, 9, 12, 0, 0);

  it("defaults departureTime to the next full hour when today is picked with no time set", () => {
    const next = applyDepartureDateChange(
      baseForm(),
      new Date(2030, 0, 15), // "today" at local midnight — a calendar pick
      now,
    );
    expect(next.departureTime).toBe("10:00");
    // Combined instant is in the future relative to `now` — the
    // midnight-in-the-past trap is avoided.
    const combined = combineDeparture(next.departureDate, next.departureTime);
    expect(combined.getTime()).toBeGreaterThan(now.getTime());
  });

  it("leaves departureTime unset when a future date is picked", () => {
    const next = applyDepartureDateChange(
      baseForm(),
      new Date(2030, 0, 20),
      now,
    );
    expect(next.departureTime).toBeUndefined();
  });

  it("never overwrites a time the user already entered", () => {
    const next = applyDepartureDateChange(
      baseForm({ departureTime: "06:15" }),
      new Date(2030, 0, 15),
      now,
    );
    expect(next.departureTime).toBe("06:15");
  });

  it("falls back to `now` for the date when the picker clears", () => {
    const next = applyDepartureDateChange(baseForm(), undefined, now);
    expect(next.departureDate.getTime()).toBe(now.getTime());
    expect(next.departureTime).toBe("10:00");
  });
});

describe("defaultDepartureTimeForToday", () => {
  it("rounds up to the next full hour", () => {
    expect(defaultDepartureTimeForToday(new Date(2030, 0, 15, 9, 12))).toBe(
      "10:00",
    );
    expect(defaultDepartureTimeForToday(new Date(2030, 0, 15, 0, 0))).toBe(
      "01:00",
    );
  });

  it("after 23:00 uses the current time instead of rolling into tomorrow", () => {
    expect(defaultDepartureTimeForToday(new Date(2030, 0, 15, 23, 37))).toBe(
      "23:37",
    );
  });
});

describe("isSameLocalDay", () => {
  it("compares local calendar days", () => {
    expect(
      isSameLocalDay(
        new Date(2030, 0, 15, 0, 0),
        new Date(2030, 0, 15, 23, 59),
      ),
    ).toBe(true);
    expect(
      isSameLocalDay(
        new Date(2030, 0, 15, 23, 59),
        new Date(2030, 0, 16, 0, 0),
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// DepartureComparisonCards — renders from analysis, never the raw plan
// ---------------------------------------------------------------------------

/** Minimal mapped-analysis shape with only the fields the cards read. */
const analysisOf = (opts: {
  totalDistance: string;
  warnings: string[];
  safetyDecision: "GO" | "CAUTION" | "NO-GO";
  durationHours: number;
  riskScore?: PassagePlanningResponse["riskScore"];
}): PassagePlanningResponse =>
  ({
    success: true,
    route: { estimatedDurationHours: opts.durationHours },
    summary: {
      totalDistance: opts.totalDistance,
      warnings: opts.warnings,
      safetyDecision: opts.safetyDecision,
    },
    ...(opts.riskScore ? { riskScore: opts.riskScore } : {}),
  }) as unknown as PassagePlanningResponse;

const riskOf = (
  score: number,
  status: "GO" | "CAUTION" | "NO-GO",
): NonNullable<PassagePlanningResponse["riskScore"]> => ({
  score,
  status,
  breakdown: [],
  hardFails: [],
  disclaimers: [],
  dataMissing: [],
  generatedAt: new Date().toISOString(),
  weatherDataAgeMin: 0,
  multiModelApplied: false,
});

describe("DepartureComparisonCards — mapped analysis rendering", () => {
  it("renders ANALYSIS values when the raw plan diverges", () => {
    // Divergent raw vs mapped shapes: every rendered value must come from
    // `analysis`; nothing from the raw `plan` may appear (except the
    // documented riskScore fallback, absent here because analysis has one).
    const comparison: CompareResponse = {
      success: true,
      bestIndex: 0,
      summary: [],
      candidates: [
        {
          departureTime: "2030-01-15T14:00:00.000Z",
          status: "ok",
          plan: {
            // RAW internal shape — deliberately divergent.
            summary: {
              totalDistance: 999,
              warnings: ["RAW-ONLY WARNING"],
              estimatedArrival: "2030-01-20T00:00:00.000Z",
            },
            riskScore: riskOf(41, "NO-GO"),
          },
          analysis: analysisOf({
            totalDistance: "87.0 nm",
            warnings: ["ANALYSIS WARNING"],
            safetyDecision: "GO",
            durationHours: 15,
            riskScore: riskOf(88, "GO"),
          }),
        },
      ],
    };

    render(
      <DepartureComparisonCards
        comparison={comparison}
        selectedIndex={0}
        onSelect={jest.fn()}
      />,
    );

    // Distance, warnings, risk score, and status all from analysis.
    expect(screen.getByText("87.0 nm")).toBeInTheDocument();
    expect(screen.queryByText(/999/)).not.toBeInTheDocument();
    expect(screen.getByText(/ANALYSIS WARNING/)).toBeInTheDocument();
    expect(screen.queryByText(/RAW-ONLY WARNING/)).not.toBeInTheDocument();
    expect(screen.getByText("88/100")).toBeInTheDocument();
    expect(screen.queryByText("41/100")).not.toBeInTheDocument();
    expect(screen.getByText("GO")).toBeInTheDocument();
    expect(screen.queryByText("NO-GO")).not.toBeInTheDocument();
  });

  it("falls back to the raw plan's riskScore when analysis lacks one (backend gap)", () => {
    const comparison: CompareResponse = {
      success: true,
      bestIndex: null,
      summary: [],
      candidates: [
        {
          departureTime: "2030-01-15T14:00:00.000Z",
          status: "ok",
          plan: { riskScore: riskOf(55, "CAUTION") },
          analysis: analysisOf({
            totalDistance: "87.0 nm",
            warnings: [],
            safetyDecision: "GO",
            durationHours: 15,
          }),
        },
      ],
    };

    render(
      <DepartureComparisonCards
        comparison={comparison}
        selectedIndex={null}
        onSelect={jest.fn()}
      />,
    );

    // The risk display is never silently lost.
    expect(screen.getByText("55/100")).toBeInTheDocument();
    expect(screen.getByText("CAUTION")).toBeInTheDocument();
  });

  it("computes the ETA from departureTime + analysis duration, not the raw estimatedArrival", () => {
    const departureTime = "2030-01-15T14:00:00.000Z";
    const comparison: CompareResponse = {
      success: true,
      bestIndex: null,
      summary: [],
      candidates: [
        {
          departureTime,
          status: "ok",
          plan: {
            summary: { estimatedArrival: "2031-12-25T00:00:00.000Z" },
          },
          analysis: analysisOf({
            totalDistance: "87.0 nm",
            warnings: [],
            safetyDecision: "GO",
            durationHours: 15,
            riskScore: riskOf(90, "GO"),
          }),
        },
      ],
    };

    render(
      <DepartureComparisonCards
        comparison={comparison}
        selectedIndex={null}
        onSelect={jest.fn()}
      />,
    );

    const expectedEta = new Date(
      new Date(departureTime).getTime() + 15 * 3_600_000,
    ).toLocaleString(undefined, {
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
    expect(screen.getByText(expectedEta)).toBeInTheDocument();
  });
});
