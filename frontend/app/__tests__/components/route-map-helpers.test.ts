/**
 * RouteMap pure helpers — antimeridian unwrap, marker classification,
 * circle-marker decimation, and gateway popup text.
 *
 * These are the Leaflet-free functions RouteMap.tsx builds its layers from;
 * jsdom cannot run real Leaflet, so the map behavior contract is tested here.
 */
import {
  classifyMarker,
  decimationStep,
  DECIMATION_THRESHOLD,
  effectiveKind,
  formatCoords,
  gatewayLabel,
  gatewayPopupText,
  isGatewayWaypoint,
  kindLabel,
  unwrapLongitudes,
  type RouteMapWaypoint,
} from "../../components/map/route-map-helpers";

const wp = (
  latitude: number,
  longitude: number,
  extra: Partial<RouteMapWaypoint> = {},
): RouteMapWaypoint => ({ latitude, longitude, ...extra });

function maxConsecutiveDelta(lngs: number[]): number {
  let max = 0;
  for (let i = 1; i < lngs.length; i++) {
    max = Math.max(max, Math.abs(lngs[i] - lngs[i - 1]));
  }
  return max;
}

describe("unwrapLongitudes — antimeridian unwrap", () => {
  it("removes the ±360 jump on an eastbound Fiji → Tahiti route", () => {
    // Suva (178.4°E) → Papeete (149.6°W): the wire longitudes jump from
    // +179.x to -179.x across the date line.
    const route = [
      wp(-18.1, 178.4),
      wp(-17.9, 179.6),
      wp(-17.8, -179.2), // crossed the antimeridian
      wp(-17.6, -170.0),
      wp(-17.55, -160.0),
      wp(-17.5, -149.6),
    ];
    const raw = route.map((w) => w.longitude);
    expect(maxConsecutiveDelta(raw)).toBeGreaterThan(180); // sanity: wire jumps

    const unwrapped = unwrapLongitudes(route);
    expect(unwrapped).toHaveLength(route.length);
    expect(maxConsecutiveDelta(unwrapped)).toBeLessThan(180);
    // First longitude is never shifted; subsequent ones continue past 180.
    expect(unwrapped[0]).toBe(178.4);
    expect(unwrapped[2]).toBeCloseTo(180.8, 5);
    expect(unwrapped[5]).toBeCloseTo(210.4, 5);
    // Every unwrapped value is congruent to the original mod 360.
    unwrapped.forEach((lng, i) => {
      const diff = lng - raw[i];
      expect(Math.abs(diff % 360)).toBeCloseTo(0, 8);
    });
  });

  it("handles a westbound crossing (shifts negative)", () => {
    const route = [wp(52, -175), wp(52, -179.5), wp(52, 178), wp(52, 170)];
    const unwrapped = unwrapLongitudes(route);
    expect(maxConsecutiveDelta(unwrapped)).toBeLessThan(180);
    expect(unwrapped[2]).toBeCloseTo(-182, 5);
    expect(unwrapped[3]).toBeCloseTo(-190, 5);
  });

  it("leaves a normal Atlantic route unchanged", () => {
    const route = [
      wp(42.36, -71.05),
      wp(43.0, -60.0),
      wp(45.0, -40.0),
      wp(48.0, -20.0),
      wp(50.0, -9.0),
    ];
    expect(unwrapLongitudes(route)).toEqual(route.map((w) => w.longitude));
  });

  it("returns empty for an empty route and passthrough for a single point", () => {
    expect(unwrapLongitudes([])).toEqual([]);
    expect(unwrapLongitudes([wp(0, 179.9)])).toEqual([179.9]);
  });
});

