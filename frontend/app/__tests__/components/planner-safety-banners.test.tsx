/**
 * PlannerSafetyBanners — ROUTE_INFEASIBLE branch + exhaustive default case.
 *
 * Safety contract under test:
 * 1. ROUTE_INFEASIBLE renders a red role=alert banner with the failure
 *    reason, the named land crossings, and an explicit "do not use for
 *    navigation" instruction.
 * 2. An UNKNOWN status never renders silently as if the plan were clean —
 *    a default caution banner names the status.
 */
import { render, screen } from "@testing-library/react";
import { PlannerSafetyBanners } from "../../planner/_components/PlannerSafetyBanners";
import type { PassagePlanningResponse } from "../../../lib/services/passagePlanningService";

function planWith(
  overrides: Partial<PassagePlanningResponse>,
): PassagePlanningResponse {
  // The banners component only reads status / routeFailure /
  // coverageDisclaimer — a minimal object is sufficient.
  return { success: true, ...overrides } as PassagePlanningResponse;
}

describe("PlannerSafetyBanners — ROUTE_INFEASIBLE", () => {
  it("renders the red alert banner with reason, crossings, and the do-not-use instruction", () => {
    render(
      <PlannerSafetyBanners
        passagePlan={planWith({
          status: "ROUTE_INFEASIBLE",
          routeFailure: {
            reason: "Route crosses 212.4 nm of land.",
            crossings: [
              { label: "Newfoundland", lengthNm: 145.2 },
              { label: "Nova Scotia", lengthNm: 67.2 },
            ],
            totalLandNm: 212.4,
          },
        })}
      />,
    );

    const banner = screen.getByTestId("planner-route-infeasible-banner");
    expect(banner).toHaveAttribute("role", "alert");
    expect(banner).toHaveTextContent(/unable to compute a navigable route/i);
    expect(banner).toHaveTextContent("Route crosses 212.4 nm of land.");
    expect(banner).toHaveTextContent(
      /usually means a coordinate is far inland or a temporary routing failure — verify positions and try again/i,
    );
    expect(banner).toHaveTextContent(/Newfoundland — 145\.2 nm over land/);
    expect(banner).toHaveTextContent(/Nova Scotia — 67\.2 nm over land/);
    expect(banner).toHaveTextContent("Do not use this plan for navigation.");
  });

  it("renders a fallback reason when routeFailure is absent", () => {
    render(
      <PlannerSafetyBanners
        passagePlan={planWith({ status: "ROUTE_INFEASIBLE" })}
      />,
    );

    const banner = screen.getByTestId("planner-route-infeasible-banner");
    expect(banner).toHaveTextContent(/crosses land/i);
    expect(banner).toHaveTextContent("Do not use this plan for navigation.");
    expect(banner).toHaveTextContent(/unable to compute a navigable route/i);
  });
});

describe("PlannerSafetyBanners — exhaustive default case", () => {
  it("renders a default caution banner for an unknown status instead of nothing", () => {
    render(
      <PlannerSafetyBanners
        passagePlan={planWith({
          status: "SOME_FUTURE_STATUS" as PassagePlanningResponse["status"],
        })}
      />,
    );

    const banner = screen.getByTestId("planner-unknown-status-banner");
    expect(banner).toHaveAttribute("role", "alert");
    expect(banner).toHaveTextContent(/plan status: SOME_FUTURE_STATUS/i);
    expect(banner).toHaveTextContent(/review all warnings before use/i);
  });

  it("renders no banners for a clean OK plan", () => {
    const { container } = render(
      <PlannerSafetyBanners passagePlan={planWith({ status: "OK" })} />,
    );
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("renders no unknown-status banner when status is a known value", () => {
    render(
      <PlannerSafetyBanners
        passagePlan={planWith({ status: "SAFETY_WARNING" })}
      />,
    );
    expect(
      screen.queryByTestId("planner-unknown-status-banner"),
    ).not.toBeInTheDocument();
    // The known SAFETY_WARNING banner renders instead.
    expect(screen.getByText(/safety warnings detected/i)).toBeInTheDocument();
  });
});
