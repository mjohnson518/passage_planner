/**
 * oldestWeatherTimestampMs — staleness aggregation for WeatherResultsCard.
 *
 * Safety contract: the staleness indicator must reflect the OLDEST data
 * feeding the plan across departure + destination forecasts AND every
 * route-weather sample — a fresh departure forecast must never mask stale
 * along-route samples. issuedAt is preferred over timestamp per endpoint.
 */
// lucide-react ships untranspiled ESM which jest's transformIgnorePatterns
// does not cover — mock it before importing the component module.
jest.mock("lucide-react", () => ({ __esModule: true, Ship: () => null }));

import {
  oldestWeatherTimestampMs,
  type WeatherStalenessSource,
} from "../../planner/_components/WeatherResultsCard";

const T0 = "2026-07-10T00:00:00.000Z"; // oldest
const T1 = "2026-07-10T06:00:00.000Z";
const T2 = "2026-07-10T12:00:00.000Z"; // newest

const ms = (iso: string) => new Date(iso).getTime();

describe("oldestWeatherTimestampMs", () => {
  it("uses the departure timestamp when it is the only source (legacy behavior)", () => {
    const plan: WeatherStalenessSource = {
      weather: { departure: { issuedAt: T1 } },
    };
    expect(oldestWeatherTimestampMs(plan)).toBe(ms(T1));
  });

  it("prefers issuedAt over timestamp per endpoint", () => {
    const plan: WeatherStalenessSource = {
      // issuedAt (T1) wins over the older raw timestamp (T0) — issuedAt is
      // the authoritative forecast issue time for that endpoint.
      weather: { departure: { issuedAt: T1, timestamp: T0 } },
    };
    expect(oldestWeatherTimestampMs(plan)).toBe(ms(T1));
  });

  it("picks the destination when it is older than the departure", () => {
    const plan: WeatherStalenessSource = {
      weather: {
        departure: { issuedAt: T2 },
        destination: { issuedAt: T0 },
      },
    };
    expect(oldestWeatherTimestampMs(plan)).toBe(ms(T0));
  });

  it("picks the oldest routeWeather sample fetchedAt when it predates both endpoints", () => {
    const plan: WeatherStalenessSource = {
      weather: {
        departure: { issuedAt: T2 },
        destination: { issuedAt: T1 },
      },
      routeWeather: {
        samples: [{ fetchedAt: T2 }, { fetchedAt: T0 }, {}],
      },
    };
    expect(oldestWeatherTimestampMs(plan)).toBe(ms(T0));
  });

  it("ignores samples without fetchedAt and unparseable values", () => {
    const plan: WeatherStalenessSource = {
      weather: { departure: { issuedAt: T1, timestamp: "not-a-date" } },
      routeWeather: {
        samples: [{}, { fetchedAt: "garbage" }],
      },
    };
    expect(oldestWeatherTimestampMs(plan)).toBe(ms(T1));
  });

  it("returns null when no parseable timestamp exists anywhere (age unknown, fail-honest)", () => {
    expect(oldestWeatherTimestampMs({})).toBeNull();
    expect(
      oldestWeatherTimestampMs({
        weather: { departure: { timestamp: "garbage" } },
        routeWeather: { samples: [{ fetchedAt: "also-garbage" }] },
      }),
    ).toBeNull();
    expect(oldestWeatherTimestampMs({ routeWeather: null })).toBeNull();
  });
});
