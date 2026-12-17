'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Button } from '../components/ui/button';
import { cn } from '../lib/utils';

type BriefingTab = 'briefing' | 'models' | 'safety' | 'pilotage';

const BRIEFING_PANELS: Record<
  BriefingTab,
  {
    label: string;
    heading: string;
    source: string;
    summary: string;
    rows: Array<{ label: string; value: string; attention?: boolean }>;
  }
> = {
  briefing: {
    label: 'Watch briefing',
    heading: 'Departure Tuesday 14:00 UTC',
    source: 'Watch Officer',
    summary:
      "Water-only track clears the Gulf Stream warm eddy before Thursday's cold front builds seas to 2.8 m. Plan a 6-hour heave-to north of St. George's if speed drops below 6.4 kt.",
    rows: [
      { label: 'Coastline check', value: '0 crossings across 635 nm' },
      { label: 'Estimated passage', value: '98 h 20 m (+20% buffer)' },
      { label: 'Attention window', value: 'Hour 66 spread +7 kt', attention: true },
    ],
  },
  models: {
    label: 'Weather models',
    heading: 'ECMWF and GFS diverge after Hour 60',
    source: 'MetOcean',
    summary:
      'Both models agree through the Gulf Stream exit at 16–20 kt SW. At Hour 66, GFS tightens the frontal trough to 27 kt gusts while ECMWF holds 20 kt. Vessel limits are evaluated against the higher envelope.',
    rows: [
      { label: 'ECMWF peak', value: '20 kt SW, 1.8 m at 8 s' },
      { label: 'GFS peak', value: '27 kt WSW, 2.4 m at 7 s', attention: true },
      { label: 'Barometer trend', value: '−4.2 hPa over 6 h' },
    ],
  },
  safety: {
    label: 'Safety audit',
    heading: 'Two-person watch fatigue near Bermuda reefs',
    source: 'Safety Kernel',
    summary:
      'Deterministic margins pass, but the adversarial review flags a fourth consecutive night watch on reef approach. Delaying departure 6 hours shifts Town Cut arrival to 11:00 UTC daylight.',
    rows: [
      { label: 'Under-keel clearance', value: '14.8 ft (min 7.4 ft)' },
      { label: 'Vertical datum', value: 'MLLW verified' },
      { label: 'Kernel override rule', value: 'AI cannot downgrade NO-GO' },
    ],
  },
  pilotage: {
    label: 'Pilotage',
    heading: 'Town Cut approach on slack water',
    source: 'Coastal Pilotage',
    summary:
      "Enter St. George's Harbour on the 09:40 UTC morning slack before ebb builds to 1.8 kt across the narrows. Keep VHF Ch. 16 and Bermuda Radio Ch. 27 monitored from 30 nm out.",
    rows: [
      { label: 'Departure tide', value: 'Newport ebb +1.1 kt' },
      { label: 'Arrival gate', value: '09:40 UTC slack, daylight' },
      { label: 'Primary bailout', value: 'Norfolk, VA (278 nm W)' },
    ],
  },
};

// Deterministic 72-hour wind profile data (kt) for the focal chart
const HOURS = [0, 12, 24, 36, 48, 60, 66, 72];
const ECMWF_WIND = [12, 15, 18, 17, 19, 20, 20, 18];
const GFS_WIND = [13, 16, 19, 18, 21, 23, 27, 24];

