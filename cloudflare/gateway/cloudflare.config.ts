/**
 * Helmwise — Unified Cloudflare Workers + Containers Deployment Configuration
 *
 * Replaces Railway (`railway-frontend.toml` + `railway-orchestrator.toml`) with
 * a single Cloudflare Edge Gateway Worker routing:
 *   - Backend API, AI Multi-Agent Squad, WebSockets & Webhooks → OrchestratorContainer (:8080)
 *   - Next.js 15 App Router Frontend & SSR Auth Middleware     → FrontendContainer (:3000)
 *
 * Deploy with Cloudflare CLI (`cf`):
 *   cd cloudflare/gateway && cf deploy --secrets-file ../../.env.cloudflare
 */
import { bindings, defineConfig, defineContainer, exports, triggers } from 'cf/config';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };

const orchestratorContainer = defineContainer({
  name: 'helmwise-orchestrator',
  image: {
    dockerfile: '../../orchestrator/Dockerfile',
    buildContext: '../..',
  },
  instanceType: 'standard-1',
  maxInstances: 4,
});

const frontendContainer = defineContainer({
  name: 'helmwise-frontend',
  image: {
    dockerfile: '../../frontend/Dockerfile',
    buildContext: '../..',
    buildVars: {
      NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL || 'https://helmwise.co',
      ...(process.env.NEXT_PUBLIC_SUPABASE_URL
        ? { NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL }
        : {}),
      ...(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
        ? { NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY }
        : {}),
    },
  },
  instanceType: 'basic',
  maxInstances: 4,
});

export default defineConfig({
  worker: {
    name: 'helmwise',
    entrypoint,
    compatibilityDate: '2026-12-17',
    compatibilityFlags: ['nodejs_compat'],
    domains: ['helmwise.co', 'www.helmwise.co'],
    observability: {
      enabled: true,
      traces: {
        enabled: true,
      },
    },
    triggers: [triggers.scheduled({ schedule: '0 */6 * * *' })],
    exports: {
      OrchestratorContainer: exports.durableObject({
        storage: 'sqlite',
        container: orchestratorContainer,
      }),
      FrontendContainer: exports.durableObject({
        storage: 'sqlite',
        container: frontendContainer,
      }),
    },
    env: {
      ORCHESTRATOR_CONTAINER: bindings.durableObject({
        worker: 'helmwise',
        exportName: 'OrchestratorContainer',
      }),
      FRONTEND_CONTAINER: bindings.durableObject({
        worker: 'helmwise',
        exportName: 'FrontendContainer',
      }),
      APP_URL: bindings.text('https://helmwise.co'),
      ORCHESTRATOR_POOL_SIZE: bindings.text('2'),
      FRONTEND_POOL_SIZE: bindings.text('2'),
    },
  },
  containers: [orchestratorContainer, frontendContainer],
});
