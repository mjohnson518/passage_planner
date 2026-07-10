import type { PassagePlanningResponse } from "../../../lib/services/passagePlanningService";
import { isKnownPlanStatus } from "../../../lib/plan-status";

interface PlannerSafetyBannersProps {
  passagePlan: PassagePlanningResponse;
}

export function PlannerSafetyBanners({
  passagePlan,
}: PlannerSafetyBannersProps) {
  const routeFailure = passagePlan.routeFailure;
  return (
    <>
      {/* ROUTE_INFEASIBLE — highest-precedence status. Now rare: the router
          auto-adjusts routes to stay in navigable water, so this only fires
          for far-inland coordinates or an internal routing failure. The plan
          must never be used. */}
      {passagePlan.status === "ROUTE_INFEASIBLE" && (
        <div
          className="rounded-md border-2 border-destructive bg-destructive/5 px-5 py-4"
          role="alert"
          data-testid="planner-route-infeasible-banner"
        >
          <p className="font-bold text-destructive text-base uppercase tracking-wide mb-1">
            ⚠ Unable to compute a navigable route
          </p>
          <p className="text-destructive/80 text-sm mb-2">
            {routeFailure?.reason ||
              "The computed route crosses land and cannot be sailed as planned."}
          </p>
          <p className="text-destructive/80 text-sm mb-2">
            This usually means a coordinate is far inland or a temporary routing
            failure — verify positions and try again.
          </p>
          {routeFailure?.crossings && routeFailure.crossings.length > 0 && (
            <div className="text-destructive/80 text-sm mb-2">
              <p className="font-semibold mb-1">Land crossings detected:</p>
              <ul className="list-disc list-inside space-y-0.5">
                {routeFailure.crossings.map((crossing, idx) => (
                  <li key={`${crossing.label ?? "crossing"}-${idx}`}>
                    {crossing.label ?? "Unnamed location"}
                    {typeof crossing.lengthNm === "number"
                      ? ` — ${crossing.lengthNm.toFixed(1)} nm over land`
                      : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-destructive text-sm font-bold">
            Do not use this plan for navigation.
          </p>
        </div>
      )}

      {/* SAFETY_UNVERIFIED critical banner — shown when SafetyAgent failed */}
      {passagePlan.status === "SAFETY_UNVERIFIED" && (
        <div
          className="rounded-md border-2 border-destructive bg-destructive/5 px-5 py-4"
          role="alert"
        >
          <p className="font-bold text-destructive text-base uppercase tracking-wide mb-1">
            ⚠ Safety Checks Could Not Be Completed
          </p>
          <p className="text-destructive/80 text-sm">
            Automated safety verification failed for this passage plan.{" "}
            <strong>Manual verification is required before departure.</strong>{" "}
            Do not rely on this plan without independently checking all safety
            conditions against official nautical charts, NOAA marine forecasts,
            active NOTAMs, and current tidal information.
          </p>
        </div>
      )}

      {/* SAFETY_WARNING amber banner — shown when critical hazards detected */}
      {passagePlan.status === "SAFETY_WARNING" && (
        <div
          className="rounded-md border-2 border-warning bg-warning/5 px-5 py-4"
          role="alert"
        >
          <p className="font-bold text-warning text-base uppercase tracking-wide mb-1">
            ⚠ Safety Warnings Detected
          </p>
          <p className="text-warning/80 text-sm">
            Critical hazards were identified along this route. Review all safety
            warnings carefully.
            <strong>
              {" "}
              Do not depart without addressing every critical warning below.
            </strong>
          </p>
        </div>
      )}

      {/* COVERAGE_LIMITED banner — shown when route exits validated coverage region */}
      {(passagePlan.status === "COVERAGE_LIMITED" ||
        passagePlan.coverageDisclaimer) && (
        <div
          className="rounded-md border-2 border-warning bg-warning/5 px-5 py-4"
          role="alert"
          data-testid="planner-coverage-limited-banner"
        >
          <p className="font-bold text-warning text-base uppercase tracking-wide mb-1">
            ⚠ Coverage Limited
          </p>
          <p className="text-warning/80 text-sm mb-3">
            {passagePlan.coverageDisclaimer?.message ||
              "This passage extends outside Helmwise's validated coverage region. Treat the plan as advisory and verify with official sources before departure."}
          </p>
          {passagePlan.coverageDisclaimer?.gaps &&
            passagePlan.coverageDisclaimer.gaps.length > 0 && (
              <div className="text-warning/80 text-sm">
                <p className="font-semibold mb-1">Known gaps in this region:</p>
                <ul className="list-disc list-inside space-y-0.5">
                  {passagePlan.coverageDisclaimer.gaps.map((gap) => (
                    <li key={gap}>{gap}</li>
                  ))}
                </ul>
              </div>
            )}
        </div>
      )}

      {/* Exhaustiveness backstop — the server may ship a status this build
          doesn't know yet. An unknown non-OK status must NEVER render
          silently as if the plan were clean; show a default caution banner. */}
      {typeof passagePlan.status === "string" &&
        !isKnownPlanStatus(passagePlan.status) && (
          <div
            className="rounded-md border-2 border-warning bg-warning/5 px-5 py-4"
            role="alert"
            data-testid="planner-unknown-status-banner"
          >
            <p className="font-bold text-warning text-base uppercase tracking-wide mb-1">
              ⚠ Plan status: {passagePlan.status}
            </p>
            <p className="text-warning/80 text-sm">
              This plan carries a status this version of Helmwise does not
              recognize — review all warnings before use, and verify conditions
              against official sources before departure.
            </p>
          </div>
        )}
    </>
  );
}
