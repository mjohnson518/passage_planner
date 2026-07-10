import * as geolib from "geolib";
import { Logger } from "pino";

/**
 * Real Routing Engine for Maritime Navigation
 * Implements actual route calculation algorithms
 * No mocks, no placeholders - production ready
 */

export interface LatLon {
  lat: number;
  lon: number;
}

export interface Waypoint {
  lat: number;
  lon: number;
  distance: number; // Cumulative distance in nautical miles
  distanceFromPrevious?: number; // Distance from previous waypoint in nautical miles
  bearing: number; // True bearing in degrees
  eta?: Date; // Estimated time of arrival
  name?: string;
  /**
   * Set when the leg FROM this waypoint TO the next is a marked gateway
   * transit (canal/lock passage, e.g. 'panama'). Consumers must treat that
   * leg as navigable-by-design: the land check exempts it (the pilotage
   * warning covers it) and no interpolated waypoints are placed inside it.
   */
  gatewayTransit?: string;
}

export interface Route {
  waypoints: Waypoint[];
  totalDistance: number; // nautical miles
  estimatedDuration: number; // hours
  type: "great_circle" | "rhumb_line";
}

export class RoutingEngine {
  private logger: Logger;

  constructor(logger: Logger) {
    this.logger = logger;
  }

  /**
   * Calculate Great Circle Route (shortest distance)
   * This is the optimal route for ocean passages
   *
   * SAFETY CRITICAL: Validates all inputs to prevent navigation errors
   */
  calculateGreatCircle(
    start: LatLon,
    end: LatLon,
    speed: number = 5, // knots
    departureTime: Date = new Date(),
  ): Route {
    // SAFETY: Validate inputs before calculating route
    this.validateInputs(start, end, speed);

    this.logger.info({ start, end }, "Calculating great circle route");

    // Calculate total distance using geolib (returns meters)
    const distanceMeters = geolib.getDistance(
      { latitude: start.lat, longitude: start.lon },
      { latitude: end.lat, longitude: end.lon },
    );

    // Convert to nautical miles (1 nm = 1852 meters)
    const totalDistanceNm = distanceMeters / 1852;

    // Calculate initial bearing
    const initialBearing = geolib.getGreatCircleBearing(
      { latitude: start.lat, longitude: start.lon },
      { latitude: end.lat, longitude: end.lon },
    );

    // Generate waypoints every 50-100nm (based on total distance)
    const waypointInterval = totalDistanceNm > 500 ? 100 : 50;
    const numWaypoints = Math.max(
      2,
      Math.ceil(totalDistanceNm / waypointInterval),
    );

    const waypoints: Waypoint[] = [];
    let cumulativeDistance = 0;

    for (let i = 0; i <= numWaypoints; i++) {
      const fraction = i / numWaypoints;

      if (i === 0) {
        // Start waypoint
        waypoints.push({
          lat: start.lat,
          lon: start.lon,
          distance: 0,
          bearing: initialBearing,
          name: "Departure",
        });
      } else if (i === numWaypoints) {
        // End waypoint
        const lastWp = waypoints[waypoints.length - 1];
        const distFromPrev = this.calculateDistance(lastWp, end);
        waypoints.push({
          lat: end.lat,
          lon: end.lon,
          distance: totalDistanceNm,
          distanceFromPrevious: distFromPrev,
          bearing: this.calculateBearing(lastWp, end),
          name: "Arrival",
        });
      } else {
        // Intermediate waypoint
        const intermediatePoint = this.interpolateGreatCircle(
          start,
          end,
          fraction,
        );

        const segmentDistance = this.calculateDistance(
          waypoints[waypoints.length - 1],
          intermediatePoint,
        );

        cumulativeDistance += segmentDistance;

        waypoints.push({
          lat: intermediatePoint.lat,
          lon: intermediatePoint.lon,
          distance: cumulativeDistance,
          distanceFromPrevious: segmentDistance,
          bearing: this.calculateBearing(
            waypoints[waypoints.length - 1],
            intermediatePoint,
          ),
          name: `WP${i}`,
        });
      }
    }

    // Calculate ETAs based on speed and caller-supplied departure time
    const estimatedDuration = totalDistanceNm / speed; // hours

    waypoints.forEach((wp) => {
      const hoursToWaypoint = wp.distance / speed;
      wp.eta = new Date(departureTime.getTime() + hoursToWaypoint * 3600000);
    });

    this.logger.info(
      {
        totalDistance: totalDistanceNm.toFixed(1),
        waypoints: waypoints.length,
        duration: estimatedDuration.toFixed(1),
      },
      "Great circle route calculated",
    );

    return {
      waypoints,
      totalDistance: totalDistanceNm,
      estimatedDuration,
      type: "great_circle",
    };
  }

