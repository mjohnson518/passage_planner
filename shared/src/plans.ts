// shared/src/plans.ts
// Single source of truth for all Helmwise Hybrid Business Model plans & Voyage Credits.
// Import from here — never hardcode plan limits elsewhere.

export const PLANS = {
  free: {
    name: 'Harbor',
    legacyName: 'Free',
    tier: 'free' as const,
    tagline: 'Essential coastal planning with fail-closed safety',
    price: { monthly: 0, annual: null },
    limits: {
      passagesPerMonth: 2,
      maxPassageNm: 150,
      aiBriefingsPerMonth: 2,
      apiCallsPerDay: 0,
      forecastDays: 3,
      maxVessels: 1,
      maxFleetMembers: 0,
    },
    features: {
      exportFormats: ['gpx'] as string[],
      agents: ['coordinator', 'weather', 'tidal', 'route', 'safety'] as string[] | '*',
      multiModelWeather: false,
      weatherRouting: false,
      offlineCockpitPackets: false,
      support: 'community' as const,
      fleetManagement: false,
      customAgents: false,
      whiteLabel: false,
    },
    topUpEligible: true, // Seasonal & Harbor sailors can buy Voyage Pass Credits!
    stripePriceIds: { monthly: null, annual: null },
  },
  premium: {
    name: 'Offshore Cruiser',
    legacyName: 'Premium',
    tier: 'premium' as const,
    tagline: 'Full 5-agent AI Watch Officer & weather routing for active sailors',
    price: { monthly: 19, annual: 149 },
    limits: {
      passagesPerMonth: -1, // unlimited
      maxPassageNm: -1,
      aiBriefingsPerMonth: 60, // fair-use deep 5-agent briefings/mo
      apiCallsPerDay: 0,
      forecastDays: 16,
      maxVessels: 3,
      maxFleetMembers: 1,
    },
    features: {
      exportFormats: ['gpx', 'rtz', 'pdf', 'kml'] as string[],
      agents: '*' as string[] | '*',
      multiModelWeather: true,
      weatherRouting: true,
      offlineCockpitPackets: true,
      support: 'email' as const,
      fleetManagement: false,
      customAgents: false,
      whiteLabel: false,
    },
    topUpEligible: false,
    stripePriceIds: {
      monthly: process.env.STRIPE_PREMIUM_MONTHLY_PRICE_ID || null,
      annual: process.env.STRIPE_PREMIUM_YEARLY_PRICE_ID || null,
    },
  },
  pro: {
    name: 'Pro Skipper & Fleet',
    legacyName: 'Pro',
    tier: 'pro' as const,
    tagline: 'Multi-vessel fleet command, crew compliance & sat-comm tracking',
    price: { monthly: 79, annual: 790, extraVesselMonthly: 19 },
    limits: {
      passagesPerMonth: -1,
      maxPassageNm: -1,
      aiBriefingsPerMonth: 250,
      apiCallsPerDay: 1000,
      forecastDays: 16,
      maxVessels: 3, // base included; expandable at +$19/vessel/mo
      maxFleetMembers: 5,
    },
    features: {
      exportFormats: ['gpx', 'rtz', 'pdf', 'kml', 'api'] as string[],
      agents: '*' as string[] | '*',
      multiModelWeather: true,
      weatherRouting: true,
      offlineCockpitPackets: true,
      support: 'priority' as const,
      fleetManagement: true,
      customAgents: true,
      whiteLabel: false,
    },
    topUpEligible: false,
    stripePriceIds: {
      monthly: process.env.STRIPE_PRO_MONTHLY_PRICE_ID || null,
      annual: process.env.STRIPE_PRO_YEARLY_PRICE_ID || null,
    },
  },
  enterprise: {
    name: 'Enterprise & Marina',
    legacyName: 'Enterprise',
    tier: 'enterprise' as const,
    tagline: 'Custom solutions for charter bases, insurers & large fleets',
    price: { monthly: null, annual: null },
    limits: {
      passagesPerMonth: -1,
      maxPassageNm: -1,
      aiBriefingsPerMonth: -1,
      apiCallsPerDay: -1,
      forecastDays: 16,
      maxVessels: -1,
      maxFleetMembers: -1,
    },
    features: {
      exportFormats: ['*'] as string[],
      agents: '*' as string[] | '*',
      multiModelWeather: true,
      weatherRouting: true,
      offlineCockpitPackets: true,
      support: 'dedicated' as const,
      fleetManagement: true,
      customAgents: true,
      whiteLabel: true,
    },
    topUpEligible: false,
    stripePriceIds: { monthly: null, annual: null },
  },
} as const;

