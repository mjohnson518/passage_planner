/**
 * A user-authored intermediate waypoint in the planner form.
 *
 * `latitude`/`longitude` are set when the user picks a location from the
 * PortSelector dropdown (local fast-path or geocoder). A waypoint without
 * coordinates is an incomplete row — submit validation BLOCKS on it rather
 * than silently dropping it (silently dropping user waypoints was the exact
 * defect the waypoint editor replaced).
 */
export interface Waypoint {
  id: string;
  name: string;
  latitude?: number;
  longitude?: number;
}

export interface PlannerFormData {
  departure: string;
  destination: string;
  departureCoords: { latitude: number; longitude: number };
  destinationCoords: { latitude: number; longitude: number };
  departureDate: Date;
  /** Optional "HH:mm" (24h, local) departure time-of-day. When set it
   *  overrides the time carried on `departureDate`; when absent the date's
   *  own time components are used (the form default is `new Date()` — "now";
   *  a calendar pick yields local midnight). */
  departureTime?: string;
  boat: string;
  cruiseSpeed: number;
  maxSpeed: number;
  draft: number;
  fuelCapacity: number;
  fuelRate: number;
  waterCapacity: number;
  crewSize: number;
  checklist: Record<string, boolean>;
  waypoints: Waypoint[];
}
