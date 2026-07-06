/**
 * Mock TidalAgent for orchestrator tests.
 *
 * Returns the REAL MCP envelope shape the production TidalAgent emits —
 * `{ content: [{ type: 'text', ... }, { type: 'data', data: TidalData }] }`.
 * The data payload has `station`, `predictions`, `extremes`, `currentHeight`,
 * `datum`, `fetchedAt`, and (optionally) `freshnessWarnings`. Note there is NO
 * `currents` key — the production tidal agent does not model velocity currents.
 */
const TIDAL_DATA = {
  station: { id: '8443970', name: 'Boston Harbor' },
  predictions: [
    { time: '2024-01-20T06:15:00Z', height: 9.5, type: 'H' },
    { time: '2024-01-20T12:30:00Z', height: 1.2, type: 'L' },
    { time: '2024-01-20T18:45:00Z', height: 9.8, type: 'H' },
  ],
  extremes: [],
  currentHeight: 5.2,
  datum: 'MLLW',
  fetchedAt: new Date().toISOString(),
  freshnessWarnings: [],
};

const TIDAL_ENVELOPE = {
  content: [
    { type: 'text', text: 'Tidal predictions for Boston Harbor' },
    { type: 'data', data: TIDAL_DATA },
  ],
};

export class TidalAgent {
  initialize = jest.fn().mockResolvedValue(undefined);
  shutdown = jest.fn().mockResolvedValue(undefined);
  getTools = jest.fn().mockReturnValue([]);
  callTool = jest.fn().mockResolvedValue(TIDAL_ENVELOPE);
  handleToolCall = jest.fn().mockResolvedValue(TIDAL_ENVELOPE);
}

export default TidalAgent;
