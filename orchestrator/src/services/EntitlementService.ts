/**
 * EntitlementService — Single Server-Side Source of Truth for Hybrid Monetization
 *
 * Enforces the 4-tier Hybrid Business Model defined in `shared/src/plans.ts`:
 *   1. Harbor (free): 2 passages/month, 3-day horizon, 1 vessel
 *   2. Voyage Pass (credits): pay-as-you-go credits unlocking full Cruiser features per voyage
 *   3. Offshore Cruiser (premium): unlimited passages, 16-day horizon, 5-agent AI, 3 vessels
 *   4. Pro Skipper & Fleet (pro) + Enterprise: multi-vessel fleet, crew certs, sat-comm, API
 *
 * Security invariants:
 *   - ALWAYS checks both `tier` AND `status IN ('active', 'trialing')` (fixes trial-cancel exploit)
 *   - Writes every billable passage to `usage_events` (fixing dead FeatureGate)
 *   - Atomically decrements Voyage Credits via `consume_voyage_credit` Postgres function
 *   - Server-caps API key daily rate limits against tier ceiling
 */
import { Pool } from 'pg';
import { Logger } from 'pino';
import {
  PLANS,
  PlanTier,
  VOYAGE_CREDITS,
  resolveEffectiveTier,
  getForecastDaysLimit,
} from '@passage-planner/shared';

export interface UserEntitlements {
  userId: string;
  rawTier: string;
  effectiveTier: PlanTier;
  planName: string;
  subscriptionStatus: string;
  hasUsedTrial: boolean;
  voyageCredits: number;
  passagesUsedThisMonth: number;
  passagesPerMonthLimit: number;
  forecastDaysLimit: number;
  apiCallsPerDayLimit: number;
  maxVessels: number;
  maxFleetMembers: number;
  aiBriefingsPerMonth: number;
  canCreatePassage: boolean;
  nextPassageUsesCredit: boolean;
  features: {
    multiModelWeather: boolean;
    weatherRouting: boolean;
    offlineCockpitPackets: boolean;
    fleetManagement: boolean;
    exportFormats: string[];
  };
}

export interface QuotaConsumptionResult {
  allowed: boolean;
  usedVoyageCredit: boolean;
  entitlements: UserEntitlements;
  errorCode?: 'QUOTA_EXCEEDED';
  message?: string;
}

export class EntitlementService {
  constructor(
    private readonly pool: Pool | null,
    private readonly logger: Logger,
  ) {}

  async getUserEntitlements(userId?: string | null): Promise<UserEntitlements> {
    if (!userId || !this.pool) {
      return this.buildEntitlements(userId ?? 'anonymous', 'free', 'active', 0, 0, false);
    }

    try {
      const [subRes, profileRes, usageRes, creditRes, priorTrialRes] = await Promise.all([
        this.pool
          .query(
            `SELECT tier, status FROM public.subscriptions
             WHERE user_id = $1
             ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
             LIMIT 1`,
            [userId],
          )
          .catch(() => ({ rows: [] })),
        this.pool
          .query(
            `SELECT subscription_tier, subscription_status, COALESCE(bonus_passages, 0) AS bonus_passages,
                    COALESCE(is_whitelisted, false) AS is_whitelisted
             FROM public.profiles WHERE id = $1 LIMIT 1`,
            [userId],
          )
          .catch(() => ({ rows: [] })),
        this.pool
          .query(
            `SELECT COUNT(*)::int AS cnt FROM public.usage_events
             WHERE user_id = $1
               AND event_type IN ('passage_planned', 'passage_created')
               AND created_at >= date_trunc('month', NOW())`,
            [userId],
          )
          .catch(() => ({ rows: [{ cnt: 0 }] })),
        this.pool
          .query(
            `SELECT COALESCE(SUM(delta), 0)::int AS balance
             FROM public.voyage_credit_ledger
             WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > NOW())`,
            [userId],
          )
          .catch(() => ({ rows: [{ balance: null }] })),
        this.pool
          .query(
            `SELECT EXISTS(SELECT 1 FROM public.subscriptions WHERE user_id = $1) AS had_sub`,
            [userId],
          )
          .catch(() => ({ rows: [{ had_sub: false }] })),
      ]);

      const profile = profileRes.rows[0];
      const sub = subRes.rows[0];

      // Whitelisted internal/beta testers get pro access
      if (profile?.is_whitelisted) {
        const used = Number(usageRes.rows[0]?.cnt ?? 0);
        return this.buildEntitlements(userId, 'pro', 'active', 0, used, true);
      }

      const rawTier = sub?.tier ?? profile?.subscription_tier ?? 'free';
      const status = sub?.status ?? profile?.subscription_status ?? 'active';
      const usedThisMonth = Number(usageRes.rows[0]?.cnt ?? 0);
      const ledgerBalance = creditRes.rows[0]?.balance;
      const voyageCredits =
        ledgerBalance !== null && ledgerBalance !== undefined
          ? Math.max(0, Number(ledgerBalance))
          : Math.max(0, Number(profile?.bonus_passages ?? 0));
      const hasUsedTrial = Boolean(priorTrialRes.rows[0]?.had_sub);

      return this.buildEntitlements(
        userId,
        rawTier,
        status,
        voyageCredits,
        usedThisMonth,
        hasUsedTrial,
      );
    } catch (error) {
      this.logger.warn(
        { error, userId },
        'EntitlementService lookup failed — failing safe to free tier',
      );
      return this.buildEntitlements(userId, 'free', 'active', 0, 0, false);
    }
  }

