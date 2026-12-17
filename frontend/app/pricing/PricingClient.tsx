'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { PLANS } from '@/lib/plans';
import { authedFetch } from '../lib/apiClient';
import { toast } from 'sonner';
import { Header } from '../components/layout/Header';
import { FoundingMemberBanner } from './_components/FoundingMemberBanner';
import { PricingCard } from './_components/PricingCard';
import { PricingHero } from './_components/PricingHero';
import { TopUpSection } from './_components/TopUpSection';
import { PricingFaqSection } from './_components/PricingFaqSection';
import { EnterpriseCta } from './_components/EnterpriseCta';
import { PricingFooter } from './_components/PricingFooter';

// Annual savings percentage derived from PLANS (not hardcoded)
const ANNUAL_SAVE_PERCENT = Math.round(
  ((PLANS.premium.price.monthly * 12 - PLANS.premium.price.annual!) /
    (PLANS.premium.price.monthly * 12)) *
    100,
);

const TIER_DESCRIPTIONS: Record<string, string> = {
  free: 'Essential coastal passage planning with fail-closed safety — add Voyage Pass credits anytime for big trips',
  premium:
    'For active coastal & offshore cruisers wanting the full 5-agent AI Watch Officer, weather routing & offline packets',
  pro: 'For delivery skippers, charter bases & fleets (includes 3 vessels + 5 crew seats; +$19/extra vessel/mo)',
  enterprise: 'Custom solutions for large charter fleets, marinas & insurers',
};

// Capitalize the shared support-tier value ("community" -> "Community support")
const supportLabel = (tier: keyof typeof PLANS) => {
  const s = PLANS[tier].features.support;
  return `${s.charAt(0).toUpperCase()}${s.slice(1)} support`;
};

const TIER_FEATURE_LABELS: Record<string, string[]> = {
  free: [
    `${PLANS.free.limits.passagesPerMonth} coastal passages per month (up to 150 nm)`,
    `${PLANS.free.limits.forecastDays}-day weather forecast & fail-closed safety kernel`,
    'Water-only land-avoidance routing',
    'Basic GPX export (with safety disclaimer)',
    '1 vessel profile · Buy Voyage Pass credits anytime ($15 / 3 voyages)',
    supportLabel('free'),
  ],
  premium: [
    'Unlimited passages + full 5-agent OpenRouter AI Watch Officer',
    `${PLANS.premium.limits.forecastDays}-day multi-model weather (ECMWF/GFS/ICON) & polar routing`,
    'Adversarial Safety Officer & conversational Co-Pilot',
    'Chartplotter GPX / RTZ / KML & Float Plan PDF export',
    'Offline Cockpit Packets (PWA) + 3 vessel profiles',
    '7-day free trial (1 per account) · Save 35% annually ($149/yr)',
    supportLabel('premium'),
  ],
  pro: [
    'Everything in Offshore Cruiser',
    '3 vessels + 5 fleet crew seats included (+$19/extra vessel/mo)',
    'Multi-vessel fleet command & crew STCW/USCG cert tracking',
    'Sat-comm position tracking (inReach / Iridium / YB) & overdue escalation',
    `Governed REST API (${PLANS.pro.limits.apiCallsPerDay} calls/day)`,
    'Branded client Passage Briefing & Logbook PDFs',
    supportLabel('pro'),
  ],
};

const TIER_NOT_INCLUDED: Record<string, string[]> = {
  free: [
    'Multi-model weather & polar routing (unlockable per voyage with Credits)',
    'Offline cockpit packets & RTZ/PDF export',
    'Fleet management & sat-comm tracking',
    'REST API access',
  ],
  premium: [
    'Multi-vessel fleet management & crew cert tracking',
    'Sat-comm position ingestion',
    'Governed REST API access',
  ],
  pro: [],
};

