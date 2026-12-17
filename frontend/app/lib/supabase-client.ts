import { createBrowserClient } from '@supabase/ssr';
import { logger } from './logger';

type BrowserSupabaseClient = ReturnType<typeof createBrowserClient>;

// Create a cookie-backed @supabase/ssr browser client so sessions stay
// synchronized across Browser, Next.js Middleware, Server Components, and
// /auth/callback PKCE exchanges (no localStorage/cookie split-brain).
function createClient(): BrowserSupabaseClient | null {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || supabaseUrl === 'NA' || !supabaseKey || supabaseKey === 'NA') {
    return null;
  }

  try {
    return createBrowserClient(supabaseUrl, supabaseKey);
  } catch (error) {
    logger.error('Failed to create Supabase SSR browser client', {
      error: String(error),
    });
    return null;
  }
}

let supabaseInstance: BrowserSupabaseClient | null = null;

export function getSupabase(): BrowserSupabaseClient | null {
  if (supabaseInstance === null) {
    supabaseInstance = createClient();
  }
  return supabaseInstance;
}

export function isSupabaseConfigured(): boolean {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  return !!(supabaseUrl && supabaseUrl !== 'NA' && supabaseKey && supabaseKey !== 'NA');
}
