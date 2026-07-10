import type { RouteAdjustment } from "../../../lib/services/passagePlanningService";

interface RouteAdjustmentNoteProps {
  adjustment: RouteAdjustment;
}

/**
 * INFO-tier note shown when the router automatically adjusted the requested
 * route to stay in navigable water (rounded a headland, threaded a canal,
 * snapped an endpoint to water). Deliberately blue/informational — the
 * adjusted route IS the plan, so this must never read as a warning.
 */
export function RouteAdjustmentNote({ adjustment }: RouteAdjustmentNoteProps) {
  const { addedWaypoints, addedNm, snapped, note } = adjustment;
  const usedGateways = adjustment.usedGateways ?? [];

  const addedNmText = Number.isFinite(addedNm)
    ? ` (+${addedNm.toFixed(1)} nm vs direct)`
    : "";
  const headline =
    addedWaypoints > 0
      ? `Route automatically adjusted to stay in navigable water — ${addedWaypoints} waypoint${
          addedWaypoints === 1 ? "" : "s"
        } added${addedNmText}`
      : "Route automatically adjusted to stay in navigable water.";

  return (
    <div
      className="rounded-md border border-blue-500/30 bg-blue-500/10 px-5 py-4"
      role="status"
      data-testid="route-adjustment-note"
    >
      <p className="font-semibold text-blue-600 text-sm mb-1">ⓘ {headline}</p>
      {usedGateways.length > 0 && (
        <ul className="list-disc list-inside text-blue-600/90 text-sm space-y-0.5 mb-1">
          {usedGateways.map((gateway) => (
            <li key={gateway}>
              Transits the {gateway} — pilotage/booking required.
            </li>
          ))}
        </ul>
      )}
      {snapped && (
        <p className="text-blue-600/90 text-sm">
          Departure/destination moved to nearest navigable water — verify final
          harbor approach on official charts.
        </p>
      )}
      {note && note.trim() !== "" && note !== headline && (
        <p className="text-muted-foreground text-xs mt-1.5">{note}</p>
      )}
    </div>
  );
}
