"use client";

import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import {
  classifyMarker,
  decimationStep,
  effectiveKind,
  formatCoords,
  gatewayPopupText,
  kindLabel,
  unwrapLongitudes,
  type RouteMapWaypoint,
} from "./route-map-helpers";

// Fix Leaflet icon paths
delete (L.Icon.Default.prototype as any)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: "/leaflet/marker-icon-2x.png",
  iconUrl: "/leaflet/marker-icon.png",
  shadowUrl: "/leaflet/marker-shadow.png",
});

interface RouteMapProps {
  waypoints?: RouteMapWaypoint[];
  center?: [number, number];
  zoom?: number;
  height?: string;
  /** Imperative focus request — pan to and open the popup of the waypoint at
   *  `index`. `nonce` lets repeat clicks on the same row re-trigger. */
  focusWaypoint?: { index: number; nonce: number } | null;
}

const EMPTY_WAYPOINTS: NonNullable<RouteMapProps["waypoints"]> = [];

const KIND_COLORS: Record<string, string> = {
  departure: "#22c55e",
  destination: "#ef4444",
  gateway: "#f59e0b",
  "user-waypoint": "#3b82f6",
  "computed-waypoint": "#3b82f6",
};

function domIconHtml(
  wp: RouteMapWaypoint,
  index: number,
  total: number,
  isGateway: boolean,
): string {
  const kind = isGateway ? "gateway" : effectiveKind(wp, index, total);
  const color = KIND_COLORS[kind] ?? "#3b82f6";
  const glyph =
    kind === "departure"
      ? "D"
      : kind === "destination"
        ? "A"
        : kind === "gateway"
          ? "⚓"
          : String(index);
  return `<div style="
    background: ${color};
    color: white;
    border-radius: 50%;
    width: 28px;
    height: 28px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: bold;
    font-size: 12px;
    border: 2px solid white;
    box-shadow: 0 2px 4px rgba(0,0,0,0.3);
  ">${glyph}</div>`;
}

function popupHtml(wp: RouteMapWaypoint, index: number, total: number): string {
  const title = wp.name || kindLabel(wp, index, total);
  const gateway = gatewayPopupText(wp);
  return `
    <div class="text-sm">
      <strong>${title}</strong><br/>
      ${formatCoords(wp.latitude, wp.longitude)}${
        gateway
          ? `<br/><span style="color:#b45309;font-weight:600;">${gateway}</span>`
          : ""
      }
    </div>
  `;
}

