import { createHash } from "crypto";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import pino, { Logger } from "pino";

/**
 * Navigable-water grid loader (nav-grid-v1 artifact).
 *
 * Loads the offline-built global land-fraction grid produced by
 * `scripts/build-nav-grid.mjs` plus its meta sidecar (dataset version,
 * sha256, maritime gateways). Loaded ONCE at module init — the artifact is
 * ~1 MB, so a synchronous read at startup is deliberate and cheap.
 *
 * Artifact format (little-endian, 16-byte header):
 *   offset  0  4 bytes  magic 'NAVG' (ASCII)
 *   offset  4  u8       format version = 1
 *   offset  5  u16      resolution in millidegrees = 250 (0.25 deg cells)
 *   offset  7  u16      width  = 1440 (longitude cells)
 *   offset  9  u16      height =  720 (latitude cells)
 *   offset 11  5 bytes  reserved (zero)
 *   offset 16  width*height u8 cells, row-major starting at lat -90,
 *              lon domain [-180, 180)
 *
 * Cell encoding: 0 = open water, 255 = fully land, 1..254 = mixed
 * (any water presence stays <= 254 so narrow straits remain passable).
 *
 * SAFETY: if the artifact is missing or corrupt we log an error and expose
 * `loaded: false`. The maritime router then reports failure and the agent
 * falls back to direct (pre-existing) routing — fail-open to OLD behavior,
 * never a crash and never routing on garbage data.
 */

export interface GatewayPortal {
  lat: number;
  lon: number;
}

export interface Gateway {
  key: string;
  name: string;
  kind: string;
  entrance: GatewayPortal;
  exit: GatewayPortal;
  maxDraftM: number | null;
  transitNm: number;
  notes?: string;
}

export interface NavGridData {
  loaded: boolean;
  width: number;
  height: number;
  /** Degrees per cell (grid is square-celled in degrees). */
  resolutionDeg: number;
  /** width*height cells, row-major from lat -90, lon -180. Empty when !loaded. */
  cells: Uint8Array;
  gateways: Gateway[];
  datasetVersion?: string;
}

/** Cells with landFraction >= this byte value are impassable to the router. */
export const BLOCKED_THRESHOLD = 250;

const MAGIC = "NAVG";
const FORMAT_VERSION = 1;
const HEADER_BYTES = 16;
const BIN_NAME = "nav-grid-v1.bin";
const META_NAME = "nav-grid-v1.meta.json";

const logger: Logger = pino({
  level: process.env.LOG_LEVEL || "info",
  name: "nav-grid",
});

/** An explicitly-unloaded grid (router treats this as "artifact unavailable"). */
export function emptyNavGrid(): NavGridData {
  return {
    loaded: false,
    width: 0,
    height: 0,
    resolutionDeg: 0,
    cells: new Uint8Array(0),
    gateways: [],
  };
}

function parseGateways(raw: unknown): Gateway[] {
  if (!Array.isArray(raw)) return [];
  const out: Gateway[] = [];
  for (const g of raw) {
    if (
      !g ||
      typeof g.key !== "string" ||
      !g.entrance ||
      !g.exit ||
      !Number.isFinite(g.entrance.lat) ||
      !Number.isFinite(g.entrance.lon) ||
      !Number.isFinite(g.exit.lat) ||
      !Number.isFinite(g.exit.lon) ||
      !Number.isFinite(g.transitNm)
    ) {
      logger.warn(
        { gateway: g?.key },
        "Skipping malformed gateway in nav-grid meta",
      );
      continue;
    }
    out.push({
      key: g.key,
      name: typeof g.name === "string" ? g.name : g.key,
      kind: typeof g.kind === "string" ? g.kind : "canal",
      entrance: { lat: g.entrance.lat, lon: g.entrance.lon },
      exit: { lat: g.exit.lat, lon: g.exit.lon },
      maxDraftM: Number.isFinite(g.maxDraftM) ? g.maxDraftM : null,
      transitNm: g.transitNm,
      notes: typeof g.notes === "string" ? g.notes : undefined,
    });
  }
  return out;
}

/**
 * Load and validate a nav-grid artifact from disk. Never throws — returns an
 * unloaded grid (loaded=false) on any validation failure so callers degrade
 * to direct routing rather than crashing the agent.
 */
