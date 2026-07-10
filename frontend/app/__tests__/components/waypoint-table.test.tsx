/**
 * WaypointTable — per-waypoint route table.
 *
 * Contract under test: rows render name-or-kind-label / position / ETA
 * (em-dash when absent) / leg / cumulative distance; gateway rows get the
 * Canal badge; row click reports the ABSOLUTE waypoint index; the table
 * defaults open at ≤30 waypoints and collapsed above; above 200 rows it
 * windows (renders a slice, not all rows).
 */
import { render, screen, fireEvent } from "@testing-library/react";
import {
  WaypointTable,
  formatEta,
  formatNm,
  COLLAPSE_THRESHOLD,
  WINDOW_THRESHOLD,
  type WaypointRow,
} from "../../planner/_components/WaypointTable";

const baseRoute: WaypointRow[] = [
  {
    name: "Boston Harbor",
    latitude: 42.3601,
    longitude: -71.0589,
    kind: "departure",
    eta: "2026-07-10T14:00:00Z",
    cumulativeDistanceNm: 0,
  },
  {
    latitude: 42.0,
    longitude: -70.0,
    kind: "computed-waypoint",
    distanceFromPreviousNm: 48.2,
    cumulativeDistanceNm: 48.2,
    // no eta — must render an em-dash
  },
  {
    latitude: 9.35,
    longitude: -79.92,
    kind: "gateway",
    gatewayTransitNext: "panama",
    eta: "2026-07-18T06:00:00Z",
    distanceFromPreviousNm: 102.7,
    cumulativeDistanceNm: 150.9,
  },
  {
    name: "Papeete",
    latitude: -17.53,
    longitude: -149.57,
    kind: "destination",
    eta: "2026-08-02T21:30:00Z",
    distanceFromPreviousNm: 60.1,
    cumulativeDistanceNm: 211.0,
  },
];

function makeRoute(n: number): WaypointRow[] {
  return Array.from({ length: n }, (_, i) => ({
    latitude: 40 + i * 0.01,
    longitude: -70 - i * 0.01,
    kind:
      i === 0
        ? ("departure" as const)
        : i === n - 1
          ? ("destination" as const)
          : ("computed-waypoint" as const),
  }));
}

describe("WaypointTable — rows and formatting", () => {
  it("renders one row per waypoint with name-or-kind labels", () => {
    render(<WaypointTable waypoints={baseRoute} />);

    expect(screen.getByTestId("waypoint-table")).toBeInTheDocument();
    const rows = screen.getAllByTestId("waypoint-row");
    expect(rows).toHaveLength(4);

    // Named waypoints show their name; unnamed show the kind label.
    expect(rows[0]).toHaveTextContent("Boston Harbor");
    expect(rows[1]).toHaveTextContent("Route point");
    expect(rows[2]).toHaveTextContent("Gateway");
    expect(rows[3]).toHaveTextContent("Papeete");

    // Positions are hemisphere-aware.
    expect(rows[0]).toHaveTextContent("42.3601°N, 71.0589°W");
    expect(rows[3]).toHaveTextContent("17.5300°S, 149.5700°W");
  });

  it("renders an em-dash for missing ETA and distances, values otherwise", () => {
    render(<WaypointTable waypoints={baseRoute} />);
    const rows = screen.getAllByTestId("waypoint-row");

    // Row 1: no eta → dash in the ETA cell; leg 48.2 present.
    const row1Cells = rows[1].querySelectorAll("td");
    expect(row1Cells[3]).toHaveTextContent("—");
    expect(row1Cells[4]).toHaveTextContent("48.2");
    expect(row1Cells[5]).toHaveTextContent("48.2");

    // Row 0: departure has no previous leg → dash; eta present → not a dash.
    const row0Cells = rows[0].querySelectorAll("td");
    expect(row0Cells[4]).toHaveTextContent("—");
    expect(row0Cells[3]).not.toHaveTextContent("—");
    expect(row0Cells[5]).toHaveTextContent("0.0");
  });

  it("shows the Canal badge on gateway rows", () => {
    render(<WaypointTable waypoints={baseRoute} />);
    const rows = screen.getAllByTestId("waypoint-row");
    expect(rows[2]).toHaveTextContent("Canal");
    expect(rows[0]).not.toHaveTextContent("Canal");
    // Badge tooltip carries the transit note.
    expect(
      rows[2].querySelector(
        '[title="Panama Canal transit — pilotage/booking may be required"]',
      ),
    ).not.toBeNull();
  });

  it("reports the absolute index on row click", () => {
    const onSelect = jest.fn();
    render(<WaypointTable waypoints={baseRoute} onSelect={onSelect} />);
    fireEvent.click(screen.getAllByTestId("waypoint-row")[2]);
    expect(onSelect).toHaveBeenCalledWith(2);
  });

  it("renders nothing for an empty route", () => {
    const { container } = render(<WaypointTable waypoints={[]} />);
    expect(container.firstChild).toBeNull();
  });
});