  /**
   * Calculate Rhumb Line Route (constant bearing)
   * Easier to follow but longer distance
   *
   * SAFETY CRITICAL: Validates all inputs to prevent navigation errors
   */
  calculateRhumbLine(
    start: LatLon,
    end: LatLon,
    speed: number = 5, // knots
    departureTime: Date = new Date(),
  ): Route {
    // SAFETY: Validate inputs before calculating route
    this.validateInputs(start, end, speed);

    this.logger.info({ start, end }, "Calculating rhumb line route");

    // TRUE loxodrome (constant-bearing) distance and bearing.
    // Unlike a geodesic, a rhumb line crosses every meridian at the same angle;
    // it is longer than the great circle but simpler to steer. Computing it
    // honestly is what makes the great-circle vs rhumb-line comparison in
    // calculateOptimalRoute meaningful.
    const { distanceNm: totalDistanceNm, bearing } =
      this.rhumbDistanceAndBearing(start, end);

    // For rhumb line, bearing is constant along the whole track
    const waypointInterval = totalDistanceNm > 500 ? 100 : 50;
    const numWaypoints = Math.max(
      2,
      Math.ceil(totalDistanceNm / waypointInterval),
    );

    const waypoints: Waypoint[] = [];

    for (let i = 0; i <= numWaypoints; i++) {
      const fraction = i / numWaypoints;
      const distanceToWaypoint = totalDistanceNm * fraction;

      if (i === 0) {
        waypoints.push({
          lat: start.lat,
          lon: start.lon,
          distance: 0,
          bearing: bearing,
          name: "Departure",
        });
      } else if (i === numWaypoints) {
        const lastWp = waypoints[waypoints.length - 1];
        const distFromPrev = this.calculateDistance(lastWp, end);
        waypoints.push({
          lat: end.lat,
          lon: end.lon,
          distance: totalDistanceNm,
          distanceFromPrevious: distFromPrev,
          bearing: bearing,
          name: "Arrival",
        });
      } else {
        // Intermediate point along the loxodrome (constant bearing from start)
        const intermediatePoint = this.rhumbDestination(
          start,
          bearing,
          distanceToWaypoint,
        );

        const lastWp = waypoints[waypoints.length - 1];
        const distFromPrev = this.calculateDistance(lastWp, intermediatePoint);

        waypoints.push({
          lat: intermediatePoint.lat,
          lon: intermediatePoint.lon,
          distance: distanceToWaypoint,
          distanceFromPrevious: distFromPrev,
          bearing: bearing, // Constant for rhumb line
          name: `WP${i}`,
        });
      }
    }

    // Calculate ETAs from caller-supplied departure time
    const estimatedDuration = totalDistanceNm / speed;

    waypoints.forEach((wp) => {
      const hoursToWaypoint = wp.distance / speed;
      wp.eta = new Date(departureTime.getTime() + hoursToWaypoint * 3600000);
    });

    this.logger.info(
      {
        totalDistance: totalDistanceNm.toFixed(1),
        waypoints: waypoints.length,
        duration: estimatedDuration.toFixed(1),
        constantBearing: bearing,
      },
      "Rhumb line route calculated",
    );

    return {
      waypoints,
      totalDistance: totalDistanceNm,
      estimatedDuration,
      type: "rhumb_line",
    };
  }

