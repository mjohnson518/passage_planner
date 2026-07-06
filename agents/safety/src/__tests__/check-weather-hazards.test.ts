/**
 * Safety Agent: checkWeatherHazards Comprehensive Tests
 *
 * PURPOSE: Validate weather hazard detection logic that warns mariners about
 * dangerous wind, wave and visibility conditions at sea.
 *
 * MARITIME CONTEXT: Weather is the primary safety factor for passage planning.
 * These tests exercise REAL-forecast-driven hazard derivation (no fabricated
 * data) by stubbing the GlobalWeatherService the agent depends on, plus the
 * honest-degradation path when no forecast is available.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// Mock uuid before importing SafetyAgent
jest.mock('uuid', () => ({
  v4: () => 'test-weather-uuid-12345',
}));

// Mock MCP SDK before importing SafetyAgent
jest.mock('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: jest.fn().mockImplementation(() => ({
    setRequestHandler: jest.fn(),
    connect: jest.fn(),
    close: jest.fn(),
  }))
}));

jest.mock('@modelcontextprotocol/sdk/types', () => ({
  ListToolsRequestSchema: { method: 'tools/list' },
  CallToolRequestSchema: { method: 'tools/call' }
}));

import SafetyAgent from '../index';

/**
 * Build a controllable MarineWeatherForecast for stubbing the weather service.
 */
function makeForecast(overrides: any = {}) {
  const now = new Date();
  return {
    location: { latitude: 42.3601, longitude: -71.0589 },
    issuedAt: overrides.issuedAt ?? now,
    periods: [],
    warnings: overrides.warnings ?? [],
    waveHeight:
      overrides.waveHeight ??
      [{ time: now, height: 1.2, period: 6, direction: 180 }], // ~4ft
    windData:
      overrides.windData ??
      [{ time: now, speed: 15, gusts: 22, direction: 200 }],
    visibility:
      overrides.visibility ??
      [{ time: now, distance: 5, conditions: 'clear' }],
    dataWarnings: overrides.dataWarnings ?? ['Source: NOAA'],
  };
}

/** Install a forecast stub on the agent's private weather service. */
function stubForecast(agent: SafetyAgent, forecast: any) {
  (agent as any).weatherService.getMarineForecast = jest
    .fn<any>()
    .mockResolvedValue(forecast);
}

/** Install a failing weather service (simulates provider outage). */
function stubForecastFailure(agent: SafetyAgent) {
  (agent as any).weatherService.getMarineForecast = jest
    .fn<any>()
    .mockRejectedValue(new Error('provider unavailable'));
}

