import { Compass, Cloud, Eye, FileDown, ShieldCheck, Waves } from 'lucide-react';

const CAPABILITIES = [
  {
    icon: ShieldCheck,
    title: 'Fail-closed safety kernel',
    summary:
      'Evaluates 20% under-keel clearance, 20% weather delay margin, and 30% fuel and water reserves before any AI commentary runs. Rejects stale weather data over one hour old and refuses to mix vertical datums without an explicit offset.',
    spec: '20% UKC, 30% reserves',
  },
  {
    icon: Compass,
    title: 'Water-only global routing',
    summary:
      'Routes across a 16-direction maritime A* grid backed by PostGIS coastline checks, antimeridian unwrapping, and major canal and strait gateways including Panama, Suez, Gibraltar, Kiel, Cape Cod, and Dover.',
    spec: 'PostGIS coastline guard',
  },
  {
    icon: Cloud,
    title: 'Multi-model weather consensus',
    summary:
      'Compares ECMWF, GFS, and ICON side by side, flags synoptic pressure drops and CAPE squall risk, and tests your vessel limits against the worst-case gust and sea-state envelope.',
    spec: 'ECMWF, GFS, ICON',
  },
  {
    icon: Waves,
    title: 'Five specialist AI agents with hard boundaries',
    summary:
      'Watch Officer, MetOcean, Coastal Pilotage, Adversarial Safety, and Port Logistics agents synthesize verified tool outputs and hunt for compound risks such as night-watch fatigue on reef approaches. AI can escalate caution, never downgrade a NO-GO.',
    spec: 'Citation-grounded, kernel veto',
  },
  {
    icon: Eye,
    title: 'Built for cockpit light and offline passages',
    summary:
      'Switch with one click between Daylight, Chartroom Dark, and 620 nm red-light Night Watch mode with red-filtered chart tiles. Save complete passage packets offline for the helm.',
    spec: '620 nm red mode, offline PWA',
  },
];

export function LandingFeatures() {
  return (
    <section
      id="capabilities"
      className="scroll-mt-20 border-t border-border bg-background px-4 py-20 sm:px-6 lg:px-8 lg:py-28"
    >
      <div className="mx-auto max-w-6xl">
        <div className="grid gap-12 lg:grid-cols-12 lg:gap-16 items-start">
          {/* Left sticky editorial summary */}
          <div className="lg:col-span-4 lg:sticky lg:top-24">
            <h2 className="font-display text-3xl sm:text-[2.25rem] font-medium leading-[1.14] tracking-[-0.025em] text-foreground">
              Built around hard maritime margins
            </h2>
            <p className="mt-4 text-sm sm:text-base leading-relaxed text-muted-foreground">
              Every calculation is traceable to a live source, model uncertainty is shown plainly
              instead of averaged away, and safety stops cannot be talked past by an LLM.
            </p>
          </div>

          {/* Right hairline-separated specification list — zero boxed card clutter or tag clouds */}
          <div className="lg:col-span-8 divide-y divide-border border-t border-b border-border">
            {CAPABILITIES.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="grid gap-3 py-6 sm:grid-cols-[24px_1fr_auto] sm:gap-5 items-start"
                >
                  <Icon
                    className="h-4 w-4 mt-1 text-muted-foreground shrink-0"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <div>
                    <h3 className="text-base font-medium text-foreground">{item.title}</h3>
                    <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground max-w-[58ch]">
                      {item.summary}
                    </p>
                  </div>
                  <span className="font-mono-data tabular-nums text-xs text-muted-foreground sm:text-right sm:pt-0.5 shrink-0">
                    {item.spec}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Quiet plotter compatibility row */}
        <div className="mt-10 flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-border bg-secondary/40 px-5 py-4">
          <div className="flex items-center gap-3 text-sm text-muted-foreground">
            <FileDown
              className="h-4 w-4 text-foreground shrink-0"
              strokeWidth={1.5}
              aria-hidden="true"
            />
            <span>
              Export verified routes to{' '}
              <span className="text-foreground font-medium">
                Garmin, Raymarine, B&amp;G, OpenCPN, and Navionics
              </span>
            </span>
          </div>
          <span className="font-mono-data text-xs text-muted-foreground shrink-0">
            GPX 1.1, IEC 61174 RTZ, Float Plan PDF
          </span>
        </div>
      </div>
    </section>
  );
}