describe("classifyMarker / effectiveKind — marker scalability", () => {
  const total = 10;

  it("gives DOM markers to departure, destination, user waypoints, and gateways", () => {
    expect(classifyMarker(wp(1, 1, { kind: "departure" }), 0, total)).toEqual({
      type: "dom",
      isGateway: false,
    });
    expect(
      classifyMarker(wp(1, 1, { kind: "destination" }), total - 1, total),
    ).toEqual({ type: "dom", isGateway: false });
    expect(
      classifyMarker(wp(1, 1, { kind: "user-waypoint" }), 4, total),
    ).toEqual({ type: "dom", isGateway: false });
    expect(classifyMarker(wp(1, 1, { kind: "gateway" }), 4, total)).toEqual({
      type: "dom",
      isGateway: true,
    });
  });

  it("flags gateways via gatewayTransitNext even without kind", () => {
    const gw = wp(9.3, -79.9, { gatewayTransitNext: "panama" });
    expect(isGatewayWaypoint(gw)).toBe(true);
    expect(classifyMarker(gw, 4, total)).toEqual({
      type: "dom",
      isGateway: true,
    });
  });

  it("gives computed waypoints cheap circle markers", () => {
    expect(
      classifyMarker(wp(1, 1, { kind: "computed-waypoint" }), 4, total),
    ).toEqual({ type: "circle" });
  });

  it("named computed waypoints keep a DOM marker", () => {
    expect(
      classifyMarker(
        wp(1, 1, { kind: "computed-waypoint", name: "Cape Horn rounding" }),
        4,
        total,
      ),
    ).toEqual({ type: "dom", isGateway: false });
  });

  it("legacy wire (no kind): endpoints DOM, unnamed intermediates circles", () => {
    expect(classifyMarker(wp(1, 1), 0, total).type).toBe("dom");
    expect(classifyMarker(wp(1, 1), total - 1, total).type).toBe("dom");
    expect(classifyMarker(wp(1, 1), 4, total)).toEqual({ type: "circle" });
    expect(classifyMarker(wp(1, 1, { name: "WP4" }), 4, total).type).toBe(
      "dom",
    );
  });

  it("effectiveKind falls back by position when kind is absent", () => {
    expect(effectiveKind(wp(1, 1), 0, total)).toBe("departure");
    expect(effectiveKind(wp(1, 1), total - 1, total)).toBe("destination");
    expect(effectiveKind(wp(1, 1), 3, total)).toBe("computed-waypoint");
    expect(effectiveKind(wp(1, 1, { name: "x" }), 3, total)).toBe(
      "user-waypoint",
    );
  });
});

describe("decimationStep — circle-marker decimation above 150", () => {
  it("keeps every circle at or below the threshold", () => {
    expect(decimationStep(1)).toBe(1);
    expect(decimationStep(150)).toBe(1);
    expect(decimationStep(DECIMATION_THRESHOLD)).toBe(1);
  });

  it("decimates to every Nth above the threshold", () => {
    expect(decimationStep(151)).toBe(2);
    expect(decimationStep(300)).toBe(2);
    expect(decimationStep(600)).toBe(4);
    // Survivor count stays bounded near the threshold.
    const total = 2000;
    const step = decimationStep(total);
    const survivors = Math.ceil(total / step);
    expect(survivors).toBeLessThanOrEqual(DECIMATION_THRESHOLD);
  });
});

describe("gateway labels and popup text", () => {
  it("maps known gateway keys to canal names", () => {
    expect(gatewayLabel("panama")).toBe("Panama Canal");
    expect(gatewayLabel("suez")).toBe("Suez Canal");
    expect(gatewayLabel("kiel")).toBe("Kiel Canal");
    expect(gatewayLabel("corinth")).toBe("corinth gateway");
  });

  it("builds the transit popup line for gateway waypoints", () => {
    expect(
      gatewayPopupText(wp(9.3, -79.9, { gatewayTransitNext: "panama" })),
    ).toBe("Panama Canal transit — pilotage/booking may be required");
    expect(
      gatewayPopupText(wp(30.0, 32.5, { kind: "gateway", name: "Suez North" })),
    ).toBe("Suez North transit — pilotage/booking may be required");
  });

  it("returns null for non-gateway waypoints", () => {
    expect(gatewayPopupText(wp(1, 1))).toBeNull();
    expect(gatewayPopupText(wp(1, 1, { kind: "user-waypoint" }))).toBeNull();
    expect(gatewayPopupText(wp(1, 1, { gatewayTransitNext: "" }))).toBeNull();
  });
});

describe("kindLabel / formatCoords", () => {
  it("labels waypoints by kind when unnamed", () => {
    expect(kindLabel(wp(1, 1, { kind: "departure" }), 0, 5)).toBe("Departure");
    expect(kindLabel(wp(1, 1, { kind: "destination" }), 4, 5)).toBe(
      "Destination",
    );
    expect(kindLabel(wp(1, 1, { kind: "gateway" }), 2, 5)).toBe("Gateway");
    expect(kindLabel(wp(1, 1, { kind: "user-waypoint" }), 2, 5)).toBe(
      "Waypoint 2",
    );
    expect(kindLabel(wp(1, 1, { kind: "computed-waypoint" }), 2, 5)).toBe(
      "Route point",
    );
  });

  it("formats hemispheres correctly (S/W for negatives)", () => {
    expect(formatCoords(42.3601, -71.0589)).toBe("42.3601°N, 71.0589°W");
    expect(formatCoords(-17.5, -149.6)).toBe("17.5000°S, 149.6000°W");
    expect(formatCoords(-18.1, 178.4)).toBe("18.1000°S, 178.4000°E");
  });
});
