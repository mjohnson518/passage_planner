/**
 * PlannerResults — ROUTE_INFEASIBLE suppression.
 *
 * Safety contract under test: when status === ROUTE_INFEASIBLE, the results
 * view must never show GO-looking verdict UI (SafetyDecisionCard,
 * RiskScoreCard) and must disable save/export/float-plan actions on the
 * route-visualization card — while the banner and route map stay visible so
 * the mariner sees WHERE the route crosses land.
 *
 * Child cards are stubbed — this test asserts PlannerResults-level gating,
 * not card internals.
 */
import { render, screen } from "@testing-library/react";
import { PlannerResults } from "../../planner/_components/PlannerResults";
import type { PassagePlanningResponse } from "../../../lib/services/passagePlanningService";
import type { PlannerFormData } from "../../planner/_components/planner-form-types";

jest.mock("../../planner/_components/SafetyDecisionCard", () => ({
  SafetyDecisionCard: () => <div data-testid="stub-safety-decision" />,
}));
jest.mock("../../components/planner/RiskScoreCard", () => ({
  RiskScoreCard: () => <div data-testid="stub-risk-score" />,
}));
jest.mock("../../components/planner/DepartureComparisonCards", () => ({
  DepartureComparisonCards: () => <div data-testid="stub-compare-cards" />,
}));
jest.mock("../../components/planner/ModelAgreementCard", () => ({
  ModelAgreementCard: () => <div data-testid="stub-model-agreement" />,
}));
jest.mock("../../planner/_components/RouteSummaryCard", () => ({
  RouteSummaryCard: () => <div data-testid="stub-route-summary" />,
}));
jest.mock("../../planner/_components/WeatherResultsCard", () => ({
  WeatherResultsCard: () => <div data-testid="stub-weather" />,
}));
jest.mock("../../planner/_components/RouteWeatherTimeline", () => ({
  RouteWeatherTimeline: () => <div data-testid="stub-route-weather" />,
}));
jest.mock("../../planner/_components/TidalResultsCard", () => ({
  TidalResultsCard: () => <div data-testid="stub-tidal" />,
}));
jest.mock("../../planner/_components/NavigationWarningsCard", () => ({
  NavigationWarningsCard: () => <div data-testid="stub-nav-warnings" />,
}));
jest.mock("../../planner/_components/SafetyAnalysisCard", () => ({
  SafetyAnalysisCard: () => <div data-testid="stub-safety-analysis" />,
}));
jest.mock("../../planner/_components/PortInfoCard", () => ({
  PortInfoCard: () => <div data-testid="stub-port-info" />,
}));
jest.mock("../../planner/_components/PassageSummaryCard", () => ({
  PassageSummaryCard: () => <div data-testid="stub-passage-summary" />,
}));
jest.mock("../../planner/_components/WaypointTable", () => ({
  WaypointTable: () => <div data-testid="stub-waypoint-table" />,
}));
// Capture the suppressActions prop — the real card gates save/float-plan/
// share/export on it.
jest.mock("../../planner/_components/RouteVisualizationCard", () => ({
  RouteVisualizationCard: (props: { suppressActions?: boolean }) => (
    <div
      data-testid="stub-route-viz"
      data-suppress-actions={String(props.suppressActions === true)}
    />
  ),
}));

const riskScore = {
  score: 82,
  status: "GO" as const,
  breakdown: [],
  hardFails: [],
  disclaimers: [],
  dataMissing: [],
  generatedAt: new Date().toISOString(),
  weatherDataAgeMin: 5,
  multiModelApplied: false,
};

function planWith(
  overrides: Partial<PassagePlanningResponse>,
): PassagePlanningResponse {
  // Stubbed children never read the plan — only PlannerResults' own gating
  // (status, riskScore presence, modelComparison) matters here.
  return { success: true, riskScore, ...overrides } as PassagePlanningResponse;
}

const formData = {
  departure: "Boston, MA",
  destination: "Portland, ME",
  departureCoords: { latitude: 42.36, longitude: -71.05 },
  destinationCoords: { latitude: 43.66, longitude: -70.25 },
  boat: "Test Boat",
} as PlannerFormData;

function renderResults(plan: PassagePlanningResponse) {
  return render(
    <PlannerResults
      passagePlan={plan}
      connected={true}
      comparison={null}
      selectedCompareIndex={null}
      formData={formData}
      savedPassageId={null}
      onSelectCompare={() => {}}
      onSaved={() => {}}
    />,
  );
}

