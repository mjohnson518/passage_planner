-- ============================================================================
-- 01 — Supabase `auth` stub for non-Supabase Postgres (local dev only)
--
-- Production runs on Supabase, which provides the `auth` schema, `auth.users`
-- table, and the `auth.uid()` helper used throughout RLS policies. A plain
-- Postgres container has none of these, so init.sql / the migrations would fail
-- at the first `REFERENCES auth.users(id)` or `auth.uid()`. This creates just
-- enough of that surface for the schema to build and RLS policies to compile.
--
-- NOTE: this is a DEV convenience only. RLS here is effectively permissive
-- because auth.uid() returns the value of the `app.current_user_id` GUC (unset
-- => NULL). Never rely on this container for production authz.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS auth;

CREATE TABLE IF NOT EXISTS auth.users (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  email TEXT UNIQUE,
  role TEXT DEFAULT 'authenticated',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Mirror of Supabase's auth.uid(): resolves the current request's user id.
-- Reads a session GUC so tests can impersonate a user via
-- `SET app.current_user_id = '<uuid>'`; returns NULL when unset.
CREATE OR REPLACE FUNCTION auth.uid()
RETURNS UUID AS $$
  SELECT NULLIF(current_setting('app.current_user_id', true), '')::uuid;
$$ LANGUAGE sql STABLE;
