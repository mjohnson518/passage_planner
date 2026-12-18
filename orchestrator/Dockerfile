# Orchestrator — multi-stage build from monorepo root
# Stage 1: builder (installs devDeps + compiles TypeScript)
FROM node:22-alpine AS builder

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

# Install ALL deps (devDeps needed for tsc build step)
RUN npm ci

# Copy root tsconfig (shared and orchestrator extend it)
COPY tsconfig.json ./

# Copy all source
COPY shared/ ./shared/
COPY orchestrator/ ./orchestrator/
COPY agents/ ./agents/

# Fail build if critical maritime nav-grid artifact is missing
RUN test -s /app/agents/route/src/data/nav-grid-v1.bin && test -s /app/agents/route/src/data/nav-grid-v1.meta.json

# Build shared first, then orchestrator
RUN npm run build:shared && npm run build --workspace=@passage-planner/orchestrator

# ── Stage 2: runner (production-only, non-root) ─────────────────────────────
FROM node:22-alpine AS runner

ENV NODE_ENV=production

RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 helmwise

WORKDIR /app

# Copy package manifests for production install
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

# Install production dependencies for root + backend workspaces only (excludes frontend/Next.js/SWC
# so the Cloudflare Container image stays slim and pushes cleanly without registry timeouts).
RUN npm ci --omit=dev --ignore-scripts \
    --include-workspace-root \
    --workspace=@passage-planner/shared \
    --workspace=@passage-planner/orchestrator \
    --workspace=@passage-planner/base-agent \
    --workspace=@passage-planner/weather-agent \
    --workspace=@passage-planner/tidal-agent \
    --workspace=@passage-planner/route-agent \
    --workspace=@passage-planner/safety-agent \
    --workspace=@passage-planner/port-agent \
    && npm cache clean --force

# Copy compiled output and verified nav-grid artifact from builder stage
COPY --from=builder --chown=helmwise:nodejs /app/shared/dist ./shared/dist
COPY --from=builder --chown=helmwise:nodejs /app/orchestrator/dist ./orchestrator/dist
COPY --from=builder --chown=helmwise:nodejs /app/agents ./agents

# Ensure workspace symlinks & read permissions for non-root helmwise user (macOS iCloud copies 0600 files),
# then fail-fast verify nav-grid + @passage-planner/shared resolution as the runtime user!
RUN mkdir -p /app/node_modules/@passage-planner && \
    ln -sfn /app/shared /app/node_modules/@passage-planner/shared && \
    ln -sfn /app/agents/base /app/node_modules/@passage-planner/base-agent && \
    ln -sfn /app/agents/weather /app/node_modules/@passage-planner/weather-agent && \
    ln -sfn /app/agents/tidal /app/node_modules/@passage-planner/tidal-agent && \
    ln -sfn /app/agents/route /app/node_modules/@passage-planner/route-agent && \
    ln -sfn /app/agents/safety /app/node_modules/@passage-planner/safety-agent && \
    ln -sfn /app/agents/port /app/node_modules/@passage-planner/port-agent && \
    chmod -R a+rX /app/package.json /app/shared /app/orchestrator /app/agents && \
    test -s /app/agents/route/src/data/nav-grid-v1.bin && \
    test -s /app/agents/route/src/data/nav-grid-v1.meta.json

USER helmwise

# Fail-fast verify runtime user can load @passage-planner/shared (and all its runtime deps like stripe)
RUN node -e "require('@passage-planner/shared'); console.log('shared loaded OK')"

EXPOSE 8080

CMD ["node", "orchestrator/dist/orchestrator/src/index.js"]