describe("WaypointTable — collapse behavior", () => {
  it(`defaults open at ≤${COLLAPSE_THRESHOLD} waypoints`, () => {
    render(<WaypointTable waypoints={makeRoute(COLLAPSE_THRESHOLD)} />);
    expect(screen.getAllByTestId("waypoint-row")).toHaveLength(
      COLLAPSE_THRESHOLD,
    );
    expect(screen.getByTestId("waypoint-table-toggle")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it(`defaults collapsed above ${COLLAPSE_THRESHOLD} waypoints and expands on toggle`, () => {
    render(<WaypointTable waypoints={makeRoute(COLLAPSE_THRESHOLD + 1)} />);

    // Collapsed: header with count visible, no rows.
    expect(
      screen.getByText(`Waypoints (${COLLAPSE_THRESHOLD + 1})`),
    ).toBeInTheDocument();
    expect(screen.queryAllByTestId("waypoint-row")).toHaveLength(0);

    const toggle = screen.getByTestId("waypoint-table-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(screen.getAllByTestId("waypoint-row").length).toBeGreaterThan(0);

    // And collapses again.
    fireEvent.click(screen.getByTestId("waypoint-table-toggle"));
    expect(screen.queryAllByTestId("waypoint-row")).toHaveLength(0);
  });
});

describe("WaypointTable — windowing above 200 rows", () => {
  it(`renders all rows at ${WINDOW_THRESHOLD} and a slice above`, () => {
    const { unmount } = render(
      <WaypointTable waypoints={makeRoute(WINDOW_THRESHOLD)} />,
    );
    fireEvent.click(screen.getByTestId("waypoint-table-toggle")); // expand
    expect(screen.getAllByTestId("waypoint-row")).toHaveLength(
      WINDOW_THRESHOLD,
    );
    unmount();

    render(<WaypointTable waypoints={makeRoute(500)} />);
    fireEvent.click(screen.getByTestId("waypoint-table-toggle")); // expand
    const rows = screen.getAllByTestId("waypoint-row");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100); // windowed slice, not all 500
    // First visible row is the departure (absolute index 1 in the # column).
    expect(rows[0].querySelector("td")).toHaveTextContent("1");
  });

  it("row click in a windowed table still reports the absolute index after scroll", () => {
    const onSelect = jest.fn();
    render(<WaypointTable waypoints={makeRoute(500)} onSelect={onSelect} />);
    fireEvent.click(screen.getByTestId("waypoint-table-toggle")); // expand

    // Scroll deep into the table (row height 33px → ~row 300).
    const scroller = screen.getByTestId("waypoint-table-scroll");
    fireEvent.scroll(scroller, { target: { scrollTop: 300 * 33 } });

    const rows = screen.getAllByTestId("waypoint-row");
    fireEvent.click(rows[0]);
    const reported = onSelect.mock.calls[0][0];
    expect(reported).toBeGreaterThan(200); // absolute, not slice-relative
  });
});

describe("formatEta / formatNm", () => {
  it("formatEta returns em-dash for absent or invalid input", () => {
    expect(formatEta(undefined)).toBe("—");
    expect(formatEta("")).toBe("—");
    expect(formatEta("not-a-date")).toBe("—");
  });

  it("formatEta returns a non-dash string for a valid ISO timestamp", () => {
    const out = formatEta("2026-07-10T14:00:00Z");
    expect(out).not.toBe("—");
    expect(out.length).toBeGreaterThan(4);
  });

  it("formatNm formats one decimal and dashes non-finite input", () => {
    expect(formatNm(48.25)).toBe("48.3");
    expect(formatNm(0)).toBe("0.0");
    expect(formatNm(undefined)).toBe("—");
    expect(formatNm(Number.NaN)).toBe("—");
    expect(formatNm(Number.POSITIVE_INFINITY)).toBe("—");
  });
});