export function loadNavGrid(binPath?: string, metaPath?: string): NavGridData {
  try {
    // ts-node/jest run from src/ (data alongside); the tsc build mirrors the
    // repo under dist/ and does NOT copy .bin assets, so fall back to the
    // package's src/data directory. Two dist depths exist:
    //  - agents/route/dist/agents/route/src  → 4 up to the repo root
    //  - orchestrator/dist/agents/route/src  → 5 up (the orchestrator's own
    //    tsc build compiles the agent into ITS dist tree; without this
    //    candidate the production orchestrator silently loses auto-avoid).
    const candidates = binPath
      ? [binPath]
      : [
          join(__dirname, "data", BIN_NAME),
          join(
            __dirname,
            "..",
            "..",
            "..",
            "..",
            "agents",
            "route",
            "src",
            "data",
            BIN_NAME,
          ),
          join(
            __dirname,
            "..",
            "..",
            "..",
            "..",
            "..",
            "agents",
            "route",
            "src",
            "data",
            BIN_NAME,
          ),
        ];
    const bin = candidates.find((p) => existsSync(p));
    if (!bin) {
      logger.error(
        { candidates },
        "nav-grid artifact not found — router disabled, direct routing only",
      );
      return emptyNavGrid();
    }
    const meta = metaPath ?? join(bin, "..", META_NAME);

    const buf = readFileSync(bin);
    if (buf.length < HEADER_BYTES || buf.toString("ascii", 0, 4) !== MAGIC) {
      logger.error(
        { bin },
        "nav-grid artifact has bad magic/size — router disabled",
      );
      return emptyNavGrid();
    }
    const version = buf.readUInt8(4);
    const resolutionMilliDeg = buf.readUInt16LE(5);
    const width = buf.readUInt16LE(7);
    const height = buf.readUInt16LE(9);
    if (
      version !== FORMAT_VERSION ||
      resolutionMilliDeg <= 0 ||
      width <= 0 ||
      height <= 0
    ) {
      logger.error(
        { bin, version, resolutionMilliDeg, width, height },
        "nav-grid header invalid — router disabled",
      );
      return emptyNavGrid();
    }
    if (buf.length !== HEADER_BYTES + width * height) {
      logger.error(
        { bin, expected: HEADER_BYTES + width * height, actual: buf.length },
        "nav-grid artifact truncated — router disabled",
      );
      return emptyNavGrid();
    }

    const metaJson = JSON.parse(readFileSync(meta, "utf8"));

    // Integrity: the meta sidecar carries the sha256 of the full artifact.
    // A silent partial-sync (e.g. iCloud dataless file) must not produce a
    // grid that routes boats across land.
    if (typeof metaJson.sha256 === "string" && metaJson.sha256.length === 64) {
      const actual = createHash("sha256").update(buf).digest("hex");
      if (actual !== metaJson.sha256) {
        logger.error(
          { bin, expected: metaJson.sha256, actual },
          "nav-grid sha256 mismatch — router disabled",
        );
        return emptyNavGrid();
      }
    }

    const cells = new Uint8Array(
      buf.buffer,
      buf.byteOffset + HEADER_BYTES,
      width * height,
    );
    const gateways = parseGateways(metaJson.gateways);

    const grid: NavGridData = {
      loaded: true,
      width,
      height,
      resolutionDeg: resolutionMilliDeg / 1000,
      cells,
      gateways,
      datasetVersion:
        typeof metaJson.datasetVersion === "string"
          ? metaJson.datasetVersion
          : undefined,
    };
    logger.info(
      {
        bin,
        width,
        height,
        resolutionDeg: grid.resolutionDeg,
        gateways: gateways.map((g) => g.key),
        datasetVersion: grid.datasetVersion,
      },
      "nav-grid artifact loaded",
    );
    return grid;
  } catch (error) {
    logger.error(
      { error },
      "Failed to load nav-grid artifact — router disabled, direct routing only",
    );
    return emptyNavGrid();
  }
}

/* ------------------------------------------------------------------ */
/* Grid geometry helpers (generic over a NavGridData — unit tests pass */
/* small synthetic grids; production uses the module-level `navGrid`). */
/* ------------------------------------------------------------------ */

export function latLonToCellOf(
  grid: NavGridData,
  lat: number,
  lon: number,
): { latIdx: number; lonIdx: number } {
  const latIdx = Math.min(
    grid.height - 1,
    Math.max(0, Math.floor((lat + 90) / grid.resolutionDeg)),
  );
  // Wrap longitude into [-180, 180) first so e.g. 181 maps to -179's cell.
  const wrapped = (((lon + 180) % 360) + 360) % 360; // [0, 360)
  const lonIdx = Math.min(
    grid.width - 1,
    Math.floor(wrapped / grid.resolutionDeg),
  );
  return { latIdx, lonIdx };
}

export function cellCenterOf(
  grid: NavGridData,
  latIdx: number,
  lonIdx: number,
): { lat: number; lon: number } {
  return {
    lat: -90 + (latIdx + 0.5) * grid.resolutionDeg,
    lon: -180 + (lonIdx + 0.5) * grid.resolutionDeg,
  };
}

/** Raw cell byte (0 water .. 255 land). Out-of-range latitude reads as fully land. */
export function landFractionOf(
  grid: NavGridData,
  latIdx: number,
  lonIdx: number,
): number {
  if (latIdx < 0 || latIdx >= grid.height) return 255;
  const i = ((lonIdx % grid.width) + grid.width) % grid.width;
  return grid.cells[latIdx * grid.width + i];
}

/* ------------------------------------------------------------------ */
/* Default module-level grid, loaded once at startup.                  */
/* ------------------------------------------------------------------ */

export const navGrid: NavGridData = loadNavGrid();

export function landFraction(latIdx: number, lonIdx: number): number {
  return landFractionOf(navGrid, latIdx, lonIdx);
}

export function latLonToCell(
  lat: number,
  lon: number,
): { latIdx: number; lonIdx: number } {
  return latLonToCellOf(navGrid, lat, lon);
}

export function cellCenter(
  latIdx: number,
  lonIdx: number,
): { lat: number; lon: number } {
  return cellCenterOf(navGrid, latIdx, lonIdx);
}

export function gateways(): Gateway[] {
  return navGrid.gateways;
}