describe("PlannerResults — ROUTE_INFEASIBLE suppression", () => {
  it("suppresses SafetyDecisionCard and RiskScoreCard, keeps banner + map, disables actions", () => {
    renderResults(
      planWith({
        status: "ROUTE_INFEASIBLE",
        routeFailure: { reason: "Route crosses 212 nm of land." },
      }),
    );

    // Verdict UI suppressed.
    expect(
      screen.queryByTestId("stub-safety-decision"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("stub-risk-score")).not.toBeInTheDocument();

    // Waypoint table suppressed — a leg table for a route that crosses land
    // reads as usable data.
    expect(screen.queryByTestId("stub-waypoint-table")).not.toBeInTheDocument();

    // Banner (real component) and map (stub) stay visible.
    expect(
      screen.getByTestId("planner-route-infeasible-banner"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("stub-route-viz")).toHaveAttribute(
      "data-suppress-actions",
      "true",
    );
  });

  it("renders verdict cards and enables actions for a normal plan", () => {
    renderResults(planWith({ status: "OK" }));

    expect(screen.getByTestId("stub-safety-decision")).toBeInTheDocument();
    expect(screen.getByTestId("stub-risk-score")).toBeInTheDocument();
    expect(screen.getByTestId("stub-waypoint-table")).toBeInTheDocument();
    expect(
      screen.queryByTestId("planner-route-infeasible-banner"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("stub-route-viz")).toHaveAttribute(
      "data-suppress-actions",
      "false",
    );
  });
});

describe("PlannerResults — route weather timeline gating", () => {
  const routeWeather = {
    samples: [
      {
        lat: 42.0,
        lon: -70.0,
        etaIso: "2026-07-10T12:00:00Z",
        legIndex: 0,
        status: "forecast" as const,
        windKt: 12,
      },
    ],
    coverage: { fraction: 1 },
    worstCase: { maxWindKt: 12, basis: "covered-samples-only" as const },
  };

  it("renders the timeline when routeWeather is present on a normal plan", () => {
    renderResults(planWith({ status: "OK", routeWeather }));
    expect(screen.getByTestId("stub-route-weather")).toBeInTheDocument();
  });

  it("renders no timeline when routeWeather is absent", () => {
    renderResults(planWith({ status: "OK" }));
    expect(screen.queryByTestId("stub-route-weather")).not.toBeInTheDocument();
  });

  it("suppresses the timeline on ROUTE_INFEASIBLE even when routeWeather is present", () => {
    renderResults(
      planWith({
        status: "ROUTE_INFEASIBLE",
        routeFailure: { reason: "Route crosses land." },
        routeWeather,
      }),
    );
    expect(screen.queryByTestId("stub-route-weather")).not.toBeInTheDocument();
    expect(
      screen.getByTestId("planner-route-infeasible-banner"),
    ).toBeInTheDocument();
  });
});

describe("PlannerResults — auto-reroute adjustment note", () => {
  const routeAdjustment = {
    addedWaypoints: 3,
    addedNm: 21.4,
    usedGateways: ["Cape Cod Canal"],
    snapped: true,
    note: "",
  };

  it("renders the informational note when routeAdjustment is present", () => {
    renderResults(planWith({ status: "OK", routeAdjustment }));

    const note = screen.getByTestId("route-adjustment-note");
    expect(note).toHaveTextContent(
      /3 waypoints added \(\+21\.4 nm vs direct\)/i,
    );
    expect(note).toHaveTextContent(/transits the Cape Cod Canal/i);
    expect(note).toHaveTextContent(/verify final harbor approach/i);
    // Informational tier — must not be an alert.
    expect(note).toHaveAttribute("role", "status");
  });

  it("renders no note when routeAdjustment is null", () => {
    renderResults(planWith({ status: "OK", routeAdjustment: null }));
    expect(
      screen.queryByTestId("route-adjustment-note"),
    ).not.toBeInTheDocument();
  });

  it("renders no note when routeAdjustment is absent", () => {
    renderResults(planWith({ status: "OK" }));
    expect(
      screen.queryByTestId("route-adjustment-note"),
    ).not.toBeInTheDocument();
  });

  it("suppresses the note when the plan is ROUTE_INFEASIBLE", () => {
    renderResults(
      planWith({
        status: "ROUTE_INFEASIBLE",
        routeFailure: { reason: "Routing failed." },
        routeAdjustment,
      }),
    );
    expect(
      screen.queryByTestId("route-adjustment-note"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("planner-route-infeasible-banner"),
    ).toBeInTheDocument();
  });
});
