/**
 * Helmwise Cloudflare Edge Gateway Worker + Durable Object Container Classes
 *
 * Uses Cloudflare's Durable Object Container runtime API (`ctx.container`) to
 * run both the Node.js Express/AI Orchestrator (`:8080`) and the Next.js 15
 * Standalone Frontend (`:3000`) on Cloudflare's global network — zero Railway
 * infrastructure, single origin, zero CORS friction, full Workers Logs & Traces.
 */
import { DurableObject } from 'cloudflare:workers';

export interface GatewayEnv {
  ORCHESTRATOR_CONTAINER: DurableObjectNamespace<OrchestratorContainer>;
  FRONTEND_CONTAINER: DurableObjectNamespace<FrontendContainer>;
  APP_URL?: string;
  ORCHESTRATOR_POOL_SIZE?: string;
  FRONTEND_POOL_SIZE?: string;

  // Runtime secrets (injected via `cf deploy --secrets-file` or `npx wrangler secret put --name helmwise`)
  DATABASE_URL?: string;
  REDIS_URL?: string;
  JWT_SECRET?: string;
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_KEY?: string;
  SUPABASE_JWT_SECRET?: string;
  NEXT_PUBLIC_SUPABASE_URL?: string;
  NEXT_PUBLIC_SUPABASE_ANON_KEY?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_MODEL_COORDINATOR?: string;
  OPENROUTER_MODEL_METOCEAN?: string;
  OPENROUTER_MODEL_TIDAL?: string;
  OPENROUTER_MODEL_SAFETY?: string;
  OPENROUTER_MODEL_LOGISTICS?: string;
  OPEN_METEO_API_KEY?: string;
  NOAA_API_KEY?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PREMIUM_MONTHLY_PRICE_ID?: string;
  STRIPE_PREMIUM_YEARLY_PRICE_ID?: string;
  STRIPE_PRO_MONTHLY_PRICE_ID?: string;
  STRIPE_PRO_YEARLY_PRICE_ID?: string;
  STRIPE_CREDITS_3_PRICE_ID?: string;
  STRIPE_CREDITS_10_PRICE_ID?: string;
  STRIPE_FOUNDING_COUPON_ID?: string;
  RESEND_API_KEY?: string;
  SENTRY_DSN?: string;
  API_KEY_SECRET?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

const ORCHESTRATOR_PORT = 8080;
const FRONTEND_PORT = 3000;
const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes warm window

/**
 * Paths routed directly at the Cloudflare edge to the Orchestrator container.
 * Everything else goes to the Next.js 15 Frontend container.
 */
const ORCHESTRATOR_PREFIXES = [
  '/health',
  '/ready',
  '/ws',
  '/api/plan',
  '/api/passage-planning',
  '/api/entitlements',
  '/api/ai/',
  '/api/subscription/',
  '/api/stripe/webhook',
  '/api/founding-member/',
  '/api/fleet',
  '/api/vessels',
  '/api/passages',
  '/api/profile',
  '/api/account/',
  '/api/float-plan-contacts',
  '/api/anchorages',
  '/api/sat-comm',
  '/api/share',
  '/api/geocode',
  '/api/push/',
  '/api/usage/',
  '/api/user/',
  '/api/admin/',
  '/api/agents/',
];

function isOrchestratorPath(pathname: string): boolean {
  return ORCHESTRATOR_PREFIXES.some((prefix) =>
    prefix.endsWith('/')
      ? pathname.startsWith(prefix)
      : pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

function collectDefinedEnv(entries: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(entries)) {
    if (typeof v === 'string' && v.length > 0) {
      out[k] = v;
    }
  }
  return out;
}

abstract class ManagedHttpContainer extends DurableObject<GatewayEnv> {
  protected abstract readonly port: number;
  protected abstract readonly readinessPath: string;
  protected abstract readonly label: string;

  private starting: Promise<void> | undefined;
  private monitoring: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: GatewayEnv) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
      this.observeExit();
    }
  }

  protected abstract buildContainerEnv(): Record<string, string>;

  private async ensureReady(): Promise<void> {
    if (this.starting) {
      return this.starting;
    }
    this.starting = this.startAndWait().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async startAndWait(): Promise<void> {
    const container = this.ctx.container;
    if (!container) {
      throw new Error(`Container runtime binding unavailable for ${this.label}`);
    }

    if (!container.running) {
      container.start({
        enableInternet: true,
        env: this.buildContainerEnv(),
      });
    }
    this.observeExit();
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

    const tcpPort = container.getTcpPort(this.port);
    let lastError: unknown;
    for (let attempt = 0; attempt < 90; attempt++) {
      try {
        const probe = await tcpPort.fetch(`http://container${this.readinessPath}`, {
          signal: AbortSignal.timeout(1500),
        });
        await probe.body?.cancel();
        if (probe.status < 500) {
          return;
        }
        lastError = new Error(`Readiness probe returned HTTP ${probe.status}`);
      } catch (err) {
        lastError = err;
      }
      await scheduler.wait(250);
    }

    throw new Error(`${this.label} container did not become ready on port ${this.port}`, {
      cause: lastError,
    });
  }

  private observeExit(): void {
    const container = this.ctx.container;
    if (!container || this.monitoring) return;
    this.monitoring = container
      .monitor()
      .then(() => {
        console.log(JSON.stringify({ event: 'container_exit', container: this.label }));
      })
      .catch((error) => {
        console.error(
          JSON.stringify({
            event: 'container_error',
            container: this.label,
            error: String(error),
          }),
        );
      })
      .finally(() => {
        this.monitoring = undefined;
      });
    this.ctx.waitUntil(this.monitoring);
  }

  async fetch(request: Request): Promise<Response> {
    await this.ensureReady();
    const container = this.ctx.container!;
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

    // Cloudflare Containers tcpPort.fetch() requires plain http:// URLs
    // (TLS is terminated at the edge; internal container transport is already isolated).
    const incomingUrl = new URL(request.url);
    const forwardUrl = new URL(request.url);
    forwardUrl.protocol = 'http:';

    const headers = new Headers(request.headers);
    if (!headers.has('x-forwarded-proto')) {
      headers.set('x-forwarded-proto', incomingUrl.protocol.replace(':', ''));
    }
    if (!headers.has('x-forwarded-host')) {
      headers.set('x-forwarded-host', incomingUrl.host);
    }

    const forwardRequest = new Request(forwardUrl.toString(), {
      method: request.method,
      headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      redirect: 'manual',
    });

    return container.getTcpPort(this.port).fetch(forwardRequest);
  }
}

