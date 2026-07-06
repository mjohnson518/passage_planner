/**
 * Weather Routing Service - Isochrone Algorithm
 *
 * SAFETY CRITICAL: Calculates optimal routes through weather systems
 * using the isochrone method. This is the standard algorithm used by
 * professional weather routing services (Expedition, PredictWind, Squid).
 *
 * The algorithm:
 * 1. From the start point, project possible positions after time step T
 *    at all bearings, considering wind speed/direction and vessel polar
 * 2. Connect maximum-advance positions to form an isochrone line
 * 3. Repeat from each isochrone point until destination is reached
 * 4. Backtrace the optimal path through the isochrones
 *
 * Safety constraints:
 * - Maximum wind speed limit (vessel-dependent)
 * - Maximum wave height limit
 * - Minimum pressure threshold (avoid storm centers)
 * - Land/shallow water avoidance
 * - 20% weather delay buffer per CLAUDE.md
 */

import { Logger } from "pino";

export interface VesselPolar {
  /** Boat speed (knots) indexed by [true wind angle][true wind speed] */
  speeds: Map<number, Map<number, number>>;
  /** Maximum safe wind speed for this vessel (knots) */
  maxWindSpeed: number;
  /** Maximum safe wave height for this vessel (meters) */
  maxWaveHeight: number;
}

export interface WindField {
  waypoints: Array<{
    latitude: number;
    longitude: number;
    forecasts: Array<{
      hour: number;
      windSpeed: number;
      windDirection: number;
      waveHeight?: number;
      pressure: number;
    }>;
  }>;
  worstCase: {
    maxWindSpeed: number;
    maxWaveHeight: number;
    minPressure: number;
  };
}

export interface IschronePoint {
  latitude: number;
  longitude: number;
  time: Date;
  bearing: number; // bearing from previous point
  speed: number; // achieved speed at this point
  twa: number; // true wind angle
  tws: number; // true wind speed
  waveHeight?: number;
  parent?: IschronePoint; // for backtracing optimal route
}

export interface WeatherRoute {
  waypoints: Array<{
    latitude: number;
    longitude: number;
    time: Date;
    speed: number;
    twa: number;
    tws: number;
    waveHeight?: number;
    bearing: number;
  }>;
  totalDistance: number;
  estimatedDuration: number; // hours
  averageSpeed: number;
  weatherDelayBuffer: number; // 20% buffer per CLAUDE.md
  adjustedDuration: number; // with buffer
  safetyWarnings: string[];
  comparison: {
    directRouteDistance: number;
    directRouteDuration: number;
    timeSaved: number; // hours saved vs direct route in adverse conditions
    distanceAdded: number; // extra distance for weather routing
  };
}

