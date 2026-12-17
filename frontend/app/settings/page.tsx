'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Header } from '../components/layout/Header';
import RequireAuth from '../components/auth/RequireAuth';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { authedFetch } from '../lib/apiClient';
import { toast } from 'sonner';
import { CreditCard, Shield, Compass, ExternalLink, Sparkles } from 'lucide-react';

interface EntitlementsPayload {
  effectiveTier: string;
  planName: string;
  subscriptionStatus: string;
  voyageCredits: number;
  passagesUsedThisMonth: number;
  passagesPerMonthLimit: number;
  forecastDaysLimit: number;
}

export default function SettingsPage() {
  const [entitlements, setEntitlements] = useState<EntitlementsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [portalLoading, setPortalLoading] = useState(false);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('checkout') === 'success') {
        toast.success('Payment confirmed! Your entitlements have been updated.');
      } else if (params.get('checkout') === 'canceled') {
        toast('Checkout canceled — no charges were made.');
      }
    }

    authedFetch('/api/entitlements')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.entitlements) setEntitlements(data.entitlements);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  const handleOpenBillingPortal = async () => {
    setPortalLoading(true);
    try {
      const res = await authedFetch('/api/subscription/customer-portal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          returnUrl: `${window.location.origin}/settings?tab=billing`,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.url) {
        throw new Error(data.message || data.error || 'No active Stripe subscription found');
      }
      window.location.href = data.url;
    } catch (err: any) {
      toast.error(err?.message || 'Unable to open billing portal');
    } finally {
      setPortalLoading(false);
    }
  };

  return (
    <RequireAuth>
      <Header />
      <main className="mx-auto max-w-4xl px-4 py-10 space-y-6">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Settings &amp; Billing</h1>
          <p className="text-muted-foreground mt-1">
            Manage your Helmwise plan, Voyage Pass credits, vessels, emergency contacts, and
            security.
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CreditCard className="h-5 w-5 text-primary" />
              Plan, Usage &amp; Voyage Pass Credits
            </CardTitle>
            <CardDescription>
              Server-verified subscription status and seasonal passage credit balance.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {loading ? (
              <p className="text-sm text-muted-foreground">Loading entitlements…</p>
            ) : entitlements ? (
              <div className="grid sm:grid-cols-3 gap-4">
                <div className="rounded-lg border p-4">
                  <p className="text-xs uppercase tracking-wider text-muted-foreground">
                    Current Tier
                  </p>
                  <div className="flex items-center gap-2 mt-1">
                    <span className="text-lg font-bold">{entitlements.planName}</span>
                    <Badge variant="outline">{entitlements.subscriptionStatus}</Badge>
                  </div>
                </div>
                <div className="rounded-lg border p-4">
                  <p className="text-xs uppercase tracking-wider text-muted-foreground">
                    Passages This Month
                  </p>
                  <p className="text-lg font-bold font-mono-data mt-1">
                    {entitlements.passagesUsedThisMonth} /{' '}
                    {entitlements.passagesPerMonthLimit === -1
                      ? 'Unlimited'
                      : entitlements.passagesPerMonthLimit}
                  </p>
                </div>
                <div className="rounded-lg border p-4">
                  <p className="text-xs uppercase tracking-wider text-muted-foreground">
                    Voyage Pass Credits
                  </p>
                  <p className="text-lg font-bold font-mono-data mt-1">
                    {entitlements.voyageCredits} credit{entitlements.voyageCredits === 1 ? '' : 's'}
                  </p>
                </div>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                Entitlement details unavailable while offline.
              </p>
            )}

            <div className="flex flex-wrap gap-3 pt-2">
              <Button
                type="button"
                variant="outline"
                disabled={portalLoading}
                onClick={handleOpenBillingPortal}
                className="gap-2"
              >
                <ExternalLink className="h-4 w-4" />
                {portalLoading ? 'Opening Stripe Portal…' : 'Manage / Cancel Subscription'}
              </Button>
              <Link href="/pricing">
                <Button type="button" className="gap-2">
                  <Sparkles className="h-4 w-4" />
                  Upgrade Plan or Buy Voyage Credits
                </Button>
              </Link>
            </div>
          </CardContent>
        </Card>

        <div className="grid sm:grid-cols-2 gap-4">
          <Link href="/account/vessels">
            <Card className="h-full hover:border-primary/40 transition-colors">
              <CardHeader>
                <CardTitle className="text-base flex items-center gap-2">
                  <Compass className="h-4 w-4 text-primary" />
                  Vessels, Polars &amp; Maintenance
                </CardTitle>
                <CardDescription>
                  Draft, LOA, cruising speed, Expedition polars &amp; service logs.
                </CardDescription>
              </CardHeader>
            </Card>
          </Link>
          <Link href="/account/contacts">
            <Card className="h-full hover:border-primary/40 transition-colors">
              <CardHeader>
                <CardTitle className="text-base flex items-center gap-2">
                  <Shield className="h-4 w-4 text-primary" />
                  Emergency Float-Plan Contacts
                </CardTitle>
                <CardDescription>
                  Shore contacts who receive your float plan &amp; overdue instructions.
                </CardDescription>
              </CardHeader>
            </Card>
          </Link>
        </div>
      </main>
    </RequireAuth>
  );
}