export class OrchestratorContainer extends ManagedHttpContainer {
  protected readonly port = ORCHESTRATOR_PORT;
  protected readonly readinessPath = '/ready';
  protected readonly label = 'helmwise-orchestrator';

  protected buildContainerEnv(): Record<string, string> {
    const e = this.env;
    return collectDefinedEnv({
      NODE_ENV: 'production',
      PORT: String(ORCHESTRATOR_PORT),
      NEXT_PUBLIC_APP_URL: e.APP_URL || 'https://helmwise.co',
      DATABASE_URL: e.DATABASE_URL,
      REDIS_URL: e.REDIS_URL,
      JWT_SECRET: e.JWT_SECRET,
      SUPABASE_URL: e.SUPABASE_URL || e.NEXT_PUBLIC_SUPABASE_URL,
      SUPABASE_SERVICE_KEY: e.SUPABASE_SERVICE_KEY,
      SUPABASE_JWT_SECRET: e.SUPABASE_JWT_SECRET,
      OPENROUTER_API_KEY: e.OPENROUTER_API_KEY,
      OPENROUTER_MODEL_COORDINATOR: e.OPENROUTER_MODEL_COORDINATOR,
      OPENROUTER_MODEL_METOCEAN: e.OPENROUTER_MODEL_METOCEAN,
      OPENROUTER_MODEL_TIDAL: e.OPENROUTER_MODEL_TIDAL,
      OPENROUTER_MODEL_SAFETY: e.OPENROUTER_MODEL_SAFETY,
      OPENROUTER_MODEL_LOGISTICS: e.OPENROUTER_MODEL_LOGISTICS,
      OPEN_METEO_API_KEY: e.OPEN_METEO_API_KEY,
      NOAA_API_KEY: e.NOAA_API_KEY,
      STRIPE_SECRET_KEY: e.STRIPE_SECRET_KEY,
      STRIPE_WEBHOOK_SECRET: e.STRIPE_WEBHOOK_SECRET,
      STRIPE_PREMIUM_MONTHLY_PRICE_ID: e.STRIPE_PREMIUM_MONTHLY_PRICE_ID,
      STRIPE_PREMIUM_YEARLY_PRICE_ID: e.STRIPE_PREMIUM_YEARLY_PRICE_ID,
      STRIPE_PRO_MONTHLY_PRICE_ID: e.STRIPE_PRO_MONTHLY_PRICE_ID,
      STRIPE_PRO_YEARLY_PRICE_ID: e.STRIPE_PRO_YEARLY_PRICE_ID,
      STRIPE_CREDITS_3_PRICE_ID: e.STRIPE_CREDITS_3_PRICE_ID,
      STRIPE_CREDITS_10_PRICE_ID: e.STRIPE_CREDITS_10_PRICE_ID,
      STRIPE_FOUNDING_COUPON_ID: e.STRIPE_FOUNDING_COUPON_ID,
      RESEND_API_KEY: e.RESEND_API_KEY,
      SENTRY_DSN: e.SENTRY_DSN,
      API_KEY_SECRET: e.API_KEY_SECRET,
      VAPID_PUBLIC_KEY: e.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: e.VAPID_PRIVATE_KEY,
      VAPID_SUBJECT: e.VAPID_SUBJECT,
    });
  }
}

