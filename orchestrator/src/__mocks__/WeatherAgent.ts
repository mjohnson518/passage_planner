/**
 * Mock WeatherAgent for orchestrator tests.
 *
 * Returns the REAL MCP envelope shape the production WeatherAgent emits —
 * `{ content: [{ type: 'text', ... }, { type: 'data', data: forecast }] }`.
 * The forecast's numeric wind lives in `windData[]` (knots) and numeric waves
 * in `waveHeight[]` (metres); `periods[].windSpeed` is a display STRING. Tests
 * rely on this so the orchestrator's worst-case extraction is exercised.
 */
const FORECAST = {
  location: { latitude: 42.3601, longitude: -71.0589, name: 'Boston, MA' },
  issuedAt: new Date().toISOString(),
  periods: [
    {
      startTime: new Date().toISOString(),
      temperature: 45,
      temperatureUnit: 'F',
      windSpeed: '10 to 15 kt',
      windDirection: 'NE',
      shortForecast: 'Partly Cloudy',
      detailedForecast: 'Partly cloudy with NE winds 10 to 15 kt.',
      precipitationChance: 20,
      isDaytime: true,
    },
  ],
  warnings: [],
  windData: [
    { time: new Date().toISOString(), speed: 15, gusts: 22, direction: 45 },
  ],
  waveHeight: [
    { time: new Date().toISOString(), height: 2, period: 6, direction: 45 },
  ],
  visibility: [
    { time: new Date().toISOString(), distance: 10, conditions: 'clear' },
  ],
};

const WEATHER_ENVELOPE = {
  content: [
    { type: 'text', text: 'Marine forecast for Boston, MA' },
    { type: 'data', data: FORECAST },
  ],
};

export class WeatherAgent {
  initialize = jest.fn().mockResolvedValue(undefined);
  shutdown = jest.fn().mockResolvedValue(undefined);
  getTools = jest.fn().mockReturnValue([]);
  callTool = jest.fn().mockResolvedValue(WEATHER_ENVELOPE);
  handleToolCall = jest.fn().mockResolvedValue(WEATHER_ENVELOPE);
}

export default WeatherAgent;
