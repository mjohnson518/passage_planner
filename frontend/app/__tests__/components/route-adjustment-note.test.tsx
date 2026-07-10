/**
 * RouteAdjustmentNote — auto-reroute UX.
 *
 * Product contract under test: when the router automatically adjusted the
 * route to stay in navigable water, the planner shows an INFO-tier
 * (blue/informational, NOT warning-styled) note with:
 * 1. Waypoint/added-distance counts.
 * 2. Gateway mentions ("Transits the Panama Canal — pilotage/booking
 *    required.").
 * 3. When endpoints were snapped: a "verify final harbor approach" line.
 * The note is informational — role=status, never role=alert.
 */
import { render, screen } from "@testing-library/react";
import { RouteAdjustmentNote } from "../../planner/_components/RouteAdjustmentNote";
import type { RouteAdjustment } from "../../../lib/services/passagePlanningService";

function adjustment(overrides: Partial<RouteAdjustment> = {}): RouteAdjustment {
  return {
    addedWaypoints: 4,
    addedNm: 38.6,
    usedGateways: [],
    snapped: false,
    note: "",
    ...overrides,
  };
}

describe("RouteAdjustmentNote", () => {
  it("renders the headline with waypoint count and added distance", () => {
    render(<RouteAdjustmentNote adjustment={adjustment()} />);

    const note = screen.getByTestId("route-adjustment-note");
    expect(note).toHaveAttribute("role", "status");
    expect(note).toHaveTextContent(
      /route automatically adjusted to stay in navigable water — 4 waypoints added \(\+38\.6 nm vs direct\)/i,
    );
  });

  it("uses singular phrasing for a single added waypoint", () => {
    render(
      <RouteAdjustmentNote
        adjustment={adjustment({ addedWaypoints: 1, addedNm: 2.3 })}
      />,
    );
    expect(screen.getByTestId("route-adjustment-note")).toHaveTextContent(
      /1 waypoint added \(\+2\.3 nm vs direct\)/i,
    );
  });

  it("mentions each gateway with the pilotage/booking advisory", () => {
    render(
      <RouteAdjustmentNote
        adjustment={adjustment({
          usedGateways: ["Panama Canal", "Strait of Gibraltar"],
        })}
      />,
    );

    const note = screen.getByTestId("route-adjustment-note");
    expect(note).toHaveTextContent(
      /transits the Panama Canal — pilotage\/booking required/i,
    );
    expect(note).toHaveTextContent(
      /transits the Strait of Gibraltar — pilotage\/booking required/i,
    );
  });

  it("shows the harbor-approach verification line when endpoints were snapped", () => {
    render(<RouteAdjustmentNote adjustment={adjustment({ snapped: true })} />);
    expect(screen.getByTestId("route-adjustment-note")).toHaveTextContent(
      /departure\/destination moved to nearest navigable water — verify final harbor approach on official charts/i,
    );
  });

  it("omits the snap line when endpoints were not moved", () => {
    render(<RouteAdjustmentNote adjustment={adjustment({ snapped: false })} />);
    expect(screen.getByTestId("route-adjustment-note")).not.toHaveTextContent(
      /moved to nearest navigable water/i,
    );
  });

  it("renders the orchestrator note as supplementary detail when distinct", () => {
    render(
      <RouteAdjustmentNote
        adjustment={adjustment({ note: "Rounded Cape Hatteras to seaward." })}
      />,
    );
    expect(screen.getByTestId("route-adjustment-note")).toHaveTextContent(
      "Rounded Cape Hatteras to seaward.",
    );
  });

  it("is informational, never an alert", () => {
    const { container } = render(
      <RouteAdjustmentNote adjustment={adjustment({ snapped: true })} />,
    );
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });
});
