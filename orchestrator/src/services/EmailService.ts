import { Resend } from "resend";
import { createClient } from "@supabase/supabase-js";
import pino from "pino";
import { loggerRedactOptions } from "@passage-planner/shared";

const resend = new Resend(process.env.RESEND_API_KEY);
const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  ...loggerRedactOptions,
});

export class EmailService {
  private supabase: any;
  private from: string;

  constructor() {
    this.supabase = createClient(
      process.env.SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_KEY!,
    );
    this.from = process.env.EMAIL_FROM || "Helmwise <noreply@helmwise.co>";
  }

  /**
   * CAN-SPAM compliant unsubscribe footer — required for all commercial emails
   */
  private getUnsubscribeFooter(email: string): string {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://helmwise.co";
    const unsubUrl = `${appUrl}/unsubscribe?email=${encodeURIComponent(email)}`;
    return `
      <div style="padding: 16px; text-align: center; color: #94a3b8; font-size: 12px; border-top: 1px solid #e2e8f0; margin-top: 24px;">
        <p style="margin: 0 0 8px;">Helmwise, Inc. &bull; Maritime passage planning software</p>
        <p style="margin: 0;">
          You received this email because you have an account at Helmwise.
          <a href="${unsubUrl}" style="color: #64748b;">Unsubscribe</a>
        </p>
      </div>
    `;
  }

  async sendWelcomeEmail(
    userId: string,
    email: string,
    userName?: string,
  ): Promise<void> {
    try {
      const unsubUrl = `${process.env.NEXT_PUBLIC_APP_URL || "https://helmwise.co"}/unsubscribe?email=${encodeURIComponent(email)}`;
      await resend.emails.send({
        from: this.from,
        to: email,
        subject: "Welcome to Helmwise!",
        html:
          this.getWelcomeEmailHtml(userName || "Captain") +
          this.getUnsubscribeFooter(email),
        headers: {
          "List-Unsubscribe": `<${unsubUrl}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
      });

      // Log email sent
      await this.logEmailSent(userId, "welcome", email);
    } catch (error) {
      logger.error({ error, userId, email }, "Failed to send welcome email");
      throw error;
    }
  }

  async sendTrialEndingReminders(): Promise<void> {
    try {
      // Get users whose trials are ending in 3 days
      const { data: users, error } = await this.supabase
        .from("profiles")
        .select("id, email, created_at")
        .eq("subscription_tier", "free")
        .lte(
          "created_at",
          new Date(Date.now() - 11 * 24 * 60 * 60 * 1000).toISOString(),
        ) // 11 days ago
        .gte(
          "created_at",
          new Date(Date.now() - 12 * 24 * 60 * 60 * 1000).toISOString(),
        ); // 12 days ago

      if (error) throw error;

      for (const user of users || []) {
        const unsubUrl = `${process.env.NEXT_PUBLIC_APP_URL || "https://helmwise.co"}/unsubscribe?email=${encodeURIComponent(user.email)}`;
        await resend.emails.send({
          from: this.from,
          to: user.email,
          subject: "Your Helmwise trial ends in 3 days",
          html:
            this.getTrialEndingEmailHtml(3) +
            this.getUnsubscribeFooter(user.email),
          headers: {
            "List-Unsubscribe": `<${unsubUrl}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
        });

        await this.logEmailSent(user.id, "trial_ending", user.email);
      }
    } catch (error) {
      logger.error({ error }, "Failed to send trial ending reminders");
      throw error;
    }
  }

