"use client";

import {
  AlertCircle,
  CheckCircle2,
  Crown,
  TriangleAlert,
  XCircle,
} from "lucide-react";
import { Button } from "../ui/button";
import { Card, CardContent } from "../ui/card";
import { cn } from "../../lib/utils";
import type {
  CandidateResultOk,
  CompareResponse,
  PassagePlanningResponse,
} from "../../../lib/services/passagePlanningService";

interface DepartureComparisonCardsProps {
  comparison: CompareResponse;
  /** Index of the currently-selected candidate (visually highlighted). */
  selectedIndex: number | null;
  /** Called when the user clicks "Select this window" on a card. */
  onSelect: (index: number) => void;
}

const STATUS_META: Record<
  "GO" | "CAUTION" | "NO-GO",
  { Icon: typeof CheckCircle2; classes: string; label: string }
> = {
  GO: {
    Icon: CheckCircle2,
    classes: "text-success bg-success/10 border-success/40",
    label: "GO",
  },
  CAUTION: {
    Icon: AlertCircle,
    classes: "text-warning bg-warning/10 border-warning/40",
    label: "CAUTION",
  },
  "NO-GO": {
    Icon: TriangleAlert,
    classes: "text-destructive bg-destructive/10 border-destructive/40",
    label: "NO-GO",
  },
};

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type RiskScore = NonNullable<PassagePlanningResponse["riskScore"]>;

/**
 * Composite risk score for an OK candidate. Prefer the mapped
 * `analysis.riskScore` (the shape everything else on the card reads) so this
 * heals automatically when the backend forwards it — today the compare
 * endpoint's mapper drops riskScore, so fall back to the raw plan's verbatim
 * riskScore block (shape-identical: it is attached unmapped in both places).
 * Never silently lose the risk display — it drives the GO/CAUTION/NO-GO
 * badge on each card.
 */
function riskScoreOf(c: CandidateResultOk): RiskScore | undefined {
  if (c.analysis?.riskScore) return c.analysis.riskScore;
  const raw = c.plan as { riskScore?: RiskScore } | null | undefined;
  return raw?.riskScore ?? undefined;
}

/**
 * ETA derived from the mapped analysis: candidate departure instant plus
 * estimated duration. The mapped `summary.estimatedTime` is a duration
 * string ("15h 30m"), not an arrival instant — compute, never parse it.
 */
