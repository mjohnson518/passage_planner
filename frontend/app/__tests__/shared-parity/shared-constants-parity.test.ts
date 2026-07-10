/**
 * Shared-constants parity — drift guard.
 *
 * The frontend cannot import @passage-planner/shared at build time (Next
 * workspace constraint), so lib/plan-status.ts and lib/coverage.ts keep
 * hand-mirrored copies of shared constants. This test imports BOTH sides
 * (jest transforms the shared TS source directly) and fails CI the moment
 * either copy drifts — a silent status or coverage-box mismatch would make
 * the planner render safety state the orchestrator never asserted.
 */
import { PLAN_STATUS } from "../../../../shared/src/constants/safety-thresholds";
import { COVERAGE_REGIONS as SHARED_COVERAGE_REGIONS } from "../../../../shared/src/constants/coverage-regions";
import {
  PLAN_STATUS_VALUES,
  isKnownPlanStatus,
} from "../../../lib/plan-status";
import { COVERAGE_REGIONS as FRONTEND_COVERAGE_REGIONS } from "../../../lib/coverage";

describe("plan-status parity with shared PLAN_STATUS", () => {
  it("frontend PLAN_STATUS_VALUES covers exactly the shared PLAN_STATUS values", () => {
    const shared = Object.values(PLAN_STATUS).sort();
    const frontend = [...PLAN_STATUS_VALUES].sort();
    expect(frontend).toEqual(shared);
  });

  it("includes ROUTE_INFEASIBLE on both sides", () => {
    expect(PLAN_STATUS.ROUTE_INFEASIBLE).toBe("ROUTE_INFEASIBLE");
    expect(PLAN_STATUS_VALUES).toContain("ROUTE_INFEASIBLE");
  });

  it("isKnownPlanStatus accepts every shared value and rejects unknowns", () => {
    for (const value of Object.values(PLAN_STATUS)) {
      expect(isKnownPlanStatus(value)).toBe(true);
    }
    expect(isKnownPlanStatus("TOTALLY_BOGUS_STATUS")).toBe(false);
    expect(isKnownPlanStatus("")).toBe(false);
  });
});

describe("coverage-region parity with shared COVERAGE_REGIONS", () => {
  it("frontend coverage boxes match the shared boxes exactly", () => {
    // Deep structural equality: same regions, same names, same bounds, same
    // order. Any divergence means the pre-submit gate and the orchestrator's
    // COVERAGE_LIMITED status disagree about where coverage ends.
    expect(FRONTEND_COVERAGE_REGIONS).toEqual(SHARED_COVERAGE_REGIONS);
  });
});
