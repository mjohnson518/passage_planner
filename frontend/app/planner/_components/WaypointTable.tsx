"use client";

import { useState } from "react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "../../components/ui/card";
import {
  formatCoords,
  gatewayPopupText,
  isGatewayWaypoint,
  kindLabel,
} from "../../components/map/route-map-helpers";

/**
 * Local minimal row type — structurally matches the stint-5 wire contract for
 * route.waypoints (mapPlanToAnalyzeResponse). The shared response types live
 * in passagePlanningService and are owned by another change; anything the
 * wire adds beyond this is ignored here.
 */
export interface WaypointRow {
  name?: string;
  latitude: number;
  longitude: number;
  /** ISO timestamp */
  eta?: string;
  distanceFromPreviousNm?: number;
  cumulativeDistanceNm?: number;
  kind?:
    | "departure"
    | "user-waypoint"
    | "computed-waypoint"
    | "gateway"
    | "destination";
  /** Gateway key when the leg to the NEXT waypoint is a canal transit. */
  gatewayTransitNext?: string;
}

interface WaypointTableProps {
  waypoints: WaypointRow[];
  /** Row click — focus this waypoint on the map. */
  onSelect?: (index: number) => void;
  /** Highlight the currently focused row. */
  selectedIndex?: number | null;
}

/** Defaults open at or below this many waypoints, collapsed above. */
export const COLLAPSE_THRESHOLD = 30;
/** Render every row up to this count; window (slice by scroll) above it. */
export const WINDOW_THRESHOLD = 200;

const ROW_HEIGHT_PX = 33;
const BODY_MAX_HEIGHT_PX = 396; // 12 rows
const OVERSCAN_ROWS = 10;

/** "—" when absent/unparseable, otherwise a short local date-time. */
export function formatEta(eta?: string): string {
  if (!eta) return "—";
  const date = new Date(eta);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** "—" when absent/non-finite, otherwise one-decimal nautical miles. */
export function formatNm(nm?: number): string {
  if (typeof nm !== "number" || !Number.isFinite(nm)) return "—";
  return nm.toFixed(1);
}

/**
 * Per-waypoint table for the planned route: position, ETA, leg and cumulative
 * distance. Rows click through to the route map. Collapsible (open by default
 * at ≤30 waypoints) and windowed above 200 rows so thousand-waypoint
 * auto-avoid routes stay cheap — no virtualization dependency.
 */
export function WaypointTable({
  waypoints,
  onSelect,
  selectedIndex = null,
}: WaypointTableProps) {
  // null = user has not toggled; derive the default from the row count so a
  // new plan with a different waypoint count re-derives sensibly.
  const [openOverride, setOpenOverride] = useState<boolean | null>(null);
  const [scrollTop, setScrollTop] = useState(0);

  const total = waypoints.length;
  if (total === 0) return null;

  const open = openOverride ?? total <= COLLAPSE_THRESHOLD;
  const windowed = total > WINDOW_THRESHOLD;

  // Simple windowing: fixed row height, slice by scroll position with
  // overscan, spacer rows preserve scrollbar geometry.
  let startIndex = 0;
  let endIndex = total;
  if (windowed) {
    const visibleRows = Math.ceil(BODY_MAX_HEIGHT_PX / ROW_HEIGHT_PX);
    startIndex = Math.max(
      0,
      Math.floor(scrollTop / ROW_HEIGHT_PX) - OVERSCAN_ROWS,
    );
    endIndex = Math.min(total, startIndex + visibleRows + OVERSCAN_ROWS * 2);
  }
  const topPad = startIndex * ROW_HEIGHT_PX;
  const bottomPad = (total - endIndex) * ROW_HEIGHT_PX;

  return (
    <Card data-testid="waypoint-table">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center justify-between text-base">
          <span className="flex items-center gap-2">
            <span aria-hidden="true">🧭</span>
            Waypoints ({total})
          </span>
          <button
            type="button"
            data-testid="waypoint-table-toggle"
            aria-expanded={open}
            className="flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
            onClick={() => setOpenOverride(!open)}
          >
            {open ? <>▾ Hide</> : <>▸ Show</>}
          </button>
        </CardTitle>
      </CardHeader>
      {open && (
        <CardContent>
          <div
            className="overflow-x-auto overflow-y-auto"
            style={{ maxHeight: BODY_MAX_HEIGHT_PX }}
            data-testid="waypoint-table-scroll"
            onScroll={
              windowed
                ? (e) => setScrollTop(e.currentTarget.scrollTop)
                : undefined
            }
          >
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-background">
                <tr className="text-left text-xs text-muted-foreground border-b border-border">
                  <th className="py-1.5 pr-3 font-medium">#</th>
                  <th className="py-1.5 pr-3 font-medium">Name</th>
                  <th className="py-1.5 pr-3 font-medium">Position</th>
                  <th className="py-1.5 pr-3 font-medium">ETA</th>
                  <th className="py-1.5 pr-3 font-medium text-right">
                    Leg (nm)
                  </th>
                  <th className="py-1.5 font-medium text-right">Total (nm)</th>
                </tr>
              </thead>
              <tbody>
                {topPad > 0 && (
                  <tr aria-hidden="true" style={{ height: topPad }} />
                )}
                {waypoints.slice(startIndex, endIndex).map((wp, i) => {
                  const index = startIndex + i;
                  const gateway = isGatewayWaypoint(wp);
                  const label = wp.name || kindLabel(wp, index, total);
                  return (
                    <tr
                      key={index}
                      data-testid="waypoint-row"
                      tabIndex={0}
                      aria-selected={selectedIndex === index}
                      className={`border-b border-border/50 cursor-pointer hover:bg-muted/50 focus:bg-muted/50 outline-none ${
                        selectedIndex === index ? "bg-muted" : ""
                      }`}
                      style={{ height: ROW_HEIGHT_PX }}
                      onClick={() => onSelect?.(index)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelect?.(index);
                        }
                      }}
                    >
                      <td className="py-1.5 pr-3 text-muted-foreground tabular-nums">
                        {index + 1}
                      </td>
                      <td className="py-1.5 pr-3 whitespace-nowrap">
                        {label}
                        {gateway && (
                          <span
                            className="ml-2 rounded bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning"
                            title={gatewayPopupText(wp) ?? undefined}
                          >
                            Canal
                          </span>
                        )}
                      </td>
                      <td className="py-1.5 pr-3 whitespace-nowrap tabular-nums">
                        {formatCoords(wp.latitude, wp.longitude)}
                      </td>
                      <td className="py-1.5 pr-3 whitespace-nowrap tabular-nums">
                        {formatEta(wp.eta)}
                      </td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">
                        {formatNm(wp.distanceFromPreviousNm)}
                      </td>
                      <td className="py-1.5 text-right tabular-nums">
                        {formatNm(wp.cumulativeDistanceNm)}
                      </td>
                    </tr>
                  );
                })}
                {bottomPad > 0 && (
                  <tr aria-hidden="true" style={{ height: bottomPad }} />
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      )}
    </Card>
  );
}
