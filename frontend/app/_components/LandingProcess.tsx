const STEPS = [
  {
    step: '1',
    title: 'Enter ports, vessel draft, and crew limits',
    description:
      "Pick departure, waypoints, and destination — or describe the passage in plain English. Your vessel's draft, polars, tankage, and wind limits anchor every downstream calculation.",
  },
  {
    step: '2',
    title: 'Run deterministic physics before AI analysis',
    description:
      'Water-only A* routing, PostGIS land checks, vertical-datum UKC math, and multi-model NOAA/ECMWF/GFS weather run first. Five specialist agents then cross-examine the plan for compound risks.',
  },
  {
    step: '3',
    title: 'Brief the crew and export to your plotter',
    description:
      'Review one GO, Caution, or NO-GO verdict, ask the Watch Officer what-if departure questions, export GPX or RTZ files, and send a Float Plan PDF to your shore contact.',
  },
];

const VERIFICATION_LAYERS = [
  {
    layer: 'Layer 1',
    role: 'Routing and MetOcean',
    detail: '16-dir A*, PostGIS land polygons, NOAA, CO-OPS, Open-Meteo',
    rule: 'Deterministic',
  },
  {
    layer: 'Layer 2',
    role: 'Safety kernel',
    detail: '20% UKC, MLLW/MSL datum guard, 30% fuel and water reserves',
    rule: 'Hard NO-GO veto',
  },
  {
    layer: 'Layer 3',
    role: 'Five-agent AI squad',
    detail: 'Watch Officer, MetOcean, Pilotage, Adversarial Safety, Logistics',
    rule: 'Escalate only',
  },
  {
    layer: 'Layer 4',
    role: 'Audit snapshot and exports',
    detail: 'Immutable briefing snapshot, GPX, RTZ, Float Plan PDF, offline cache',
    rule: 'SOLAS Ch. V',
  },
];

export function LandingProcess() {
  return (
    <section
      id="process"
      className="scroll-mt-20 border-t border-border bg-secondary/35 px-4 py-20 sm:px-6 lg:px-8 lg:py-28"
    >
      <div className="mx-auto max-w-6xl">
        <div className="grid gap-12 lg:grid-cols-12 lg:gap-16 items-start">
          {/* Sequential workflow */}
          <div className="lg:col-span-6">
            <h2 className="font-display text-3xl sm:text-[2.25rem] font-medium leading-[1.14] tracking-[-0.025em] text-foreground">
              From route idea to verified skipper&apos;s briefing
            </h2>
            <p className="mt-4 text-sm sm:text-base leading-relaxed text-muted-foreground max-w-[52ch]">
              Structured like aviation dispatch: deterministic checks establish hard limits first;
              AI agents interpret the weather and flag subtle interactions without ever overriding a
              safety stop.
            </p>

            <ol className="mt-10 divide-y divide-border border-t border-border">
              {STEPS.map((item) => (
                <li key={item.step} className="grid grid-cols-[24px_1fr] gap-5 py-6">
                  <span className="font-mono-data tabular-nums text-sm text-muted-foreground pt-0.5">
                    {item.step}
                  </span>
                  <div>
                    <h3 className="text-base font-medium text-foreground">{item.title}</h3>
                    <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                      {item.description}
                    </p>
                  </div>
                </li>
              ))}
            </ol>
          </div>

          {/* Quiet structured verification ledger */}
          <div className="lg:col-span-6 lg:mt-2">
            <div className="rounded-2xl border border-border bg-card overflow-hidden">
              <div className="flex items-center justify-between border-b border-border px-6 py-4">
                <h3 className="text-sm font-medium text-foreground">Verification stack</h3>
                <span className="font-mono-data text-xs text-muted-foreground">
                  Execution order
                </span>
              </div>

              <div className="divide-y divide-border">
                {VERIFICATION_LAYERS.map((item) => (
                  <div
                    key={item.layer}
                    className="grid grid-cols-[64px_1fr] sm:grid-cols-[64px_1fr_auto] gap-x-4 gap-y-1 px-6 py-4 items-start"
                  >
                    <span className="font-mono-data tabular-nums text-xs text-muted-foreground pt-0.5">
                      {item.layer}
                    </span>
                    <div>
                      <p className="text-sm font-medium text-foreground">{item.role}</p>
                      <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                        {item.detail}
                      </p>
                    </div>
                    <span className="col-start-2 sm:col-start-auto font-mono-data text-xs text-foreground sm:text-right sm:pt-0.5">
                      {item.rule}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
