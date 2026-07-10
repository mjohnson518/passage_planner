/**
 * Pure, Leaflet-free helpers for RouteMap.
 *
 * Kept in a separate module (no `leaflet` import) so jsdom unit tests can
 * exercise the antimeridian unwrap, marker classification, decimation, and
 * gateway-popup logic without loading Leaflet.
 */

/** Wire contract (stint 5) — mapPlanToAnalyzeResponse waypoint kinds. */
export type WaypointKind =
  | "departure"
  | "user-waypoint"
  | "computed-waypoint"
  | "gateway"
  | "destination";

/**
 * Minimal structural type for a route waypoint as RouteMap consumes it.
 * All fields beyond lat/lon are optional so pre-stint-5 payloads (which
 * carried only { latitude, longitude, name? }) still render.
 */
export interface RouteMapWaypoint {
  latitude: number;
  longitude: number;
  name?: string;
  kind?: WaypointKind;
  /** Gateway key ('panama' | 'suez' | 'kiel') when the leg to the NEXT
   *  waypoint is a canal transit. */
  gatewayTransitNext?: string;
}

/**
 * Antimeridian unwrap — returns one longitude per waypoint such that no
 * consecutive pair differs by more than 180°. Longitudes outside ±180 are
 * intentional: Leaflet renders them on adjacent world copies, keeping the
 * polyline continuous across the date line instead of slashing the whole map.
 */
export function unwrapLongitudes(
  waypoints: ReadonlyArray<{ latitude: number; longitude: number }>,
): number[] {
  const out: number[] = [];
  for (const wp of waypoints) {
    let lng = wp.longitude;
    if (out.length > 0) {
      const prev = out[out.length - 1];
      while (lng - prev > 180) lng -= 360;
      while (lng - prev < -180) lng += 360;
    }
    out.push(lng);
  }
  return out;
}

/** How a waypoint should be rendered on the map. */
export type MarkerRender =
  | { type: "dom"; isGateway: boolean }
  | { type: "circle" };

/** True when the waypoint marks a canal/gateway transit. */
export function isGatewayWaypoint(wp: RouteMapWaypoint): boolean {
  return (
    wp.kind === "gateway" ||
    (typeof wp.gatewayTransitNext === "string" &&
      wp.gatewayTransitNext.length > 0)
  );
}

/** Effective kind — falls back to position when the wire omitted `kind`. */
export function effectiveKind(
  wp: RouteMapWaypoint,
  index: number,
  total: number,
): WaypointKind {
  if (wp.kind) return wp.kind;
  if (index === 0) return "departure";
  if (index === total - 1) return "destination";
  if (isGatewayWaypoint(wp)) return "gateway";
  // Legacy wire: a named intermediate is treated as user-placed so it keeps
  // its full marker; unnamed intermediates are computed route points.
  return wp.name ? "user-waypoint" : "computed-waypoint";
}

/**
 * Marker classification: full DOM markers only for departure / destination /
 * user waypoints / gateways / named waypoints; computed waypoints get cheap
 * canvas circle markers (there can be hundreds on an auto-avoid route).
 */
export function classifyMarker(
  wp: RouteMapWaypoint,
  index: number,
  total: number,
): MarkerRender {
  if (isGatewayWaypoint(wp)) return { type: "dom", isGateway: true };
  const kind = effectiveKind(wp, index, total);
  if (
    kind === "departure" ||
    kind === "destination" ||
    kind === "user-waypoint" ||
    wp.name
  ) {
    return { type: "dom", isGateway: false };
  }
  return { type: "circle" };
}

/** Above this many waypoints, computed circle markers are decimated. */
export const DECIMATION_THRESHOLD = 150;

/**
 * Decimation stride for circle markers: 1 (keep all) at or below the
 * threshold, else every Nth so roughly `threshold` circles survive. First and
 * last waypoints are always DOM markers and are never decimated.
 */
export function decimationStep(
  totalWaypoints: number,
  threshold: number = DECIMATION_THRESHOLD,
): number {
  if (totalWaypoints <= threshold) return 1;
  return Math.ceil(totalWaypoints / threshold);
}

/** Human labels for nav-grid gateway keys (mirrors orchestrator
 *  planning-helpers.formatGatewayLabel — keep in sync). */
const GATEWAY_LABELS: Record<string, string> = {
  kiel: "Kiel Canal",
  panama: "Panama Canal",
  suez: "Suez Canal",
};

/** 'panama' → 'Panama Canal'; unknown keys degrade to '<key> gateway'. */
export function gatewayLabel(key: string): string {
  return GATEWAY_LABELS[key] ?? `${key} gateway`;
}

/**
 * Popup line for gateway waypoints, e.g.
 * "Panama Canal transit — pilotage/booking may be required".
 * Null for non-gateway waypoints.
 */
export function gatewayPopupText(wp: RouteMapWaypoint): string | null {
  if (!isGatewayWaypoint(wp)) return null;
  const label = wp.gatewayTransitNext
    ? gatewayLabel(wp.gatewayTransitNext)
    : (wp.name ?? "Canal");
  return `${label} transit — pilotage/booking may be required`;
}

/** Display label for a waypoint kind (used when the waypoint has no name). */
export function kindLabel(
  wp: RouteMapWaypoint,
  index: number,
  total: number,
): string {
  switch (effectiveKind(wp, index, total)) {
    case "departure":
      return "Departure";
    case "destination":
      return "Destination";
    case "gateway":
      return "Gateway";
    case "user-waypoint":
      return `Waypoint ${index}`;
    case "computed-waypoint":
      return "Route point";
  }
}

/** "42.3601°N, 71.0589°W" — original (wrapped) longitude, hemisphere-aware. */
export function formatCoords(latitude: number, longitude: number): string {
  const latHemi = latitude < 0 ? "S" : "N";
  const lonHemi = longitude < 0 ? "W" : "E";
  return `${Math.abs(latitude).toFixed(4)}°${latHemi}, ${Math.abs(longitude).toFixed(4)}°${lonHemi}`;
}