  /**
   * Enforce monthly Harbor passage quota and atomically consume a Voyage Credit
   * if the user is on Harbor (free) above the 2/month free allowance.
   * Always records a row in `usage_events` when allowed.
   */
  async enforceAndConsumePassageQuota(
    userId: string | undefined | null,
    passageId: string,
    preferVoyageCredit: boolean = false,
  ): Promise<QuotaConsumptionResult> {
    const ent = await this.getUserEntitlements(userId);
    if (!userId || !this.pool) {
      return { allowed: true, usedVoyageCredit: false, entitlements: ent };
    }

    // Paid active tiers have unlimited passages
    if (ent.passagesPerMonthLimit === -1) {
      await this.recordUsageEvent(userId, 'passage_planned', {
        passageId,
        tier: ent.effectiveTier,
      });
      return { allowed: true, usedVoyageCredit: false, entitlements: ent };
    }

    // Free user explicitly unlocking a full-featured Voyage Pass credit OR above monthly cap
    const overMonthlyFree = ent.passagesUsedThisMonth >= ent.passagesPerMonthLimit;
    if ((overMonthlyFree || preferVoyageCredit) && ent.voyageCredits > 0) {
      const consumed = await this.consumeVoyageCreditAtomic(userId, passageId);
      if (consumed) {
        await this.recordUsageEvent(userId, 'passage_planned', {
          passageId,
          tier: 'voyage_credit',
        });
        const refreshed = await this.getUserEntitlements(userId);
        return { allowed: true, usedVoyageCredit: true, entitlements: refreshed };
      }
    }

    if (overMonthlyFree) {
      return {
        allowed: false,
        usedVoyageCredit: false,
        entitlements: ent,
        errorCode: 'QUOTA_EXCEEDED',
        message: `You have used your ${ent.passagesPerMonthLimit} free Harbor passages this month. Purchase a Voyage Pass credit pack ($${VOYAGE_CREDITS.small.price} for ${VOYAGE_CREDITS.small.passages} voyages) or upgrade to Offshore Cruiser for unlimited passages.`,
      };
    }

    await this.recordUsageEvent(userId, 'passage_planned', {
      passageId,
      tier: ent.effectiveTier,
    });
    return { allowed: true, usedVoyageCredit: false, entitlements: ent };
  }

  async recordUsageEvent(
    userId: string,
    eventType: string,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    if (!this.pool || !userId) return;
    try {
      await this.pool.query(
        `INSERT INTO public.usage_events (user_id, event_type, metadata, created_at)
         VALUES ($1, $2, $3::jsonb, NOW())`,
        [userId, eventType, JSON.stringify(metadata)],
      );
    } catch (error) {
      this.logger.warn({ error, userId, eventType }, 'Failed to record usage_event');
    }
  }