  private static readonly EARTH_RADIUS_NM = 3440.065; // mean Earth radius in nautical miles

  private toRad(deg: number): number {
    return (deg * Math.PI) / 180;
  }

  private toDeg(rad: number): number {
    return (rad * 180) / Math.PI;
  }

  /**
   * TRUE rhumb-line (loxodrome) distance and constant bearing between two points.
   * Uses Mercator-stretched latitude (isometric latitude) so the track crosses
   * every meridian at the same angle. Returns distance in nautical miles and
   * bearing in degrees (0-360, true).
   */
  private rhumbDistanceAndBearing(
    start: LatLon,
    end: LatLon,
  ): { distanceNm: number; bearing: number } {
    const phi1 = this.toRad(start.lat);
    const phi2 = this.toRad(end.lat);
    const dPhi = phi2 - phi1;

    let dLon = this.toRad(end.lon - start.lon);
    // Take the shorter way round the antimeridian
    if (Math.abs(dLon) > Math.PI) {
      dLon = dLon > 0 ? dLon - 2 * Math.PI : dLon + 2 * Math.PI;
    }

    // Difference in Mercator-stretched (isometric) latitude
    const dPsi = Math.log(
      Math.tan(Math.PI / 4 + phi2 / 2) / Math.tan(Math.PI / 4 + phi1 / 2),
    );

    // East-west course component; guard against divide-by-zero near due E/W tracks
    const q = Math.abs(dPsi) > 1e-12 ? dPhi / dPsi : Math.cos(phi1);

    const angularDistance = Math.sqrt(dPhi * dPhi + q * q * dLon * dLon);
    const distanceNm = angularDistance * RoutingEngine.EARTH_RADIUS_NM;

    let bearing = this.toDeg(Math.atan2(dLon, dPsi));
    bearing = (bearing + 360) % 360;

    return { distanceNm, bearing };
  }

  /**
   * Point reached by steering a constant bearing (loxodrome) for a given
   * distance in nautical miles from a start point.
   */
  private rhumbDestination(
    start: LatLon,
    bearing: number,
    distanceNm: number,
  ): LatLon {
    const delta = distanceNm / RoutingEngine.EARTH_RADIUS_NM; // angular distance
    const theta = this.toRad(bearing);
    const phi1 = this.toRad(start.lat);
    const lambda1 = this.toRad(start.lon);

    const dPhi = delta * Math.cos(theta);
    let phi2 = phi1 + dPhi;

    // Guard against passing over a pole
    if (Math.abs(phi2) > Math.PI / 2) {
      phi2 = phi2 > 0 ? Math.PI - phi2 : -Math.PI - phi2;
    }

    const dPsi = Math.log(
      Math.tan(Math.PI / 4 + phi2 / 2) / Math.tan(Math.PI / 4 + phi1 / 2),
    );
    const q = Math.abs(dPsi) > 1e-12 ? dPhi / dPsi : Math.cos(phi1);

    const dLambda = (delta * Math.sin(theta)) / q;
    let lambda2 = lambda1 + dLambda;

    // Normalise longitude to [-180, 180]
    let lon = this.toDeg(lambda2);
    lon = ((lon + 540) % 360) - 180;

    return { lat: this.toDeg(phi2), lon };
  }

  /**
   * Calculate optimal route (chooses between great circle and rhumb line)
   */
  calculateOptimalRoute(
    start: LatLon,
    end: LatLon,
    speed: number = 5,
    departureTime: Date = new Date(),
  ): Route {
    const gcRoute = this.calculateGreatCircle(start, end, speed, departureTime);
    const rlRoute = this.calculateRhumbLine(start, end, speed, departureTime);

    // If difference is less than 5%, use rhumb line for simplicity
    const distanceDifference = Math.abs(
      gcRoute.totalDistance - rlRoute.totalDistance,
    );
    const percentDifference =
      (distanceDifference / gcRoute.totalDistance) * 100;

    if (percentDifference < 5) {
      this.logger.info(
        "Choosing rhumb line route (similar distance, simpler navigation)",
      );
      return rlRoute;
    } else {
      this.logger.info(
        `Choosing great circle route (${distanceDifference.toFixed(1)}nm shorter)`,
      );
      return gcRoute;
    }
  }