  async sendMonthlyUsageReports(): Promise<void> {
    try {
      const lastMonth = new Date();
      lastMonth.setMonth(lastMonth.getMonth() - 1);
      const monthName = lastMonth.toLocaleString("en-US", { month: "long" });
      const year = lastMonth.getFullYear();

      // Get all active users
      const { data: users, error: usersError } = await this.supabase
        .from("profiles")
        .select("id, email")
        .neq("subscription_status", "canceled");

      if (usersError) throw usersError;

      for (const user of users || []) {
        // Get usage stats for the user
        const stats = await this.getUserMonthlyStats(user.id, lastMonth);

        if (stats.passagesPlanned > 0) {
          const unsubUrl = `${process.env.NEXT_PUBLIC_APP_URL || "https://helmwise.co"}/unsubscribe?email=${encodeURIComponent(user.email)}`;
          await resend.emails.send({
            from: this.from,
            to: user.email,
            subject: `Your ${monthName} ${year} Helmwise Summary`,
            html:
              this.getUsageReportEmailHtml(monthName, year, stats) +
              this.getUnsubscribeFooter(user.email),
            headers: {
              "List-Unsubscribe": `<${unsubUrl}>`,
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            },
          });

          await this.logEmailSent(user.id, "usage_report", user.email);
        }
      }
    } catch (error) {
      logger.error({ error }, "Failed to send monthly usage reports");
      throw error;
    }
  }

  async sendSubscriptionConfirmation(
    userId: string,
    email: string,
    userName: string,
    tier: "premium" | "pro",
  ): Promise<void> {
    try {
      const unsubUrl = `${process.env.NEXT_PUBLIC_APP_URL || "https://helmwise.co"}/unsubscribe?email=${encodeURIComponent(email)}`;
      await resend.emails.send({
        from: this.from,
        to: email,
        subject: `Welcome to Helmwise ${tier === "premium" ? "Premium" : "Pro"}!`,
        html:
          this.getSubscriptionConfirmationHtml(userName, tier) +
          this.getUnsubscribeFooter(email),
        headers: {
          "List-Unsubscribe": `<${unsubUrl}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
      });

      await this.logEmailSent(userId, "subscription_confirmation", email);
    } catch (error) {
      logger.error(
        { error, userId, tier },
        "Failed to send subscription confirmation",
      );
      throw error;
    }
  }

  async sendCancellationConfirmation(
    userId: string,
    email: string,
    userName: string,
    endDate: Date,
  ): Promise<void> {
    try {
      const unsubUrl = `${process.env.NEXT_PUBLIC_APP_URL || "https://helmwise.co"}/unsubscribe?email=${encodeURIComponent(email)}`;
      await resend.emails.send({
        from: this.from,
        to: email,
        subject: "Your Helmwise subscription has been cancelled",
        html:
          this.getCancellationConfirmationHtml(userName, endDate) +
          this.getUnsubscribeFooter(email),
        headers: {
          "List-Unsubscribe": `<${unsubUrl}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
      });

      await this.logEmailSent(userId, "cancellation_confirmation", email);
    } catch (error) {
      logger.error(
        { error, userId },
        "Failed to send cancellation confirmation",
      );
      throw error;
    }
  }

  /**
   * GDPR account-deletion receipt — sent after the Supabase admin delete
   * succeeds. This is a transactional/informational email: no unsubscribe
   * footer (the account is already gone), no email_logs entry (the user_id
   * FK would dangle), and all errors are swallowed so a Resend outage can
   * never block the user's right to erasure.
   */
  async sendAccountDeletionReceipt(
    email: string,
    deletedAt: Date,
  ): Promise<void> {
    try {
      await resend.emails.send({
        from: this.from,
        to: email,
        subject: "Your Helmwise account has been deleted",
        html: this.getAccountDeletionReceiptHtml(deletedAt),
      });
      logger.info(
        { email, deletedAt: deletedAt.toISOString() },
        "Account deletion receipt sent",
      );
    } catch (error) {
      // Swallow — deletion already succeeded; the receipt is a courtesy.
      logger.error({ error, email }, "Failed to send account deletion receipt");
    }
  }

  private getAccountDeletionReceiptHtml(deletedAt: Date): string {
    const formatted = deletedAt.toUTCString();
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://helmwise.co";
    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
        <h1 style="font-size: 24px; margin-top: 0;">Account deletion confirmed</h1>
        <p style="color: #475569; font-size: 16px; line-height: 24px;">
          Your Helmwise account was permanently deleted on <strong>${formatted}</strong>.
          This email is your record of the deletion — please keep it for your files.
        </p>
        <p style="color: #475569; font-size: 16px; line-height: 24px;">
          The following data was removed from our production database:
        </p>
        <ul style="color: #475569; font-size: 16px; line-height: 24px;">
          <li>Account and login credentials</li>
          <li>Vessel profiles</li>
          <li>Passage plans and checklists</li>
          <li>Usage history and personal preferences</li>
        </ul>
        <p style="color: #475569; font-size: 16px; line-height: 24px;">
          As described in our <a href="${appUrl}/privacy" style="color: #0ea5e9;">Privacy Policy</a>,
          safety audit logs are retained in anonymized form for maritime compliance, and billing
          records are retained for tax purposes. No personally identifying information about you
          remains in those records.
        </p>
        <p style="color: #475569; font-size: 16px; line-height: 24px;">
          <strong>Didn't request this?</strong> Contact
          <a href="mailto:privacy@helmwise.co" style="color: #0ea5e9;">privacy@helmwise.co</a>
          immediately.
        </p>
        <p style="color: #475569; font-size: 16px; line-height: 24px;">— The Helmwise team</p>
        <div style="padding: 16px 0; text-align: center; color: #94a3b8; font-size: 12px; border-top: 1px solid #e2e8f0; margin-top: 24px;">
          Helmwise, Inc. &bull; Maritime passage planning software
        </div>
      </div>
    `;
  }

  async sendFleetInvitationEmail(
    inviteeEmail: string,
    inviteeName: string,
    fleetName: string,
    inviterName: string,
    role: string,
    invitationToken: string,
  ): Promise<void> {
    try {
      const acceptUrl = `${process.env.NEXT_PUBLIC_APP_URL}/fleet/invite/${invitationToken}`;

      await resend.emails.send({
        from: this.from,
        to: inviteeEmail,
        subject: `You've been invited to join ${fleetName} on Helmwise`,
        html: this.getFleetInvitationHtml(
          inviteeName,
          fleetName,
          inviterName,
          role,
          acceptUrl,
        ),
      });

