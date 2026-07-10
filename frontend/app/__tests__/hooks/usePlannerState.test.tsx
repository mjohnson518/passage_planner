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
import {
  act,
  renderHook,
  render,
  screen,
  fireEvent,
} from "@testing-library/react";
import { toast } from "sonner";

// lucide-react ships untranspiled ESM which jest's transformIgnorePatterns
// does not cover — mock every icon with an inert svg (same pattern as
// departure-ui.test.tsx). Needed by the RouteTabPanel render tests below.
jest.mock("lucide-react", () => {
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
import { Tabs } from "../../components/ui/tabs";
import { RouteTabPanel } from "../../planner/_components/RouteTabPanel";
import type { Waypoint } from "../../planner/_components/planner-form-types";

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

// ---------------------------------------------------------------------------
// Waypoint editor (stint 5) — user waypoints must reach the wire, in order,
// and a coordinate-less row must BLOCK the submit (never be silently dropped;
// silently dropping user waypoints was the verified live defect).
// ---------------------------------------------------------------------------

const futureDay = () => new Date(Date.now() + 24 * 60 * 60 * 1000);

const wp = (
  id: string,
  name: string,
  latitude?: number,
  longitude?: number,
): Waypoint => ({ id, name, latitude, longitude });

describe("usePlannerState handleSubmit — waypoints", () => {
  it("sends coordinate-bearing waypoints in order with routing 'auto-avoid'", async () => {
    mockPlanPassage.mockResolvedValue(analyzeResult());
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, {
      departureDate: futureDay(),
      waypoints: [
        wp("a", "Cape Cod Canal", 41.7746, -70.5),
        wp("b", "Isles of Shoals", 42.987, -70.6231),
      ],
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockPlanPassage).toHaveBeenCalledTimes(1);
    const request = mockPlanPassage.mock.calls[0][0];
    expect(request.waypoints).toEqual([
      { latitude: 41.7746, longitude: -70.5, name: "Cape Cod Canal" },
      { latitude: 42.987, longitude: -70.6231, name: "Isles of Shoals" },
    ]);
    expect(request.routing).toBe("auto-avoid");
  });

  it("sends routing 'auto-avoid' explicitly even with no waypoints", async () => {
    mockPlanPassage.mockResolvedValue(analyzeResult());
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, { departureDate: futureDay() });

    await act(async () => {
      await result.current.handleSubmit();
    });

    const request = mockPlanPassage.mock.calls[0][0];
    expect(request.routing).toBe("auto-avoid");
    expect(request.waypoints).toBeUndefined();
  });

  it("blocks submit and names the row when a waypoint has no coordinates", async () => {
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, {
      departureDate: futureDay(),
      waypoints: [
        wp("a", "Cape Cod Canal", 41.7746, -70.5),
        wp("b", "somewher"), // typed but never picked from the dropdown
      ],
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockPlanPassage).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringMatching(/Waypoint 2 .*has no location/),
    );
    expect(result.current.loading).toBe(false);
  });

  it("legacy persisted name-only waypoints block the submit instead of crashing or being dropped", async () => {
    const { result } = renderHook(() => usePlannerState());
    // Pre-coordinate schema: rows persisted as {id, name} (old lat/lng keys
    // may linger at runtime — they are not read).
    const legacy = { id: "1", name: "Old Note", lat: 41, lng: -70 } as any;
    fillForm(result, { departureDate: futureDay(), waypoints: [legacy] });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockPlanPassage).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringMatching(/Waypoint 1 .*has no location/),
    );
  });

  it("moveWaypoint reorders the request waypoints", async () => {
    mockPlanPassage.mockResolvedValue(analyzeResult());
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, {
      departureDate: futureDay(),
      waypoints: [
        wp("a", "First", 41.0, -70.0),
        wp("b", "Second", 42.0, -69.0),
      ],
    });

    act(() => {
      result.current.moveWaypoint("b", "up");
    });
    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockPlanPassage.mock.calls[0][0].waypoints).toEqual([
      { latitude: 42.0, longitude: -69.0, name: "Second" },
      { latitude: 41.0, longitude: -70.0, name: "First" },
    ]);
  });

  it("allows a loop route (departure == destination) when a valid waypoint exists", async () => {
    mockPlanPassage.mockResolvedValue(analyzeResult());
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, {
      departureDate: futureDay(),
      destination: "Boston, MA",
      destinationCoords: { latitude: 42.36, longitude: -71.05 }, // == departure
      waypoints: [wp("a", "Provincetown", 42.0587, -70.1787)],
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(toast.error).not.toHaveBeenCalled();
    expect(mockPlanPassage).toHaveBeenCalledTimes(1);
  });

  it("blocks a loop route with no waypoints", async () => {
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, {
      departureDate: futureDay(),
      destination: "Boston, MA",
      destinationCoords: { latitude: 42.36, longitude: -71.05 }, // == departure
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockPlanPassage).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringMatching(/same place .*add at least one waypoint/i),
    );
  });

  it("passes waypoints through the compare path too", async () => {
    const futureIso = new Date(Date.now() + 6 * 3600_000).toISOString();
    mockComparePassages.mockResolvedValue({
      success: true,
      candidates: [],
      bestIndex: null,
      summary: [],
    });
    const { result } = renderHook(() => usePlannerState());
    fillForm(result, {
      departureDate: futureDay(),
      waypoints: [wp("a", "Cape Cod Canal", 41.7746, -70.5)],
    });
    act(() => {
      result.current.setCompareEnabled(true);
      result.current.setCompareCandidates([futureIso]);
    });

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(mockComparePassages).toHaveBeenCalledTimes(1);
    const request = mockComparePassages.mock.calls[0][0];
    expect(request.waypoints).toEqual([
      { latitude: 41.7746, longitude: -70.5, name: "Cape Cod Canal" },
    ]);
    expect(request.routing).toBe("auto-avoid");
  });
});

