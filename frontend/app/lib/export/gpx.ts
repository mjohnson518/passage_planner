import type { PassageExport } from '../../types/shared';

export const NAVIGATION_DISCLAIMER =
  'NOT FOR PRIMARY NAVIGATION — Verify all waypoints, depths, tides, and hazards against official hydrographic charts and current Notices to Mariners (SOLAS Ch. V Reg. 34).';

/**
 * Convert a passage plan to GPX format
 * GPX (GPS Exchange Format) is widely supported by chartplotters and navigation apps
 */
export function passageToGPX(passage: PassageExport): string {
  // Body uses a loose view — callers pass several legacy shapes.
  const p = passage as any;
  const timestamp = new Date().toISOString();

  if (p.status === 'ROUTE_INFEASIBLE' || p.status === 'SAFETY_UNVERIFIED') {
    throw new Error(
      `Cannot export GPX for passage with blocking status ${p.status}. Resolve route or safety verification issues before exporting.`,
    );
  }

  // Build waypoints
  const waypointsXML = buildWaypoints(p);

  // Build route
  const routeXML = buildRoute(p);

  // Build track (actual path with intermediate points)
  const trackXML = buildTrack(p);

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Helmwise - helmwise.co"
     xmlns="http://www.topografix.com/GPX/1/1"
     xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
     xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">
  <metadata>
    <name>${escapeXML(p.name)}</name>
    <desc>${escapeXML(`Passage from ${p.departure.name} to ${p.destination.name}. ${NAVIGATION_DISCLAIMER}`)}</desc>
    <author>
      <name>Helmwise</name>
      <link href="https://helmwise.co">
        <text>Helmwise</text>
      </link>
    </author>
    <time>${timestamp}</time>
  </metadata>
  
  ${waypointsXML}
  ${routeXML}
  ${trackXML}
</gpx>`;
}

function buildWaypoints(passage: any): string {
  const waypoints: string[] = [];

  // Add departure
  waypoints.push(
    createWaypointXML(passage.departure.coordinates, passage.departure.name, 'Departure', 'flag'),
  );

  // Add intermediate waypoints
  passage.waypoints.forEach((wp: any, index: number) => {
    waypoints.push(
      createWaypointXML(
        wp.coordinates,
        wp.name,
        wp.notes || `Waypoint ${index + 1}`,
        getWaypointSymbol(wp.type),
      ),
    );
  });

  // Add destination
  waypoints.push(
    createWaypointXML(
      passage.destination.coordinates,
      passage.destination.name,
      'Destination',
      'flag',
    ),
  );

  return waypoints.join('\n  ');
}

function buildRoute(passage: any): string {
  const routePoints: string[] = [];

  // Deduplicate adjacent identical coordinates (prevents zero-length first/last legs)
  const rawPoints = [
    { name: passage.departure.name, coords: passage.departure.coordinates },
    ...(Array.isArray(passage.waypoints) ? passage.waypoints : []).map((wp: any) => ({
      name: wp.name,
      coords: wp.coordinates,
    })),
    { name: passage.destination.name, coords: passage.destination.coordinates },
  ].filter((pt) => pt.coords && Number.isFinite(pt.coords.lat) && Number.isFinite(pt.coords.lng));

  const allPoints = rawPoints.filter((pt, idx) => {
    if (idx === 0) return true;
    const prev = rawPoints[idx - 1];
    return (
      Math.abs(pt.coords.lat - prev.coords.lat) > 1e-5 ||
      Math.abs(pt.coords.lng - prev.coords.lng) > 1e-5
    );
  });

  allPoints.forEach((point) => {
    routePoints.push(`    <rtept lat="${point.coords.lat}" lon="${point.coords.lng}">
      <name>${escapeXML(point.name)}</name>
    </rtept>`);
  });

  // Distance / ETA are optional on the planner's buildPassage shape — guard
  // them so a route with no distance metadata still exports rather than
  // throwing on `.toFixed`/`formatDuration(undefined)`.
  const descParts: string[] = [];
  if (typeof passage.distance === 'number' && Number.isFinite(passage.distance)) {
    descParts.push(`Distance: ${passage.distance.toFixed(1)} nm`);
  }
  if (typeof passage.estimatedDuration === 'number' && Number.isFinite(passage.estimatedDuration)) {
    descParts.push(`ETA: ${formatDuration(passage.estimatedDuration)}`);
  }
  const descXML =
    descParts.length > 0
      ? `
    <desc>${escapeXML(descParts.join(', '))}</desc>`
      : '';

  return `  <rte>
    <name>${escapeXML(passage.name)}</name>${descXML}
${routePoints.join('\n')}
  </rte>`;
}

function buildTrack(passage: any): string {
  if (!passage.route || passage.route.length === 0) {
    return '';
  }

  const trackPoints: string[] = [];
  let currentTime = new Date(passage.departureTime);

  passage.route.forEach((segment: any, index: number) => {
    // Add start point of segment
    trackPoints.push(`      <trkpt lat="${segment.from.lat}" lon="${segment.from.lng}">
        <time>${currentTime.toISOString()}</time>
        <course>${segment.bearing}</course>
        <speed>${segment.estimatedSpeed}</speed>
      </trkpt>`);

    // Update time for next point
    currentTime = new Date(currentTime.getTime() + segment.estimatedTime * 3600000);

    // Add end point of last segment
    if (index === passage.route.length - 1) {
      trackPoints.push(`      <trkpt lat="${segment.to.lat}" lon="${segment.to.lng}">
        <time>${currentTime.toISOString()}</time>
      </trkpt>`);
    }
  });

  return `  <trk>
    <name>${escapeXML(passage.name)} - Track</name>
    <desc>Planned route track</desc>
    <trkseg>
${trackPoints.join('\n')}
    </trkseg>
  </trk>`;
}

function createWaypointXML(
  coords: any,
  name: string,
  description?: string,
  symbol?: string,
): string {
  return `  <wpt lat="${coords.lat}" lon="${coords.lng}">
    <name>${escapeXML(name)}</name>
    ${description ? `<desc>${escapeXML(description)}</desc>` : ''}
    ${symbol ? `<sym>${symbol}</sym>` : ''}
  </wpt>`;
}

function getWaypointSymbol(type?: string): string {
  switch (type) {
    case 'anchorage':
      return 'anchor';
    case 'marina':
      return 'marina';
    case 'fuel':
      return 'fuel';
    default:
      return 'circle';
  }
}

function escapeXML(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatDuration(hours: number): string {
  const days = Math.floor(hours / 24);
  const remainingHours = Math.floor(hours % 24);
  const minutes = Math.floor((hours % 1) * 60);

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (remainingHours > 0) parts.push(`${remainingHours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);

  return parts.join(' ');
}

/**
 * Download GPX file
 */
export function downloadGPX(passage: PassageExport): void {
  const gpxContent = passageToGPX(passage);
  const blob = new Blob([gpxContent], { type: 'application/gpx+xml' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = `${passage.name.replace(/[^a-z0-9]/gi, '_').toLowerCase()}_passage.gpx`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
