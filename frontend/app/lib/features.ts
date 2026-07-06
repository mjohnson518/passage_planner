/**
 * Feature flags for incomplete frontend features.
 *
 * Defaults OFF so broken UI never ships to users. Enable per-feature
 * via NEXT_PUBLIC_FEATURE_* env vars during staged rollouts.
 *
 * The source of truth for whether a feature is fully wired end-to-end
 * lives in this file; update defaults as backends land.
 */

function on(raw: string | undefined): boolean {
  return raw === "1" || raw === "true";
}

// NOTE: each flag MUST reference its env var with a STATIC literal string.
// Next.js only inlines NEXT_PUBLIC_* vars into the client bundle for static
// property access (`process.env.NEXT_PUBLIC_FEATURE_X`). A computed lookup
// like `process.env[`NEXT_PUBLIC_FEATURE_${name}`]` resolves to undefined in
// the browser, so every flag was permanently false client-side.
export const features = {
  /** Fleet create/invite/manage flow — backend endpoints stubbed as of 2026-04. */
  fleet: on(process.env.NEXT_PUBLIC_FEATURE_FLEET),
  /** Crew invitation via email — backend TODO. */
  crewInvite: on(process.env.NEXT_PUBLIC_FEATURE_CREW_INVITE),
  /** Passage GPX/KML/CSV/PDF export — @ts-nocheck on export libs; unverified. */
  exportPassage: on(process.env.NEXT_PUBLIC_FEATURE_EXPORT_PASSAGE),
  /** Single-passage delete — wired to DELETE /api/passages/:id; default off until smoke-tested. */
  passageDelete: on(process.env.NEXT_PUBLIC_FEATURE_PASSAGE_DELETE),
  /** Multi-passage bulk export (GPX) — wired to POST /api/passages/export/bulk; default off until smoke-tested. */
  bulkExport: on(process.env.NEXT_PUBLIC_FEATURE_BULK_EXPORT),
  /** NOAA weather radar/forecast overlay on the route map — tile layer unwired. */
  weatherOverlay: on(process.env.NEXT_PUBLIC_FEATURE_WEATHER_OVERLAY),
  /** Weather page CSV/PDF export — wired to nothing. */
  weatherExport: on(process.env.NEXT_PUBLIC_FEATURE_WEATHER_EXPORT),
  /** WebSocket-based agent health dashboard — placeholder only. */
  agentMonitoring: on(process.env.NEXT_PUBLIC_FEATURE_AGENT_MONITORING),
};

export type FeatureKey = keyof typeof features;
