/**
 * MaritimeAgentSquad — Neuro-Symbolic 5-Agent AI Orchestration Layer
 *
 * Architecture invariant (Life-Safety):
 *   1. Deterministic engines (RouteEngine, MetOcean, Tidal, SafetyKernel) compute
 *      ALL geometry, depths, tides, weather thresholds, and blocking statuses.
 *   2. Five specialized OpenRouter-routed AI agents (mixing Claude, Gemini, and
 *      OpenAI across fast + flagship reasoning tiers) synthesize, cross-examine,
 *      detect compound risks, and produce plain-English Skipper Briefings strictly
 *      grounded in deterministic tool payloads with verifiable citation IDs.
 *   3. HARD VETO GUARD: `enforceDeterministicSafetyVeto()` structurally prevents
 *      any AI agent from downgrading a kernel NO-GO, ROUTE_INFEASIBLE, or
 *      SAFETY_UNVERIFIED status. Agents may ONLY maintain or escalate caution.
 */
import { Logger } from 'pino';
import { Pool } from 'pg';
import { z } from 'zod';
import { OpenRouterClient, type AgentRoleId } from './OpenRouterClient';

export type GoNoGoVerdict = 'GO' | 'CAUTION' | 'NO-GO';

const VERDICT_RANK: Record<GoNoGoVerdict, number> = {
  GO: 0,
  CAUTION: 1,
  'NO-GO': 2,
};

/**
 * Life-safety veto guard: AI agents may escalate risk (GO -> CAUTION -> NO-GO)
 * based on compound hazards, but can NEVER downgrade a deterministic kernel verdict.
 */
export function enforceDeterministicSafetyVeto(
  kernelVerdict: GoNoGoVerdict,
  planStatus: string,
  aiProposedVerdict?: GoNoGoVerdict,
): { finalVerdict: GoNoGoVerdict; escalatedByAi: boolean; vetoApplied: boolean } {
  if (planStatus === 'ROUTE_INFEASIBLE' || planStatus === 'SAFETY_UNVERIFIED') {
    return {
      finalVerdict: 'NO-GO',
      escalatedByAi: false,
      vetoApplied: aiProposedVerdict !== 'NO-GO' && aiProposedVerdict !== undefined,
    };
  }

  if (!aiProposedVerdict) {
    return { finalVerdict: kernelVerdict, escalatedByAi: false, vetoApplied: false };
  }

  if (VERDICT_RANK[aiProposedVerdict] < VERDICT_RANK[kernelVerdict]) {
    // AI tried to weaken deterministic safety verdict — VETOED!
    return {
      finalVerdict: kernelVerdict,
      escalatedByAi: false,
      vetoApplied: true,
    };
  }

  return {
    finalVerdict: aiProposedVerdict,
    escalatedByAi: VERDICT_RANK[aiProposedVerdict] > VERDICT_RANK[kernelVerdict],
    vetoApplied: false,
  };
}

// Strict Zod schemas for each specialist AI agent output
const MetOceanBriefSchema = z.object({
  headline: z.string(),
  synopticSummary: z.string(),
  modelConfidence: z.enum(['high', 'moderate', 'low', 'beyond_horizon']),
  sailAndReefPlan: z.array(z.string()).default([]),
  windowAdvice: z.string(),
  citations: z.array(z.string()).default([]),
});

const PilotageBriefSchema = z.object({
  headline: z.string(),
  tidalGateAdvice: z.string(),
  harborApproachNotes: z.array(z.string()).default([]),
  daylightLandfallAssessment: z.string(),
  citations: z.array(z.string()).default([]),
});

const SafetyAuditSchema = z.object({
  proposedVerdict: z.enum(['GO', 'CAUTION', 'NO-GO']),
  headline: z.string(),
  compoundRisks: z.array(z.string()).default([]),
  bailoutRefugeAssessment: z.string(),
  mandatoryPreDepartureChecks: z.array(z.string()).default([]),
  citations: z.array(z.string()).default([]),
});

