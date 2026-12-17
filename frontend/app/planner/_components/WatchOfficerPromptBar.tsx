'use client';

import { useState, Dispatch, SetStateAction } from 'react';
import { Compass, Loader2, AlertCircle } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { authedFetch } from '../../lib/apiClient';
import { toast } from 'sonner';
import type { PlannerFormData } from './planner-form-types';

interface WatchOfficerPromptBarProps {
  setFormData: Dispatch<SetStateAction<PlannerFormData>>;
}

export function WatchOfficerPromptBar({ setFormData }: WatchOfficerPromptBarProps) {
  const [prompt, setPrompt] = useState('');
  const [parsing, setParsing] = useState(false);
  const [clarifications, setClarifications] = useState<string[]>([]);

  const handleParse = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = prompt.trim();
    if (trimmed.length < 4 || parsing) return;

    setParsing(true);
    setClarifications([]);
    try {
      const res = await authedFetch('/api/ai/parse-intent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: trimmed }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      const intent = data?.intent;
      if (!intent) {
        throw new Error('Empty intent response');
      }

      setFormData((prev) => ({
        ...prev,
        ...(intent.departureName ? { departure: intent.departureName } : {}),
        ...(intent.destinationName ? { destination: intent.destinationName } : {}),
        ...(typeof intent.vesselDraftFt === 'number' && intent.vesselDraftFt > 0
          ? { draft: intent.vesselDraftFt }
          : {}),
        ...(typeof intent.crewSize === 'number' && intent.crewSize > 0
          ? { crewSize: intent.crewSize }
          : {}),
        ...(intent.crewExperience ? { crewExperience: intent.crewExperience } : {}),
        ...(typeof intent.maxWindKt === 'number' && intent.maxWindKt > 0
          ? { maxWindSpeed: intent.maxWindKt }
          : {}),
        ...(typeof intent.avoidNightSailing === 'boolean'
          ? { avoidNightSailing: intent.avoidNightSailing }
          : {}),
      }));

      if (Array.isArray(intent.clarifyingQuestions) && intent.clarifyingQuestions.length > 0) {
        setClarifications(intent.clarifyingQuestions);
      }

      toast.success(
        data.aiEnabled
          ? 'Voyage parameters filled — verify port coordinates below'
          : 'Enter departure and destination ports below',
      );
    } catch {
      toast.error('Could not parse voyage description — fill the form below');
    } finally {
      setParsing(false);
    }
  };

  return (
    <div className="mb-6 rounded-xl border border-border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <Compass className="h-4 w-4 text-muted-foreground" strokeWidth={1.5} aria-hidden="true" />
          <label
            htmlFor="watch-officer-quick-brief"
            className="text-sm font-medium text-foreground"
          >
            Describe your voyage
          </label>
        </div>
        <span className="text-xs text-muted-foreground">
          Populates departure, draft, crew, and wind limits
        </span>
      </div>

      <form onSubmit={handleParse} className="flex flex-col sm:flex-row gap-2.5">
        <Input
          id="watch-officer-quick-brief"
          name="voyageDescription"
          autoComplete="off"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Newport to Bermuda next Tuesday, 42 ft sloop, 6.2 ft draft, crew of 2, max 25 kt…"
          disabled={parsing}
          className="h-10 rounded-lg bg-background text-sm"
        />
        <Button
          type="submit"
          disabled={parsing || prompt.trim().length < 4}
          className="h-10 px-4 rounded-lg shrink-0 gap-2"
        >
          {parsing ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Parsing…
            </>
          ) : (
            'Fill route form'
          )}
        </Button>
      </form>

      {clarifications.length > 0 && (
        <div
          role="status"
          aria-live="polite"
          className="mt-3 rounded-lg bg-[hsl(var(--status-caution-bg))] border border-[hsl(var(--status-caution))]/30 px-3.5 py-2.5 text-xs text-foreground space-y-1"
        >
          <p className="font-medium flex items-center gap-1.5 text-[hsl(var(--status-caution))]">
            <AlertCircle className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            Confirm before routing
          </p>
          <ul className="list-disc list-inside space-y-0.5 text-muted-foreground">
            {clarifications.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
