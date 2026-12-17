#!/usr/bin/env node
/**
 * Automated PostgreSQL Migration Runner with schema_migrations ledger & SHA-256 checksums.
 * Usage: DATABASE_URL=postgres://... node scripts/run-migrations.mjs [--dry-run]
 */
import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', 'infrastructure', 'postgres', 'migrations');
const dryRun = process.argv.includes('--dry-run');

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('ERROR: DATABASE_URL environment variable is required.');
    process.exit(1);
  }

  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b, 'en'));

  const pool = new pg.Pool({ connectionString: databaseUrl });
  const client = await pool.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const appliedRes = await client.query(
      'SELECT version, checksum FROM public.schema_migrations'
    );
    const applied = new Map(appliedRes.rows.map((r) => [r.version, r.checksum]));

    let appliedCount = 0;
    for (const file of files) {
      const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');

      if (applied.has(file)) {
        if (applied.get(file) !== checksum) {
          console.warn(`[WARN] Checksum drift detected on already-applied migration: ${file}`);
        }
        continue;
      }

      if (dryRun) {
        console.log(`[DRY-RUN] Would apply: ${file} (${checksum.slice(0, 12)})`);
        continue;
      }

      console.log(`[APPLY] ${file}...`);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO public.schema_migrations (version, checksum) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
          [file, checksum]
        );
        await client.query('COMMIT');
        appliedCount++;
        console.log(`[OK] ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        console.error(`[FAIL] Migration ${file} aborted:`, err);
        process.exit(1);
      }
    }

    // Post-migration safety verification: assert zero public tables lack RLS
    const rlsCheck = await client.query(`
      SELECT tablename FROM pg_tables
      WHERE schemaname = 'public'
        AND tablename NOT IN ('spatial_ref_sys', 'schema_migrations')
        AND NOT rowsecurity
      ORDER BY tablename;
    `);
    if (rlsCheck.rows.length > 0) {
      console.warn(
        '[RLS-AUDIT] Tables without RLS enabled:',
        rlsCheck.rows.map((r) => r.tablename).join(', ')
      );
    } else {
      console.log('[RLS-AUDIT] PASS — all public tables have Row-Level Security enabled.');
    }

    console.log(`Migration run complete. Applied ${appliedCount} new migration(s).`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