const LogisticsBriefSchema = z.object({
  headline: z.string(),
  customsAndClearance: z.string(),
  provisioningHighlights: z.array(z.string()).default([]),
  commsAndEmergencySummary: z.string(),
  citations: z.array(z.string()).default([]),
});

const WatchOfficerSynthesisSchema = z.object({
  executiveBriefing: z.string(),
  keyDecisions: z.array(z.string()).default([]),
  goNoGoRationale: z.string(),
  suggestedFollowUpQuestions: z.array(z.string()).default([]),
});

export const NaturalLanguageIntentSchema = z.object({
  departureName: z.string().nullable().default(null),
  destinationName: z.string().nullable().default(null),
  waypoints: z.array(z.string()).default([]),
  departureTimeHint: z.string().nullable().default(null),
  vesselLengthFt: z.number().nullable().default(null),
  vesselDraftFt: z.number().nullable().default(null),
  crewSize: z.number().int().nullable().default(null),
  crewExperience: z
    .enum(['novice', 'intermediate', 'advanced', 'professional'])
    .nullable()
    .default(null),
  maxWindKt: z.number().nullable().default(null),
  avoidNightSailing: z.boolean().default(false),
  clarifyingQuestions: z.array(z.string()).default([]),
  confidence: z.number().min(0).max(1).default(0.7),
});

export const CopilotAnswerSchema = z.object({
  answer: z.string(),
  safetyCaveats: z.array(z.string()).default([]),
  suggestedAdjustments: z.array(z.string()).default([]),
  citations: z.array(z.string()).default([]),
});

export interface AgentRunRecord {
  role: AgentRoleId;
  agentName: string;
  model: string;
  status: 'completed' | 'skipped' | 'failed';
  latencyMs: number;
  totalTokens: number;
  estimatedCostUsd: number;
  error?: string;
}

export interface MultiAgentBriefing {
  aiEnabled: boolean;
  generatedAt: string;
  deterministicVerdict: GoNoGoVerdict;
  finalVerdict: GoNoGoVerdict;
  escalatedByAi: boolean;
  vetoApplied: boolean;
  watchOfficer: z.infer<typeof WatchOfficerSynthesisSchema>;
  metocean?: z.infer<typeof MetOceanBriefSchema>;
  pilotage?: z.infer<typeof PilotageBriefSchema>;
  safetyOfficer?: z.infer<typeof SafetyAuditSchema>;
  logistics?: z.infer<typeof LogisticsBriefSchema>;
  agentRuns: AgentRunRecord[];
  totalTokens: number;
  estimatedCostUsd: number;
  modelRouting: Record<string, string>;
}

export type AgentProgressCallback = (event: {
  role: AgentRoleId;
  agentName: string;
  status: 'running' | 'completed' | 'failed' | 'skipped';
  model?: string;
  summary?: string;
}) => void;

export class MaritimeAgentSquad {
  private readonly openRouter: OpenRouterClient;

  constructor(
    private readonly logger: Logger,
    private readonly pool?: Pool | null,
  ) {
    this.openRouter = new OpenRouterClient(logger);
  }

  isAiEnabled(): boolean {
    return this.openRouter.isConfigured();
  }

  getModelRouting() {
    return this.openRouter.getRoutingTable();
  }

  /**
   * Parse natural-language sailor request into structured passage inputs
   * (e.g. "Sail my 42ft sloop from Newport to Bermuda next Tuesday, crew of 2, avoid >25kt")
   */
  async parseNaturalLanguagePassage(prompt: string): Promise<{
    aiEnabled: boolean;
    intent: z.infer<typeof NaturalLanguageIntentSchema>;
    model?: string;
  }> {
    if (!this.openRouter.isConfigured()) {
      return {
        aiEnabled: false,
        intent: {
          departureName: null,
          destinationName: null,
          waypoints: [],
          departureTimeHint: null,
          vesselLengthFt: null,
          vesselDraftFt: null,
          crewSize: null,
          crewExperience: null,
          maxWindKt: null,
          avoidNightSailing: false,
          clarifyingQuestions: [
            'OpenRouter AI key is not configured — enter departure, destination, vessel draft, and crew experience in the form.',
          ],
          confidence: 0,
        },
      };
    }

    const res = await this.openRouter.completeStructured({
      role: 'coordinator',
      schema: NaturalLanguageIntentSchema,
      maxTokens: 700,
      temperature: 0.1,
      systemPrompt:
        "You are Helmwise's Watch Officer Coordinator AI. Extract structured maritime passage planning inputs from the skipper's request. " +
        'Return strict JSON matching the schema. Never invent vessel draft or crew experience if not stated — leave them null and ask a brief safety clarifying question in clarifyingQuestions.',
      userPrompt: JSON.stringify({ request: prompt, currentUtc: new Date().toISOString() }),
    });

    return {
      aiEnabled: true,
      intent: res.data,
      model: res.model,
    };
  }

