/**
 * Next.js instrumentation hook — server/edge Sentry bootstrap.
 * Only initializes Sentry when SENTRY_DSN is configured (production), so local
 * dev boots instantly without bundling the full OpenTelemetry/Sentry graph.
 */

export async function register() {
  if (process.env.NODE_ENV !== 'production' && !process.env.SENTRY_DSN) {
    return;
  }
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config');
  }
  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config');
  }
}

export async function onRequestError(...args: unknown[]) {
  if (process.env.NODE_ENV !== 'production' && !process.env.SENTRY_DSN) {
    return;
  }
  const { captureRequestError } = await import('@sentry/nextjs');
  return (captureRequestError as (...a: unknown[]) => unknown)(...args);
}