// ---------------------------------------------------------------------------
// RouteTabPanel waypoint editor — PortSelector-backed rows wired to the real
// hook handlers.
// ---------------------------------------------------------------------------

let plannerRef: ReturnType<typeof usePlannerState>;
function EditorHarness() {
  const planner = usePlannerState();
  plannerRef = planner;
  return (
    <Tabs value="route">
      <RouteTabPanel
        formData={planner.formData}
        setFormData={planner.setFormData}
        onAddWaypoint={planner.addWaypoint}
        onRemoveWaypoint={planner.removeWaypoint}
        onUpdateWaypoint={planner.updateWaypoint}
        onMoveWaypoint={planner.moveWaypoint}
      />
    </Tabs>
  );
}

describe("RouteTabPanel — waypoint editor rows", () => {
  it("adds a row, geocodes via PortSelector, and shows the lat/lon readout", () => {
    render(<EditorHarness />);

    fireEvent.click(screen.getByTestId("planner-add-waypoint"));
    const input = screen.getByPlaceholderText(/^Waypoint 1/);

    // Before a location is picked the row is flagged, not silently valid.
    expect(
      screen.getByTestId("planner-waypoint-0-no-coords"),
    ).toBeInTheDocument();

    // Local fast-path match renders synchronously; picking it stores coords.
    fireEvent.change(input, { target: { value: "Miami" } });
    fireEvent.click(screen.getByText("Miami, FL"));

    expect(plannerRef.formData.waypoints).toHaveLength(1);
    expect(plannerRef.formData.waypoints[0]).toMatchObject({
      name: "Miami, FL",
      latitude: 25.7617,
      longitude: -80.1918,
    });
    expect(screen.getByTestId("planner-waypoint-0-coords")).toHaveTextContent(
      "25.7617, -80.1918",
    );
  });

  it("clears stale coordinates when the label is edited after a pick", () => {
    render(<EditorHarness />);
    fireEvent.click(screen.getByTestId("planner-add-waypoint"));
    const input = screen.getByPlaceholderText(/^Waypoint 1/);
    fireEvent.change(input, { target: { value: "Miami" } });
    fireEvent.click(screen.getByText("Miami, FL"));

    fireEvent.change(input, { target: { value: "Bost" } });

    // The row must never keep pointing at Miami under a different label.
    expect(plannerRef.formData.waypoints[0].latitude).toBeUndefined();
    expect(plannerRef.formData.waypoints[0].longitude).toBeUndefined();
    expect(
      screen.getByTestId("planner-waypoint-0-no-coords"),
    ).toBeInTheDocument();
  });

  it("reorder buttons swap rows; boundary buttons are disabled", () => {
    render(<EditorHarness />);
    act(() => {
      plannerRef.setFormData((prev) => ({
        ...prev,
        waypoints: [
          wp("a", "First", 41.0, -70.0),
          wp("b", "Second", 42.0, -69.0),
        ],
      }));
    });

    expect(screen.getByTestId("planner-waypoint-0-up")).toBeDisabled();
    expect(screen.getByTestId("planner-waypoint-1-down")).toBeDisabled();

    fireEvent.click(screen.getByTestId("planner-waypoint-1-up"));

    expect(plannerRef.formData.waypoints.map((w) => w.id)).toEqual(["b", "a"]);
  });

  it("renders legacy name-only waypoints (persisted form state) without crashing", () => {
    render(<EditorHarness />);
    act(() => {
      plannerRef.setFormData((prev) => ({
        ...prev,
        waypoints: [{ id: "1", name: "Old Note", lat: 41, lng: -70 } as any],
      }));
    });

    // Renders as a coordinate-less row (old lat/lng keys are ignored).
    expect(screen.getByDisplayValue("Old Note")).toBeInTheDocument();
    expect(
      screen.getByTestId("planner-waypoint-0-no-coords"),
    ).toBeInTheDocument();
  });

  it("remove button deletes the row", () => {
    render(<EditorHarness />);
    act(() => {
      plannerRef.setFormData((prev) => ({
        ...prev,
        waypoints: [wp("a", "First", 41.0, -70.0)],
      }));
    });

    fireEvent.click(screen.getByTestId("planner-waypoint-0-remove"));

    expect(plannerRef.formData.waypoints).toHaveLength(0);
  });
});
