# Frontend — multi-stage build from monorepo root
# Stage 1: builder (installs devDeps + compiles Next.js standalone)
FROM node:22-alpine AS builder

ENV NEXT_TELEMETRY_DISABLED=1

ARG NEXT_PUBLIC_SUPABASE_URL=""
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY=""
ARG NEXT_PUBLIC_APP_URL="https://helmwise.co"
ENV NEXT_PUBLIC_SUPABASE_URL=$NEXT_PUBLIC_SUPABASE_URL
ENV NEXT_PUBLIC_SUPABASE_ANON_KEY=$NEXT_PUBLIC_SUPABASE_ANON_KEY
ENV NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL

WORKDIR /app

# Copy package manifests for all workspaces (enables layer caching)
COPY package*.json ./
COPY shared/package*.json ./shared/
COPY orchestrator/package*.json ./orchestrator/
COPY agents/base/package*.json ./agents/base/
COPY agents/weather/package*.json ./agents/weather/
COPY agents/tidal/package*.json ./agents/tidal/
COPY agents/route/package*.json ./agents/route/
COPY agents/safety/package*.json ./agents/safety/
COPY agents/port/package*.json ./agents/port/
COPY frontend/package*.json ./frontend/

# Install ALL deps (devDeps needed for Next.js build: tailwind, postcss, etc.)
RUN npm ci

# Copy root tsconfig (shared extends it)
COPY tsconfig.json ./

# Copy source
COPY shared/ ./shared/
COPY frontend/ ./frontend/

# Build shared first, then frontend (Next.js standalone output rooted at frontend/)
RUN npm run build:shared && npm run build --workspace=passage-planner-frontend

# ── Stage 2: runner (production-only, non-root) ─────────────────────────────
FROM node:22-alpine AS runner

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV HOSTNAME="0.0.0.0"
ENV PORT="3000"

WORKDIR /app

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# Copy Next.js standalone output (outputFileTracingRoot = monorepo root -> traces hoisted node_modules)
COPY --from=builder --chown=nextjs:nodejs /app/frontend/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/frontend/.next/static ./frontend/.next/static
COPY --from=builder --chown=nextjs:nodejs /app/frontend/public ./frontend/public

# Fail-fast verify critical Next.js runtime module resolves before shipping container
RUN node -e "require.resolve('styled-jsx/package.json', { paths: ['/app/frontend', '/app'] })"

USER nextjs

EXPOSE 3000

CMD ["node", "frontend/server.js"]