      logger.info(
        { email: inviteeEmail, fleetName, inviterName },
        "Fleet invitation email sent",
      );
    } catch (error) {
      logger.error(
        { error, email: inviteeEmail, fleetName },
        "Failed to send fleet invitation email",
      );
      throw error;
    }
  }

  private getFleetInvitationHtml(
    inviteeName: string,
    fleetName: string,
    inviterName: string,
    role: string,
    acceptUrl: string,
  ): string {
    const roleLabel =
      role === "admin"
        ? "Administrator"
        : role === "captain"
          ? "Captain"
          : role === "crew"
            ? "Crew Member"
            : "Viewer";

    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto;">
        <div style="background-color: #0ea5e9; padding: 24px; text-align: center;">
          <h2 style="color: white; margin: 0; font-size: 24px;">⛵ You're Invited!</h2>
        </div>
        <div style="padding: 32px; background-color: #f8fafc;">
          <h1 style="color: #1e293b; font-size: 24px; margin-top: 0;">Hello ${inviteeName},</h1>
          <p style="color: #64748b; font-size: 16px; line-height: 24px;">
            <strong>${inviterName}</strong> has invited you to join <strong>${fleetName}</strong> as a <strong>${roleLabel}</strong> on Helmwise.
          </p>
          <p style="color: #64748b; font-size: 16px; line-height: 24px;">
            As a ${roleLabel.toLowerCase()}, you'll be able to collaborate on passage planning, view fleet vessels, and share sailing insights with your team.
          </p>
          <div style="text-align: center; margin: 32px 0;">
            <a href="${acceptUrl}" style="display: inline-block; background-color: #0ea5e9; color: white; padding: 16px 32px; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 16px;">
              Accept Invitation
            </a>
          </div>
          <p style="color: #94a3b8; font-size: 14px; text-align: center;">
            This invitation expires in 7 days. If you don't have a Helmwise account, you'll be prompted to create one.
          </p>
        </div>
        <div style="padding: 16px; text-align: center; color: #94a3b8; font-size: 12px;">
          <p>If you don't want to join this fleet, you can safely ignore this email.</p>
        </div>
      </div>
    `;
  }

  private async getUserMonthlyStats(userId: string, month: Date) {
    const startOfMonth = new Date(month.getFullYear(), month.getMonth(), 1);
    const endOfMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0);

    const { data: passages, error } = await this.supabase
      .from("passages")
      .select("*")
      .eq("user_id", userId)
      .gte("created_at", startOfMonth.toISOString())
      .lte("created_at", endOfMonth.toISOString());

    if (error) throw error;

    const stats = {
      passagesPlanned: passages?.length || 0,
      totalDistance:
        passages?.reduce(
          (sum: number, p: any) => sum + (p.distance_nm || 0),
          0,
        ) || 0,
      portsVisited: new Set(
        passages?.flatMap((p: any) => [p.start_port, p.end_port]) || [],
      ).size,
      hoursAtSea:
        passages?.reduce((sum: number, p: any) => {
          if (p.departure_time && p.arrival_time) {
            const hours =
              (new Date(p.arrival_time).getTime() -
                new Date(p.departure_time).getTime()) /
              (1000 * 60 * 60);
            return sum + hours;
          }
          return sum;
        }, 0) || 0,
    };

    return stats;
  }

  private async logEmailSent(
    userId: string,
    type: string,
    recipient: string,
  ): Promise<void> {
    try {
      // supabase-js .insert() does not throw — it resolves with { error }.
      // Inspect it explicitly so audit-log failures are not silently discarded.
      const { error } = await this.supabase.from("email_logs").insert({
        user_id: userId,
        type,
        recipient,
        sent_at: new Date().toISOString(),
      });
      if (error) {
        logger.error({ error, userId, type }, "Failed to log email");
      }
    } catch (error) {
      logger.error({ error, userId, type }, "Failed to log email");
    }
  }

  /**
   * Delete email audit-log rows older than the given retention window.
   * Returns the number of rows deleted (0 on error/none).
   */
  async cleanupOldEmailLogs(retentionDays = 90): Promise<number> {
    const cutoff = new Date(
      Date.now() - retentionDays * 24 * 60 * 60 * 1000,
    ).toISOString();
    const { data, error } = await this.supabase
      .from("email_logs")
      .delete()
      .lt("sent_at", cutoff)
      .select("id");
    if (error) {
      logger.error({ error, retentionDays }, "Failed to delete old email logs");
      throw error;
    }
    return Array.isArray(data) ? data.length : 0;
  }

  // Email HTML templates (simplified versions)
  private getWelcomeEmailHtml(userName: string): string {
    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto;">
        <h1 style="color: #1e293b; font-size: 32px; text-align: center;">Welcome aboard, ${userName}!</h1>
        <p style="color: #64748b; font-size: 16px; line-height: 24px;">
          We're thrilled to have you join Helmwise. Start planning smarter, safer passages with AI-powered insights.
        </p>
        <div style="text-align: center; margin: 32px 0;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard" style="display: inline-block; background-color: #0ea5e9; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600;">
            Start Planning Your First Passage
          </a>
        </div>
      </div>
    `;
  }

  private getTrialEndingEmailHtml(daysRemaining: number): string {
    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto;">
        <div style="background-color: #fef3c7; padding: 12px; text-align: center; margin-bottom: 24px;">
          <p style="color: #92400e; font-weight: 600; margin: 0;">⏰ Your trial ends in ${daysRemaining} days</p>
        </div>
        <h1 style="color: #1e293b; font-size: 28px; text-align: center;">Don't lose your passage planning momentum!</h1>
        <p style="color: #64748b; font-size: 16px; line-height: 24px;">
          Upgrade now to keep planning unlimited passages with advanced features.
        </p>
        <div style="text-align: center; margin: 32px 0;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/pricing" style="display: inline-block; background-color: #0ea5e9; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600;">
            Upgrade Now & Save 20%
          </a>
        </div>
      </div>
    `;
  }

  private getUsageReportEmailHtml(
    month: string,
    year: number,
    stats: any,
  ): string {
    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto;">
        <h1 style="color: #1e293b; font-size: 32px; text-align: center;">Your ${month} sailing summary</h1>
        <div style="background-color: #f8fafc; padding: 32px; margin: 24px 0; text-align: center;">
          <div style="display: inline-block; margin: 0 16px;">
            <p style="color: #0ea5e9; font-size: 36px; font-weight: 700; margin: 0;">${stats.passagesPlanned}</p>
            <p style="color: #64748b; font-size: 14px; text-transform: uppercase;">Passages</p>
          </div>
          <div style="display: inline-block; margin: 0 16px;">
            <p style="color: #0ea5e9; font-size: 36px; font-weight: 700; margin: 0;">${stats.totalDistance.toLocaleString()}</p>
            <p style="color: #64748b; font-size: 14px; text-transform: uppercase;">Nautical Miles</p>
          </div>
        </div>
        <div style="text-align: center;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard" style="display: inline-block; background-color: #0ea5e9; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600;">
            Plan Your Next Passage
          </a>
        </div>
      </div>
    `;
  }

  private getSubscriptionConfirmationHtml(
    userName: string,
    tier: "premium" | "pro",
  ): string {
    const planName = tier === "premium" ? "Premium" : "Pro";
    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto;">
        <h1 style="color: #1e293b; font-size: 24px;">Welcome to ${planName}, ${userName}!</h1>
        <p style="color: #64748b; font-size: 16px; line-height: 24px;">
          Your subscription is now active. You can manage it anytime from your account settings.
        </p>
        <div style="text-align: center; margin: 32px 0;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard" style="display: inline-block; background-color: #0ea5e9; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600;">
            Start Planning
          </a>
        </div>
      </div>
    `;
  }

  private getCancellationConfirmationHtml(
    userName: string,
    endDate: Date,
  ): string {
    const formattedDate = endDate.toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });

    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto;">
        <h1 style="color: #1e293b; font-size: 24px;">We're sorry to see you go, ${userName}</h1>
        <p style="color: #64748b; font-size: 16px; line-height: 24px;">
          Your subscription has been cancelled. You'll continue to have access until ${formattedDate}.
        </p>
        <div style="text-align: center; margin: 32px 0;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/account" style="display: inline-block; background-color: #0ea5e9; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600;">
            Manage Account
          </a>
        </div>
      </div>
    `;
  }

  // Send a float plan to a single recipient as a PDF attachment. Caller iterates
  // over the recipient list so per-recipient failures can be surfaced (one bad
  // address must not cancel delivery to the others). The PDF carries the full
  // safety contract; the email body is a brief framing message that explains
  // what to do without burying it in marketing copy.
  async sendFloatPlanEmail(args: {
    to: string;
    recipientName: string;
    senderName: string;
    vesselName: string;
    departurePort: string;
    destinationPort: string;
    eta: string;
    pdfBuffer: Buffer;
  }): Promise<{ id: string }> {
    const {
      to,
      recipientName,
      senderName,
      vesselName,
      departurePort,
      destinationPort,
      eta,
      pdfBuffer,
    } = args;
    const subject = `Float plan: ${vesselName} departing ${departurePort}`;
    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto;">
        <p>Hi ${recipientName},</p>
        <p><strong>${senderName}</strong> has shared a float plan with you for an upcoming passage.</p>
        <table style="border-collapse: collapse; margin: 16px 0; font-size: 14px;">
          <tr><td style="padding: 4px 12px 4px 0; color: #64748b;">Vessel</td><td style="padding: 4px 0;"><strong>${vesselName}</strong></td></tr>
          <tr><td style="padding: 4px 12px 4px 0; color: #64748b;">From</td><td style="padding: 4px 0;">${departurePort}</td></tr>
          <tr><td style="padding: 4px 12px 4px 0; color: #64748b;">To</td><td style="padding: 4px 0;">${destinationPort}</td></tr>
          <tr><td style="padding: 4px 12px 4px 0; color: #64748b;">ETA</td><td style="padding: 4px 0;">${eta}</td></tr>
        </table>
        <div style="background: #fff7ed; border-left: 4px solid #f59e0b; padding: 12px 16px; margin: 16px 0; font-size: 14px;">
          <p style="margin: 0 0 8px;"><strong>Helmwise does NOT automatically alert authorities.</strong></p>
          <p style="margin: 0;">You are receiving this plan because ${senderName} has identified you as someone who should know if they are overdue. The attached PDF explains exactly what to do if ${vesselName} does not check in by the ETA above.</p>
        </div>
        <p>Please save the attached PDF somewhere accessible — phone, email star, printed copy in your wallet.</p>
        <p>Fair winds,<br/>Helmwise</p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;"/>
        <p style="font-size: 12px; color: #94a3b8;">
          This message was sent at the request of ${senderName} (${senderName ? "the person planning the passage" : "the operator"}).
          Helmwise (helmwise.co) is a maritime passage planning tool — not a registered SAR service.
        </p>
      </div>
    `;
    const result = await resend.emails.send({
      from: this.from,
      to,
      subject,
      html,
      attachments: [
        {
          filename: `float-plan-${vesselName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.pdf`,
          content: pdfBuffer,
        },
      ],
    });
    const id =
      (result as unknown as { data?: { id?: string } }).data?.id ??
      (result as unknown as { id?: string }).id ??
      "unknown";
    logger.info(
      { to, vesselName, resendId: id },
      "Float plan email dispatched",
    );
    return { id };
  }

  // R4 — weather drift alert. Concise, actionable email pointing the user
  // back at the planner. Triggers only when the saved passage's risk score
  // has dropped by >= 10 points since it was planned.
  async sendWeatherDriftAlert(args: {
    to: string;
    recipientName: string;
    vesselName: string;
    from: string;
    to_: string;
    oldScore: number;
    newScore: number;
    newStatus: string;
    scoreDrop: number;
    topContributors: string[];
    replanUrl: string;
  }): Promise<void> {
    const statusColor =
      args.newStatus === "NO-GO"
        ? "#dc2626"
        : args.newStatus === "CAUTION"
          ? "#f59e0b"
          : "#16a34a";
    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto;">
        <p>Hi ${args.recipientName},</p>
        <p>The forecast for your upcoming passage has changed materially since you planned it.</p>
        <table style="border-collapse: collapse; margin: 16px 0; font-size: 14px;">
          <tr><td style="padding: 4px 12px 4px 0; color: #64748b;">Vessel</td><td style="padding: 4px 0;"><strong>${args.vesselName}</strong></td></tr>
          <tr><td style="padding: 4px 12px 4px 0; color: #64748b;">Route</td><td style="padding: 4px 0;">${args.from} → ${args.to_}</td></tr>
          <tr><td style="padding: 4px 12px 4px 0; color: #64748b;">Previous score</td><td style="padding: 4px 0;">${args.oldScore}/100</td></tr>
          <tr><td style="padding: 4px 12px 4px 0; color: #64748b;">Current score</td><td style="padding: 4px 0; color: ${statusColor}; font-weight: 600;">${args.newScore}/100 (${args.newStatus})</td></tr>
          <tr><td style="padding: 4px 12px 4px 0; color: #64748b;">Drop</td><td style="padding: 4px 0;">${args.scoreDrop} points</td></tr>
        </table>
        ${
          args.topContributors.length > 0
            ? `<p style="font-size: 14px;"><strong>What changed:</strong></p>
               <ul style="font-size: 14px; line-height: 1.6;">
                 ${args.topContributors.map((c) => `<li>${c}</li>`).join("\n")}
               </ul>`
            : ""
        }
        <p style="margin: 24px 0;">
          <a href="${args.replanUrl}" style="display: inline-block; padding: 10px 20px; background: #0ea5e9; color: white; text-decoration: none; border-radius: 6px; font-weight: 600;">Re-plan now</a>
        </p>
        <p style="font-size: 12px; color: #94a3b8; margin-top: 24px;">
          This alert was triggered because your saved passage departs in the next 72 hours and the forecast worsened by 10 or more risk points.
          Manage notification preferences at <a href="${args.replanUrl.replace("/planner", "/account/notifications")}" style="color: #64748b;">account/notifications</a>.
        </p>
      </div>
    `;
    await resend.emails.send({
      from: this.from,
      to: args.to,
      subject: `Weather changed for ${args.vesselName} passage`,
      html,
    });
    logger.info(
      { to: args.to, vesselName: args.vesselName, scoreDrop: args.scoreDrop },
      "Weather drift alert email sent",
    );
  }

  // V2 — vessel maintenance overdue alert. Sent once per user per
  // 7-day-dedup window with all overdue items batched. Items grouped by
  // vessel in the HTML body.
  async sendMaintenanceDueAlert(args: {
    to: string;
    recipientName: string;
    items: Array<{
      vesselName: string;
      itemName: string;
      reason: string;
    }>;
    manageUrl: string;
  }): Promise<void> {
    // Group items by vessel for cleaner HTML rendering.
    const byVessel = new Map<string, typeof args.items>();
    for (const it of args.items) {
      const bucket = byVessel.get(it.vesselName) ?? [];
      bucket.push(it);
      byVessel.set(it.vesselName, bucket);
    }
    const vesselSections = Array.from(byVessel.entries())
      .map(
        ([vesselName, items]) => `
        <p style="font-size: 14px; font-weight: 600; margin: 16px 0 4px 0;">
          ${escapeHtml(vesselName)}
        </p>
        <ul style="font-size: 14px; line-height: 1.7; margin: 0; padding-left: 24px;">
          ${items
            .map(
              (i) =>
                `<li><strong>${escapeHtml(i.itemName)}</strong> — ${escapeHtml(i.reason)}</li>`,
            )
            .join("\n")}
        </ul>`,
      )
      .join("\n");

    const totalCount = args.items.length;
    const subject =
      totalCount === 1
        ? `Maintenance overdue: ${args.items[0].itemName}`
        : `${totalCount} maintenance items overdue`;

    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto;">
        <p>Hi ${escapeHtml(args.recipientName)},</p>
        <p>The following maintenance items are past their service interval:</p>
        ${vesselSections}
        <p style="margin: 24px 0;">
          <a href="${args.manageUrl}" style="display: inline-block; padding: 10px 20px; background: #0ea5e9; color: white; text-decoration: none; border-radius: 6px; font-weight: 600;">Update maintenance log</a>
        </p>
        <p style="font-size: 12px; color: #94a3b8; margin-top: 24px;">
          You're getting this because you've tracked these items in Helmwise. We send maintenance reminders at most once per week.
          Manage notification preferences at <a href="${args.manageUrl.replace("/account/vessels", "/account/notifications")}" style="color: #64748b;">account/notifications</a>.
        </p>
      </div>
    `;
    await resend.emails.send({
      from: this.from,
      to: args.to,
      subject,
      html,
    });
    logger.info(
      { to: args.to, itemCount: totalCount },
      "Maintenance due alert email sent",
    );
  }
}

function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Export singleton instance
export const emailService = new EmailService();
