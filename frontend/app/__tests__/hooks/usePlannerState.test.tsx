/**
 * usePlannerState — departure-time submission and compare-flow selection.
 *
 * Covers two verified defects:
 * 1. The picked departure date/time was collected but never sent — the
 *    orchestrator planned every passage against "now".
 * 2. The Premium compare flow rendered the RAW internal plan shape
 *    (candidate.plan) instead of the mapped analyze shape
 *    (candidate.analysis), crashing the results renderer.
 */
import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import {
  planPassage,
  comparePassages,
} from "../../../lib/services/passagePlanningService";
import { analytics } from "@/lib/analytics";
import {
  usePlannerState,
  combineDeparture,
  validateDeparture,
} from "../../planner/_components/usePlannerState";

jest.mock("../../../lib/services/passagePlanningService", () => ({
  planPassage: jest.fn(),
  comparePassages: jest.fn(),
}));

jest.mock("sonner", () => ({
  toast: {
    error: jest.fn(),
    success: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
  },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ back: jest.fn() }),
}));

jest.mock("../../contexts/SocketContext", () => ({
  useSocket: () => ({
    connected: true,
    agentStatuses: {},
    subscribe: jest.fn(),
    unsubscribe: jest.fn(),
  }),
}));

jest.mock("@/lib/analytics", () => ({
  analytics: { trackPassageCreated: jest.fn(), track: jest.fn() },
}));

jest.mock("../../lib/logger", () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));

jest.mock("../../../lib/coverage", () => ({
  isInCoverage: () => true,
}));

// Controls the tier returned by the mocked profile query (compare gating).
const mockTierRef = { tier: "premium" };
jest.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey?: unknown[] }) => {
    if (Array.isArray(opts?.queryKey) && opts.queryKey[1] === "profile-tier") {
      return { data: { subscription_tier: mockTierRef.tier } };
    }
    return { data: undefined };
  },
}));

const mockPlanPassage = planPassage as jest.Mock;
const mockComparePassages = comparePassages as jest.Mock;

// Minimal analyze-shaped result — only the fields handleSubmit touches
// (analytics reads route.*).
const analyzeResult = () =>
  ({
    success: true,
    route: { distance: 87, estimatedDurationHours: 15, waypoints: [] },
  }) as any;

function fillForm(
  result: { current: ReturnType<typeof usePlannerState> },
  overrides: Record<string, unknown>,
) {
  act(() => {
    result.current.setFormData((prev) => ({
      ...prev,
      departure: "Boston, MA",
      destination: "Portland, ME",
      departureCoords: { latitude: 42.36, longitude: -71.05 },
      destinationCoords: { latitude: 43.66, longitude: -70.25 },
      ...overrides,
    }));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockTierRef.tier = "premium";
});

describe("combineDeparture", () => {
  it("uses the date's own time when no explicit time is given", () => {
    const date = new Date(2030, 0, 15, 9, 45, 12, 0);
    expect(combineDeparture(date).getTime()).toBe(date.getTime());
  });

  it("overrides the time-of-day with an explicit HH:mm", () => {
    const date = new Date(2030, 0, 15, 0, 0, 0, 0);
    const combined = combineDeparture(date, "14:30");
    expect(combined.getTime()).toBe(
      new Date(2030, 0, 15, 14, 30, 0, 0).getTime(),
    );
  });

  it("returns an Invalid Date for malformed times instead of guessing", () => {
    const date = new Date(2030, 0, 15);
    for (const bad of ["25:00", "12:75", "noon", "14.30"]) {
      expect(Number.isNaN(combineDeparture(date, bad).getTime())).toBe(true);
    }
  });

  it("does not mutate the input date", () => {
    const date = new Date(2030, 0, 15, 0, 0, 0, 0);
    combineDeparture(date, "14:30");
    expect(date.getHours()).toBe(0);
  });
});

describe("validateDeparture", () => {
  it("rejects an invalid date", () => {
    expect(validateDeparture(new Date(NaN))).toMatch(/invalid/i);
  });

  it("rejects a departure more than 1h in the past", () => {
    expect(
      validateDeparture(new Date(Date.now() - 2 * 60 * 60 * 1000)),
    ).toMatch(/past/i);
  });

  it("accepts a departure within the last hour", () => {
    expect(validateDeparture(new Date(Date.now() - 30 * 60 * 1000))).toBeNull();
  });

  it("accepts a future departure", () => {
    expect(
      validateDeparture(new Date(Date.now() + 24 * 60 * 60 * 1000)),
    ).toBeNull();
  });
});

describe("usePlannerState handleSubmit — departure time", () => {
  it("sends departure.time as the ISO of the picked date", async () => {
    mockPlanPassage.mockResolvedValue(analyzeResult());
    const { result } = renderHook(() => usePlannerState());
    const dep = new Date(Date.now() + 24 * 60 * 60 * 1000);
    fillForm(result, { departureDate: dep });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockPlanPassage).toHaveBeenCalledTimes(1);
    expect(mockPlanPassage.mock.calls[0][0].departure.time).toBe(
      dep.toISOString(),
    );
  });

  it("combines an explicit HH:mm time into departure.time", async () => {
    mockPlanPassage.mockResolvedValue(analyzeResult());
    const { result } = renderHook(() => usePlannerState());
    // Two days out at local midnight — what a calendar pick produces.
    const day = new Date();
    day.setDate(day.getDate() + 2);
    day.setHours(0, 0, 0, 0);
    fillForm(result, { departureDate: day, departureTime: "14:30" });

    await act(async () => {
      await result.current.handleSubmit();
    });

    const expected = new Date(day.getTime());
    expected.setHours(14, 30, 0, 0);
    expect(mockPlanPassage.mock.calls[0][0].departure.time).toBe(
      expected.toISOString(),
    );
  });

  it("aborts with an error toast when departure is more than 1h in the past", async () => {
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, {
      departureDate: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockPlanPassage).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/past/i));
    expect(result.current.loading).toBe(false);
  });

  it("aborts with an error toast when the explicit time is malformed", async () => {
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, {
      departureDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
      departureTime: "25:99",
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockPlanPassage).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/invalid/i));
  });
});

