/**
 * CSRF Protection Middleware
 *
 * Protects state-changing API routes using same-origin verification of the
 * Origin / Referer headers. A cross-site attacker cannot forge these headers
 * from a victim's browser, so a request whose Origin/Referer matches this
 * deployment's own origin (or a configured allowed origin) is trusted.
 *
 * This replaces the previous double-submit-cookie scheme: no frontend code
 * ever attached the x-csrf-token header, so every mutating request 403'd.
 * Same-origin verification needs no client-side token plumbing.
 *
 * This middleware runs on all API routes to protect against CSRF attacks.
 */

import { NextRequest, NextResponse } from 'next/server';

// Methods that require CSRF protection (state-changing operations)
const PROTECTED_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

// Additional allowed origins for CSRF validation (beyond the request's own
// origin, which is always trusted). Covers configured app URL + previews.
const getAllowedOrigins = (): string[] => {
  const origins: string[] = [];

  // Production origin
  if (process.env.NEXT_PUBLIC_APP_URL) {
    origins.push(process.env.NEXT_PUBLIC_APP_URL);
  }

  // Canonical production host
  origins.push('https://helmwise.co');

  // Vercel preview deployments
  if (process.env.VERCEL_URL) {
    origins.push(`https://${process.env.VERCEL_URL}`);
  }

  // Development
  if (process.env.NODE_ENV === 'development') {
    origins.push('http://localhost:3000');
    origins.push('http://localhost:3001');
    origins.push('http://127.0.0.1:3000');
  }

  return origins;
};

/**
 * Extract the origin (scheme://host[:port]) from an Origin or Referer value.
 * Returns null when the value is absent or unparseable.
 */
function toOrigin(value: string | null): string | null {
  if (!value) {
    return null;
  }
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * Validate that the request originates from the same origin as this
 * deployment (or a configured allowed origin). A forged cross-site request
 * cannot set a matching Origin/Referer header.
 */
function validateOrigin(request: NextRequest): boolean {
  const requestOrigin = toOrigin(request.nextUrl.origin);
  const origin = toOrigin(request.headers.get('origin'));
  const referer = toOrigin(request.headers.get('referer'));
  const source = origin ?? referer;

  const allowed = new Set(
    getAllowedOrigins()
      .map((o) => toOrigin(o))
      .filter((o): o is string => o !== null),
  );
  if (requestOrigin) {
    allowed.add(requestOrigin);
  }

  // In production, require a usable Origin/Referer for mutating requests.
  if (!source) {
    return process.env.NODE_ENV === 'development';
  }

  return allowed.has(source);
}

/**
 * Check if the request path is exempt from CSRF protection
 */
function isExemptPath(pathname: string): boolean {
  // Webhook endpoints are exempt (they use their own signature validation)
  const exemptPaths = [
    '/api/stripe/webhook',
    '/api/webhooks/',
  ];

  return exemptPaths.some((exempt) => pathname.startsWith(exempt));
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Only apply CSRF protection to API routes
  if (!pathname.startsWith('/api/')) {
    return NextResponse.next();
  }

  // Skip CSRF for exempt paths (webhooks, etc.)
  if (isExemptPath(pathname)) {
    return NextResponse.next();
  }

  // GET, HEAD, OPTIONS are safe methods - no CSRF check needed
  if (!PROTECTED_METHODS.includes(request.method)) {
    return NextResponse.next();
  }

  // For state-changing methods, verify the request is same-origin.
  // A cross-site attacker cannot forge a matching Origin/Referer header,
  // so this alone defends against CSRF with no client-side token plumbing.
  if (!validateOrigin(request)) {
    if (process.env.NODE_ENV !== 'production') {
      // SECURITY: Origin/referer kept out of prod logs — never surface raw
      // headers to shared log sinks; prod should rely on WAF/Sentry signals.
      // eslint-disable-next-line no-console
      console.warn('CSRF: Origin validation failed', {
        origin: request.headers.get('origin'),
        referer: request.headers.get('referer'),
        path: pathname,
      });
    }

    return NextResponse.json(
      { error: 'CSRF validation failed: Invalid origin' },
      { status: 403 }
    );
  }

  // CSRF validation passed
  return NextResponse.next();
}

export const config = {
  matcher: [
    // Match all API routes except static files
    '/api/:path*',
  ],
};
