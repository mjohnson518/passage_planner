'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  ReactNode,
} from 'react';
import { User, Session } from '@supabase/supabase-js';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { getSupabase } from '../lib/supabase-client';

interface AuthContextType {
  user: User | null;
  session: Session | null;
  loading: boolean;
  signUp: (
    email: string,
    password: string,
    fullName?: string,
  ) => Promise<{ needsEmailVerification: boolean }>;
  signIn: (email: string, password: string) => Promise<void>;
  signInWithMagicLink: (email: string, redirectTo?: string) => Promise<void>;
  signOut: () => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
  updatePassword: (newPassword: string) => Promise<void>;
  updateProfile: (data: Record<string, unknown>) => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

interface AuthState {
  user: User | null;
  session: Session | null;
  loading: boolean;
}

type AuthAction = { type: 'sessionResolved'; session: Session | null } | { type: 'loadingDone' };

const INITIAL_AUTH_STATE: AuthState = {
  user: null,
  session: null,
  loading: true,
};

function authReducer(state: AuthState, action: AuthAction): AuthState {
  switch (action.type) {
    case 'sessionResolved':
      return {
        user: action.session?.user ?? null,
        session: action.session,
        loading: false,
      };
    case 'loadingDone':
      return { ...state, loading: false };
    default:
      return state;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [{ user, session, loading }, dispatch] = useReducer(authReducer, INITIAL_AUTH_STATE);
  const { push } = useRouter();
  const supabase = getSupabase();

  useEffect(() => {
    if (!supabase) {
      dispatch({ type: 'loadingDone' });
      return;
    }

    supabase.auth
      .getSession()
      .then(({ data: { session } }: { data: { session: Session | null } }) => {
        dispatch({ type: 'sessionResolved', session });
      });

    // IMPORTANT: Never trigger router.push() on SIGNED_IN inside onAuthStateChange!
    // Supabase JS v2 emits SIGNED_IN on browser tab refocus and token refresh;
    // redirecting here would yank mariners out of /planner and wipe unsaved routes.
    // Explicit navigation belongs in login/signup/callback handlers only.
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event: string, nextSession: Session | null) => {
      dispatch({ type: 'sessionResolved', session: nextSession });
      if (event === 'SIGNED_OUT') {
        push('/');
      }
    });

    return () => subscription.unsubscribe();
  }, [push, supabase]);

  const signUp = useCallback(
    async (email: string, password: string, fullName?: string) => {
      if (!supabase) {
        throw new Error('Authentication service is not configured.');
      }
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          emailRedirectTo: origin ? `${origin}/auth/callback?next=/onboarding` : undefined,
          // Never place subscription_tier/role in user-writable user_metadata.
          data: {
            ...(fullName ? { full_name: fullName.trim() } : {}),
            signup_source: 'web',
          },
        },
      });
      if (error) throw error;
      return { needsEmailVerification: !data.session };
    },
    [supabase],
  );

  const signIn = useCallback(
    async (email: string, password: string) => {
      if (!supabase) {
        throw new Error(
          'Supabase is not configured. Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY.',
        );
      }
      const { error } = await supabase.auth.signInWithPassword({
        email,
        password,
      });
      if (error) throw error;
    },
    [supabase],
  );

  const signInWithMagicLink = useCallback(
    async (email: string, redirectTo?: string) => {
      if (!supabase) {
        throw new Error('Authentication service is not configured.');
      }
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const safeNext =
        redirectTo && redirectTo.startsWith('/') && !redirectTo.startsWith('//')
          ? redirectTo
          : '/planner';
      const { error } = await supabase.auth.signInWithOtp({
        email,
        options: {
          emailRedirectTo: `${origin}/auth/callback?next=${encodeURIComponent(safeNext)}`,
        },
      });
      if (error) throw error;
    },
    [supabase],
  );

  const signOut = useCallback(async () => {
    if (!supabase) {
      toast.error('Authentication not available');
      return;
    }
    const { error } = await supabase.auth.signOut();
    if (error) {
      toast.error('Error signing out', { description: error.message });
      return;
    }
    toast('Signed out', {
      description: 'You have been signed out successfully.',
    });
  }, [supabase]);

  const resetPassword = useCallback(
    async (email: string) => {
      if (!supabase) {
        throw new Error('Authentication service is not configured.');
      }
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        // Route through /auth/callback so @supabase/ssr exchanges the PKCE
        // recovery code into a cookie session before rendering Step 2.
        redirectTo: `${origin}/auth/callback?next=${encodeURIComponent('/reset-password?mode=update')}`,
      });
      if (error) throw error;
    },
    [supabase],
  );

  const updatePassword = useCallback(
    async (newPassword: string) => {
      if (!supabase) {
        throw new Error('Authentication service is not configured.');
      }
      const { error } = await supabase.auth.updateUser({
        password: newPassword,
      });
      if (error) throw error;
    },
    [supabase],
  );

  const updateProfile = useCallback(
    async (data: Record<string, unknown>) => {
      if (!supabase) {
        throw new Error('Authentication service is not configured.');
      }
      // Strip privileged keys defensively client-side as well
      const safeData = { ...data };
      delete safeData.subscription_tier;
      delete safeData.role;
      delete safeData.is_whitelisted;
      const { error } = await supabase.auth.updateUser({ data: safeData });
      if (error) throw error;
      toast.success('Profile updated');
    },
    [supabase],
  );

  const value = useMemo(
    () => ({
      user,
      session,
      loading,
      signUp,
      signIn,
      signInWithMagicLink,
      signOut,
      resetPassword,
      updatePassword,
      updateProfile,
    }),
    [
      user,
      session,
      loading,
      signUp,
      signIn,
      signInWithMagicLink,
      signOut,
      resetPassword,
      updatePassword,
      updateProfile,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
