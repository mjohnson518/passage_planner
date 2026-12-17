/**
 * Unified Supabase SSR Auth Callback Handler
 * Handles OAuth (Google, Apple), Magic Links, Email Verification, and Password
 * Recovery PKCE code exchange using @supabase/ssr cookie sessions.
 */
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { NextRequest, NextResponse } from 'next/server';
import { serverLogger } from '../../lib/server-logger';

export const runtime = 'edge';

function sanitizeNextPath(raw: string | null): string {
  if (!raw) return '/planner';
  // Allow only relative same-origin paths (prevent open redirects like //evil.com)
  if (raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\')) {
    return raw;
  }
  return '/planner';
}

// oxlint-disable-next-line react-doctor/nextjs-no-side-effect-in-get-handler
export async function GET(request: NextRequest) {
  const requestUrl = new URL(request.url);
  const code = requestUrl.searchParams.get('code');
  const nextPath = sanitizeNextPath(requestUrl.searchParams.get('next'));
  const error = requestUrl.searchParams.get('error');
  const error_description = requestUrl.searchParams.get('error_description');

  if (error) {
    serverLogger.error('Auth callback error', { error, error_description });
    return NextResponse.redirect(
      `${requestUrl.origin}/login?error=${encodeURIComponent(error_description || error)}`,
    );
  }

  if (code) {
    try {
      const cookieStore = await cookies();
      const supabase = createServerClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
        {
          cookies: {
            getAll() {
              return cookieStore.getAll();
            },
            setAll(cookiesToSet) {
              cookiesToSet.forEach(({ name, value, options }) =>
                cookieStore.set(name, value, options),
              );
            },
          },
        },
      );

      const { error: sessionError } = await supabase.auth.exchangeCodeForSession(code);

      if (sessionError) {
        serverLogger.error('Session exchange error', {
          error: sessionError.message,
        });
        return NextResponse.redirect(
          `${requestUrl.origin}/login?error=${encodeURIComponent(sessionError.message)}`,
        );
      }

      return NextResponse.redirect(`${requestUrl.origin}${nextPath}`);
    } catch (err: any) {
      serverLogger.error('Auth callback exception', { error: String(err) });
      return NextResponse.redirect(
        `${requestUrl.origin}/login?error=${encodeURIComponent('Authentication failed. Please try again.')}`,
      );
    }
  }

  return NextResponse.redirect(`${requestUrl.origin}/login`);
}
