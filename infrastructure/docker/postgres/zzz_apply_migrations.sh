#!/bin/bash
# ============================================================================
# zzz — Apply incremental migrations 007-024 on first container init.
#
# The base seed (00-04) covers the pre-007 schema (profiles, vessels, passages,
# fleets, subscriptions, analytics). Every feature table added since — api_keys,
# anchorages, push_subscriptions, logbook_entries, vessel_maintenance, hazard
# feeds, etc. — lives only in infrastructure/postgres/migrations, which the
# compose file mounts read-only at /migrations. Without this runner a local
# container would be missing every table the orchestrator has queried since
# migration 006.
#
# Runs last (zzz_ prefix) so extensions, the auth stub, and the base schema all
# exist first. ON_ERROR_STOP aborts container init if any migration fails, which
# is exactly what we want to catch bootstrap regressions in CI.
# ============================================================================
set -euo pipefail

MIGRATIONS_DIR="/migrations"

if [ ! -d "$MIGRATIONS_DIR" ]; then
  echo "No $MIGRATIONS_DIR directory mounted; skipping incremental migrations."
  exit 0
fi

echo "Applying incremental migrations from $MIGRATIONS_DIR ..."
for f in $(ls "$MIGRATIONS_DIR"/*.sql | sort); do
  echo "  -> applying $(basename "$f")"
  psql -v ON_ERROR_STOP=1 \
    --username "$POSTGRES_USER" \
    --dbname "$POSTGRES_DB" \
    -f "$f"
done
echo "Incremental migrations applied."
