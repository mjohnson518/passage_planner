# Helmwise

**Neuro-symbolic multi-agent AI passage planning for safer sailing.**

Helmwise combines deterministic, fail-closed maritime engines (land-avoidance routing, vertical-datum depth checks, MetOcean/tidal analysis, and safety invariants) with OpenRouter-powered specialized AI agents that interpret multi-model forecasts, audit compound risks, and produce plain-English skipper briefings.

> **Important Navigation Notice:** Helmwise is a passage-planning decision support tool — **NOT FOR PRIMARY NAVIGATION**. Always verify waypoints, depths, vertical datums, tides, and hazards against official hydrographic charts and current Notices to Mariners (SOLAS Ch. V Reg. 34).

🌐 **Web:** [helmwise.co](https://helmwise.co)

## Features

- **Intelligent Route Planning** — AI agents analyze weather, tides, currents, and hazards
- **Global Coverage** — NOAA inside US waters; Open-Meteo (GFS/ICON/ECMWF) everywhere else, with region-aware automatic provider selection
- **Real-Time Marine Data** — NOAA forecasts, NDBC buoy waves, NOAA + Open-Meteo modelled tides, multi-model wind/wave aggregation
- **Global Geocoding** — Search any port or marina worldwide; Open-Meteo (GeoNames) + Nominatim fallback, both with circuit-breaker isolation
- **Safety-Critical Architecture** — Non-negotiable margins: 20% keel clearance, 20% weather buffer, 30% fuel/water reserve
- **SAFETY_UNVERIFIED Status** — Plans blocked with a prominent warning when safety checks cannot be completed
- **Piracy / Anti-Shipping Awareness** — NGA ASAM incidents queried per route via PostGIS spatial functions; degrades safely with audit-logged "data unavailable" warning
- **Zod-Validated External Data** — All NOAA/NDBC API responses schema-validated before use in navigation decisions
- **Save & Revisit Passages** — Plans persist per user with full route, weather, and safety analysis
- **Fleet Management** — Multi-vessel tracking with crew collaboration (Pro tier)
- **PWA Support** — Installable, offline-capable progressive web app

## Architecture

```
Frontend (Next.js 14, App Router)
        ↓ HTTP / Socket.IO
Orchestrator (Express.js, port 8080) — in-process agent registry
        ├─→ WeatherAgent   (GlobalWeatherService: NOAA → Open-Meteo + NDBC buoys + GRIB wind/wave)
        ├─→ TidalAgent     (NOAA CO-OPS → Open-Meteo modelled-tide fallback)
        ├─→ RouteAgent     (geolib great-circle / rhumb-line / optimal)
        ├─→ SafetyAgent    (restricted areas, depth checks, NOAA NAV warnings, piracy zones)
        ├─→ PortAgent      (96 ports: US, Caribbean, EU, Med, UK, AU/NZ, SE Asia, Pacific, ZA, CA)
        └─→ GeocodingService (Open-Meteo / Nominatim, behind /api/geocode)
        ↓
PostgreSQL/Supabase (PostGIS, RLS) + Redis/Upstash (cache, sessions, saved passages)
```

## Quick Start

```bash
# Clone and install
git clone https://github.com/mjohnson518/passage_planner.git
cd passage-planner && npm install

# Configure environment
cp .env.example .env
# Edit .env with your API keys

# Start services
npm run docker:up
npm run dev
```

**Local URLs:**

- App: http://localhost:3000
- API: http://localhost:8080

## Safety Design

Helmwise treats safety as a first-class constraint, not a feature. Key design decisions:

| Concern              | Implementation                                                        |
| -------------------- | --------------------------------------------------------------------- |
| Stale weather data   | Rejected if >1 hour old (`WEATHER_REJECT_AGE_MS`)                     |
| Stale tidal data     | Rejected if >24 hours old (`TIDAL_REJECT_AGE_MS`)                     |
| Safety check failure | Plan marked `SAFETY_UNVERIFIED`; red banner shown; export blocked     |
| Fuel/water reserves  | 30% buffer enforced; critical warning if vessel capacity insufficient |
| Route duration       | 20% weather delay buffer applied to all calculated durations          |
| Restricted areas     | Distance-adaptive sampling (1 point/nm, min 50) to catch small zones  |
| External API data    | Zod schema validation at every API boundary before use                |
| Auth bypass          | `SKIP_AUTH=true` causes immediate `process.exit(1)` in production     |

All safety thresholds live in `shared/src/constants/safety-thresholds.ts` — the single source of truth across all agents.

## Pricing (Hybrid Model)

| Tier                      | Price               | Passages      | Forecast   | Highlights                                                                   |
| ------------------------- | ------------------- | ------------- | ---------- | ---------------------------------------------------------------------------- |
| **Harbor (Free)**         | $0                  | 2 / month     | 3 days     | Fail-closed safety kernel, coastal routing, basic GPX export                 |
| **Voyage Pass (Credits)** | $15 (3) / $39 (10)  | Pay-as-you-go | 10 days    | Full 5-agent AI briefing + multi-model routing per passage (no subscription) |
| **Offshore Cruiser**      | $149/yr or $19/mo   | Unlimited     | 10–16 days | All 5 AI agents, weather/polar routing, offline cockpit packets, 3 vessels   |
| **Pro Skipper & Fleet**   | $79/mo + $19/vessel | Unlimited     | 16 days    | Multi-vessel fleet, crew certs, sat-comm tracking, governed REST API         |
| **Enterprise**            | Custom              | Unlimited     | 16 days    | Unlimited fleets, SSO, custom safety policies, white-label briefings         |

Entitlements are enforced server-side from `shared/src/plans.ts` via `EntitlementService`.

## Tech Stack

- **Frontend:** Next.js 14 (App Router), TypeScript, Tailwind CSS, Socket.IO client, Zustand, Leaflet + OpenSeaMap nautical overlay, Sonner toasts
- **Backend:** Node.js, Express, Socket.IO. Agents implement MCP tool schemas so they _can_ run as standalone stdio MCP servers, but in production they're instantiated in-process by `SimpleOrchestrator` — no JSON-RPC at runtime.
- **Auth:** Supabase (`@supabase/ssr`), JWT (HS256), httpOnly-ready cookies
- **Database:** PostgreSQL + PostGIS (Supabase), RLS on all user tables
- **Cache & sessions:** Redis (Upstash), `ioredis` client with exponential-backoff retry
- **Payments:** Stripe (webhook idempotency via `subscription_events` table, customer portal, top-up packs)
- **Email:** Resend (CAN-SPAM compliant, List-Unsubscribe headers, audit-logged sends)
- **Resilience:** Opossum circuit breakers around every outbound provider (NOAA, Open-Meteo, NDBC, Nominatim); fail-loud refresh of forecasts >1h old
- **Observability:** Pino structured logging with secret redaction, Sentry error tracking on both frontend and orchestrator

## Security & Safety Controls

- Row-Level Security (`ENABLE` + `FORCE ROW LEVEL SECURITY`) across public user, billing, fleet, and safety tables (`028_overhaul_rls_and_security_lockdown.sql`)
- Trigger-protected privileged columns on `profiles` preventing client self-promotion
- All system/hazard/coastline write policies strictly scoped `TO service_role`
- Unified `@supabase/ssr` httpOnly cookie session + same-origin BFF proxy with server-side Bearer forwarding
- Security headers (Helmet CSP, HSTS, `X-Frame-Options`, `nosniff`, `Referrer-Policy`) on both Next.js and Express
- Tiered, fail-closed Redis rate limiting + JWT verification required at startup in production
- API keys stored as HMAC-SHA256 hashes with server-enforced tier caps

## Deployment

See [docs/PRODUCTION_DEPLOYMENT.md](docs/PRODUCTION_DEPLOYMENT.md) for complete deployment instructions including:

- Environment variables and API keys
- Database migrations
- Infrastructure setup
- Pre-launch checklist

**Required Services:**

- Supabase (auth + database)
- Redis (Upstash recommended)
- Stripe (payments)
- Resend (email)

**External Data Providers (no API key required for any of these):**

- NOAA Weather API (US coverage; primary inside US waters)
- Open-Meteo Weather / Marine API (global coverage; primary outside US, fallback inside)
- NDBC Buoy Data (US wave observations)
- NOAA CO-OPS (US tidal stations)
- Nominatim / Open-Meteo Geocoding (place-name → coordinates, worldwide)
- NGA ASAM (piracy / anti-shipping incidents, worldwide)

Optional: set `NOAA_API_KEY` for higher NOAA rate limits — without it the orchestrator falls back to anonymous quotas, which are enough for development.

## Development

```bash
# Run tests
npm test

# Build for production
npm run build

# Type checking
npm run type-check

# Single workspace test
cd agents/weather && npm test -- --testPathPattern="index"
```

**Test Coverage Requirements:**

- Overall: ≥85%
- Safety-critical paths (`agents/safety/`, `agents/weather/`, `agents/route/`, `agents/tidal/`): ≥90%

## Project Structure

```
passage-planner/
├── frontend/               # Next.js 14 App Router web app
│   ├── app/
│   │   ├── planner/        # Main passage planning interface
│   │   ├── contexts/       # Socket.IO, Auth contexts
│   │   └── components/     # UI components (legal, map, etc.)
│   └── Dockerfile          # Multi-stage production build
├── orchestrator/           # MCP orchestrator + Express API
│   ├── src/
│   │   ├── SimpleOrchestrator.ts  # Main orchestration logic
│   │   ├── server.ts              # Express routes, auth, rate limiting
│   │   └── services/              # Email, AgentManager, PassagePlanner
│   └── Dockerfile          # Multi-stage production build
├── agents/                 # Specialized MCP agents
│   ├── weather/            # NOAA + Open-Meteo + NDBC buoys + GRIB
│   ├── tidal/              # Tidal predictions
│   ├── safety/             # Hazard detection, restricted areas, piracy zones (NGA ASAM)
│   ├── route/              # Route optimization (great-circle / rhumb-line / optimal)
│   └── port/               # Port database (96 ports, global)
├── shared/                 # Shared across all workspaces
│   ├── src/constants/      # Safety thresholds (single source of truth)
│   ├── src/types/          # Zod schemas + TypeScript types
│   ├── src/services/       # NOAA, NDBC, Auth, CacheManager
│   └── src/middleware/     # Input validation, security headers
├── infrastructure/         # Docker Compose, PostgreSQL migrations
└── docs/                   # Deployment and testing guides
```

## Contributing

1. Fork the repository
2. Create a feature branch
3. Write tests — safety-critical paths require ≥90% coverage
4. Submit a pull request

## License

MIT License - see [LICENSE](LICENSE)

## Support

- **Free:** GitHub Issues
- **Premium:** support@helmwise.co
- **Pro:** Priority support with SLA

---

Built with the [Model Context Protocol](https://modelcontextprotocol.io) by Anthropic
