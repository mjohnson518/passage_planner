// frontend/app/lib/plans.ts
// Frontend-accessible plan definitions (strictly mirrors shared/src/plans.ts — Hybrid Model)

export const PLANS = {
  free: {
    name: 'Harbor',
    tier: 'free' as const,
    tagline: 'Essential coastal planning with fail-closed safety',
    price: { monthly: 0, annual: null as null },
    limits: {
      passagesPerMonth: 2,
      maxPassageNm: 150,
      apiCallsPerDay: 0,
      forecastDays: 3,
      maxVessels: 1,
      maxFleetMembers: 0,
    },
    features: {
      exportFormats: ['gpx'],
      support: 'community',
      fleetManagement: false,
      customAgents: false,
    },
    topUpEligible: true,
  },
  premium: {
    name: 'Offshore Cruiser',
    tier: 'premium' as const,
    tagline: 'Full 5-agent AI Watch Officer & weather routing for active sailors',
    price: { monthly: 19, annual: 149 as number },
    limits: {
      passagesPerMonth: -1,
      maxPassageNm: -1,
      apiCallsPerDay: 0,
      forecastDays: 16,
      maxVessels: 3,
      maxFleetMembers: 1,
    },
    features: {
      exportFormats: ['gpx', 'rtz', 'pdf', 'kml'],
      support: 'email',
      fleetManagement: false,
      customAgents: false,
    },
    topUpEligible: false,
  },
  pro: {
    name: 'Pro Skipper & Fleet',
    tier: 'pro' as const,
    tagline: 'Multi-vessel fleet command, crew compliance & sat-comm tracking',
    price: { monthly: 79, annual: 790 as number, extraVesselMonthly: 19 },
    limits: {
      passagesPerMonth: -1,
      maxPassageNm: -1,
      apiCallsPerDay: 1000,
      forecastDays: 16,
      maxVessels: 3,
      maxFleetMembers: 5,
    },
    features: {
      exportFormats: ['gpx', 'rtz', 'pdf', 'kml', 'api'],
      support: 'priority',
      fleetManagement: true,
      customAgents: true,
    },
    topUpEligible: false,
  },
} as const;

export const VOYAGE_CREDITS = {
  small: {
    id: 'small' as const,
    name: 'Weekend Voyage Pack',
    passages: 3,
    price: 15,
    validityMonths: 24,
  },
  large: {
    id: 'large' as const,
    name: 'Season Passage Pack',
    passages: 10,
    price: 39,
    validityMonths: 24,
  },
} as const;

export const TOP_UP_PACKS = VOYAGE_CREDITS;

export const FOUNDING_MEMBER = {
  totalSpots: 200,
  discountPercent: 40,
  appliesToTier: 'premium' as const,
  billingPeriod: 'annual' as const,
  discountedPrice: 89,
} as const;