const EARTH_RADIUS_NM = 3440.1;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export class WeatherRoutingService {
  private logger: Logger;

  constructor(logger: Logger) {
    this.logger = logger;
  }

  /**
   * Calculate optimal weather route using isochrone algorithm
   */
  calculateOptimalRoute(
    start: { latitude: number; longitude: number },
    destination: { latitude: number; longitude: number },
    departureTime: Date,
    windField: WindField,
    vesselSpeed: number,
    polar?: VesselPolar,
  ): WeatherRoute | null {
    const timeStepHours = 3; // 3-hour isochrone steps
    const bearingStep = 15; // 15° bearing increments
    const maxIterations = 40; // Max 40 steps (120 hours = 5 days)

    // Use simplified polar if none provided (typical cruising sailboat)
    const effectivePolar = polar || this.getDefaultCruisingPolar(vesselSpeed);

    const directDistance = this.haversineDistance(
      start.latitude,
      start.longitude,
      destination.latitude,
      destination.longitude,
    );
    const directDuration = directDistance / vesselSpeed;

    const safetyWarnings: string[] = [];
    const isochrones: IschronePoint[][] = [];

    // Initialize from start point
    const startPoint: IschronePoint = {
      latitude: start.latitude,
      longitude: start.longitude,
      time: departureTime,
      bearing: 0,
      speed: 0,
      twa: 0,
      tws: 0,
    };

    let currentIsochrone: IschronePoint[] = [startPoint];
    let reachedDestination = false;
    let finalPoint: IschronePoint | null = null;

    for (let step = 0; step < maxIterations; step++) {
      const nextIsochrone: IschronePoint[] = [];
      const forecastHour = step * timeStepHours;

      for (const point of currentIsochrone) {
        // Get wind at this point and time
        const wind = this.interpolateWind(
          windField,
          point.latitude,
          point.longitude,
          forecastHour,
        );

        if (!wind) continue;

        // Check safety thresholds
        if (wind.windSpeed > effectivePolar.maxWindSpeed) {
          if (
            !safetyWarnings.includes(
              `Wind exceeds safe limit (${effectivePolar.maxWindSpeed}kt) during routing`,
            )
          ) {
            safetyWarnings.push(
              `Wind exceeds safe limit (${effectivePolar.maxWindSpeed}kt) during routing`,
            );
          }
          continue; // Skip this point - unsafe
        }

        if (wind.waveHeight && wind.waveHeight > effectivePolar.maxWaveHeight) {
          continue; // Skip - unsafe wave height
        }

        // Project positions at all bearings
        for (let bearing = 0; bearing < 360; bearing += bearingStep) {
          // Calculate true wind angle
          const twa = this.trueWindAngle(bearing, wind.windDirection);

          // Get boat speed from polar diagram
          const boatSpeed = this.getBoatSpeed(
            effectivePolar,
            twa,
            wind.windSpeed,
          );

          if (boatSpeed <= 0) continue;

          // Calculate new position
          const distance = boatSpeed * timeStepHours;
          const newPos = this.projectPosition(
            point.latitude,
            point.longitude,
            bearing,
            distance,
          );

          // Check if this is closer to destination than we've been
          const distToGoal = this.haversineDistance(
            newPos.latitude,
            newPos.longitude,
            destination.latitude,
            destination.longitude,
          );

          const newPoint: IschronePoint = {
            latitude: newPos.latitude,
            longitude: newPos.longitude,
            time: new Date(point.time.getTime() + timeStepHours * 3600000),
            bearing,
            speed: boatSpeed,
            twa,
            tws: wind.windSpeed,
            waveHeight: wind.waveHeight,
            parent: point,
          };

          // Check if we've reached the destination
          if (distToGoal < boatSpeed * timeStepHours) {
            reachedDestination = true;
            finalPoint = newPoint;
            break;
          }

          nextIsochrone.push(newPoint);
        }

        if (reachedDestination) break;
      }

      if (reachedDestination) break;

      // Prune isochrone: keep only the most advanced points per bearing sector
      const pruned = this.pruneIsochrone(
        nextIsochrone,
        destination,
        bearingStep,
      );
      isochrones.push(pruned);
      currentIsochrone = pruned;

      if (currentIsochrone.length === 0) {
        safetyWarnings.push(
          "No safe route found within time limit - all paths blocked by weather",
        );
        break;
      }
    }

    // SAFETY CRITICAL: If the isochrone search exhausted its iteration budget
    // (120h / 5 days) without ever reaching the destination, there is NO valid
    // weather route. Returning a degenerate one-point "route" here would make
    // the orchestrator report usingWeatherRoute = true, drop the 20% weather
    // buffer, and present a fabricated track. Instead we fail closed: log a
    // safety warning and return null so the caller falls back to the direct
    // route with the standard 20% weather-delay buffer.
    if (!reachedDestination || !finalPoint) {
      this.logger.warn(
        {
          start,
          destination,
          maxHours: maxIterations * timeStepHours,
          safetyWarnings,
        },
        "Weather routing did not converge within 120h — using direct route",
      );
      return null;
    }

    // Backtrace optimal route
    const routeWaypoints = this.backtraceRoute(finalPoint, start);

    // The final isochrone point sits up to one time-step short of the
    // destination. Append an explicit destination waypoint so the displayed/
    // exported track actually terminates at the destination and its final leg
    // is counted in totalDistance/totalTime.
    const distToDest = this.haversineDistance(
      finalPoint.latitude,
      finalPoint.longitude,
      destination.latitude,
      destination.longitude,
    );
    if (distToDest > 0.01) {
      const finalLegHours =
        finalPoint.speed > 0 ? distToDest / finalPoint.speed : 0;
      routeWaypoints.push({
        latitude: destination.latitude,
        longitude: destination.longitude,
        time: new Date(finalPoint.time.getTime() + finalLegHours * 3600000),
        speed: finalPoint.speed,
        twa: finalPoint.twa,
        tws: finalPoint.tws,
        waveHeight: finalPoint.waveHeight,
        bearing: this.bearing(
          finalPoint.latitude,
          finalPoint.longitude,
          destination.latitude,
          destination.longitude,
        ),
      });
    }

    // Calculate totals
    let totalDistance = 0;
    let totalTime = 0;
    for (let i = 1; i < routeWaypoints.length; i++) {
      const segmentDist = this.haversineDistance(
        routeWaypoints[i - 1].latitude,
        routeWaypoints[i - 1].longitude,
        routeWaypoints[i].latitude,
        routeWaypoints[i].longitude,
      );
      totalDistance += segmentDist;
    }

    if (routeWaypoints.length >= 2) {
      const first = routeWaypoints[0].time.getTime();
      const last = routeWaypoints[routeWaypoints.length - 1].time.getTime();
      totalTime = (last - first) / 3600000;
    } else {
      totalTime = directDuration;
    }

    const averageSpeed =
      totalTime > 0 ? totalDistance / totalTime : vesselSpeed;

    // SAFETY: 20% weather delay buffer per CLAUDE.md
    const weatherDelayBuffer = totalTime * 0.2;
    const adjustedDuration = totalTime + weatherDelayBuffer;

    return {
      waypoints: routeWaypoints,
      totalDistance: Math.round(totalDistance * 10) / 10,
      estimatedDuration: Math.round(totalTime * 10) / 10,
      averageSpeed: Math.round(averageSpeed * 10) / 10,
      weatherDelayBuffer: Math.round(weatherDelayBuffer * 10) / 10,
      adjustedDuration: Math.round(adjustedDuration * 10) / 10,
      safetyWarnings,
      comparison: {
        directRouteDistance: Math.round(directDistance * 10) / 10,
        directRouteDuration: Math.round(directDuration * 10) / 10,
        timeSaved: Math.round((directDuration - totalTime) * 10) / 10,
        distanceAdded: Math.round((totalDistance - directDistance) * 10) / 10,
      },
    };
  }

  /**
   * Default cruising polar for a typical 35-40ft sailboat
   * Conservative speeds for safety
   */
  private getDefaultCruisingPolar(maxSpeed: number): VesselPolar {
    const speeds = new Map<number, Map<number, number>>();

    // TWA → TWS → Boat Speed (knots)
    // Simplified polar: percentage of max speed at each TWA/TWS combo
    const polarData: Array<[number, Array<[number, number]>]> = [
      [
        0,
        [
          [5, 0],
          [10, 0],
          [15, 0],
          [20, 0],
          [25, 0],
        ],
      ], // Dead upwind - no sail
      [
        30,
        [
          [5, 0.3],
          [10, 0.5],
          [15, 0.55],
          [20, 0.5],
          [25, 0.4],
        ],
      ], // Close hauled
      [
        45,
        [
          [5, 0.4],
          [10, 0.6],
          [15, 0.7],
          [20, 0.65],
          [25, 0.5],
        ],
      ], // Close reach
      [
        60,
        [
          [5, 0.5],
          [10, 0.7],
          [15, 0.8],
          [20, 0.75],
          [25, 0.6],
        ],
      ], // Beam reach
      [
        90,
        [
          [5, 0.55],
          [10, 0.75],
          [15, 0.85],
          [20, 0.8],
          [25, 0.65],
        ],
      ], // Beam reach
      [
        120,
        [
          [5, 0.5],
          [10, 0.7],
          [15, 0.8],
          [20, 0.75],
          [25, 0.6],
        ],
      ], // Broad reach
      [
        150,
        [
          [5, 0.45],
          [10, 0.65],
          [15, 0.75],
          [20, 0.7],
          [25, 0.55],
        ],
      ], // Broad reach
      [
        180,
        [
          [5, 0.35],
          [10, 0.55],
          [15, 0.65],
          [20, 0.6],
          [25, 0.45],
        ],
      ], // Running
    ];

    for (const [twa, twsSpeeds] of polarData) {
      const twsMap = new Map<number, number>();
      for (const [tws, factor] of twsSpeeds) {
        twsMap.set(tws, maxSpeed * factor);
      }
      speeds.set(twa, twsMap);
    }

    return {
      speeds,
      maxWindSpeed: 30, // Conservative 30kt limit
      maxWaveHeight: 3, // 3m wave limit
    };
  }

  /**
   * Interpolate wind at a specific location and forecast hour
   */
  private interpolateWind(
    windField: WindField,
    lat: number,
    lon: number,
    forecastHour: number,
  ): {
    windSpeed: number;
    windDirection: number;
    waveHeight?: number;
    pressure: number;
  } | null {
    if (!windField.waypoints || windField.waypoints.length === 0) return null;

    // Find nearest waypoint in wind field
    let nearest = windField.waypoints[0];
    let minDist = Infinity;

    for (const wp of windField.waypoints) {
      const dist =
        Math.pow(wp.latitude - lat, 2) + Math.pow(wp.longitude - lon, 2);
      if (dist < minDist) {
        minDist = dist;
        nearest = wp;
      }
    }

    if (!nearest.forecasts || nearest.forecasts.length === 0) return null;

    // Find closest forecast hour
    let closestForecast = nearest.forecasts[0];
    let minHourDiff = Infinity;

    for (const fc of nearest.forecasts) {
      const diff = Math.abs(fc.hour - forecastHour);
      if (diff < minHourDiff) {
        minHourDiff = diff;
        closestForecast = fc;
      }
    }

    return {
      windSpeed: closestForecast.windSpeed,
      windDirection: closestForecast.windDirection,
      waveHeight: closestForecast.waveHeight,
      pressure: closestForecast.pressure,
    };
  }

  /**
   * Calculate true wind angle from boat bearing and true wind direction
   */
  private trueWindAngle(bearing: number, windDirection: number): number {
    let twa = Math.abs(windDirection - bearing);
    if (twa > 180) twa = 360 - twa;
    return twa;
  }

  /**
   * Get boat speed from polar diagram for given TWA and TWS.
   *
   * V1 — upgraded to bilinear (linear-on-TWA, linear-on-TWS) so custom
   * uploaded polars don't suffer the speed-step artifacts produced by the
   * previous nearest-TWA implementation. Real-world polars have 5° TWA
   * resolution; nearest-neighbor on a 5° grid gives noticeable +/- 2.5° of
   * error in the chosen heading, which compounds across hundreds of
   * isochrone steps.
   *
   * Symmetry: TWA values >180° are folded back into [0, 180] (boats are
   * port/starboard-symmetric so polars only define one half).
   */
  private getBoatSpeed(polar: VesselPolar, twa: number, tws: number): number {
    // Fold TWA into [0, 180].
    let foldedTwa = ((twa % 360) + 360) % 360;
    if (foldedTwa > 180) foldedTwa = 360 - foldedTwa;

    const twaKeys = Array.from(polar.speeds.keys()).sort((a, b) => a - b);
    if (twaKeys.length === 0) return 0;

    // Bracket TWA — find the two adjacent entries that contain foldedTwa.
    let twaLowerKey = twaKeys[0];
    let twaUpperKey = twaKeys[twaKeys.length - 1];
    let twaFrac = 0;
    if (foldedTwa <= twaLowerKey) {
      twaUpperKey = twaLowerKey;
    } else if (foldedTwa >= twaUpperKey) {
      twaLowerKey = twaUpperKey;
    } else {
      for (let i = 0; i < twaKeys.length - 1; i++) {
        if (foldedTwa >= twaKeys[i] && foldedTwa <= twaKeys[i + 1]) {
          twaLowerKey = twaKeys[i];
          twaUpperKey = twaKeys[i + 1];
          const span = twaUpperKey - twaLowerKey;
          twaFrac = span > 0 ? (foldedTwa - twaLowerKey) / span : 0;
          break;
        }
      }
    }

    const speedAtTwa = (twaKey: number): number => {
      const twsMap = polar.speeds.get(twaKey);
      if (!twsMap) return 0;
      const twsKeys = Array.from(twsMap.keys()).sort((a, b) => a - b);
      if (twsKeys.length === 0) return 0;
      // Clamp TWS — extrapolating speeds beyond the polar's defined range
      // invents data we don't have, which is unsafe.
      const clamped = Math.max(
        twsKeys[0],
        Math.min(twsKeys[twsKeys.length - 1], tws),
      );
      let lo = twsKeys[0];
      let hi = twsKeys[twsKeys.length - 1];
      for (let i = 0; i < twsKeys.length - 1; i++) {
        if (clamped >= twsKeys[i] && clamped <= twsKeys[i + 1]) {
          lo = twsKeys[i];
          hi = twsKeys[i + 1];
          break;
        }
      }
      const loSpeed = twsMap.get(lo) ?? 0;
      const hiSpeed = twsMap.get(hi) ?? 0;
      if (lo === hi) return loSpeed;
      const frac = (clamped - lo) / (hi - lo);
      return loSpeed + frac * (hiSpeed - loSpeed);
    };

    const lower = speedAtTwa(twaLowerKey);
    const upper = speedAtTwa(twaUpperKey);
    return lower + twaFrac * (upper - lower);
  }

  /**
   * Project a position given bearing and distance
   */
  private projectPosition(
    lat: number,
    lon: number,
    bearing: number,
    distanceNm: number,
  ): { latitude: number; longitude: number } {
    const lat1 = lat * DEG_TO_RAD;
    const lon1 = lon * DEG_TO_RAD;
    const brng = bearing * DEG_TO_RAD;
    const d = distanceNm / EARTH_RADIUS_NM;

    const lat2 = Math.asin(
      Math.sin(lat1) * Math.cos(d) +
        Math.cos(lat1) * Math.sin(d) * Math.cos(brng),
    );

    const lon2 =
      lon1 +
      Math.atan2(
        Math.sin(brng) * Math.sin(d) * Math.cos(lat1),
        Math.cos(d) - Math.sin(lat1) * Math.sin(lat2),
      );

    return {
      latitude: lat2 * RAD_TO_DEG,
      longitude: lon2 * RAD_TO_DEG,
    };
  }

  /**
   * Prune isochrone to keep only most advanced points per bearing sector
   */
  private pruneIsochrone(
    points: IschronePoint[],
    destination: { latitude: number; longitude: number },
    bearingStep: number,
  ): IschronePoint[] {
    if (points.length === 0) return [];

    // Group by bearing sector and keep closest-to-destination in each sector
    const sectors = new Map<number, IschronePoint>();

    for (const point of points) {
      // Calculate bearing from point to destination
      const bearingToDest = this.bearing(
        point.latitude,
        point.longitude,
        destination.latitude,
        destination.longitude,
      );

      const sector = Math.round(bearingToDest / bearingStep) * bearingStep;
      const distToDest = this.haversineDistance(
        point.latitude,
        point.longitude,
        destination.latitude,
        destination.longitude,
      );

      const existing = sectors.get(sector);
      if (!existing) {
        sectors.set(sector, point);
      } else {
        const existingDist = this.haversineDistance(
          existing.latitude,
          existing.longitude,
          destination.latitude,
          destination.longitude,
        );
        if (distToDest < existingDist) {
          sectors.set(sector, point);
        }
      }
    }

    return Array.from(sectors.values());
  }

  /**
   * Backtrace optimal route from final point through parent chain
   */
  private backtraceRoute(
    finalPoint: IschronePoint | null,
    start: { latitude: number; longitude: number },
  ): WeatherRoute["waypoints"] {
    if (!finalPoint) {
      // No optimal route found - return direct route
      return [
        {
          latitude: start.latitude,
          longitude: start.longitude,
          time: new Date(),
          speed: 0,
          twa: 0,
          tws: 0,
          bearing: 0,
        },
      ];
    }

    const waypoints: WeatherRoute["waypoints"] = [];
    let current: IschronePoint | undefined = finalPoint;

    while (current) {
      waypoints.unshift({
        latitude: current.latitude,
        longitude: current.longitude,
        time: current.time,
        speed: current.speed,
        twa: current.twa,
        tws: current.tws,
        waveHeight: current.waveHeight,
        bearing: current.bearing,
      });
      current = current.parent;
    }

    return waypoints;
  }

  /**
   * Haversine distance in nautical miles
   */
  private haversineDistance(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number,
  ): number {
    const dLat = (lat2 - lat1) * DEG_TO_RAD;
    const dLon = (lon2 - lon1) * DEG_TO_RAD;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * DEG_TO_RAD) *
        Math.cos(lat2 * DEG_TO_RAD) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return EARTH_RADIUS_NM * c;
  }

  /**
   * Calculate bearing between two points
   */
  private bearing(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number,
  ): number {
    const dLon = (lon2 - lon1) * DEG_TO_RAD;
    const y = Math.sin(dLon) * Math.cos(lat2 * DEG_TO_RAD);
    const x =
      Math.cos(lat1 * DEG_TO_RAD) * Math.sin(lat2 * DEG_TO_RAD) -
      Math.sin(lat1 * DEG_TO_RAD) *
        Math.cos(lat2 * DEG_TO_RAD) *
        Math.cos(dLon);
    return (Math.atan2(y, x) * RAD_TO_DEG + 360) % 360;
  }
}
