/**
 * RouteWeatherTimeline — stint 6 time-aligned route weather.
 *
 * Honesty contracts under test:
 * - a hard visual boundary renders exactly where forecast coverage ends,
 *   BEFORE the first beyond-horizon sample ("UNKNOWN, not calm");
 * - wind-covered / wave-blind samples say "beyond wave forecast", never 0;
 * - beyond-horizon samples are muted "no forecast" rows;
 * - unavailable samples carry an amber "fetch failed" chip;
 * - the coverage headline never rounds partial coverage up to 100%.
 */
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

import { fireEvent, render, screen } from "@testing-library/react";
import {
  RouteWeatherTimeline,
  coveragePercent,
} from "../../planner/_components/RouteWeatherTimeline";
import type {
  RouteWeather,
  RouteWeatherSample,
} from "../../../lib/services/passagePlanningService";

function sample(overrides: Partial<RouteWeatherSample>): RouteWeatherSample {
  return {
    lat: 40.0,
    lon: -70.0,
    etaIso: "2026-07-10T12:00:00Z",
    legIndex: 0,
    status: "forecast",
    ...overrides,
  };
}

/** 2 forecast (2nd is wave-blind), 1 unavailable, 2 beyond-horizon. */
function fixture(): RouteWeather {
  return {
    samples: [
      sample({
        etaIso: "2026-07-10T12:00:00Z",
        legIndex: 0,
        windKt: 12,
        gustKt: 18,
        waveM: 1.2,
        waveStatus: "forecast",
        source: "openmeteo",
        fetchedAt: "2026-07-10T11:00:00Z",
      }),
      sample({
        etaIso: "2026-07-18T12:00:00Z",
        legIndex: 3,
        windKt: 20,
        gustKt: 28,
        waveM: null,
        waveStatus: "beyond-wave-horizon",
        source: "openmeteo",
        fetchedAt: "2026-07-10T11:00:00Z",
        horizonEndIso: "2026-07-26T11:00:00Z",
      }),
      sample({
        etaIso: "2026-07-19T12:00:00Z",
        legIndex: 4,
        status: "unavailable",
      }),
      sample({
        etaIso: "2026-07-27T12:00:00Z",
        legIndex: 6,
        status: "beyond-horizon",
      }),
      sample({
        etaIso: "2026-07-29T12:00:00Z",
        legIndex: 7,
        status: "beyond-horizon",
      }),
    ],
    coverage: { fraction: 0.6, firstBeyondIso: "2026-07-27T12:00:00Z" },
    worstCase: { maxWindKt: 20, maxGustKt: 28, basis: "covered-samples-only" },
  };
}