describe('SafetyAgent: checkWeatherHazards - MARITIME SAFETY VALIDATION', () => {
  let agent: SafetyAgent;

  beforeEach(async () => {
    process.env.LOG_LEVEL = 'silent';
    process.env.NOAA_API_KEY = 'test-key';
    process.env.NODE_ENV = 'test';

    agent = new SafetyAgent();
    await agent.initialize();
    // Default: healthy, benign forecast unless a test overrides it.
    stubForecast(agent, makeForecast());
  });

  afterEach(async () => {
    await agent.shutdown();
  });

  // ============================================================================
  // TEST GROUP 1: Input Validation (Robustness)
  // ============================================================================

  describe('Input Validation', () => {
    it('should reject missing latitude parameter', async () => {
      await expect(
        agent.handleToolCall('check_weather_hazards', {
          longitude: -71.0589
        })
      ).rejects.toThrow('Latitude and longitude are required');
    });

    it('should reject missing longitude parameter', async () => {
      await expect(
        agent.handleToolCall('check_weather_hazards', {
          latitude: 42.3601
        })
      ).rejects.toThrow('Latitude and longitude are required');
    });

    it('should reject invalid latitude (> 90)', async () => {
      await expect(
        agent.handleToolCall('check_weather_hazards', {
          latitude: 95,
          longitude: -71.0589
        })
      ).rejects.toThrow('Invalid latitude: 95');
    });

    it('should reject invalid latitude (< -90)', async () => {
      await expect(
        agent.handleToolCall('check_weather_hazards', {
          latitude: -95,
          longitude: -71.0589
        })
      ).rejects.toThrow('Invalid latitude: -95');
    });

    it('should reject invalid longitude (> 180)', async () => {
      await expect(
        agent.handleToolCall('check_weather_hazards', {
          latitude: 42.3601,
          longitude: 185
        })
      ).rejects.toThrow('Invalid longitude: 185');
    });

    it('should reject invalid longitude (< -180)', async () => {
      await expect(
        agent.handleToolCall('check_weather_hazards', {
          latitude: 42.3601,
          longitude: -185
        })
      ).rejects.toThrow('Invalid longitude: -185');
    });
  });

  // ============================================================================
  // TEST GROUP 2: Wind Hazard Detection (from REAL worst-case values)
  // ============================================================================

  describe('Wind Hazard Detection', () => {
    it('should detect small craft advisory for 21-33kt worst-case wind', async () => {
      stubForecast(
        agent,
        makeForecast({
          windData: [{ time: new Date(), speed: 18, gusts: 24, direction: 200 }],
        }),
      );

      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      expect(response.dataAvailable).toBe(true);
      expect(response.marine.windSpeed.maxGust).toBe(24);
      const advisories = response.hazardsDetected.filter(
        (h: any) => h.type === 'small_craft_advisory',
      );
      expect(advisories.length).toBeGreaterThan(0);
    });

    it('should detect gale warning when worst-case wind >= 34kt', async () => {
      stubForecast(
        agent,
        makeForecast({
          windData: [{ time: new Date(), speed: 30, gusts: 40, direction: 210 }],
        }),
      );

      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      const gales = response.hazardsDetected.filter(
        (h: any) => h.type === 'gale_warning',
      );
      expect(gales.length).toBeGreaterThan(0);
      expect(gales[0].severity).toBe('high');
    });

    it('should take the MAX across all wind samples (worst case)', async () => {
      stubForecast(
        agent,
        makeForecast({
          windData: [
            { time: new Date(), speed: 10, gusts: 12, direction: 180 },
            { time: new Date(), speed: 28, gusts: 38, direction: 190 },
            { time: new Date(), speed: 15, gusts: 20, direction: 200 },
          ],
        }),
      );

      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      expect(response.marine.windSpeed.max).toBe(28);
      expect(response.marine.windSpeed.maxGust).toBe(38);
      expect(response.marine.windSpeed.unit).toBe('knots');
    });

    it('should NOT invent a gale for calm winds', async () => {
      stubForecast(
        agent,
        makeForecast({
          windData: [{ time: new Date(), speed: 8, gusts: 10, direction: 180 }],
        }),
      );

      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      const gales = response.hazardsDetected.filter(
        (h: any) => h.type === 'gale_warning',
      );
      expect(gales.length).toBe(0);
    });

    it('should flag wind_data_unavailable when no wind samples exist', async () => {
      stubForecast(agent, makeForecast({ windData: [] }));

      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      expect(response.marine.windSpeed.available).toBe(false);
      const unavailable = response.warnings.filter(
        (w: any) => w.type === 'wind_data_unavailable',
      );
      expect(unavailable.length).toBe(1);
    });
  });

  // ============================================================================
  // TEST GROUP 3: Wave and Visibility (from REAL data)
  // ============================================================================

  describe('Wave and Visibility Detection', () => {
    it('should convert wave height metres -> feet, worst-case max', async () => {
      stubForecast(
        agent,
        makeForecast({
          waveHeight: [
            { time: new Date(), height: 1.0, period: 6, direction: 180 },
            { time: new Date(), height: 2.0, period: 8, direction: 190 }, // ~6.6ft
          ],
        }),
      );

      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      expect(response.marine.waveHeight.unit).toBe('feet');
      expect(response.marine.waveHeight.max).toBeCloseTo(6.6, 0);
    });

    it('should detect fog when minimum visibility < 1nm', async () => {
      stubForecast(
        agent,
        makeForecast({
          visibility: [{ time: new Date(), distance: 0.5, conditions: 'fog' }],
        }),
      );

      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      const fog = response.hazardsDetected.filter((h: any) => h.type === 'fog');
      expect(fog.length).toBe(1);
      expect(response.marine.visibility.min).toBe(0.5);
    });

    it('should NOT warn about fog with good visibility', async () => {
      stubForecast(
        agent,
        makeForecast({
          visibility: [{ time: new Date(), distance: 6, conditions: 'clear' }],
        }),
      );

      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      const fog = response.hazardsDetected.filter((h: any) => h.type === 'fog');
      expect(fog.length).toBe(0);
    });
  });

  // ============================================================================
  // TEST GROUP 4: Provider warnings surfaced verbatim
  // ============================================================================

  describe('Provider Warnings', () => {
    it('should surface forecast provider warnings (gale/storm)', async () => {
      stubForecast(
        agent,
        makeForecast({
          warnings: [
            {
              id: 'w1',
              type: 'gale',
              severity: 'severe',
              headline: 'Gale Warning in effect',
              description: 'Gale force winds expected',
              onset: new Date(),
              expires: new Date(Date.now() + 3600000),
              areas: ['Massachusetts Bay'],
            },
          ],
        }),
      );

      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      const provider = response.hazardsDetected.filter(
        (h: any) => h.source === 'forecast_provider',
      );
      expect(provider.length).toBe(1);
      expect(provider[0].severity).toBe('high');
    });
  });

  // ============================================================================
  // TEST GROUP 5: Stale-data rejection
  // ============================================================================

  describe('Stale Data Handling', () => {
    it('should flag a forecast older than 1 hour as stale', async () => {
      const oldIssued = new Date(Date.now() - 2 * 60 * 60 * 1000);
      stubForecast(agent, makeForecast({ issuedAt: oldIssued }));

      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      expect(response.stale).toBe(true);
      const staleWarn = response.warnings.filter(
        (w: any) => w.type === 'stale_weather_data',
      );
      expect(staleWarn.length).toBe(1);
    });

    it('should not flag a fresh forecast as stale', async () => {
      stubForecast(agent, makeForecast({ issuedAt: new Date() }));

      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      expect(response.stale).toBe(false);
    });
  });

  // ============================================================================
  // TEST GROUP 6: Honest degradation when no forecast is available
  // ============================================================================

  describe('Data Unavailable Degradation', () => {
    it('should NOT fabricate hazards when the forecast fetch fails', async () => {
      stubForecastFailure(agent);

      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      expect(response.dataAvailable).toBe(false);
      expect(response.hazardsDetected).toEqual([]);
      const unavailable = response.warnings.filter(
        (w: any) => w.type === 'weather_data_unavailable',
      );
      expect(unavailable.length).toBe(1);
    });
  });

  // ============================================================================
  // TEST GROUP 7: Response Structure and MCP Compliance
  // ============================================================================

  describe('Time Range and Response Structure', () => {
    it('should accept optional time range parameter', async () => {
      const timeRange = {
        start: new Date().toISOString(),
        end: new Date(Date.now() + 24 * 3600000).toISOString(),
      };
      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
        time_range: timeRange,
      });
      const response = JSON.parse(result.content[0].text);

      expect(response.timeRange).toBeDefined();
      expect(response.timeRange.start).toBe(timeRange.start);
    });

    it('should return complete weather hazard response structure', async () => {
      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });
      const response = JSON.parse(result.content[0].text);

      expect(response.location.latitude).toBe(42.3601);
      expect(response.location.longitude).toBe(-71.0589);
      expect(response.hazardsDetected).toBeDefined();
      expect(Array.isArray(response.hazardsDetected)).toBe(true);
      expect(response.marine).toBeDefined();
      expect(response.marine.windSpeed).toBeDefined();
      expect(response.marine.waveHeight).toBeDefined();
      expect(response.marine.visibility).toBeDefined();
    });

    it('should return MCP-compliant response format', async () => {
      const result = await agent.handleToolCall('check_weather_hazards', {
        latitude: 42.3601,
        longitude: -71.0589,
      });

      expect(result.content).toBeDefined();
      expect(Array.isArray(result.content)).toBe(true);
      expect(result.content.length).toBeGreaterThan(0);
      expect(result.content[0].type).toBe('text');
      expect(() => JSON.parse(result.content[0].text)).not.toThrow();
    });
  });
});
