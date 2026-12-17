import Link from 'next/link';
import { Check } from 'lucide-react';
import { Button } from '../ui/button';
import { PLANS, VOYAGE_CREDITS } from '../../lib/plans';
import { cn } from '../../lib/utils';

const TIERS = [
  {
    key: 'free',
    name: PLANS.free.name,
    price: '$0',
    period: 'forever',
    subprice: 'No credit card required',
    description: PLANS.free.tagline,
    features: [
      `${PLANS.free.limits.passagesPerMonth} coastal passages per month (up to 150 nm)`,
      `${PLANS.free.limits.forecastDays}-day forecast and fail-closed safety kernel`,
      'Water-only land-avoidance routing',
      'Basic GPX export and 1 vessel profile',
      'Eligible for pay-as-you-go Voyage Credits',
    ],
    cta: 'Start free',
    href: '/signup',
    recommended: false,
  },
  {
    key: 'premium',
    name: PLANS.premium.name,
    price: `$${PLANS.premium.price.annual}`,
    period: '/year',
    subprice: `or $${PLANS.premium.price.monthly}/month — 7-day free trial`,
    description: PLANS.premium.tagline,
    features: [
      'Unlimited passages with five-agent briefing squad',
      `${PLANS.premium.limits.forecastDays}-day multi-model weather (ECMWF, GFS, ICON)`,
      'Adversarial safety review and Watch Officer Q&A',
      'Chartplotter GPX, RTZ, KML, and Float Plan PDFs',
      'Offline cockpit packets (PWA) and 3 vessel profiles',
    ],
    cta: 'Start 7-day trial',
    href: '/signup?plan=premium',
    recommended: true,
  },
  {
    key: 'pro',
    name: PLANS.pro.name,
    price: `$${PLANS.pro.price.monthly}`,
    period: '/month',
    subprice: `3 vessels, 5 seats (+$${PLANS.pro.price.extraVesselMonthly} per extra vessel)`,
    description: PLANS.pro.tagline,
    features: [
      'Everything in Offshore Cruiser',
      'Multi-vessel fleet management and crew credentials',
      'Satellite tracking (inReach, Iridium, YB) and overdue alerts',
      `Governed REST API (${PLANS.pro.limits.apiCallsPerDay} calls per day)`,
      'Branded client passage briefing and logbook PDFs',
    ],
    cta: 'Start fleet trial',
    href: '/signup?plan=pro',
    recommended: false,
  },
];

export function PricingSection() {
  return (
    <section
      id="pricing"
      className="scroll-mt-20 border-t border-border bg-background px-4 py-20 sm:px-6 lg:px-8 lg:py-28"
    >
      <div className="mx-auto max-w-6xl">
        <div className="max-w-xl mb-14">
          <h2 className="font-display text-3xl sm:text-[2.25rem] font-medium leading-[1.14] tracking-[-0.025em] text-foreground">
            Pricing built for how sailors cruise
          </h2>
          <p className="mt-4 text-sm sm:text-base leading-relaxed text-muted-foreground">
            Core safety checks are never paywalled. Subscribe annually for unlimited offshore
            planning, or buy Voyage Credits for seasonal trips without a recurring bill.
          </p>
        </div>

        {/* Three subscription tiers */}
        <div className="grid gap-6 lg:grid-cols-3 items-stretch">
          {TIERS.map((tier) => (
            <div
              key={tier.key}
              className={cn(
                'rounded-2xl p-6 sm:p-7 flex flex-col justify-between border',
                tier.recommended
                  ? 'border-primary/50 bg-card shadow-[0_16px_40px_-24px_rgba(14,27,40,0.2)] dark:shadow-none'
                  : 'border-border bg-card',
              )}
            >
              <div>
                <div className="flex items-baseline justify-between gap-2">
                  <h3 className="text-base font-medium text-foreground">{tier.name}</h3>
                  {tier.recommended && (
                    <span className="font-mono-data text-xs text-primary font-medium">
                      Recommended
                    </span>
                  )}
                </div>

                <div className="mt-4 flex items-baseline gap-1.5">
                  <span className="font-display font-mono-data tabular-nums text-4xl font-medium tracking-[-0.02em] text-foreground">
                    {tier.price}
                  </span>
                  <span className="text-sm text-muted-foreground">{tier.period}</span>
                </div>
                <p className="mt-1 text-xs text-muted-foreground font-mono-data tabular-nums">
                  {tier.subprice}
                </p>

                <p className="mt-4 text-sm leading-relaxed text-muted-foreground">
                  {tier.description}
                </p>

                <ul className="mt-6 space-y-2.5 border-t border-border pt-6 mb-8">
                  {tier.features.map((feat) => (
                    <li key={feat} className="flex items-start gap-2.5 text-sm text-foreground">
                      <Check
                        className="h-4 w-4 text-muted-foreground shrink-0 mt-0.5"
                        strokeWidth={1.5}
                        aria-hidden="true"
                      />
                      <span>{feat}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <Link href={tier.href} className="block">
                <Button fullWidth size="lg" variant={tier.recommended ? 'default' : 'outline'}>
                  {tier.cta}
                </Button>
              </Link>
            </div>
          ))}
        </div>

        {/* Pay-as-you-go Voyage Pass Credits */}
        <div className="mt-8 rounded-2xl border border-border bg-secondary/40 p-6 sm:p-7 flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="max-w-xl">
            <h3 className="text-base font-medium text-foreground">
              Voyage Pass Credits for seasonal and charter trips
            </h3>
            <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
              No subscription required. Each credit unlocks full Offshore Cruiser features —
              five-agent briefing, 10-day multi-model weather, offline packet, and chartplotter
              exports — for one voyage. Credits remain valid for 24 months.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <Link href="/pricing">
              <Button variant="outline" className="font-mono-data tabular-nums">
                {VOYAGE_CREDITS.small.passages} passages — ${VOYAGE_CREDITS.small.price}
              </Button>
            </Link>
            <Link href="/pricing">
              <Button variant="default" className="font-mono-data tabular-nums">
                {VOYAGE_CREDITS.large.passages} passages — ${VOYAGE_CREDITS.large.price}
              </Button>
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}