export class FrontendContainer extends ManagedHttpContainer {
  protected readonly port = FRONTEND_PORT;
  protected readonly readinessPath = '/';
  protected readonly label = 'helmwise-frontend';

  protected buildContainerEnv(): Record<string, string> {
    const e = this.env;
    const appUrl = e.APP_URL || 'https://helmwise.co';
    return collectDefinedEnv({
      NODE_ENV: 'production',
      PORT: String(FRONTEND_PORT),
      HOSTNAME: '0.0.0.0',
      NEXT_PUBLIC_APP_URL: appUrl,
      ORCHESTRATOR_URL: appUrl,
      NEXT_PUBLIC_ORCHESTRATOR_URL: appUrl,
      NEXT_PUBLIC_SUPABASE_URL: e.NEXT_PUBLIC_SUPABASE_URL || e.SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: e.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      SENTRY_DSN: e.SENTRY_DSN,
    });
  }
}

function pickShard(poolSizeRaw: string | undefined, request: Request): string {
  const poolSize = Math.max(1, Math.min(4, Number(poolSizeRaw || '2') || 2));
  // Keep WebSockets and webhooks pinned to primary instance-0; distribute HTTP
  // requests across warm container instances.
  if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
    return 'v2-instance-0';
  }
  const cfRay = request.headers.get('cf-ray') || '';
  const hash = cfRay.split('').reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 0);
  return `v2-instance-${hash % poolSize}`;
}

function toInternalHttpRequest(request: Request): Request {
  const incomingUrl = new URL(request.url);
  const forwardUrl = new URL(request.url);
  forwardUrl.protocol = 'http:';

  const headers = new Headers(request.headers);
  if (!headers.has('x-forwarded-proto')) {
    headers.set('x-forwarded-proto', incomingUrl.protocol.replace(':', ''));
  }
  if (!headers.has('x-forwarded-host')) {
    headers.set('x-forwarded-host', incomingUrl.host);
  }

  return new Request(forwardUrl.toString(), {
    method: request.method,
    headers,
    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
    redirect: 'manual',
  });
}

export default {
  async fetch(request: Request, env: GatewayEnv): Promise<Response> {
    const url = new URL(request.url);
    const forwarded = toInternalHttpRequest(request);

    // Route API, AI multi-agent endpoints, WebSockets & health checks straight to Orchestrator
    if (isOrchestratorPath(url.pathname)) {
      const shard = pickShard(env.ORCHESTRATOR_POOL_SIZE, request);
      const stub = env.ORCHESTRATOR_CONTAINER.getByName(shard);
      return stub.fetch(forwarded);
    }

    // Route web application & SSR pages to Next.js 15 Frontend container
    const shard = pickShard(env.FRONTEND_POOL_SIZE, request);
    const stub = env.FRONTEND_CONTAINER.getByName(shard);
    return stub.fetch(forwarded);
  },

  async scheduled(
    _controller: ScheduledController,
    env: GatewayEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    // Keep primary orchestrator warm and verify safety/data health every 6 hours
    ctx.waitUntil(
      env.ORCHESTRATOR_CONTAINER.getByName('v2-instance-0')
        .fetch(new Request('http://helmwise.co/health'))
        .then((res) => res.body?.cancel())
        .catch((err) => {
          console.error(JSON.stringify({ event: 'scheduled_health_failed', error: String(err) }));
        }),
    );
  },
};
