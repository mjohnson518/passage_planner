# Deploying Helmwise to Cloudflare (Workers + Containers)

Helmwise has been migrated off Railway to **Cloudflare Workers + Cloudflare Containers**, deployed as a single edge-routed application using the official Cloudflare CLI (`cf`).

## Architecture on Cloudflare

```
helmwise.co (Cloudflare Edge Gateway Worker — cloudflare/gateway/src/index.ts)
 ├── /api/*, /ws, /health, /ready  ──▶ OrchestratorContainer (Durable Object Container :8080)
 │     • Express + OpenRouter 5-Agent AI Squad + Deterministic Safety Kernel
 │     • Maritime A* Routing + nav-grid-v1.bin + worker_threads + pdfkit
 └── /* (App Router, SSR, Assets)  ──▶ FrontendContainer (Durable Object Container :3000)
       • Next.js 15 Standalone + @supabase/ssr Cookie Auth + PWA
```

- **Zero Railway services** (`railway-frontend.toml`, `railway-orchestrator.toml`, and `nixpacks.toml` are retired).
- **Single origin (`helmwise.co`)**: Eliminates cross-origin cookie/CORS issues and lets the PWA Service Worker cache `/api/passage-planning/analyze` directly.
- **Built-in observability**: `observability.enabled: true` and `observability.traces.enabled: true` in `cloudflare.config.ts` capture structured JSON logs and distributed traces across the Worker and Durable Object containers automatically.

## Prerequisites

1. Install & authenticate Cloudflare CLI (`cf`):
   ```bash
   cf --version
   cf auth login
   cf auth whoami
   ```
2. Ensure Docker (or OrbStack/Colima) is running locally when building container images, OR deploy from GitHub Actions with `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`.

## First-Time Deployment

1. **Apply PostgreSQL migrations & load coastlines:**
   ```bash
   DATABASE_URL="postgres://..." npm run db:migrate
   DATABASE_URL="postgres://..." node scripts/load-land-polygons.mjs
   ```
2. **Prepare runtime secrets file (never commit `.env.cloudflare`!):**
   Create `.env.cloudflare` containing:
   - `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`
   - `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `SUPABASE_JWT_SECRET`
   - `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - `OPENROUTER_API_KEY` (plus optional `OPENROUTER_MODEL_*` overrides)
   - `OPEN_METEO_API_KEY`, `NOAA_API_KEY`
   - `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_*_PRICE_ID`
   - `RESEND_API_KEY`, `SENTRY_DSN`, `API_KEY_SECRET`, `VAPID_*`
3. **Install gateway dev plugin & deploy to Cloudflare:**
   ```bash
   cd passage-planner/cloudflare/gateway
   npm install
   cf deploy --secrets-file ../../.env.cloudflare
   ```
   _(Or run `npm run cf:deploy:dry` from `passage-planner/` to validate the bundle without uploading.)_
4. **Attach custom domain `helmwise.co`:**
   In Cloudflare Dashboard → Workers & Pages → `helmwise` → Settings → Domains & Routes → Add `helmwise.co` and `www.helmwise.co`.
5. **Stream live production logs:**
   ```bash
   npx wrangler tail helmwise
   ```

## GitHub Actions CI/CD

Push to `main` runs type-checks, builds, tests, and automatically deploys to Cloudflare when `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets are set.
