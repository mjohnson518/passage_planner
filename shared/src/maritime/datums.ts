/**
 * Strict Vertical Datum & Unit Algebra for Maritime Under-Keel Clearance (UKC)
 *
 * Life-safety invariant: NEVER add a tidal height referenced to one vertical
 * datum (e.g. MLLW) to a bathymetry sounding referenced to a different datum
 * (e.g. MSL or LAT) without a verified station datum offset. When datums do
 * not match and no conversion offset is available, return `verifiable: false`
 * so downstream safety checks fail closed (`depth_unverified`).
 */

export type VerticalDatum = 'MLLW' | 'MLW' | 'LAT' | 'MSL' | 'MHW' | 'UNKNOWN';
export type DepthUnit = 'm' | 'ft';

export const FEET_PER_METER = 3.280839895013123;
export const METERS_PER_FOOT = 0.3048;

export function metersToFeet(meters: number): number {
  return meters * FEET_PER_METER;
}

export function feetToMeters(feet: number): number {
  return feet * METERS_PER_FOOT;
}

export function normalizeDatum(raw?: string | null): VerticalDatum {
  if (!raw) return 'UNKNOWN';
  const upper = raw.trim().toUpperCase();
  if (
    upper === 'MLLW' ||
    upper === 'MLW' ||
    upper === 'LAT' ||
    upper === 'MSL' ||
    upper === 'MHW'
  ) {
    return upper;
  }
  return 'UNKNOWN';
}

export function toMeters(
  value: number,
  unit: DepthUnit | 'metric' | 'english' | 'meters' | 'feet',
): number {
  if (unit === 'm' || unit === 'metric' || unit === 'meters') return value;
  return feetToMeters(value);
}

export interface DepthTideReconciliationInput {
  chartedDepth: number;
  chartedDepthUnit: DepthUnit;
  soundingDatum: VerticalDatum;
  tidalHeight: number;
  tidalHeightUnit: DepthUnit;
  tideDatum: VerticalDatum;
  /**
   * Optional verified offset (soundingDatum - tideDatum) in meters.
   * Example: If sounding is MSL and tide is MLLW, NOAA CO-OPS publishes
   * (MSL - MLLW) > 0; subtracting it converts an MSL sounding down to MLLW
   * before adding the MLLW tide height.
   */
  soundingMinusTideDatumOffsetMeters?: number;
}

export type DepthTideReconciliationResult =
  | {
      verifiable: true;
      actualDepthMeters: number;
      actualDepthFeet: number;
      datumAdjustmentMeters: number;
      datumAdjustmentFeet: number;
      effectiveDatum: VerticalDatum;
      datumPair: string;
    }
  | {
      verifiable: false;
      reason: 'datum_mismatch' | 'unknown_datum' | 'non_finite_input';
      soundingDatum: VerticalDatum;
      tideDatum: VerticalDatum;
      datumPair: string;
      message: string;
    };

/**
 * Reconcile charted bathymetry and tidal height into verified total water depth.
 * Fails closed when vertical datums disagree and no verified offset exists.
 */
export function reconcileDepthAndTide(
  input: DepthTideReconciliationInput,
): DepthTideReconciliationResult {
  const {
    chartedDepth,
    chartedDepthUnit,
    soundingDatum,
    tidalHeight,
    tidalHeightUnit,
    tideDatum,
    soundingMinusTideDatumOffsetMeters,
  } = input;

  const datumPair = `sounding:${soundingDatum}/tide:${tideDatum}`;

  if (!Number.isFinite(chartedDepth) || !Number.isFinite(tidalHeight)) {
    return {
      verifiable: false,
      reason: 'non_finite_input',
      soundingDatum,
      tideDatum,
      datumPair,
      message: 'Non-finite depth or tidal height cannot be used for under-keel clearance.',
    };
  }

  if (soundingDatum === 'UNKNOWN' || tideDatum === 'UNKNOWN') {
    return {
      verifiable: false,
      reason: 'unknown_datum',
      soundingDatum,
      tideDatum,
      datumPair,
      message: `Vertical datum is unknown (${datumPair}); under-keel clearance cannot be verified. Check official charts.`,
    };
  }

  const depthM = toMeters(chartedDepth, chartedDepthUnit);
  const tideM = toMeters(tidalHeight, tidalHeightUnit);

  if (soundingDatum === tideDatum) {
    const actualDepthMeters = depthM + tideM;
    return {
      verifiable: true,
      actualDepthMeters,
      actualDepthFeet: metersToFeet(actualDepthMeters),
      datumAdjustmentMeters: 0,
      datumAdjustmentFeet: 0,
      effectiveDatum: soundingDatum,
      datumPair,
    };
  }

  if (
    typeof soundingMinusTideDatumOffsetMeters === 'number' &&
    Number.isFinite(soundingMinusTideDatumOffsetMeters)
  ) {
    // Convert sounding from soundingDatum to tideDatum by subtracting (soundingDatum - tideDatum)
    const datumAdjustmentMeters = -soundingMinusTideDatumOffsetMeters;
    const actualDepthMeters = depthM + datumAdjustmentMeters + tideM;
    return {
      verifiable: true,
      actualDepthMeters,
      actualDepthFeet: metersToFeet(actualDepthMeters),
      datumAdjustmentMeters,
      datumAdjustmentFeet: metersToFeet(datumAdjustmentMeters),
      effectiveDatum: tideDatum,
      datumPair,
    };
  }

  return {
    verifiable: false,
    reason: 'datum_mismatch',
    soundingDatum,
    tideDatum,
    datumPair,
    message: `Vertical datum mismatch (${datumPair}) without verified conversion offset — refusing to add incompatible datums (risk of overstating water depth). Verify UKC against official hydrographic charts.`,
  };
}
