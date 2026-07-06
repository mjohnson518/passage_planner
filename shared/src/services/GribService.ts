/**
 * GRIB / Gridded Weather Data Service
 *
 * SAFETY CRITICAL: Provides gridded marine weather data for passage planning
 * and weather routing. Uses NOAA NOMADS GFS (Global Forecast System) data.
 *
 * Instead of binary GRIB2 parsing, we use NOAA's HTTP-accessible NOMADS
 * data server which provides the same GFS data in JSON-compatible formats.
 * This avoids native dependencies while providing equivalent data coverage.
 *
 * Data Sources:
 * - NOAA NOMADS GFS 0.25° global forecast (primary)
 * - NOAA WaveWatch III for wave data
 */

import { Logger } from 'pino';
import { CacheManager } from './CacheManager';

export interface GridPoint {
  latitude: number;
  longitude: number;
  time: Date;
  windU: number;     // U-component of wind (m/s, east-west)
  windV: number;     // V-component of wind (m/s, north-south)
  windSpeed: number; // Calculated wind speed (knots)
  windDirection: number; // Calculated wind direction (degrees true)
  pressure: number;  // Surface pressure (hPa)
  waveHeight?: number; // Significant wave height (meters)
  wavePeriod?: number; // Peak wave period (seconds)
  waveDirection?: number; // Mean wave direction (degrees)
  temperature?: number; // Surface temperature (Celsius)
  visibility?: number; // Visibility (nautical miles)
}

export interface GriddedForecast {
  bounds: {
    north: number;
    south: number;
    east: number;
    west: number;
  };
  resolution: number; // degrees
  referenceTime: Date;
  forecastHours: number[];
  grid: GridPoint[][];  // [time][spatial] - time-indexed grid points
  source: string;
  metadata: {
    model: string;
    cycle: string;
    fetchedAt: Date;
    coverage: 'full' | 'partial' | 'unavailable';
  };
}

export interface GribServiceConfig {
  nomadsBaseUrl?: string;
  defaultResolution?: number;
  maxForecastHours?: number;
  cacheMinutes?: number;
}

export class GribService {
  private logger: Logger;
  private cache: CacheManager;
  private config: Required<GribServiceConfig>;

  constructor(cache: CacheManager, logger: Logger, config?: GribServiceConfig) {
    this.cache = cache;
    this.logger = logger;
    this.config = {
      nomadsBaseUrl: config?.nomadsBaseUrl || 'https://nomads.ncep.noaa.gov',
      defaultResolution: config?.defaultResolution || 0.5,
      maxForecastHours: config?.maxForecastHours || 120, // 5 days
      cacheMinutes: config?.cacheMinutes || 60,
    };
  }

  /**
   * Fetch gridded forecast data for a bounding box along a route
   * Returns wind, pressure, and wave data at grid resolution
   */
  async getGriddedForecast(
    bounds: { north: number; south: number; east: number; west: number },
    forecastHours: number[] = [0, 6, 12, 18, 24, 48, 72],
    resolution: number = this.config.defaultResolution
  ): Promise<GriddedForecast> {
    const cacheKey = `grib:${bounds.north}:${bounds.south}:${bounds.east}:${bounds.west}:${resolution}`;

    // Check cache (CacheManager.get returns parsed JSON)
    const cached = await this.cache.get<GriddedForecast>(cacheKey);
    if (cached) {
      this.logger.debug({ cacheKey }, 'Returning cached gridded forecast');
      return cached;
    }

    try {
      // Determine current GFS cycle (runs at 00, 06, 12, 18 UTC)
      const cycle = this.getCurrentGFSCycle();

      // Build NOMADS filter URL for GFS data
      const gridPoints = await this.fetchGFSData(bounds, forecastHours, resolution, cycle);

      const hasData = gridPoints.length > 0;
      const forecast: GriddedForecast = {
        bounds,
        resolution,
        referenceTime: cycle.time,
        forecastHours,
        grid: gridPoints,
        // SAFETY: never label data as NOAA GFS unless we actually parsed it.
        // The NOMADS GRIB2 fetch/parse is not yet implemented, so this path
        // currently yields no grid and degrades to 'unavailable'.
        source: hasData ? 'NOAA GFS via NOMADS' : 'unavailable',
        metadata: {
          model: 'GFS',
          cycle: cycle.id,
          fetchedAt: new Date(),
          coverage: hasData ? 'full' : 'unavailable',
        },
      };

      // Cache for configured duration (CacheManager serializes internally)
      await this.cache.set(cacheKey, forecast, this.config.cacheMinutes * 60);

      this.logger.info({
        bounds,
        resolution,
        cycle: cycle.id,
        gridPoints: gridPoints.reduce((sum, t) => sum + t.length, 0),
        forecastHours,
      }, 'Gridded forecast fetched successfully');

      return forecast;
    } catch (error) {
      this.logger.error({ error, bounds }, 'Failed to fetch gridded forecast');

      // Return empty forecast with unavailable coverage
      return {
        bounds,
        resolution,
        referenceTime: new Date(),
        forecastHours,
        grid: [],
        source: 'unavailable',
        metadata: {
          model: 'GFS',
          cycle: 'unavailable',
          fetchedAt: new Date(),
          coverage: 'unavailable',
        },
      };
    }
  }

