-- ============================================================================
-- Widen safety_audit_logs.action CHECK for out-of-coverage auditing
--
-- The safety agent's audit logger (agents/safety/src/utils/audit-logger.ts)
-- records action = 'out_of_coverage_request' whenever a passage extends
-- outside Helmwise's validated coverage region (SafetyAuditLog union in
-- shared/src/types/safety.ts), but the CHECK constraint created in migration
-- 010 only allowed the original six actions. Every out-of-coverage audit
-- insert therefore failed with 23514 and the audit trail silently lost those
-- rows — a direct violation of the "never suppress safety errors — log to
-- audit trail" requirement. Verified live 2026-07-10 (stint-5 probes V2-V6).
-- ============================================================================

ALTER TABLE safety_audit_logs
    DROP CONSTRAINT IF EXISTS safety_audit_logs_action_check;

ALTER TABLE safety_audit_logs
    ADD CONSTRAINT safety_audit_logs_action_check CHECK (action IN (
        'route_analyzed',
        'warning_generated',
        'override_applied',
        'hazard_detected',
        'recommendation_made',
        'data_source_used',
        'out_of_coverage_request'
    ));