export default function RouteMap({
  waypoints = EMPTY_WAYPOINTS,
  center = [42.3601, -71.0589], // Boston default
  zoom = 8,
  height = "500px",
  focusWaypoint = null,
}: RouteMapProps) {
  const mapRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<L.Map | null>(null);
  // Single layer group cleared + refilled per waypoint change (no map
  // teardown), plus a shared canvas renderer for polyline/circle markers.
  const routeGroupRef = useRef<L.LayerGroup | null>(null);
  const canvasRendererRef = useRef<L.Canvas | null>(null);
  const layerByIndexRef = useRef<Map<number, L.Marker | L.CircleMarker>>(
    new Map(),
  );
  const unwrappedLatLngsRef = useRef<L.LatLng[]>([]);

  // The map is initialized exactly once on mount; capture the initial view in
  // refs so the init effect can run with an empty dependency list without the
  // linter flagging `center`/`zoom` as missing (re-running init would destroy
  // and rebuild the map, which is not the intended behavior).
  const initialCenterRef = useRef(center);
  const initialZoomRef = useRef(zoom);

  useEffect(() => {
    if (!mapRef.current || mapInstanceRef.current) return;

    // Initialize map. worldCopyJump keeps markers/popups working when the
    // unwrapped route (lng beyond ±180 across the antimeridian) is rendered
    // on an adjacent world copy.
    const map = L.map(mapRef.current, { worldCopyJump: true }).setView(
      initialCenterRef.current,
      initialZoomRef.current,
    );

    // Base layers
    const streetLayer = L.tileLayer(
      "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
      {
        attribution: "&copy; OpenStreetMap contributors",
        maxZoom: 19,
      },
    );

    const satelliteLayer = L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      {
        attribution:
          "&copy; Esri &mdash; Sources: Esri, DigitalGlobe, Earthstar Geographics",
        maxZoom: 18,
      },
    );

    // OpenSeaMap nautical chart overlay (seamarks, buoys, lights, channels)
    const seamarkLayer = L.tileLayer(
      "https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png",
      {
        attribution:
          '&copy; <a href="https://www.openseamap.org">OpenSeaMap</a> contributors',
        maxZoom: 18,
        opacity: 1,
      },
    );

    // NOAA nautical chart raster tiles (US waters only)
    const noaaChartLayer = L.tileLayer(
      "https://tileservice.charts.noaa.gov/tiles/50000_1/{z}/{x}/{y}.png",
      {
        attribution: "&copy; NOAA Office of Coast Survey",
        maxZoom: 18,
        opacity: 0.7,
      },
    );

    // Default: nautical view (street + seamarks)
    streetLayer.addTo(map);
    seamarkLayer.addTo(map);

    // Layer control
    const baseLayers: Record<string, L.TileLayer> = {
      "Street Map": streetLayer,
      Satellite: satelliteLayer,
    };

    const overlays: Record<string, L.TileLayer> = {
      "Seamarks (OpenSeaMap)": seamarkLayer,
      "NOAA Charts (US)": noaaChartLayer,
    };

    L.control.layers(baseLayers, overlays, { position: "topright" }).addTo(map);

    // Scale bar in nautical miles
    L.control
      .scale({ imperial: true, metric: true, position: "bottomleft" })
      .addTo(map);

    // Canvas renderer for the polyline and computed-waypoint circle markers —
    // auto-avoid routes can carry hundreds of waypoints and per-waypoint DOM
    // markers do not scale.
    canvasRendererRef.current = L.canvas({ padding: 0.5 });
    routeGroupRef.current = L.layerGroup().addTo(map);

    mapInstanceRef.current = map;

    // Copy the layer-registry ref for the cleanup closure (lint: ref values
    // may change before cleanup runs).
    const layerByIndex = layerByIndexRef.current;

    return () => {
      map.remove();
      mapInstanceRef.current = null;
      routeGroupRef.current = null;
      canvasRendererRef.current = null;
      layerByIndex.clear();
      unwrappedLatLngsRef.current = [];
    };
  }, []);

  // Update waypoints and route: clear + refill the single layer group.
  useEffect(() => {
    const map = mapInstanceRef.current;
    const group = routeGroupRef.current;
    const renderer = canvasRendererRef.current;
    if (!map || !group || !renderer) return;

    group.clearLayers();
    layerByIndexRef.current.clear();
    unwrappedLatLngsRef.current = [];

    if (waypoints.length === 0) return;

    // Antimeridian unwrap — consecutive longitudes never jump by more than
    // 180°, so a Fiji→Tahiti route draws as one continuous line instead of
    // slashing across the whole map.
    const unwrappedLngs = unwrapLongitudes(waypoints);
    const latLngs = waypoints.map((wp, i) =>
      L.latLng(wp.latitude, unwrappedLngs[i]),
    );
    unwrappedLatLngsRef.current = latLngs;

    const total = waypoints.length;
    const step = decimationStep(total);

    waypoints.forEach((wp, index) => {
      const latLng = latLngs[index];
      const cls = classifyMarker(wp, index, total);

      if (cls.type === "dom") {
        const marker = L.marker(latLng, {
          icon: L.divIcon({
            className: "custom-waypoint-icon",
            html: domIconHtml(wp, index, total, cls.isGateway),
            iconSize: [28, 28],
            iconAnchor: [14, 14],
          }),
        }).bindPopup(popupHtml(wp, index, total));
        group.addLayer(marker);
        layerByIndexRef.current.set(index, marker);
        return;
      }

      // Computed waypoints: cheap canvas circles, decimated above the
      // threshold (first/last are always DOM markers so they never drop out).
      if (step > 1 && index % step !== 0) return;
      const circle = L.circleMarker(latLng, {
        renderer,
        radius: 3,
        color: "#dc2626",
        weight: 1,
        fillColor: "#ffffff",
        fillOpacity: 0.9,
      }).bindPopup(popupHtml(wp, index, total));
      group.addLayer(circle);
      layerByIndexRef.current.set(index, circle);
    });

    // Draw route line with nautical styling (canvas renderer)
    if (latLngs.length > 1) {
      const polyline = L.polyline(latLngs, {
        renderer,
        color: "#dc2626",
        weight: 3,
        opacity: 0.8,
        dashArray: "10, 6",
      });
      group.addLayer(polyline);

      // Fit map to the UNWRAPPED bounds so dateline-crossing routes frame
      // correctly instead of spanning the whole world.
      map.fitBounds(L.latLngBounds(latLngs), { padding: [50, 50] });
    } else {
      map.setView(latLngs[0], 10);
    }
  }, [waypoints]);

  // Imperative focus from the waypoint table: pan to the (unwrapped) position
  // and open the marker popup when one exists (decimated circles fall back to
  // pan-only).
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map || !focusWaypoint) return;
    const layer = layerByIndexRef.current.get(focusWaypoint.index);
    if (layer) {
      map.panTo(layer.getLatLng());
      layer.openPopup();
      return;
    }
    const latLng = unwrappedLatLngsRef.current[focusWaypoint.index];
    if (latLng) map.panTo(latLng);
  }, [focusWaypoint]);

  return (
    <div
      ref={mapRef}
      style={{ height, width: "100%" }}
      className="rounded-lg border border-border overflow-hidden"
    />
  );
}