export default function PricingClient() {
  const [isYearly, setIsYearly] = useState(false);
  const [loading, setLoading] = useState<string | null>(null);
  const { user } = useAuth();
  const { push } = useRouter();

  const { data: foundingData, isError: foundingError } = useQuery({
    queryKey: ['founding-member', 'spots-remaining'],
    queryFn: async () => {
      const r = await fetch('/api/founding-member/spots-remaining');
      const d = await r.json();
      return { remaining: (d.remaining ?? 0) as number };
    },
  });

  // null until resolved (loading), then a number — preserves original gating semantics
  const foundingSpots: number | null =
    foundingData != null ? foundingData.remaining : foundingError ? 0 : null;

  const handleSubscribe = async (tier: string, period: 'monthly' | 'annual', founding = false) => {
    if (!user) {
      push('/signup');
      return;
    }
    if (tier === 'free') {
      push('/dashboard');
      return;
    }

    setLoading(tier);
    try {
      const response = await authedFetch('/api/subscription/create-checkout-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tier, period, founding }),
      });

      if (!response.ok) {
        const errorData = await response.json();

        if (response.status === 409 && errorData.action === 'open_customer_portal') {
          const portalRes = await authedFetch('/api/subscription/customer-portal', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              returnUrl: `${window.location.origin}/account`,
            }),
          });
          if (portalRes.ok) {
            const { url } = await portalRes.json();
            window.location.href = url;
            return;
          }
        }

        throw new Error(
          errorData.message || errorData.error || 'Failed to create checkout session',
        );
      }

      const { sessionUrl } = await response.json();
      if (!sessionUrl) throw new Error('No checkout URL received');
      window.location.href = sessionUrl;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to start checkout process');
    } finally {
      setLoading(null);
    }
  };

  const handleTopUp = async (pack: 'small' | 'large') => {
    if (!user) {
      push('/signup?plan=credits');
      return;
    }
    setLoading(`topup_${pack}`);
    try {
      const response = await authedFetch('/api/subscription/purchase-top-up', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack }),
      });
      if (!response.ok) {
        const err = await response.json();
        throw new Error(err.error || 'Failed to start Voyage Pass checkout');
      }
      const { sessionUrl } = await response.json();
      window.location.href = sessionUrl;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to start checkout process');
    } finally {
      setLoading(null);
    }
  };

  const displayTiers = ['free', 'premium', 'pro'] as const;

  return (
    <>
      <Header />

      {/* Founding Member Banner */}
      {foundingSpots !== null && foundingSpots > 0 && (
        <FoundingMemberBanner
          foundingSpots={foundingSpots}
          onClaim={() => handleSubscribe('premium', 'annual', true)}
        />
      )}

      {/* Hero */}
      <PricingHero
        isYearly={isYearly}
        onYearlyChange={setIsYearly}
        annualSavePercent={ANNUAL_SAVE_PERCENT}
      />

      {/* Pricing Cards */}
      <section className="section-alt px-4 py-16 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-7xl">
          <div className="grid md:grid-cols-3 gap-8 max-w-6xl mx-auto">
            {displayTiers.map((key) => (
              <PricingCard
                key={key}
                tierKey={key}
                isYearly={isYearly}
                loading={loading}
                foundingSpots={foundingSpots}
                description={TIER_DESCRIPTIONS[key]}
                features={TIER_FEATURE_LABELS[key] ?? []}
                notIncluded={TIER_NOT_INCLUDED[key] ?? []}
                onSubscribe={handleSubscribe}
              />
            ))}
          </div>
        </div>
      </section>

      {/* Voyage Pass Pay-As-You-Go Credits — built for seasonal & Harbor sailors */}
      <TopUpSection loading={loading} onTopUp={handleTopUp} />

      {/* FAQ Section */}
      <PricingFaqSection />

      {/* Enterprise CTA */}
      <EnterpriseCta />

      {/* Footer */}
      <PricingFooter />
    </>
  );
}