/**
 * Voyage Pass Pay-As-You-Go Credits — built specifically for seasonal & charter
 * sailors who don't want a year-round monthly subscription. Each credit unlocks
 * full Offshore Cruiser capabilities (5-agent AI briefing, 10-day multi-model,
 * polar weather routing, offline packet, GPX/RTZ/PDF export) for one passage.
 */
export const VOYAGE_CREDITS = {
  small: {
    id: 'small' as const,
    name: 'Weekend Voyage Pack',
    passages: 3,
    price: 15,
    validityMonths: 24,
    forecastDays: 10,
    stripePriceId:
      process.env.STRIPE_CREDITS_3_PRICE_ID || process.env.STRIPE_TOPUP_5_PRICE_ID || '',
  },
  large: {
    id: 'large' as const,
    name: 'Season Passage Pack',
    passages: 10,
    price: 39,
    validityMonths: 24,
    forecastDays: 10,
    stripePriceId:
      process.env.STRIPE_CREDITS_10_PRICE_ID || process.env.STRIPE_TOPUP_10_PRICE_ID || '',
  },
} as const;

/** Backwards-compatible alias for existing callers */
export const TOP_UP_PACKS = VOYAGE_CREDITS;

export const FOUNDING_MEMBER = {
  totalSpots: 200,
  discountPercent: 40,
  appliesToTier: 'premium' as const,
  billingPeriod: 'annual' as const,
  discountedPrice: 89, // $149 * 0.6 ≈ $89/yr first year
  stripeCouponId: process.env.STRIPE_FOUNDING_COUPON_ID || '',
} as const;

export type PlanTier = keyof typeof PLANS;

/** Normalize legacy and new marketing tier aliases into canonical PlanTier keys. */
export function normalizePlanTier(raw?: string | null): PlanTier {
  const key = (raw ?? 'free').trim().toLowerCase();
  if (key === 'harbor' || key === 'free') return 'free';
  if (key === 'cruiser' || key === 'offshore_cruiser' || key === 'premium') return 'premium';
  if (key === 'fleet' || key === 'pro_fleet' || key === 'pro') return 'pro';
  if (key === 'enterprise') return 'enterprise';
  return 'free';
}

export function isSubscriptionActive(status?: string | null): boolean {
  const s = (status ?? '').trim().toLowerCase();
  return s === 'active' || s === 'trialing';
}

/**
 * Resolve effective tier taking subscription status into account.
 * CRITICAL: Canceled or past_due paid subscriptions immediately fall back to 'free'.
 */
export function resolveEffectiveTier(tier?: string | null, status?: string | null): PlanTier {
  const normalized = normalizePlanTier(tier);
  if (normalized === 'free') return 'free';
  if (status && !isSubscriptionActive(status)) return 'free';
  return normalized;
}

/** Returns the monthly passage limit for a tier (-1 = unlimited). */
export function getPassageLimit(tier: string): number {
  const plan = PLANS[normalizePlanTier(tier)];
  return plan.limits.passagesPerMonth;
}

/** Returns the fleet seat limit for a tier (-1 = unlimited, 0 = none). */
export function getFleetSeatLimit(tier: string): number {
  const plan = PLANS[normalizePlanTier(tier)];
  return plan.limits.maxFleetMembers;
}

/** Returns the forecast horizon ceiling in days for a tier (or credit-backed voyage). */
export function getForecastDaysLimit(tier: string, usingVoyageCredit = false): number {
  const normalized = normalizePlanTier(tier);
  if (normalized === 'free' && usingVoyageCredit) {
    return VOYAGE_CREDITS.small.forecastDays;
  }
  return PLANS[normalized].limits.forecastDays;
}

/**
 * Determines whether a user can create a new passage.
 * - Unlimited tiers (-1): always true
 * - Otherwise: used must be below free monthly limit + available Voyage Credits
 */
export function canCreatePassage(
  tier: string,
  usedThisMonth: number,
  bonusPassages: number = 0,
): boolean {
  const limit = getPassageLimit(tier);
  if (limit === -1) return true;
  return usedThisMonth < limit + Math.max(0, bonusPassages);
}
