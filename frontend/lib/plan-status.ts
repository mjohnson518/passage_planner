/**
 * Plan-status codes — frontend mirror of `PLAN_STATUS` in
 * shared/src/constants/safety-thresholds.ts.
 *
 * Local copy because the workspace build blocks importing
 * @passage-planner/shared directly from the frontend (same constraint as
 * lib/coverage.ts). Drift is guarded: the jest parity test at
 * app/__tests__/shared-parity/shared-constants-parity.test.ts imports BOTH
 * modules and fails CI if this list stops matching the shared enum exactly.
 *
 * Precedence — the server assigns exactly one status; highest severity wins:
 *   ROUTE_INFEASIBLE > SAFETY_UNVERIFIED > SAFETY_WARNING > COVERAGE_LIMITED > OK
 *
 * ROUTE_INFEASIBLE — the computed route is not navigable as planned (e.g. it
 * crosses land beyond headland-clip tolerance). The plan must never be
 * presented as usable for navigation.
 */
export const PLAN_STATUS_VALUES = [
  "OK",
  "SAFETY_UNVERIFIED",
  "SAFETY_WARNING",
  "COVERAGE_LIMITED",
  "ROUTE_INFEASIBLE",
] as const;

export type PlanStatus = (typeof PLAN_STATUS_VALUES)[number];

/**
 * Runtime guard for statuses arriving over the wire. The server may ship a
 * status this build doesn't know yet — callers must treat unknown values as
 * "review before use", never as OK (see PlannerSafetyBanners default branch).
 */
export function isKnownPlanStatus(status: string): status is PlanStatus {
  return (PLAN_STATUS_VALUES as readonly string[]).includes(status);
}
