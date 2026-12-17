import Stripe from 'stripe';
import { Logger } from 'pino';
import { User, Subscription, SubscriptionTier } from '../types/core';

export class StripeService {
  private stripe: Stripe;
  private logger: Logger;

  // Webhook endpoint secret
  private webhookSecret: string;

  // Price IDs from Stripe Dashboard
  private readonly PRICE_IDS = {
    premium_monthly: process.env.STRIPE_PREMIUM_MONTHLY_PRICE_ID!,
    premium_yearly: process.env.STRIPE_PREMIUM_YEARLY_PRICE_ID!,
    pro_monthly: process.env.STRIPE_PRO_MONTHLY_PRICE_ID!,
    pro_yearly: process.env.STRIPE_PRO_YEARLY_PRICE_ID!,
  };

  constructor(logger: Logger) {
    this.stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
      apiVersion: '2025-08-27.basil',
    });
    this.webhookSecret = process.env.STRIPE_WEBHOOK_SECRET!;
    this.logger = logger;
  }

  // Create a checkout session for subscription
  async createCheckoutSession(
    userId: string,
    priceId: string,
    successUrl: string,
    cancelUrl: string,
    email?: string,
    couponId?: string,
    eligibleForTrial: boolean = true,
  ) {
    try {
      // Get or create Stripe customer
      const customer = await this.getOrCreateCustomer(userId, email);

      const subscriptionData: Stripe.Checkout.SessionCreateParams.SubscriptionData = {
        metadata: { userId },
      };
      if (eligibleForTrial) {
        subscriptionData.trial_period_days = 7;
      }

      const sessionParams: Stripe.Checkout.SessionCreateParams = {
        customer: customer.id,
        payment_method_types: ['card'],
        line_items: [{ price: priceId, quantity: 1 }],
        mode: 'subscription',
        success_url: successUrl,
        cancel_url: cancelUrl,
        metadata: { userId, founding: couponId ? 'true' : 'false' },
        subscription_data: subscriptionData,
        allow_promotion_codes: !couponId, // disable promo codes when founding coupon applied
        billing_address_collection: 'auto',
      };

      if (couponId) {
        sessionParams.discounts = [{ coupon: couponId }];
      }

      const session = await this.stripe.checkout.sessions.create(sessionParams);
      return session;
    } catch (error) {
      this.logger.error({ error, userId }, 'Failed to create checkout session');
      throw error;
    }
  }

  // Create a one-time checkout session for passage top-up packs
  async createTopUpCheckoutSession(
    userId: string,
    priceId: string,
    pack: string,
    successUrl: string,
    cancelUrl: string,
    email?: string,
  ) {
    try {
      const customer = await this.getOrCreateCustomer(userId, email);
      const session = await this.stripe.checkout.sessions.create({
        customer: customer.id,
        payment_method_types: ['card'],
        line_items: [{ price: priceId, quantity: 1 }],
        mode: 'payment',
        success_url: successUrl,
        cancel_url: cancelUrl,
        metadata: { userId, type: 'top_up', pack },
      });
      return session;
    } catch (error) {
      this.logger.error({ error, userId, pack }, 'Failed to create top-up checkout session');
      throw error;
    }
  }

  // Create customer portal session
  async createPortalSession(customerId: string, returnUrl: string) {
    const session = await this.stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: returnUrl,
    });

    return session;
  }

  // Get or create Stripe customer (never match by empty/undefined email!)
  private async getOrCreateCustomer(userId: string, email?: string) {
    const trimmedEmail = typeof email === 'string' ? email.trim() : '';
    if (trimmedEmail.length > 0) {
      const existingCustomers = await this.stripe.customers.list({
        email: trimmedEmail,
        limit: 5,
      });
      const matched =
        existingCustomers.data.find((c) => c.metadata?.userId === userId) ||
        existingCustomers.data[0];
      if (matched) {
        return matched;
      }
    }

    // Create new customer scoped strictly to this userId
    return await this.stripe.customers.create({
      ...(trimmedEmail ? { email: trimmedEmail } : {}),
      metadata: {
        userId,
      },
    });
  }

  // Handle webhook events
  async handleWebhook(signature: string, payload: Buffer) {
    let event: Stripe.Event;

    try {
      event = this.stripe.webhooks.constructEvent(payload, signature, this.webhookSecret);
    } catch (error) {
      throw new Error('Invalid webhook signature');
    }

    this.logger.info({ type: event.type }, 'Processing webhook event');

    switch (event.type) {
      case 'checkout.session.completed':
        return this.handleCheckoutComplete(event.data.object as Stripe.Checkout.Session);

      case 'customer.subscription.created':
      case 'customer.subscription.updated':
        return this.handleSubscriptionUpdate(event.data.object as Stripe.Subscription);

      case 'customer.subscription.deleted':
        return this.handleSubscriptionCanceled(event.data.object as Stripe.Subscription);

      case 'invoice.payment_failed':
        return this.handlePaymentFailed(event.data.object as Stripe.Invoice);

      case 'invoice.payment_succeeded':
        return this.handleInvoicePaid(event.data.object as Stripe.Invoice);

      default:
        this.logger.info({ type: event.type }, 'Unhandled webhook event');
    }
  }

  /** Expose event ID for idempotency checks in the webhook handler */
  getEventId(signature: string, payload: Buffer): string | null {
    try {
      const event = this.stripe.webhooks.constructEvent(payload, signature, this.webhookSecret);
      return event.id;
    } catch {
      return null;
    }
  }

  private async handleCheckoutComplete(session: Stripe.Checkout.Session) {
    const userId = session.metadata?.userId;
    if (!userId) return;

    // One-time payment (e.g., passage top-up pack)
    if (session.mode === 'payment') {
      const pack = session.metadata?.pack;
      return {
        type: 'top_up' as const,
        userId,
        pack,
      };
    }

    // Subscription checkout
    return {
      type: 'subscription' as const,
      userId,
      stripeCustomerId: session.customer as string,
      stripeSubscriptionId: session.subscription as string,
      status: 'active',
      founding: session.metadata?.founding === 'true',
    };
  }

  private async handleSubscriptionUpdate(subscription: Stripe.Subscription) {
    const userId = subscription.metadata?.userId;
    if (!userId) return;

    const firstItem = subscription.items?.data?.[0];
    const priceId = firstItem?.price?.id;
    const tier = priceId ? this.getTierFromPriceId(priceId, subscription.metadata?.tier) : 'free';

    // Stripe API 2025-08-27.basil moved current_period_start/end onto subscription items.
    const periodStartSec =
      (firstItem as any)?.current_period_start ?? (subscription as any).current_period_start;
    const periodEndSec =
      (firstItem as any)?.current_period_end ?? (subscription as any).current_period_end;

    return {
      userId,
      tier: subscription.status === 'canceled' || subscription.status === 'unpaid' ? 'free' : tier,
      status: subscription.status,
      currentPeriodStart: periodStartSec ? new Date(periodStartSec * 1000) : new Date(),
      currentPeriodEnd: periodEndSec ? new Date(periodEndSec * 1000) : new Date(),
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
    };
  }

  private async handleSubscriptionCanceled(subscription: Stripe.Subscription) {
    const userId = subscription.metadata?.userId;
    if (!userId) return;

    // CRITICAL: explicitly clear tier to 'free' on cancellation so canceled
    // trials/subscriptions NEVER retain paid Pro/Premium entitlements.
    return {
      userId,
      tier: 'free' as SubscriptionTier,
      status: 'canceled',
      canceledAt: new Date(),
    };
  }

  private async handlePaymentFailed(invoice: Stripe.Invoice) {
    const customerId = invoice.customer as string;
    const subscription = (invoice as any).subscription as string;
    const userId = (invoice as any).subscription_details?.metadata?.userId;

    return {
      type: 'payment_failed' as const,
      customerId,
      subscriptionId: subscription,
      userId,
      status: 'past_due',
    };
  }

  private async handleInvoicePaid(invoice: Stripe.Invoice) {
    // Extract userId from subscription metadata
    const userId =
      (invoice as any).subscription_details?.metadata?.userId || (invoice as any).metadata?.userId;
    if (!userId) return;

    return {
      type: 'invoice_paid' as const,
      userId,
    };
  }

  private getTierFromPriceId(priceId: string, metadataTier?: string): SubscriptionTier {
    if (
      priceId &&
      (priceId === this.PRICE_IDS.premium_monthly || priceId === this.PRICE_IDS.premium_yearly)
    ) {
      return 'premium';
    }
    if (
      priceId &&
      (priceId === this.PRICE_IDS.pro_monthly || priceId === this.PRICE_IDS.pro_yearly)
    ) {
      return 'pro';
    }
    if (metadataTier === 'premium' || metadataTier === 'pro' || metadataTier === 'enterprise') {
      this.logger.warn(
        { priceId, metadataTier },
        'Unrecognized Stripe price ID — using subscription metadata tier',
      );
      return metadataTier as SubscriptionTier;
    }
    this.logger.error({ priceId }, 'Unknown Stripe price ID not matched to any configured tier');
    return 'free';
  }

  // Usage-based billing for API calls
  async reportUsage(subscriptionItemId: string, quantity: number, timestamp: number) {
    await (this.stripe.subscriptionItems as any).createUsageRecord(subscriptionItemId, {
      quantity,
      timestamp,
      action: 'increment',
    });
  }

  // Cancel subscription
  async cancelSubscription(subscriptionId: string, immediately: boolean = false) {
    if (immediately) {
      return await this.stripe.subscriptions.cancel(subscriptionId);
    } else {
      return await this.stripe.subscriptions.update(subscriptionId, {
        cancel_at_period_end: true,
      });
    }
  }

  // Reactivate subscription
  async reactivateSubscription(subscriptionId: string) {
    return await this.stripe.subscriptions.update(subscriptionId, {
      cancel_at_period_end: false,
    });
  }
}
