/**
 * Shared authenticated fetch helper.
 *
 * Attaches the current Supabase session access token as a
 * `Authorization: Bearer <token>` header and sends cookies with the request
 * (`credentials: 'include'`) so the orchestrator's `verifyAuthAndGetUserId`
 * can authenticate the caller via either the bearer token or the
 * `auth_token` httpOnly cookie.
 *
 * Feature code should route authenticated same-origin API calls through
 * `authedFetch` instead of calling `fetch` directly, so auth headers and
 * cookies are applied consistently.
 */

import { getSupabase } from "./supabase-client";

/**
 * Resolve the current Supabase access token, or null when unauthenticated /
 * unconfigured. Never throws — an auth lookup failure degrades to an
 * unauthenticated request rather than blocking the call.
 */
export async function getAccessToken(): Promise<string | null> {
  try {
    const supabase = getSupabase();
    if (!supabase) {
      return null;
    }
    const {
      data: { session },
    } = await supabase.auth.getSession();
    return session?.access_token ?? null;
  } catch {
    return null;
  }
}

/**
 * fetch() wrapper that adds the Supabase bearer token and credentials.
 *
 * @param path Request URL or path (relative paths hit the same origin and are
 *             proxied to the orchestrator by next.config.js rewrites).
 * @param init Standard fetch RequestInit; any headers provided are preserved.
 */
export async function authedFetch(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const token = await getAccessToken();

  const headers = new Headers(init.headers);
  if (token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }

  return fetch(path, {
    ...init,
    headers,
    credentials: init.credentials ?? "include",
  });
}
