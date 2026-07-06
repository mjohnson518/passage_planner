/**
 * Mock RouteAgent for orchestrator tests.
 *
 * IMPORTANT: this returns the REAL MCP envelope shape the production
 * RouteAgent emits — `{ content: [{ type: 'text', ... }, { type: 'data',
 * data: Route }] }` — NOT a flat `{ waypoints, totalDistance, ... }` object.
 * The orchestrator unwraps `content.find(c => c.type === 'data').data`; a flat
 * mock would mask that unwrap and let envelope regressions pass tests.
 */
const ROUTE_DATA = {
  waypoints: [
    { latitude: 42.3601, longitude: -71.0589, name: 'Boston, MA' },
    { latitude: 42.7, longitude: -70.8, name: 'WP1' },
    { latitude: 43.0, longitude: -70.5, name: 'WP2' },
    { latitude: 43.6591, longitude: -70.2568, name: 'Portland, ME' },
  ],
  totalDistance: 85.7,
  estimatedDuration: 17.14,
  type: 'great_circle',
};

const ROUTE_ENVELOPE = {
  content: [
    {
      type: 'text',
      text:
        '🧭 Route Calculated (GREAT CIRCLE)\n📏 Total Distance: 85.7 nautical miles\n⏱️ Estimated Duration: 17.1 hours',
    },
    { type: 'data', data: ROUTE_DATA },
  ],
};

export class RouteAgent {
  initialize = jest.fn().mockResolvedValue(undefined);
  shutdown = jest.fn().mockResolvedValue(undefined);
  getTools = jest.fn().mockReturnValue([]);
  callTool = jest.fn().mockResolvedValue(ROUTE_ENVELOPE);
  handleToolCall = jest.fn().mockResolvedValue(ROUTE_ENVELOPE);
}

export default RouteAgent;
