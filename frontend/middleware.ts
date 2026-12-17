/**
 * Unified Next.js Middleware:
 *   1. Same-origin CSRF verification on mutating /api/* routes (exempting webhooks).
 *   2. @supabase/ssr session cookie refresh + server-side route protection for
 *      authenticated app routes (/planner, /dashboard, /passages, /vessels,
 *      /fleet, /account, /settings, /onboarding, /admin).
 */
import { createServerClient } from '@supabase/ssr';
import { NextRequest, NextResponse } from 'next/server';

const PROTECTED_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

const PROTECTED_APP_PREFIXES = [
  '/planner',
  '/dashboard',
  '/passages',
  '/vessels',
  '/fleet',
  '/account',
  '/settings',
  '/onboarding',
  '/admin',
];

const getAllowedOrigins = (): string[] => {
  const origins: string[] = [];
  if (process.env.NEXT_PUBLIC_APP_URL) {
    origins.push(process.env.NEXT_PUBLIC_APP_URL);
  }
  origins.push('https://helmwise.co');
  origins.push('https://www.helmwise.co');
  if (process.env.VERCEL_URL) {
    origins.push(`https://${process.env.VERCEL_URL}`);
  }
  if (process.env.NODE_ENV === 'development') {
    origins.push('http://localhost:3000');
    origins.push('http://localhost:3001');
    origins.push('http://127.0.0.1:3000');
  }
  return origins;
};

function toOrigin(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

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
  if (requestOrigin) allowed.add(requestOrigin);

  if (!source) {
    return process.env.NODE_ENV === 'development';
  }
  return allowed.has(source);
}

function isExemptPath(pathname: string): boolean {
  const exemptPaths = ['/api/stripe/webhook', '/api/webhooks/'];
  return exemptPaths.some((exempt) => pathname.startsWith(exempt));
}

function isProtectedAppPath(pathname: string): boolean {
  return PROTECTED_APP_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export async function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // 1. CSRF defense on mutating API routes
  if (pathname.startsWith('/api/')) {
    if (isExemptPath(pathname) || !PROTECTED_METHODS.includes(request.method)) {
      return NextResponse.next();
    }
    if (!validateOrigin(request)) {
      return NextResponse.json(
        { error: 'CSRF validation failed: Invalid origin' },
        { status: 403 },
      );
    }
    return NextResponse.next();
  }

  // 2. Supabase SSR cookie refresh & server-side route protection
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || supabaseUrl === 'NA' || !supabaseKey || supabaseKey === 'NA') {
    return NextResponse.next();
  }

  let response = NextResponse.next({
    request: { headers: request.headers },
  });

  const supabase = createServerClient(supabaseUrl, supabaseKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({
          request: { headers: request.headers },
        });
        cookiesToSet.forEach(({ name, value, options }) =>
          response.cookies.set(name, value, options),
        );
      },
    },
  });

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user && isProtectedAppPath(pathname)) {
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = '/login';
    loginUrl.searchParams.set('redirect', `${pathname}${search}`);
    return NextResponse.redirect(loginUrl);
  }

  return response;
}

export const config = {
  matcher: [
    '/api/:path*',
    '/planner/:path*',
    '/dashboard/:path*',
    '/passages/:path*',
    '/vessels/:path*',
    '/fleet/:path*',
    '/account/:path*',
    '/settings/:path*',
    '/onboarding/:path*',
    '/admin/:path*',
  ],
};