  /**
   * Run the full 5-agent neuro-symbolic briefing strictly grounded in a
   * deterministic passage plan produced by the safety & routing engines.
   */
  async generatePassageBriefing(
    formattedPlan: any,
    options?: {
      userId?: string;
      requestId?: string;
      onProgress?: AgentProgressCallback;
    },
  ): Promise<MultiAgentBriefing> {
    const planStatus: string = formattedPlan?.status || 'OK';
    const kernelVerdict: GoNoGoVerdict =
      (formattedPlan?.summary?.safetyDecision as GoNoGoVerdict) ||
      (formattedPlan?.safety?.goNoGo as GoNoGoVerdict) ||
      'CAUTION';

    // Build compact, deterministic, citation-tagged ground-truth dossier
    const dossier = this.buildGroundTruthDossier(formattedPlan);
    const modelRouting = this.openRouter.getRoutingTable();

    if (!this.openRouter.isConfigured()) {
      return this.buildDeterministicFallbackBriefing(formattedPlan, planStatus, kernelVerdict, {
        ...modelRouting,
      });
    }

    const emit = options?.onProgress ?? (() => {});
    const agentRuns: AgentRunRecord[] = [];

    // Run specialist agents (MetOcean, Pilotage, Logistics, Adversarial Safety Officer) in parallel
    const runSpecialist = async <T>(
      role: AgentRoleId,
      agentName: string,
      schema: z.ZodType<T>,
      systemPrompt: string,
    ): Promise<T | undefined> => {
      const model = this.openRouter.getModelForRole(role);
      emit({ role, agentName, status: 'running', model });
      try {
        const res = await this.openRouter.completeStructured({
          role,
          schema,
          systemPrompt,
          userPrompt: JSON.stringify(dossier),
          temperature: role === 'safety' ? 0.15 : 0.25,
          maxTokens: 1000,
        });
        agentRuns.push({
          role,
          agentName,
          model: res.model,
          status: 'completed',
          latencyMs: res.latencyMs,
          totalTokens: res.totalTokens,
          estimatedCostUsd: res.estimatedCostUsd,
        });
        emit({
          role,
          agentName,
          status: 'completed',
          model: res.model,
          summary: (res.data as any)?.headline,
        });
        return res.data;
      } catch (err) {
        agentRuns.push({
          role,
          agentName,
          model,
          status: 'failed',
          latencyMs: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          error: err instanceof Error ? err.message : 'agent_failed',
        });
        emit({ role, agentName, status: 'failed', model });
        return undefined;
      }
    };

    const GROUNDING_RULE =
      'STRICT GROUNDING INVARIANT: Base every numeric value, warning, and recommendation ONLY on the provided JSON dossier. ' +
      'Never invent wind speeds, wave heights, depths, VHF channels, or phone numbers. Cite source tags from `citations` (e.g. [route], [weather], [tides], [safety], [ports]). Return strict JSON only.';

    const [metocean, pilotage, safetyOfficer, logistics] = await Promise.all([
      runSpecialist(
        'metocean',
        'MetOcean Analyst',
        MetOceanBriefSchema,
        `You are Helmwise's MetOcean Analyst Agent. Interpret forecast wind, gusts, waves, synoptic pressure drops, multi-model spread, and forecast horizon limits into practical tactical sailing guidance (reefing, tacking/angle, window timing). ${GROUNDING_RULE}`,
      ),
      runSpecialist(
        'tidal',
        'Coastal Pilotage & Tidal Agent',
        PilotageBriefSchema,
        `You are Helmwise's Coastal Pilotage & Tidal Agent. Analyze tidal heights, vertical datums (always name the datum!), tidal gates, wind-against-tide overfalls, harbor entry notes, and daylight landfall timing. ${GROUNDING_RULE}`,
      ),
      runSpecialist(
        'safety',
        'Adversarial Safety Officer',
        SafetyAuditSchema,
        `You are Helmwise's Adversarial Safety Officer (Devil's Advocate). Your job is to actively hunt for compound risks that individual rules might understate (e.g., crew fatigue + night landfall + lee shore + unverified depth/datum + forecast divergence). Evaluate ports of refuge under forecast wind direction. You may ESCALATE the deterministic kernel verdict (${kernelVerdict}) toward CAUTION or NO-GO, but NEVER downgrade it. ${GROUNDING_RULE}`,
      ),
      runSpecialist(
        'logistics',
        'Port & Logistics Agent',
        LogisticsBriefSchema,
        `You are Helmwise's Port & Logistics Agent. Summarize departure/arrival port readiness, international customs reminders if applicable, crew-scaled provisioning/reserves, and regional MRCC/VHF emergency contacts from the dossier. ${GROUNDING_RULE}`,
      ),
    ]);

    // Enforce deterministic safety kernel veto over AI Safety Officer proposal
    const veto = enforceDeterministicSafetyVeto(
      kernelVerdict,
      planStatus,
      safetyOfficer?.proposedVerdict,
    );

    // Final Watch Officer executive synthesis
    emit({
      role: 'coordinator',
      agentName: 'Watch Officer Coordinator',
      status: 'running',
      model: this.openRouter.getModelForRole('coordinator'),
    });

    let watchOfficer: z.infer<typeof WatchOfficerSynthesisSchema>;
    try {
      const synth = await this.openRouter.completeStructured({
        role: 'coordinator',
        schema: WatchOfficerSynthesisSchema,
        temperature: 0.2,
        maxTokens: 900,
        systemPrompt:
          `You are Helmwise's Watch Officer Coordinator. Synthesize the deterministic dossier and specialist agent reports into a crisp, authoritative Skipper's Pre-Departure Briefing. ` +
          `The binding verdict is ${veto.finalVerdict} (planStatus: ${planStatus}). Never contradict this binding verdict. Return strict JSON only.`,
        userPrompt: JSON.stringify({
          bindingVerdict: veto.finalVerdict,
          planStatus,
          dossier,
          specialists: { metocean, pilotage, safetyOfficer, logistics },
        }),
      });
      watchOfficer = synth.data;
      agentRuns.push({
        role: 'coordinator',
        agentName: 'Watch Officer Coordinator',
        model: synth.model,
        status: 'completed',
        latencyMs: synth.latencyMs,
        totalTokens: synth.totalTokens,
        estimatedCostUsd: synth.estimatedCostUsd,
      });
      emit({
        role: 'coordinator',
        agentName: 'Watch Officer Coordinator',
        status: 'completed',
        model: synth.model,
      });
    } catch (err) {
      agentRuns.push({
        role: 'coordinator',
        agentName: 'Watch Officer Coordinator',
        model: this.openRouter.getModelForRole('coordinator'),
        status: 'failed',
        latencyMs: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        error: err instanceof Error ? err.message : 'synthesis_failed',
      });
      watchOfficer = {
        executiveBriefing: `Deterministic passage analysis completed with binding verdict ${veto.finalVerdict} (${planStatus}). Review specialist weather, tidal, and safety panels before departure.`,
        keyDecisions: (formattedPlan?.summary?.warnings || []).slice(0, 4),
        goNoGoRationale: `Binding safety kernel verdict: ${veto.finalVerdict}.`,
        suggestedFollowUpQuestions: [
          'What if we delay departure by 12 hours?',
          'Which bailout port of refuge has the best shelter from the forecast wind?',
        ],
      };
    }

    const totalTokens = agentRuns.reduce((s, r) => s + r.totalTokens, 0);
    const estimatedCostUsd = Number(
      agentRuns.reduce((s, r) => s + r.estimatedCostUsd, 0).toFixed(6),
    );

    const briefing: MultiAgentBriefing = {
      aiEnabled: true,
      generatedAt: new Date().toISOString(),
      deterministicVerdict: kernelVerdict,
      finalVerdict: veto.finalVerdict,
      escalatedByAi: veto.escalatedByAi,
      vetoApplied: veto.vetoApplied,
      watchOfficer,
      metocean,
      pilotage,
      safetyOfficer,
      logistics,
      agentRuns,
      totalTokens,
      estimatedCostUsd,
      modelRouting: { ...modelRouting },
    };

    // Persist immutable audit ledger row (best-effort)
    await this.recordAuditSnapshot(formattedPlan, briefing, options?.userId, options?.requestId);

    return briefing;
  }

