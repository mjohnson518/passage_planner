/**
 * OpenRouterClient — Model-Agnostic Multi-Provider LLM Router for Helmwise
 *
 * Uses OpenRouter (https://openrouter.ai/api/v1) so Helmwise can orchestrate
 * a deliberate mix of Claude, Gemini, and OpenAI models across fast + flagship
 * reasoning tiers with automatic provider fallback chains, strict AbortController
 * timeouts, Zod JSON validation, and token/cost accounting.
 */
import { Logger } from 'pino';
import { z } from 'zod';

export type AgentRoleId = 'coordinator' | 'metocean' | 'tidal' | 'safety' | 'logistics';

export interface OpenRouterModelConfig {
  coordinator: string;
  metocean: string;
  tidal: string;
  safety: string;
  logistics: string;
  fallback: string;
}

export interface OpenRouterCompletionOptions<T> {
  role: AgentRoleId;
  systemPrompt: string;
  userPrompt: string;
  schema: z.ZodType<T>;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  modelOverride?: string;
}

export interface OpenRouterCompletionResult<T> {
  data: T;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
}

const DEFAULT_MODELS: OpenRouterModelConfig = {
  coordinator: process.env.OPENROUTER_MODEL_COORDINATOR || 'google/gemini-2.5-flash',
  metocean: process.env.OPENROUTER_MODEL_METOCEAN || 'anthropic/claude-sonnet-4',
  tidal: process.env.OPENROUTER_MODEL_TIDAL || 'google/gemini-2.5-flash',
  safety: process.env.OPENROUTER_MODEL_SAFETY || 'anthropic/claude-sonnet-4',
  logistics: process.env.OPENROUTER_MODEL_LOGISTICS || 'openai/gpt-4o-mini',
  fallback: process.env.OPENROUTER_MODEL_FALLBACK || 'openai/gpt-4o-mini',
};

// Conservative blended per-1M token cost estimates for telemetry (USD)
const ESTIMATED_COST_PER_1M_TOKENS: Record<string, { in: number; out: number }> = {
  'anthropic/claude-sonnet-4': { in: 3.0, out: 15.0 },
  'anthropic/claude-3.5-sonnet': { in: 3.0, out: 15.0 },
  'google/gemini-2.5-flash': { in: 0.15, out: 0.6 },
  'google/gemini-2.5-pro': { in: 1.25, out: 10.0 },
  'openai/gpt-4o-mini': { in: 0.15, out: 0.6 },
  'openai/gpt-4.1': { in: 2.0, out: 8.0 },
};

export class OpenRouterClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly siteUrl: string;
  private readonly appName: string;
  private readonly models: OpenRouterModelConfig;

  constructor(
    private readonly logger: Logger,
    overrides?: Partial<OpenRouterModelConfig>,
  ) {
    this.apiKey = (process.env.OPENROUTER_API_KEY || '').trim();
    this.baseUrl = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(
      /\/+$/,
      '',
    );
    this.siteUrl = process.env.OPENROUTER_SITE_URL || 'https://helmwise.co';
    this.appName = process.env.OPENROUTER_APP_NAME || 'Helmwise';
    this.models = { ...DEFAULT_MODELS, ...overrides };
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  getModelForRole(role: AgentRoleId): string {
    return this.models[role] || this.models.fallback;
  }

  getRoutingTable(): OpenRouterModelConfig {
    return { ...this.models };
  }

  async completeStructured<T>(
    options: OpenRouterCompletionOptions<T>,
  ): Promise<OpenRouterCompletionResult<T>> {
    if (!this.isConfigured()) {
      throw new Error('OPENROUTER_API_KEY is not configured');
    }

    const primaryModel = options.modelOverride || this.getModelForRole(options.role);
    const fallbackModel = this.models.fallback;
    const modelRoute =
      primaryModel === fallbackModel ? [primaryModel] : [primaryModel, fallbackModel];

    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? 25_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();

    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': this.siteUrl,
          'X-Title': this.appName,
        },
        body: JSON.stringify({
          model: primaryModel,
          models: modelRoute,
          temperature: options.temperature ?? 0.2,
          max_tokens: options.maxTokens ?? 1400,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: options.systemPrompt },
            { role: 'user', content: options.userPrompt },
          ],
        }),
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(`OpenRouter HTTP ${response.status}: ${errText.slice(0, 300)}`);
      }

      const payload = (await response.json()) as {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };

      const rawContent = payload.choices?.[0]?.message?.content;
      if (!rawContent || typeof rawContent !== 'string') {
        throw new Error('OpenRouter returned empty message content');
      }

      const parsedJson = this.extractJson(rawContent);
      const validated = options.schema.parse(parsedJson);

      const usedModel = payload.model || primaryModel;
      const promptTokens = payload.usage?.prompt_tokens ?? 0;
      const completionTokens = payload.usage?.completion_tokens ?? 0;
      const totalTokens = payload.usage?.total_tokens ?? promptTokens + completionTokens;
      const estimatedCostUsd = this.estimateCostUsd(usedModel, promptTokens, completionTokens);

      return {
        data: validated,
        model: usedModel,
        promptTokens,
        completionTokens,
        totalTokens,
        estimatedCostUsd,
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      this.logger.warn(
        { err: error, role: options.role, primaryModel },
        'OpenRouter structured completion failed',
      );
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private extractJson(raw: string): unknown {
    const trimmed = raw.trim();
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : trimmed;
    return JSON.parse(candidate);
  }

  private estimateCostUsd(model: string, promptTokens: number, completionTokens: number): number {
    const rates = ESTIMATED_COST_PER_1M_TOKENS[model] ?? { in: 1.0, out: 3.0 };
    return (promptTokens / 1_000_000) * rates.in + (completionTokens / 1_000_000) * rates.out;
  }
}