function formatEta(c: CandidateResultOk): string {
  const hours = c.analysis?.route?.estimatedDurationHours;
  const departureMs = new Date(c.departureTime).getTime();
  if (
    typeof hours !== "number" ||
    !Number.isFinite(hours) ||
    hours <= 0 ||
    !Number.isFinite(departureMs)
  ) {
    return "—";
  }
  return new Date(departureMs + hours * 3_600_000).toLocaleString(undefined, {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function DepartureComparisonCards({
  comparison,
  selectedIndex,
  onSelect,
}: DepartureComparisonCardsProps) {
  const { candidates, bestIndex, summary } = comparison;
  if (candidates.length === 0) return null;

  return (
    <Card>
      <CardContent className="p-6 space-y-4">
        <div>
          <h2 className="font-display text-lg mb-1">
            Departure window comparison
          </h2>
          <p className="text-sm text-muted-foreground">
            Risk score per candidate. Click a card to use its plan below.
          </p>
        </div>

        {summary.length > 0 && (
          <ul className="space-y-1">
            {summary.map((line) => (
              <li key={line} className="text-sm text-muted-foreground">
                - {line}
              </li>
            ))}
          </ul>
        )}

        <div
          className={cn(
            "grid gap-3",
            candidates.length === 1 && "grid-cols-1",
            candidates.length === 2 && "grid-cols-1 sm:grid-cols-2",
            candidates.length === 3 && "grid-cols-1 sm:grid-cols-3",
          )}
        >
          {candidates.map((c, idx) => {
            // ROUTE_INFEASIBLE candidates are greyed out and can never be
            // "Best" — belt-and-braces with the backend, which also excludes
            // them from bestIndex ranking.
            const infeasible =
              c.status === "ok" && c.analysis?.status === "ROUTE_INFEASIBLE";
            const isBest = bestIndex === idx && !infeasible;
            const isSelected = selectedIndex === idx;

            if (c.status === "error") {
              return (
                <div
                  key={c.departureTime}
                  className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm"
                >
                  <p className="font-medium flex items-center gap-2 text-destructive">
                    <XCircle className="h-4 w-4" />
                    {formatTime(c.departureTime)}
                  </p>
                  <p className="text-xs text-muted-foreground mt-2">
                    Plan failed: {c.error}
                  </p>
                </div>
              );
            }

            // Render exclusively from the mapped `analysis` shape (plus the
            // documented riskScore fallback) — the raw `plan` is unknown and
            // must never be rendered.
            const risk = riskScoreOf(c);
            // Without a risk score, fall back to the mapped safety decision;
            // absent both, show CAUTION (conservative — never default to GO).
            const status =
              risk?.status ?? c.analysis?.summary?.safetyDecision ?? "CAUTION";
            const meta = STATUS_META[status];
            const distance = c.analysis?.summary?.totalDistance ?? "—";
            const warnings = (c.analysis?.summary?.warnings ?? []).slice(0, 2);

            return (
              <div
                key={c.departureTime}
                data-testid={
                  infeasible ? "compare-candidate-infeasible" : undefined
                }
                className={cn(
                  "rounded-md border-2 p-4 flex flex-col gap-3 transition-all",
                  infeasible
                    ? "border-muted bg-muted/30 text-muted-foreground opacity-70"
                    : meta.classes,
                  isSelected && "ring-2 ring-primary ring-offset-2",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-xs uppercase text-muted-foreground tracking-wide">
                      Depart
                    </p>
                    <p className="text-sm font-medium">
                      {formatTime(c.departureTime)}
                    </p>
                  </div>
                  {infeasible && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-destructive/10 text-destructive px-2 py-0.5 text-xs font-medium">
                      <XCircle className="h-3 w-3" />
                      Not navigable
                    </span>
                  )}
                  {isBest && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 text-primary px-2 py-0.5 text-xs font-medium">
                      <Crown className="h-3 w-3" />
                      Best
                    </span>
                  )}
                </div>

                <div className="flex items-baseline gap-2">
                  {infeasible ? (
                    <>
                      <XCircle className="h-5 w-5 text-destructive" />
                      <span className="font-display text-2xl text-destructive">
                        NOT NAVIGABLE
                      </span>
                    </>
                  ) : (
                    <>
                      <meta.Icon className="h-5 w-5" />
                      <span className="font-display text-2xl">
                        {meta.label}
                      </span>
                      {risk && (
                        <span className="text-sm font-medium tabular-nums opacity-80">
                          {risk.score}/100
                        </span>
                      )}
                    </>
                  )}
                </div>

                <div className="text-xs space-y-1 text-foreground/80">
                  <p>
                    <span className="text-muted-foreground">ETA:</span>{" "}
                    {formatEta(c)}
                  </p>
                  <p>
                    <span className="text-muted-foreground">Distance:</span>{" "}
                    {distance}
                  </p>
                </div>

                {warnings.length > 0 && (
                  <ul className="text-xs space-y-0.5 text-foreground/80">
                    {warnings.map((w) => (
                      <li key={w} className="truncate">
                        • {w}
                      </li>
                    ))}
                  </ul>
                )}

                <div className="mt-auto pt-2">
                  <Button
                    size="sm"
                    variant={isSelected ? "default" : "outline"}
                    onClick={() => onSelect(idx)}
                    fullWidth
                  >
                    {isSelected ? "Currently shown" : "Select this window"}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}
