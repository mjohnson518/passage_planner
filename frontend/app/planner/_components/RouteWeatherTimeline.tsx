"use client";

import { Fragment, useState } from "react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "../../components/ui/card";
import { CloudSun } from "lucide-react";
import { formatCoords } from "../../components/map/route-map-helpers";
import type {
  RouteWeather,
  RouteWeatherSample,
} from "../../../lib/services/passagePlanningService";

interface RouteWeatherTimelineProps {
  routeWeather: RouteWeather;
}

/** Short local date-time for sample ETAs; "—" when unparseable. */
export function formatSampleEta(iso?: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Displayed coverage percent. Honesty guard: partial coverage must never
 * round up to "100%" (0.996 → 99, not 100) — only true full coverage says
 * 100.
 */
export function coveragePercent(fraction: number): number {
  if (!Number.isFinite(fraction)) return 0;
  const clamped = Math.min(1, Math.max(0, fraction));
  if (clamped >= 1) return 100;
  return Math.min(99, Math.round(clamped * 100));
}

/** Samples sorted by ETA ascending; unparseable ETAs sink to the end. */
function sortByEta(samples: RouteWeatherSample[]): RouteWeatherSample[] {
  return [...samples].sort((a, b) => {
    const ta = Date.parse(a.etaIso);
    const tb = Date.parse(b.etaIso);
    const va = Number.isNaN(ta) ? Number.POSITIVE_INFINITY : ta;
    const vb = Number.isNaN(tb) ? Number.POSITIVE_INFINITY : tb;
    return va - vb;
  });
}

/**
 * ISO instant at which the forecast ends, for the horizon divider label.
 * Prefers the last covered sample's own horizon end, then its ETA, then the
 * coverage block's firstBeyondIso.
 */
function forecastEndIso(
  sorted: RouteWeatherSample[],
  firstBeyondIso?: string,
): string | undefined {
  for (let i = sorted.length - 1; i >= 0; i--) {
    const s = sorted[i];
    if (s.status === "forecast") return s.horizonEndIso ?? s.etaIso;
  }
  return firstBeyondIso;
}

function windLabel(s: RouteWeatherSample): string {
  if (typeof s.windKt !== "number" || !Number.isFinite(s.windKt)) return "—";
  const wind = `${Math.round(s.windKt)} kt`;
  if (typeof s.gustKt === "number" && Number.isFinite(s.gustKt)) {
    return `${wind} (g ${Math.round(s.gustKt)})`;
  }
  return wind;
}

/**
 * Wave cell. A wind-covered sample past the (shorter) wave horizon must say
 * so explicitly — a bare dash would under-communicate, and 0 would fabricate
 * calm seas.
 */
function waveLabel(s: RouteWeatherSample): string {
  if (s.waveStatus === "beyond-wave-horizon") return "— beyond wave forecast";
  if (typeof s.waveM === "number" && Number.isFinite(s.waveM)) {
    return `${s.waveM.toFixed(1)} m`;
  }
  return "—";
}

/**
 * Time-aligned weather along the route (stint 6). Renders every sample in
 * ETA order with an explicit visual boundary where the forecast ends —
 * beyond-horizon samples are muted "no forecast" rows, never calm-looking
 * zeros. Collapsible; defaults open whenever coverage is incomplete so the
 * gap is impossible to miss.
 */
export function RouteWeatherTimeline({
  routeWeather,
}: RouteWeatherTimelineProps) {
  // null = user has not toggled; default derives from coverage.
  const [openOverride, setOpenOverride] = useState<boolean | null>(null);

  const samples = sortByEta(routeWeather.samples ?? []);
  if (samples.length === 0) return null;

  const fraction = routeWeather.coverage?.fraction ?? 0;
  const pct = coveragePercent(fraction);
  const open = openOverride ?? pct < 100;

  const firstBeyondIndex = samples.findIndex(
    (s) => s.status === "beyond-horizon",
  );
  const endIso = forecastEndIso(samples, routeWeather.coverage?.firstBeyondIso);
  const endLabel = endIso ? formatSampleEta(endIso) : "here";

  return (
    <Card data-testid="route-weather-timeline">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center justify-between text-base">
          <span className="flex items-center gap-2">
            <CloudSun className="h-5 w-5" aria-hidden="true" />
            Weather Along Route
          </span>
          <button
            type="button"
            data-testid="route-weather-timeline-toggle"
            aria-expanded={open}
            className="flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
            onClick={() => setOpenOverride(!open)}
          >
            {open ? <>▾ Hide</> : <>▸ Show</>}
          </button>
        </CardTitle>
        <p
          data-testid="route-weather-coverage"
          className={`text-xs mt-1 ${pct < 100 ? "text-warning" : "text-muted-foreground"}`}
        >
          Forecast covers {pct}% of this passage
        </p>
      </CardHeader>
      {open && (
        <CardContent>
          <ul
            className="space-y-0.5 overflow-y-auto"
            style={{ maxHeight: 396 }}
          >
            {samples.map((s, i) => {
              const beyond = s.status === "beyond-horizon";
              const unavailable = s.status === "unavailable";
              return (
                <Fragment key={`${s.etaIso}-${i}`}>
                  {i === firstBeyondIndex && (
                    <li
                      role="separator"
                      data-testid="route-weather-horizon-divider"
                      className="my-2 border-t-2 border-warning pt-2 text-xs font-semibold text-warning"
                    >
                      Forecast ends {endLabel} — conditions beyond are UNKNOWN,
                      not calm
                    </li>
                  )}
                  <li
                    data-testid="route-weather-sample"
                    data-status={s.status}
                    className={`grid grid-cols-[7.5rem_1fr_6.5rem_1fr] items-center gap-x-3 border-b border-border/50 py-1.5 text-sm ${
                      beyond ? "text-muted-foreground opacity-60" : ""
                    }`}
                  >
                    <span className="whitespace-nowrap tabular-nums">
                      {formatSampleEta(s.etaIso)}
                    </span>
                    <span className="whitespace-nowrap tabular-nums text-xs text-muted-foreground">
                      {formatCoords(s.lat, s.lon)}
                    </span>
                    <span className="whitespace-nowrap tabular-nums">
                      {windLabel(s)}
                    </span>
                    <span className="flex items-center gap-2 whitespace-nowrap">
                      {waveLabel(s)}
                      {beyond && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
                          no forecast
                        </span>
                      )}
                      {unavailable && (
                        <span className="rounded bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning">
                          fetch failed
                        </span>
                      )}
                    </span>
                  </li>
                </Fragment>
              );
            })}
          </ul>
        </CardContent>
      )}
    </Card>
  );
}