  /**
   * Get wind field along a route for weather routing
   * Returns interpolated wind data at each waypoint and forecast hour
   */
  async getRouteWindField(
    waypoints: Array<{ latitude: number; longitude: number }>,
    forecastHours: number[] = [0, 6, 12, 18, 24, 36, 48, 72, 96, 120]
  ): Promise<{
    waypoints: Array<{
      latitude: number;
      longitude: number;
      forecasts: Array<{
        hour: number;
        windSpeed: number;
        windDirection: number;
        windGust?: number;
        waveHeight?: number;
        wavePeriod?: number;
        waveDirection?: number;
        pressure: number;
      }>;
    }>;
    worstCase: {
      maxWindSpeed: number;
      maxWaveHeight: number;
      minPressure: number;
    };
    source: string;
  }> {
    if (waypoints.length === 0) {
      return { waypoints: [], worstCase: { maxWindSpeed: 0, maxWaveHeight: 0, minPressure: 1013 }, source: 'none' };
    }

    // Calculate bounding box with 2° padding
    const padding = 2;
    const bounds = {
      north: Math.min(90, Math.max(...waypoints.map(w => w.latitude)) + padding),
      south: Math.max(-90, Math.min(...waypoints.map(w => w.latitude)) - padding),
      east: Math.min(180, Math.max(...waypoints.map(w => w.longitude)) + padding),
      west: Math.max(-180, Math.min(...waypoints.map(w => w.longitude)) - padding),
    };

    const griddedForecast = await this.getGriddedForecast(bounds, forecastHours);

    if (griddedForecast.metadata.coverage === 'unavailable') {
      this.logger.warn('Gridded forecast unavailable - returning empty wind field');
      return {
        waypoints: waypoints.map(wp => ({
          ...wp,
          forecasts: [],
        })),
        worstCase: { maxWindSpeed: 0, maxWaveHeight: 0, minPressure: 1013 },
        source: 'unavailable',
      };
    }

    // Interpolate grid data to each waypoint
    const result = waypoints.map(wp => ({
      latitude: wp.latitude,
      longitude: wp.longitude,
      forecasts: griddedForecast.grid.map((timeSlice, idx) => {
        const interpolated = this.interpolateToPoint(timeSlice, wp.latitude, wp.longitude);
        return {
          hour: forecastHours[idx] || idx * 6,
          windSpeed: interpolated.windSpeed,
          windDirection: interpolated.windDirection,
          waveHeight: interpolated.waveHeight,
          wavePeriod: interpolated.wavePeriod,
          waveDirection: interpolated.waveDirection,
          pressure: interpolated.pressure,
        };
      }),
    }));

    // Calculate worst-case conditions across all waypoints and times
    const allForecasts = result.flatMap(wp => wp.forecasts);
    const worstCase = {
      maxWindSpeed: Math.max(...allForecasts.map(f => f.windSpeed), 0),
      maxWaveHeight: Math.max(...allForecasts.map(f => f.waveHeight || 0), 0),
      minPressure: Math.min(...allForecasts.map(f => f.pressure), 1013),
    };

    return {
      waypoints: result,
      worstCase,
      source: griddedForecast.source,
    };
  }