function toPoints(series: number[]): string {
  return series
    .map((kt, idx) => {
      const x = 36 + (HOURS[idx] / 72) * 384;
      const y = 132 - ((kt - 5) / 28) * 108;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

export function LandingHero() {
  const [activeTab, setActiveTab] = useState<BriefingTab>('briefing');
  const panel = BRIEFING_PANELS[activeTab];

  return (
    <section className="relative bg-background">
      {/* Full-bleed North Atlantic dawn photograph — calm mist upper-left holds headline, full yacht hull & wake visible above workspace */}
      <div className="relative w-full overflow-hidden">
        <div className="relative mx-auto max-w-[1600px]">
          <div className="relative h-[520px] sm:h-[580px] lg:h-[640px] w-full">
            <img
              src="/images/hero-atlantic-dawn.jpg"
              alt="Offshore cruising sloop sailing across North Atlantic swells in calm morning mist"
              width={1600}
              height={900}
              fetchPriority="high"
              className="h-full w-full object-cover object-[74%_85%] sm:object-[72%_85%] lg:object-[70%_88%] dark:brightness-[0.38] dark:contrast-[1.06] [.night-watch_&]:brightness-[0.22] [.night-watch_&]:sepia [.night-watch_&]:hue-rotate-[-55deg] [.night-watch_&]:saturate-[5]"
            />

            {/* Subtle luminance scrim strictly over the left reading column so ink keeps >9:1 contrast across all 3 lighting modes */}
            <div
              aria-hidden="true"
              className="absolute inset-0 bg-gradient-to-r from-[#E3EAF0]/80 via-[#E3EAF0]/35 to-transparent dark:from-[#0E141B]/94 dark:via-[#0E141B]/70 dark:to-[#0E141B]/25 [.night-watch_&]:from-black/95 [.night-watch_&]:via-black/80 [.night-watch_&]:to-black/45"
            />
            {/* Soft bottom fade into page canvas kept low so hull & bow wake remain sharp */}
            <div
              aria-hidden="true"
              className="absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-background via-background/50 to-transparent"
            />

            {/* Headline block seated in the calm upper-left optical center of the sky */}
            <div className="absolute inset-0">
              <div className="mx-auto flex h-full max-w-6xl flex-col justify-start px-4 pt-12 sm:px-6 sm:pt-16 lg:px-8 lg:pt-20">
                <div className="max-w-xl">
                  <h1 className="font-display text-[2.25rem] sm:text-[3rem] lg:text-[3.5rem] font-medium leading-[1.08] tracking-[-0.03em] text-foreground text-balance">
                    Plan every offshore passage before leaving the slip
                  </h1>

                  <p className="mt-5 max-w-[44ch] text-base sm:text-[17px] leading-[1.6] text-foreground/80">
                    Water-only routing, multi-model weather, tidal windows, and deterministic safety
                    checks in one skipper&apos;s briefing.
                  </p>

                  <div className="mt-7 flex flex-wrap items-center gap-3">
                    <Link href="/signup">
                      <Button
                        size="lg"
                        className="h-11 px-5 rounded-lg bg-foreground hover:bg-foreground/90 text-background"
                      >
                        Plan a passage
                      </Button>
                    </Link>
                    <Link href="/pricing">
                      <Button
                        size="lg"
                        variant="outline"
                        className="h-11 px-5 rounded-lg border-foreground/20 bg-card/85 hover:bg-card text-foreground"
                      >
                        Compare plans
                      </Button>
                    </Link>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Product workspace rising cleanly below the yacht's waterline */}
      <div className="relative z-10 mx-auto -mt-10 sm:-mt-12 lg:-mt-14 max-w-6xl px-4 pb-20 sm:px-6 lg:px-8">
        <div className="rounded-2xl border border-border bg-card shadow-[0_24px_64px_-24px_rgba(14,27,40,0.18)] dark:shadow-[0_24px_64px_-24px_rgba(0,0,0,0.65)] overflow-hidden">
          {/* Signature detail: nautical rhumb-line header bar with tabular coordinates */}
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border px-5 py-4 sm:px-6">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                <span
                  className="h-2 w-2 rounded-full border-[1.5px] border-primary bg-card"
                  aria-hidden="true"
                />
                <span>Newport, RI</span>
                <span className="inline-block h-px w-6 bg-border" aria-hidden="true" />
                <span
                  className="h-2 w-2 rounded-full border-[1.5px] border-primary bg-primary"
                  aria-hidden="true"
                />
                <span>St. George&apos;s, Bermuda</span>
              </div>
              <span className="font-mono-data tabular-nums text-xs text-muted-foreground">
                41°29.4′N 071°18.7′W to 32°22.8′N 064°40.6′W
              </span>
            </div>

            <div className="flex items-center gap-4 text-xs text-muted-foreground font-mono-data tabular-nums">
              <span>635 nm</span>
              <span>42 ft sloop, 6.2 ft draft</span>
              <span className="text-foreground font-medium">Sample plan</span>
            </div>
          </div>

          {/* 4 honest KPI tiles — label, tabular number, baseline ("compared to what?") */}
          <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 divide-x divide-border border-b border-border">
            <div className="p-5 sm:px-6">
              <p className="text-xs text-muted-foreground">Peak wind</p>
              <p className="mt-1.5 font-mono-data tabular-nums text-2xl font-medium text-foreground">
                22 kt
              </p>
              <p className="mt-1 text-xs text-muted-foreground font-mono-data tabular-nums">
                Limit 28 kt SW
              </p>
            </div>

            <div className="p-5 sm:px-6">
              <p className="text-xs text-muted-foreground">Minimum under-keel clearance</p>
              <p className="mt-1.5 font-mono-data tabular-nums text-2xl font-medium text-foreground">
                14.8 ft
              </p>
              <p className="mt-1 text-xs text-muted-foreground font-mono-data tabular-nums">
                Required 7.4 ft MLLW
              </p>
            </div>

            <div className="p-5 sm:px-6">
              <p className="text-xs text-muted-foreground">Fuel reserve</p>
              <p className="mt-1.5 font-mono-data tabular-nums text-2xl font-medium text-foreground">
                38%
              </p>
              <p className="mt-1 text-xs text-muted-foreground font-mono-data tabular-nums">
                Minimum 30%
              </p>
            </div>

            {/* Warm amber reserved exclusively for the one item needing skipper attention */}
            <div className="p-5 sm:px-6 bg-[hsl(var(--status-caution-bg))]/55">
              <p className="text-xs text-[hsl(var(--status-caution))]">Safety verdict</p>
              <p className="mt-1.5 font-display text-2xl font-medium text-[hsl(var(--status-caution))]">
                Caution
              </p>
              <p className="mt-1 text-xs text-muted-foreground font-mono-data tabular-nums">
                Hour 66 model spread
              </p>
            </div>
          </div>

          {/* Main workspace body: asymmetric 7/5 split — Focal Wind Envelope Chart left, Watch Officer briefing right */}
          <div className="grid lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-border">
            {/* Focal Chart — honest multi-model wind envelope */}
            <div className="lg:col-span-7 p-5 sm:p-6">
              <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
                <div>
                  <h2 className="text-sm font-medium text-foreground">
                    72-hour wind envelope along route
                  </h2>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    ECMWF (solid) vs GFS (dashed) — gusts exceed spread threshold at Hour 66
                  </p>
                </div>
                <div className="flex items-center gap-4 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-block h-0.5 w-3.5 bg-primary" aria-hidden="true" />
                    ECMWF
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className="inline-block h-0.5 w-3.5 border-t border-dashed border-muted-foreground"
                      aria-hidden="true"
                    />
                    GFS
                  </span>
                </div>
              </div>

              <div className="w-full overflow-x-auto">
                <svg
                  viewBox="0 0 440 164"
                  className="w-full h-auto min-w-[320px]"
                  role="img"
                  aria-label="72-hour wind forecast comparison between ECMWF and GFS showing a 7 knot divergence at hour 66"
                >
                  {/* Quiet horizontal gridlines */}
                  {[10, 20, 30].map((kt) => {
                    const y = 132 - ((kt - 5) / 28) * 108;
                    return (
                      <g key={kt}>
                        <line
                          x1="36"
                          x2="424"
                          y1={y}
                          y2={y}
                          stroke="hsl(var(--border))"
                          strokeWidth="1"
                        />
                        <text
                          x="28"
                          y={y + 3}
                          textAnchor="end"
                          className="fill-muted-foreground text-[10px] font-mono-data"
                        >
                          {kt}
                        </text>
                      </g>
                    );
                  })}

                  {/* Vessel wind limit hairline at 28 kt — label left-aligned so it never collides with Hour 66 spread callout */}
                  <line
                    x1="36"
                    x2="424"
                    y1={132 - ((28 - 5) / 28) * 108}
                    y2={132 - ((28 - 5) / 28) * 108}
                    stroke="hsl(var(--muted-foreground))"
                    strokeOpacity="0.35"
                    strokeDasharray="2 3"
                    strokeWidth="1"
                  />
                  <text
                    x="42"
                    y={132 - ((28 - 5) / 28) * 108 - 5}
                    textAnchor="start"
                    className="fill-muted-foreground text-[9px] font-mono-data"
                  >
                    28 kt vessel limit
                  </text>

                  {/* Warm amber attention band strictly at Hour 60–72 spread */}
                  <rect
                    x={36 + (60 / 72) * 384}
                    y="24"
                    width={(12 / 72) * 384}
                    height="108"
                    fill="hsl(var(--status-caution))"
                    fillOpacity="0.09"
                  />

                  {/* GFS secondary dashed series */}
                  <polyline
                    fill="none"
                    stroke="hsl(var(--muted-foreground))"
                    strokeWidth="1.5"
                    strokeDasharray="4 3"
                    points={toPoints(GFS_WIND)}
                  />

                  {/* ECMWF primary solid series */}
                  <polyline
                    fill="none"
                    stroke="hsl(var(--primary))"
                    strokeWidth="2"
                    points={toPoints(ECMWF_WIND)}
                  />

                  {/* Highlighted Hour 66 spread marker */}
                  <line
                    x1={36 + (66 / 72) * 384}
                    x2={36 + (66 / 72) * 384}
                    y1={132 - ((27 - 5) / 28) * 108}
                    y2={132 - ((20 - 5) / 28) * 108}
                    stroke="hsl(var(--status-caution))"
                    strokeWidth="2"
                  />
                  <circle
                    cx={36 + (66 / 72) * 384}
                    cy={132 - ((27 - 5) / 28) * 108}
                    r="3.5"
                    fill="hsl(var(--status-caution))"
                  />
                  <text
                    x={36 + (66 / 72) * 384 - 6}
                    y={132 - ((27 - 5) / 28) * 108 - 8}
                    textAnchor="end"
                    className="fill-[hsl(var(--status-caution))] text-[10px] font-mono-data font-medium"
                  >
                    +7 kt spread
                  </text>

                  {/* X-axis hour ticks */}
                  {[0, 24, 48, 72].map((hr) => {
                    const x = 36 + (hr / 72) * 384;
                    return (
                      <text
                        key={hr}
                        x={x}
                        y="152"
                        textAnchor="middle"
                        className="fill-muted-foreground text-[10px] font-mono-data"
                      >
                        {hr === 0 ? 'Dep' : `+${hr}h`}
                      </text>
                    );
                  })}
                </svg>
              </div>
            </div>

            {/* Interactive specialist notes — calm segmented strip, zero glowing pills */}
            <div className="lg:col-span-5 p-5 sm:p-6 flex flex-col justify-between gap-5">
              <div>
                <div
                  role="tablist"
                  aria-label="Passage briefing sections"
                  className="inline-flex flex-wrap gap-1 rounded-lg bg-secondary/70 p-1"
                >
                  {(Object.keys(BRIEFING_PANELS) as Array<BriefingTab>).map((key) => {
                    const active = activeTab === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setActiveTab(key)}
                        className={cn(
                          'px-2.5 py-1.5 rounded-md text-xs font-medium transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          active
                            ? 'bg-card text-foreground shadow-sm'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {BRIEFING_PANELS[key].label}
                      </button>
                    );
                  })}
                </div>

                <div className="mt-4">
                  <div className="flex items-baseline justify-between gap-2">
                    <h3 className="text-sm font-medium text-foreground">{panel.heading}</h3>
                    <span className="font-mono-data text-[11px] text-muted-foreground shrink-0">
                      {panel.source}
                    </span>
                  </div>
                  <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                    {panel.summary}
                  </p>
                </div>
              </div>

              <dl className="divide-y divide-border border-t border-border text-xs">
                {panel.rows.map((row) => (
                  <div key={row.label} className="flex items-center justify-between gap-3 py-2.5">
                    <dt className="text-muted-foreground">{row.label}</dt>
                    <dd
                      className={cn(
                        'font-mono-data tabular-nums text-right',
                        row.attention
                          ? 'text-[hsl(var(--status-caution))] font-medium'
                          : 'text-foreground',
                      )}
                    >
                      {row.value}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
