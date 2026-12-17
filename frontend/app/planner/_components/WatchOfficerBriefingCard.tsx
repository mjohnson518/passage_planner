'use client';

import { useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { authedFetch } from '../../lib/apiClient';
import { cn } from '../../lib/utils';
import {
  Cloud,
  Compass,
  ShieldAlert,
  Anchor,
  Send,
  Check,
  AlertTriangle,
  FileText,
} from 'lucide-react';

interface WatchOfficerBriefingCardProps {
  passagePlan: any;
}

export function WatchOfficerBriefingCard({ passagePlan }: WatchOfficerBriefingCardProps) {
  const briefing = passagePlan?.aiBriefing;
  const [activeAgent, setActiveAgent] = useState<
    'overview' | 'metocean' | 'pilotage' | 'safety' | 'logistics'
  >('overview');
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [messages, setMessages] = useState<
    Array<{
      role: 'user' | 'assistant';
      content: string;
      caveats?: string[];
      model?: string;
    }>
  >([]);

  if (!briefing) return null;

  const handleAskCopilot = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = question.trim();
    if (!trimmed || asking) return;

    const nextHistory = [...messages, { role: 'user' as const, content: trimmed }];
    setMessages(nextHistory);
    setQuestion('');
    setAsking(true);

    try {
      const res = await authedFetch('/api/ai/copilot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: trimmed,
          plan: passagePlan,
          history: nextHistory.map((m) => ({ role: m.role, content: m.content })),
        }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: data.answer || 'No response received.',
          caveats: data.safetyCaveats,
          model: data.model,
        },
      ]);
    } catch {
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content:
            'Unable to reach the Watch Officer right now. Use the verified weather, tidal, and safety panels below.',
        },
      ]);
    } finally {
      setAsking(false);
    }
  };

  const verdictTone =
    briefing.finalVerdict === 'NO-GO'
      ? 'text-[hsl(var(--status-nogo))] bg-[hsl(var(--status-nogo-bg))]'
      : briefing.finalVerdict === 'CAUTION'
        ? 'text-[hsl(var(--status-caution))] bg-[hsl(var(--status-caution-bg))]'
        : 'text-[hsl(var(--status-go))] bg-[hsl(var(--status-go-bg))]';

  const tabs = [
    { id: 'overview' as const, label: 'Watch Officer', icon: FileText, present: true },
    { id: 'metocean' as const, label: 'MetOcean', icon: Cloud, present: !!briefing.metocean },
    { id: 'pilotage' as const, label: 'Pilotage', icon: Compass, present: !!briefing.pilotage },
    {
      id: 'safety' as const,
      label: 'Safety audit',
      icon: ShieldAlert,
      present: !!briefing.safetyOfficer,
    },
    { id: 'logistics' as const, label: 'Logistics', icon: Anchor, present: !!briefing.logistics },
  ].filter((t) => t.present);

  return (
    <Card className="border-border" data-testid="ai-watch-officer-briefing">
      <CardHeader className="pb-4 border-b border-border">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="text-base font-medium text-foreground">
              Watch Officer briefing
            </CardTitle>
            <p className="text-xs text-muted-foreground mt-1">
              {briefing.aiEnabled
                ? 'Five-agent review grounded in verified tool outputs; Safety Kernel holds absolute NO-GO veto.'
                : 'Deterministic safety kernel briefing.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 font-mono-data text-xs">
            {briefing.vetoApplied && (
              <span className="px-2.5 py-1 rounded-md bg-[hsl(var(--status-nogo-bg))] text-[hsl(var(--status-nogo))] font-medium">
                Kernel veto active
              </span>
            )}
            {briefing.escalatedByAi && (
              <span className="px-2.5 py-1 rounded-md bg-[hsl(var(--status-caution-bg))] text-[hsl(var(--status-caution))] font-medium">
                Escalated by safety audit
              </span>
            )}
            <span className={cn('px-2.5 py-1 rounded-md font-medium', verdictTone)}>
              {briefing.finalVerdict}
            </span>
          </div>
        </div>

        {/* Quiet segmented tabs */}
        <div
          role="tablist"
          aria-label="Briefing perspectives"
          className="mt-4 inline-flex flex-wrap gap-1 rounded-lg bg-secondary/70 p-1 w-fit"
        >
          {tabs.map(({ id, label, icon: Icon }) => {
            const active = activeAgent === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveAgent(id)}
                className={cn(
                  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active
                    ? 'bg-card text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <Icon className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                {label}
              </button>
            );
          })}
        </div>
      </CardHeader>

      <CardContent className="pt-5 space-y-5">
        {activeAgent === 'overview' && (
          <div className="space-y-4">
            <p className="text-sm leading-relaxed text-foreground max-w-[72ch]">
              {briefing.watchOfficer?.executiveBriefing}
            </p>
            {briefing.watchOfficer?.keyDecisions?.length > 0 && (
              <div className="rounded-lg border border-border bg-secondary/40 p-4 space-y-2">
                <p className="text-xs font-medium text-muted-foreground">Key skipper decisions</p>
                <ul className="space-y-1.5 text-sm">
                  {briefing.watchOfficer.keyDecisions.map((item: string, idx: number) => (
                    <li key={idx} className="flex items-start gap-2">
                      <Check
                        className="h-4 w-4 text-muted-foreground shrink-0 mt-0.5"
                        strokeWidth={1.5}
                        aria-hidden="true"
                      />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {activeAgent === 'metocean' && briefing.metocean && (
          <div className="space-y-2.5 text-sm">
            <p className="font-medium text-foreground">{briefing.metocean.headline}</p>
            <p className="text-muted-foreground leading-relaxed">
              {briefing.metocean.synopticSummary}
            </p>
            <p className="text-xs font-mono-data tabular-nums text-muted-foreground">
              Confidence: {briefing.metocean.modelConfidence} — {briefing.metocean.windowAdvice}
            </p>
            {briefing.metocean.sailAndReefPlan?.length > 0 && (
              <ul className="list-disc list-inside space-y-1 pt-1 text-foreground">
                {briefing.metocean.sailAndReefPlan.map((step: string, idx: number) => (
                  <li key={idx}>{step}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {activeAgent === 'pilotage' && briefing.pilotage && (
          <div className="space-y-2.5 text-sm">
            <p className="font-medium text-foreground">{briefing.pilotage.headline}</p>
            <p className="text-muted-foreground leading-relaxed">
              {briefing.pilotage.tidalGateAdvice}
            </p>
            <p className="text-xs text-muted-foreground">
              Daylight landfall: {briefing.pilotage.daylightLandfallAssessment}
            </p>
            {briefing.pilotage.harborApproachNotes?.length > 0 && (
              <ul className="list-disc list-inside space-y-1 pt-1 text-foreground">
                {briefing.pilotage.harborApproachNotes.map((n: string, idx: number) => (
                  <li key={idx}>{n}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {activeAgent === 'safety' && briefing.safetyOfficer && (
          <div className="space-y-2.5 text-sm">
            <p className="font-medium flex items-center gap-2 text-foreground">
              <AlertTriangle
                className="h-4 w-4 text-[hsl(var(--status-caution))]"
                strokeWidth={1.5}
                aria-hidden="true"
              />
              {briefing.safetyOfficer.headline}
            </p>
            <p className="text-muted-foreground leading-relaxed">
              {briefing.safetyOfficer.bailoutRefugeAssessment}
            </p>
            {briefing.safetyOfficer.compoundRisks?.length > 0 && (
              <ul className="list-disc list-inside space-y-1 pt-1 text-[hsl(var(--status-nogo))]">
                {briefing.safetyOfficer.compoundRisks.map((r: string, idx: number) => (
                  <li key={idx}>{r}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {activeAgent === 'logistics' && briefing.logistics && (
          <div className="space-y-2.5 text-sm">
            <p className="font-medium text-foreground">{briefing.logistics.headline}</p>
            <p className="text-muted-foreground leading-relaxed">
              {briefing.logistics.customsAndClearance}
            </p>
            <p className="text-xs text-muted-foreground">
              {briefing.logistics.commsAndEmergencySummary}
            </p>
          </div>
        )}

        {/* Model provenance ledger */}
        {Array.isArray(briefing.agentRuns) && briefing.agentRuns.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-3 border-t border-border text-xs font-mono-data tabular-nums text-muted-foreground">
            <span>Models</span>
            {briefing.agentRuns.map((run: any) => (
              <span key={`${run.role}-${run.model}`}>
                {run.role}: {run.model} ({run.latencyMs} ms)
              </span>
            ))}
          </div>
        )}

        {/* Conversational Watch Officer Q&A */}
        <div className="pt-4 border-t border-border space-y-3">
          <label
            htmlFor="watch-officer-question"
            className="block text-xs font-medium text-muted-foreground"
          >
            Ask Watch Officer about this plan
          </label>
          {messages.length > 0 && (
            <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
              {messages.map((m, i) => (
                <div
                  key={i}
                  className={cn(
                    'rounded-lg p-3 text-sm leading-relaxed',
                    m.role === 'user'
                      ? 'bg-secondary text-foreground ml-6'
                      : 'border border-border bg-card text-foreground mr-6',
                  )}
                >
                  <p>{m.content}</p>
                  {m.caveats && m.caveats.length > 0 && (
                    <p className="text-xs text-[hsl(var(--status-caution))] mt-1.5">
                      Caution: {m.caveats.join('; ')}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}

          <form onSubmit={handleAskCopilot} className="flex gap-2">
            <Input
              id="watch-officer-question"
              name="watchOfficerQuestion"
              autoComplete="off"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="What if we delay 12 hours, or which bailout port has lee shelter…"
              disabled={asking}
              className="h-9 text-sm"
            />
            <Button
              type="submit"
              size="sm"
              disabled={asking || !question.trim()}
              aria-label="Send question"
              className="h-9 px-3"
            >
              <Send className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            </Button>
          </form>
        </div>
      </CardContent>
    </Card>
  );
}