  /**
   * Credit Voyage Pass purchases idempotently into voyage_credit_ledger + profiles.bonus_passages.
   */
  async grantVoyageCredits(
    userId: string,
    credits: number,
    packId: string,
    stripeEventId: string,
  ): Promise<void> {
    if (!this.pool || credits <= 0) return;
    const expiresAt = new Date();
    expiresAt.setMonth(expiresAt.getMonth() + 24);
    try {
      const res = await this.pool.query(
        `INSERT INTO public.voyage_credit_ledger (user_id, delta, reason, pack_id, stripe_event_id, expires_at)
         VALUES ($1, $2, 'purchase', $3, $4, $5)
         ON CONFLICT (stripe_event_id) DO NOTHING
         RETURNING id`,
        [userId, credits, packId, stripeEventId, expiresAt.toISOString()],
      );
      if (res.rowCount && res.rowCount > 0) {
        await this.pool.query(
          `UPDATE public.profiles
           SET bonus_passages = COALESCE(bonus_passages, 0) + $2
           WHERE id = $1`,
          [userId, credits],
        );
      }
    } catch (error) {
      // Fallback if migration 029 hasn't run yet on legacy DB
      this.logger.warn(
        { error, userId, packId },
        'voyage_credit_ledger insert failed; falling back to profiles.bonus_passages',
      );
      await this.pool.query(
        `UPDATE public.profiles
         SET bonus_passages = COALESCE(bonus_passages, 0) + $2
         WHERE id = $1`,
        [userId, credits],
      );
    }
  }

  private async consumeVoyageCreditAtomic(userId: string, passageId: string): Promise<boolean> {
    if (!this.pool) return false;
    try {
      const res = await this.pool.query(
        `SELECT public.consume_voyage_credit($1::uuid, $2::text) AS ok`,
        [userId, passageId],
      );
      return Boolean(res.rows[0]?.ok);
    } catch {
      // Fallback if migration 029 function isn't applied yet
      const upd = await this.pool.query(
        `UPDATE public.profiles
         SET bonus_passages = bonus_passages - 1
         WHERE id = $1 AND COALESCE(bonus_passages, 0) > 0
         RETURNING bonus_passages`,
        [userId],
      );
      return (upd.rowCount ?? 0) > 0;
    }
  }

  private buildEntitlements(
    userId: string,
    rawTier: string,
    status: string,
    voyageCredits: number,
    passagesUsedThisMonth: number,
    hasUsedTrial: boolean,
  ): UserEntitlements {
    const effectiveTier = resolveEffectiveTier(rawTier, status);
    const plan = PLANS[effectiveTier];
    const limit = plan.limits.passagesPerMonth;
    const overMonthly = limit !== -1 && passagesUsedThisMonth >= limit;
    const nextPassageUsesCredit = overMonthly && voyageCredits > 0;
    const canCreatePassage = limit === -1 || !overMonthly || voyageCredits > 0;
    const hasCreditUnlock = effectiveTier === 'free' && voyageCredits > 0;

    return {
      userId,
      rawTier,
      effectiveTier,
      planName: plan.name,
      subscriptionStatus: status,
      hasUsedTrial,
      voyageCredits,
      passagesUsedThisMonth,
      passagesPerMonthLimit: limit,
      forecastDaysLimit: getForecastDaysLimit(effectiveTier, hasCreditUnlock),
      apiCallsPerDayLimit: plan.limits.apiCallsPerDay,
      maxVessels: plan.limits.maxVessels,
      maxFleetMembers: plan.limits.maxFleetMembers,
      aiBriefingsPerMonth: plan.limits.aiBriefingsPerMonth,
      canCreatePassage,
      nextPassageUsesCredit,
      features: {
        multiModelWeather: plan.features.multiModelWeather || hasCreditUnlock,
        weatherRouting: plan.features.weatherRouting || hasCreditUnlock,
        offlineCockpitPackets: plan.features.offlineCockpitPackets || hasCreditUnlock,
        fleetManagement: plan.features.fleetManagement,
        exportFormats: hasCreditUnlock
          ? ['gpx', 'rtz', 'pdf', 'kml']
          : [...plan.features.exportFormats],
      },
    };
  }
}