  /**
   * Interpolate point along great circle
   */
  private interpolateGreatCircle(
    start: LatLon,
    end: LatLon,
    fraction: number,
  ): LatLon {
    const distanceMeters = geolib.getDistance(
      { latitude: start.lat, longitude: start.lon },
      { latitude: end.lat, longitude: end.lon },
    );

    const bearing = geolib.getGreatCircleBearing(
      { latitude: start.lat, longitude: start.lon },
      { latitude: end.lat, longitude: end.lon },
    );

    const point = geolib.computeDestinationPoint(
      { latitude: start.lat, longitude: start.lon },
      distanceMeters * fraction,
      bearing,
    );

    return {
      lat: point.latitude,
      lon: point.longitude,
    };
  }

  /**
   * Calculate distance between two points in nautical miles
   *
   * SAFETY CRITICAL: Validates coordinates to prevent navigation errors
   */
  calculateDistance(point1: LatLon, point2: LatLon): number {
    // SAFETY: Validate coordinates
    this.validateCoordinate(point1, "point1");
    this.validateCoordinate(point2, "point2");

    const meters = geolib.getDistance(
      { latitude: point1.lat, longitude: point1.lon },
      { latitude: point2.lat, longitude: point2.lon },
    );
    return meters / 1852;
  }

  /**
   * SAFETY CRITICAL: Validate all route calculation inputs
   * Fails fast on invalid data to prevent navigation errors
   */
  private validateInputs(start: LatLon, end: LatLon, speed: number): void {
    this.validateCoordinate(start, "start");
    this.validateCoordinate(end, "end");

    if (speed <= 0 || !Number.isFinite(speed)) {
      throw new Error(
        `Invalid speed: ${speed}. Speed must be a positive number`,
      );
    }
  }

  /**
   * SAFETY CRITICAL: Validate a single coordinate point
   */
  private validateCoordinate(point: LatLon, name: string): void {
    if (!point) {
      throw new Error(`${name} coordinate is required`);
    }
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) {
      throw new Error(
        `Invalid ${name} coordinates: lat=${point.lat}, lon=${point.lon}. Coordinates must be finite numbers`,
      );
    }
    if (point.lat < -90 || point.lat > 90) {
      throw new Error(
        `Invalid ${name} latitude: ${point.lat}. Must be between -90 and 90`,
      );
    }
    if (point.lon < -180 || point.lon > 180) {
      throw new Error(
        `Invalid ${name} longitude: ${point.lon}. Must be between -180 and 180`,
      );
    }
  }

  /**
   * Calculate bearing between two points
   */
  calculateBearing(point1: LatLon, point2: LatLon): number {
    return geolib.getGreatCircleBearing(
      { latitude: point1.lat, longitude: point1.lon },
      { latitude: point2.lat, longitude: point2.lon },
    );
  }

  /**
   * Validate coordinates are within valid ranges
   * SAFETY CRITICAL: Throws on invalid coordinates to prevent navigation errors
   */
  validateCoordinates(lat: number, lon: number): void {
    if (lat < -90 || lat > 90) {
      throw new Error(`Invalid latitude: ${lat}. Must be between -90 and 90`);
    }
    if (lon < -180 || lon > 180) {
      throw new Error(
        `Invalid longitude: ${lon}. Must be between -180 and 180`,
      );
    }
  }

  /**
   * Format waypoint for display
   */
  formatWaypoint(wp: Waypoint): string {
    const latDir = wp.lat >= 0 ? "N" : "S";
    const lonDir = wp.lon >= 0 ? "E" : "W";

    return `${Math.abs(wp.lat).toFixed(4)}°${latDir}, ${Math.abs(wp.lon).toFixed(4)}°${lonDir}`;
  }
}