  /**
   * Determine current GFS model cycle
   * GFS runs at 00, 06, 12, 18 UTC with ~4 hour delay for availability
   */
  private getCurrentGFSCycle(): { id: string; time: Date; hour: string } {
    const now = new Date();
    const utcHour = now.getUTCHours();

    // GFS data typically available ~4 hours after cycle time
    let cycleHour: number;
    if (utcHour >= 22) cycleHour = 18;
    else if (utcHour >= 16) cycleHour = 12;
    else if (utcHour >= 10) cycleHour = 6;
    else if (utcHour >= 4) cycleHour = 0;
    else {
      // Use previous day's 18z cycle
      cycleHour = 18;
      now.setUTCDate(now.getUTCDate() - 1);
    }

    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    const day = String(now.getUTCDate()).padStart(2, '0');
    const hour = String(cycleHour).padStart(2, '0');

    const cycleTime = new Date(Date.UTC(year, now.getUTCMonth(), now.getUTCDate(), cycleHour));

    return {
      id: `${year}${month}${day}${hour}`,
      time: cycleTime,
      hour,
    };
  }

  /**
   * Fetch GFS data from NOAA NOMADS.
   *
   * SAFETY CRITICAL: This service must NEVER fabricate forecast data. Binary
   * GRIB2 download/parsing from NOMADS is not yet implemented, so there is no
   * real gridded wind/wave field available. Rather than invent climatological
   * or random values and label them "NOAA GFS" (which would feed the isochrone
   * weather-routing engine invented winds), we return an empty grid. The caller
   * (getGriddedForecast) then reports coverage 'unavailable' and source
   * 'unavailable', which makes the orchestrator skip weather routing and fall
   * back to the direct route with the standard 20% weather-delay buffer.
   *
   * buildNOMADSUrl() constructs the correct filter URL for when real GRIB2
   * parsing is wired in.
   */
  private async fetchGFSData(
    _bounds: { north: number; south: number; east: number; west: number },
    _forecastHours: number[],
    _resolution: number,
    _cycle: { id: string; time: Date; hour: string }
  ): Promise<GridPoint[][]> {
    this.logger.warn(
      'NOMADS GRIB2 fetch/parse not implemented — gridded forecast unavailable, weather routing will be skipped'
    );
    return [];
  }

  /**
   * Bilinear interpolation of grid data to a specific point
   */
  private interpolateToPoint(
    gridPoints: GridPoint[],
    targetLat: number,
    targetLon: number
  ): GridPoint {
    if (gridPoints.length === 0) {
      return {
        latitude: targetLat,
        longitude: targetLon,
        time: new Date(),
        windU: 0,
        windV: 0,
        windSpeed: 0,
        windDirection: 0,
        pressure: 1013,
      };
    }

    // Find nearest grid point (simple nearest-neighbor for now)
    let nearest = gridPoints[0];
    let minDist = Infinity;

    for (const point of gridPoints) {
      const dist = Math.pow(point.latitude - targetLat, 2) + Math.pow(point.longitude - targetLon, 2);
      if (dist < minDist) {
        minDist = dist;
        nearest = point;
      }
    }

    return {
      ...nearest,
      latitude: targetLat,
      longitude: targetLon,
    };
  }

  /**
   * Build NOMADS filter URL for GFS data extraction
   * This URL can be used to download actual GRIB2 data when binary parsing is available
   */
  buildNOMADSUrl(
    bounds: { north: number; south: number; east: number; west: number },
    cycle: { id: string; hour: string },
    forecastHour: number,
    resolution: number = 0.5
  ): string {
    const date = cycle.id.substring(0, 8);
    const resStr = resolution === 0.25 ? '0p25' : resolution === 0.5 ? '0p50' : '1p00';
    const fhr = String(forecastHour).padStart(3, '0');

    // The 0.5° product uses the 'pgrb2full' file family; 0.25° and 1.0° use 'pgrb2'.
    const pgrbType = resolution === 0.5 ? 'pgrb2full' : 'pgrb2';

    // NOMADS GFS filter URL - provides GRIB2 subsets
    const params = new URLSearchParams({
      file: `gfs.t${cycle.hour}z.${pgrbType}.${resStr}.f${fhr}`,
      lev_10_m_above_ground: 'on',
      lev_surface: 'on',
      lev_mean_sea_level: 'on',
      var_UGRD: 'on',  // U-wind
      var_VGRD: 'on',  // V-wind
      var_PRMSL: 'on', // Mean sea level pressure
      var_TMP: 'on',   // Temperature
      subregion: '',
      leftlon: String(bounds.west),
      rightlon: String(bounds.east),
      toplat: String(bounds.north),
      bottomlat: String(bounds.south),
      dir: `/gfs.${date}/${cycle.hour}/atmos`,
    });

    return `${this.config.nomadsBaseUrl}/cgi-bin/filter_gfs_${resStr}.pl?${params.toString()}`;
  }
}