  /**
   * Conversational Watch Officer Co-Pilot for follow-up questions about an active passage plan.
   */
  async answerCopilotQuestion(
    question: string,
    formattedPlan: any,
    history: Array<{ role: 'user' | 'assistant'; content: string }> = [],
  ): Promise<z.infer<typeof CopilotAnswerSchema> & { aiEnabled: boolean; model?: string }> {
    const dossier = this.buildGroundTruthDossier(formattedPlan);
    if (!this.openRouter.isConfigured()) {
      return {
        aiEnabled: false,
        answer:
          'AI Co-Pilot requires OPENROUTER_API_KEY on the server. All deterministic route, weather, tidal, and safety checks above remain active.',
        safetyCaveats: [
          'Verify all waypoints, depths, and weather broadcasts against official hydrographic charts and Notices to Mariners.',
        ],
        suggestedAdjustments: [],
        citations: ['[safety]'],
      };
    }

    const res = await this.openRouter.completeStructured({
      role: 'safety',
      schema: CopilotAnswerSchema,
      temperature: 0.2,
      maxTokens: 900,
      systemPrompt:
        "You are Helmwise's Watch Officer AI Co-Pilot answering a skipper's follow-up question about their active passage plan. " +
        'Ground every answer strictly in the provided deterministic plan dossier. NEVER override a NO-GO, ROUTE_INFEASIBLE, or SAFETY_UNVERIFIED verdict. ' +
        "When the skipper asks 'what if' about a new departure time or waypoint, explain the trade-off and suggest running a fresh deterministic re-plan to verify geometry and safety. Return strict JSON.",
      userPrompt: JSON.stringify({
        question,
        recentHistory: history.slice(-6),
        dossier,
      }),
    });

    return {
      aiEnabled: true,
      model: res.model,
      ...res.data,
    };
  }