describe("RouteWeatherTimeline", () => {
  it("renders the coverage headline", () => {
    render(<RouteWeatherTimeline routeWeather={fixture()} />);
    expect(screen.getByTestId("route-weather-coverage")).toHaveTextContent(
      "Forecast covers 60% of this passage",
    );
  });

  it("renders the horizon divider at the right index — after the last covered/unavailable sample, before the first beyond-horizon sample", () => {
    const { container } = render(
      <RouteWeatherTimeline routeWeather={fixture()} />,
    );
    const rows = Array.from(
      container.querySelectorAll(
        '[data-testid="route-weather-sample"], [data-testid="route-weather-horizon-divider"]',
      ),
    );
    // 5 samples + 1 divider, in DOM order.
    expect(rows).toHaveLength(6);
    const kinds = rows.map((el) =>
      el.getAttribute("data-testid") === "route-weather-horizon-divider"
        ? "divider"
        : el.getAttribute("data-status"),
    );
    expect(kinds).toEqual([
      "forecast",
      "forecast",
      "unavailable",
      "divider",
      "beyond-horizon",
      "beyond-horizon",
    ]);
    expect(
      screen.getByTestId("route-weather-horizon-divider"),
    ).toHaveTextContent(
      /Forecast ends .+ — conditions beyond are UNKNOWN, not calm/,
    );
  });

  it("renders wave-blind but wind-covered samples with wind and an explicit wave-horizon note — never 0", () => {
    render(<RouteWeatherTimeline routeWeather={fixture()} />);
    const waveBlind = screen
      .getAllByTestId("route-weather-sample")
      .find((el) => el.textContent?.includes("beyond wave forecast"));
    expect(waveBlind).toBeDefined();
    expect(waveBlind).toHaveAttribute("data-status", "forecast");
    expect(waveBlind!.textContent).toContain("20 kt (g 28)");
    expect(waveBlind!.textContent).toContain("— beyond wave forecast");
    expect(waveBlind!.textContent).not.toMatch(/0\.0 m/);
  });

  it("renders beyond-horizon samples muted with 'no forecast' chips and dashes, never zeros", () => {
    render(<RouteWeatherTimeline routeWeather={fixture()} />);
    const beyond = screen
      .getAllByTestId("route-weather-sample")
      .filter((el) => el.getAttribute("data-status") === "beyond-horizon");
    expect(beyond).toHaveLength(2);
    for (const row of beyond) {
      expect(row.textContent).toContain("no forecast");
      expect(row.textContent).not.toMatch(/\d+ kt/);
      expect(row.textContent).not.toMatch(/\d+(\.\d+)? m/);
    }
    expect(screen.getAllByText("no forecast")).toHaveLength(2);
  });

  it("renders an amber 'fetch failed' chip on unavailable samples", () => {
    render(<RouteWeatherTimeline routeWeather={fixture()} />);
    const unavailable = screen
      .getAllByTestId("route-weather-sample")
      .filter((el) => el.getAttribute("data-status") === "unavailable");
    expect(unavailable).toHaveLength(1);
    const chip = screen.getByText("fetch failed");
    expect(chip).toBeInTheDocument();
    expect(chip.className).toContain("text-warning");
  });

  it("defaults open when coverage < 1 and collapsed at full coverage; toggle works", () => {
    // Partial coverage — samples visible by default.
    const { unmount } = render(
      <RouteWeatherTimeline routeWeather={fixture()} />,
    );
    expect(screen.getAllByTestId("route-weather-sample").length).toBe(5);
    unmount();

    // Full coverage — collapsed by default, no divider needed.
    const full: RouteWeather = {
      samples: [
        sample({ windKt: 10, waveM: 0.8, waveStatus: "forecast" }),
        sample({
          etaIso: "2026-07-11T12:00:00Z",
          legIndex: 1,
          windKt: 14,
          waveM: 1.1,
          waveStatus: "forecast",
        }),
      ],
      coverage: { fraction: 1 },
      worstCase: {
        maxWindKt: 14,
        maxWaveM: 1.1,
        basis: "covered-samples-only",
      },
    };
    render(<RouteWeatherTimeline routeWeather={full} />);
    expect(screen.getByTestId("route-weather-coverage")).toHaveTextContent(
      "Forecast covers 100% of this passage",
    );
    expect(screen.queryAllByTestId("route-weather-sample")).toHaveLength(0);
    fireEvent.click(screen.getByTestId("route-weather-timeline-toggle"));
    expect(screen.getAllByTestId("route-weather-sample")).toHaveLength(2);
    expect(
      screen.queryByTestId("route-weather-horizon-divider"),
    ).not.toBeInTheDocument();
  });

  it("renders nothing when there are no samples", () => {
    const { container } = render(
      <RouteWeatherTimeline
        routeWeather={{
          samples: [],
          coverage: { fraction: 0 },
          worstCase: { basis: "covered-samples-only" },
        }}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe("coveragePercent — never rounds partial coverage up to 100", () => {
  it.each([
    [1, 100],
    [0.996, 99],
    [0.6, 60],
    [0.001, 0],
    [0, 0],
    [-0.5, 0],
    [1.5, 100],
    [Number.NaN, 0],
  ])("fraction %p → %p%%", (fraction, expected) => {
    expect(coveragePercent(fraction as number)).toBe(expected);
  });
});