describe("usePlannerState handleSubmit — ROUTE_INFEASIBLE gating", () => {
  it("fires toast.error and passage_infeasible (never success/passage_created) for an infeasible plan", async () => {
    mockPlanPassage.mockResolvedValue({
      ...analyzeResult(),
      status: "ROUTE_INFEASIBLE",
      routeFailure: { reason: "Route crosses 212 nm of land." },
    });
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, {
      departureDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    // The plan still renders (banner + map need it) …
    expect(result.current.passagePlan?.status).toBe("ROUTE_INFEASIBLE");
    expect(result.current.loading).toBe(false);
    // … but it is never celebrated or counted as a created passage.
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringMatching(/not navigable/i),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(analytics.trackPassageCreated).not.toHaveBeenCalled();
    expect(analytics.track).toHaveBeenCalledWith(
      "passage_infeasible",
      expect.objectContaining({
        departure_port: "Boston, MA",
        destination_port: "Portland, ME",
      }),
    );
  });

  it("fires toast.success and trackPassageCreated for a feasible plan", async () => {
    mockPlanPassage.mockResolvedValue({ ...analyzeResult(), status: "OK" });
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, {
      departureDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(toast.success).toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(analytics.trackPassageCreated).toHaveBeenCalledTimes(1);
    expect(analytics.track).not.toHaveBeenCalledWith(
      "passage_infeasible",
      expect.anything(),
    );
  });
});

describe("usePlannerState compare flow — mapped shape selection", () => {
  const futureIso = (hoursOut: number) =>
    new Date(Date.now() + hoursOut * 60 * 60 * 1000).toISOString();

  function compareResponse() {
    // Distinct raw vs mapped shapes so toBe() proves which one was selected.
    const analysis0 = analyzeResult();
    const analysis1 = analyzeResult();
    return {
      response: {
        success: true,
        candidates: [
          {
            departureTime: futureIso(6),
            status: "ok" as const,
            plan: { __rawInternalShape: true },
            analysis: analysis0,
          },
          {
            departureTime: futureIso(12),
            status: "ok" as const,
            plan: { __rawInternalShape: true },
            analysis: analysis1,
          },
        ],
        bestIndex: 0,
        summary: [],
      },
      analysis0,
      analysis1,
    };
  }

  it("renders the best candidate's mapped analysis, never the raw plan", async () => {
    const { response, analysis0 } = compareResponse();
    mockComparePassages.mockResolvedValue(response);
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, {
      departureDate: new Date(Date.now() + 6 * 60 * 60 * 1000),
    });
    act(() => {
      result.current.setCompareEnabled(true);
      result.current.setCompareCandidates([futureIso(6), futureIso(12)]);
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockComparePassages).toHaveBeenCalledTimes(1);
    // The compare request also carries the combined departure time.
    expect(mockComparePassages.mock.calls[0][0].departure.time).toBeDefined();
    expect(result.current.passagePlan).toBe(analysis0);
    expect(result.current.selectedCompareIndex).toBe(0);
  });

  it("selectCompareCandidate swaps in the candidate's mapped analysis", async () => {
    const { response, analysis1 } = compareResponse();
    mockComparePassages.mockResolvedValue(response);
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, {
      departureDate: new Date(Date.now() + 6 * 60 * 60 * 1000),
    });
    act(() => {
      result.current.setCompareEnabled(true);
      result.current.setCompareCandidates([futureIso(6), futureIso(12)]);
    });
    await act(async () => {
      await result.current.handleSubmit();
    });

    act(() => {
      result.current.selectCompareCandidate(1);
    });

    expect(result.current.passagePlan).toBe(analysis1);
    expect(result.current.selectedCompareIndex).toBe(1);
  });
});
