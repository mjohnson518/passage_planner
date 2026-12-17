'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useAuth } from '../contexts/AuthContext';
import { getSupabase } from '../lib/supabase-client';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { toast } from 'sonner';
import { Anchor, ArrowLeft, CheckCircle2, Lock, Mail } from 'lucide-react';
import { AuthBrandColumn } from '../components/auth/AuthBrandColumn';

export default function ResetPasswordClient() {
  const [email, setEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isUpdateMode, setIsUpdateMode] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const { resetPassword, updatePassword } = useAuth();
  const router = useRouter();

  // Detect Step 2 recovery mode either via /auth/callback?next=/reset-password?mode=update
  // or via Supabase PASSWORD_RECOVERY auth event.
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('mode') === 'update') {
        setIsUpdateMode(true);
      }
    }
    const supabase = getSupabase();
    if (!supabase) return;
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event: string) => {
      if (event === 'PASSWORD_RECOVERY') {
        setIsUpdateMode(true);
      }
    });
    return () => subscription.unsubscribe();
  }, []);

  const handleRequestReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email || !email.includes('@')) {
      toast.error('Please enter a valid email address');
      return;
    }

    setIsLoading(true);
    try {
      await resetPassword(email);
      setIsSuccess(true);
      toast.success('Check your email', {
        description: 'We sent you a secure password reset link.',
      });
    } catch (error: any) {
      toast.error('Reset request failed', {
        description: error?.message || 'Failed to send reset email',
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleUpdatePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 8) {
      toast.error('Password must be at least 8 characters');
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error('Passwords do not match');
      return;
    }

    setIsLoading(true);
    try {
      await updatePassword(newPassword);
      setIsSuccess(true);
      toast.success('Password updated', {
        description: 'Your new password is active. Redirecting to the planner...',
      });
      setTimeout(() => router.push('/planner'), 1200);
    } catch (error: any) {
      toast.error('Could not update password', {
        description: error?.message || 'Your recovery link may have expired. Request a new link.',
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleResend = async () => {
    setIsLoading(true);
    try {
      await resetPassword(email);
      toast.success('Email resent', {
        description: 'Check your inbox for the new reset link.',
      });
    } catch (error: any) {
      toast.error('Could not resend', {
        description: error?.message || 'Please try again shortly.',
      });
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex">
      <AuthBrandColumn
        headline={{
          line1: isUpdateMode ? 'Set New' : 'Recover Your',
          line2: isUpdateMode ? 'Password' : 'Account',
        }}
        description={
          isUpdateMode
            ? 'Choose a strong new password (at least 8 characters) to secure your vessel profiles and passage history.'
            : 'A secure reset link will be sent to your email. Most links arrive within a minute.'
        }
        features={[
          'Reset links expire after 1 hour',
          'End-to-end PKCE cookie verification',
          'Account data stays strictly under your control',
        ]}
      />

      <div className="flex-1 flex items-center justify-center px-6 py-12 bg-background">
        <div className="w-full max-w-md">
          <div className="lg:hidden text-center mb-8">
            <Link href="/" className="inline-flex items-center justify-center gap-2">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-primary to-ocean-deep flex items-center justify-center">
                <Anchor className="h-5 w-5 text-primary-foreground" />
              </div>
              <span className="font-display text-xl font-bold">Helmwise</span>
            </Link>
          </div>

          <div className="text-center mb-8">
            <h1 className="font-display text-3xl font-bold mb-2">
              {isUpdateMode ? 'Set new password' : 'Reset password'}
            </h1>
            <p className="text-muted-foreground">
              {isUpdateMode
                ? 'Enter and confirm your new password below'
                : isSuccess
                  ? 'Check your email for the reset link'
                  : 'Enter your email to receive a password reset link'}
            </p>
          </div>

          <div className="card-nautical p-8">
            {isUpdateMode ? (
              isSuccess ? (
                <div className="space-y-4 text-center">
                  <div className="flex justify-center">
                    <div className="rounded-full bg-success/10 p-4">
                      <CheckCircle2 className="h-8 w-8 text-success" />
                    </div>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    Password updated successfully. Redirecting to Helmwise...
                  </p>
                  <Link href="/planner" className="block">
                    <Button fullWidth className="btn-primary h-11">
                      Open Passage Planner
                    </Button>
                  </Link>
                </div>
              ) : (
                <form onSubmit={handleUpdatePassword} className="space-y-5">
                  <div className="space-y-2">
                    <Label htmlFor="new-password">New Password</Label>
                    <div className="relative">
                      <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
                      <Input
                        id="new-password"
                        type="password"
                        placeholder="At least 8 characters"
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        disabled={isLoading}
                        className="pl-10 h-12"
                        minLength={8}
                        required
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="confirm-password">Confirm New Password</Label>
                    <div className="relative">
                      <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
                      <Input
                        id="confirm-password"
                        type="password"
                        placeholder="Re-enter new password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        disabled={isLoading}
                        className="pl-10 h-12"
                        minLength={8}
                        required
                      />
                    </div>
                  </div>

                  <Button type="submit" fullWidth disabled={isLoading} className="btn-primary h-12">
                    {isLoading ? 'Updating...' : 'Update Password'}
                  </Button>
                </form>
              )
            ) : !isSuccess ? (
              <form onSubmit={handleRequestReset} className="space-y-5">
                <div className="space-y-2">
                  <Label htmlFor="email">Email</Label>
                  <div className="relative">
                    <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
                    <Input
                      id="email"
                      type="email"
                      placeholder="captain@example.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      disabled={isLoading}
                      className="pl-10 h-12"
                      required
                    />
                  </div>
                </div>

                <Button type="submit" fullWidth disabled={isLoading} className="btn-brass h-12">
                  {isLoading ? 'Sending…' : 'Send Reset Link'}
                </Button>

                <p className="text-sm text-center text-muted-foreground pt-2">
                  Remember your password?{' '}
                  <Link href="/login" className="text-primary hover:underline font-medium">
                    Back to login
                  </Link>
                </p>
              </form>
            ) : (
              <div className="space-y-6">
                <div className="flex justify-center">
                  <div className="rounded-full bg-success/10 p-4">
                    <Mail className="h-8 w-8 text-success" />
                  </div>
                </div>

                <p className="text-center text-sm text-muted-foreground">
                  We&apos;ve sent a password reset link to{' '}
                  <strong className="text-foreground">{email}</strong>
                </p>

                <div className="space-y-3">
                  <p className="text-center text-sm text-muted-foreground">
                    Didn&apos;t receive the email? Check your spam folder or
                  </p>
                  <Button
                    variant="outline"
                    fullWidth
                    onClick={handleResend}
                    disabled={isLoading}
                    className="h-11"
                  >
                    {isLoading ? 'Resending...' : 'Resend'}
                  </Button>
                </div>

                <Link href="/login" className="block">
                  <Button variant="ghost" fullWidth className="h-11">
                    <ArrowLeft className="mr-2 h-4 w-4" />
                    Back to login
                  </Button>
                </Link>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
