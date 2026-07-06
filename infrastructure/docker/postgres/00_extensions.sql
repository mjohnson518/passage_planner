-- ============================================================================
-- 00 — Extensions (runs first; local-dev / non-Supabase Postgres bootstrap)
--
-- Files in /docker-entrypoint-initdb.d execute in alphabetical order, so this
-- runs before any DDL that needs uuid_generate_v4(), PostGIS, or trigram
-- indexes. pg_cron is NOT shipped in the postgis/postgis image, so we attempt
-- it defensively and continue if unavailable (cron scheduling is a no-op for
-- local dev; see 02_init / 03_analytics).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "postgis";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- pg_cron is optional locally. Guard it so a missing extension does not abort
-- container initialization (the entrypoint runs psql with ON_ERROR_STOP).
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS "pg_cron";
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_cron unavailable in this image; scheduled jobs skipped for local dev';
END $$;