  private buildGroundTruthDossier(plan: any) {
    return {
      planStatus: plan?.status || 'OK',
      deterministicVerdict: plan?.summary?.safetyDecision || plan?.safety?.goNoGo || 'CAUTION',
      riskScore: plan?.riskScore
        ? {
            overall: plan.riskScore.overall,
            verdict: plan.riskScore.verdict,
            hardFails: plan.riskScore.hardFails,
            categories: plan.riskScore.categories,
          }
        : null,
      route: {
        citation: '[route]',
        distanceNm: plan?.route?.totalDistance,
        estimatedTime: plan?.summary?.estimatedTime,
        waypointCount: plan?.route?.waypoints?.length ?? 0,
        routeFailure: plan?.routeFailure ?? null,
        routeAdjustment: plan?.routeAdjustment ?? null,
      },
      weather: {
        citation: '[weather]',
        departure: plan?.weather?.departure,
        destination: plan?.weather?.destination,
        routeWeatherCoverage: plan?.routeWeather?.coverage ?? null,
        modelComparison: plan?.modelComparison ?? null,
      },
      tides: {
        citation: '[tides]',
        departure: plan?.tidal?.departure
          ? {
              station: plan.tidal.departure.station,
              datum: plan.tidal.departure.datum,
              units: plan.tidal.departure.units,
              modelled: plan.tidal.departure.modelled,
              nextTideFormatted: plan.tidal.departure.nextTideFormatted,
              caveat: plan.tidal.departure.caveat,
            }
          : null,
        destination: plan?.tidal?.destination
          ? {
              station: plan.tidal.destination.station,
              datum: plan.tidal.destination.datum,
              units: plan.tidal.destination.units,
              modelled: plan.tidal.destination.modelled,
              nextTideFormatted: plan.tidal.destination.nextTideFormatted,
              caveat: plan.tidal.destination.caveat,
            }
          : null,
      },
      safety: {
        citation: '[safety]',
        warnings: (plan?.summary?.warnings || []).slice(0, 20),
        hazards: (plan?.safety?.hazards || []).slice(0, 15),
        emergencyContacts: plan?.safety?.emergencyContacts,
      },
      ports: {
        citation: '[ports]',
        departure: plan?.port?.departure?.name,
        destination: plan?.port?.destination?.name,
        emergencyHarbors: (plan?.port?.emergencyHarbors || []).slice(0, 6),
      },
    };
  }

  private buildDeterministicFallbackBriefing(
    plan: any,
    planStatus: string,
    kernelVerdict: GoNoGoVerdict,
    modelRouting: Record<string, string>,
  ): MultiAgentBriefing {
    const warnings: string[] = plan?.summary?.warnings || [];
    return {
      aiEnabled: false,
      generatedAt: new Date().toISOString(),
      deterministicVerdict: kernelVerdict,
      finalVerdict:
        planStatus === 'ROUTE_INFEASIBLE' || planStatus === 'SAFETY_UNVERIFIED'
          ? 'NO-GO'
          : kernelVerdict,
      escalatedByAi: false,
      vetoApplied: false,
      watchOfficer: {
        executiveBriefing:
          `Deterministic Safety Kernel verdict: ${kernelVerdict} (status: ${planStatus}). ` +
          `Distance: ${plan?.summary?.totalDistance ?? 'n/a'}, Estimated time: ${plan?.summary?.estimatedTime ?? 'n/a'}. ` +
          `Configure OPENROUTER_API_KEY to enable live 5-agent AI MetOcean, Pilotage, and Adversarial Safety briefings.`,
        keyDecisions: warnings.slice(0, 5),
        goNoGoRationale: `Computed purely by deterministic Safety Kernel (${warnings.length} active warning(s)).`,
        suggestedFollowUpQuestions: [],
      },
      agentRuns: [],
      totalTokens: 0,
      estimatedCostUsd: 0,
      modelRouting,
    };
  }

  private async recordAuditSnapshot(
    plan: any,
    briefing: MultiAgentBriefing,
    userId?: string,
    requestId?: string,
  ): Promise<void> {
    if (!this.pool) return;
    try {
      await this.pool.query(
        `INSERT INTO public.passage_audit_snapshots (
           user_id, request_id, plan_status, deterministic_verdict, final_verdict,
           safety_kernel_payload, ai_agent_runs, total_tokens, estimated_cost_usd
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)`,
        [
          userId ?? null,
          requestId ?? plan?.id ?? `req-${Date.now()}`,
          plan?.status ?? 'OK',
          briefing.deterministicVerdict,
          briefing.finalVerdict,
          JSON.stringify({
            riskScore: plan?.riskScore ?? null,
            warnings: (plan?.summary?.warnings || []).slice(0, 30),
            escalatedByAi: briefing.escalatedByAi,
            vetoApplied: briefing.vetoApplied,
          }),
          JSON.stringify(briefing.agentRuns),
          briefing.totalTokens,
          briefing.estimatedCostUsd,
        ],
      );
    } catch (err) {
      this.logger.debug(
        { err },
        'Skipping passage_audit_snapshots write (table may not be migrated yet)',
      );
    }
  }
}
