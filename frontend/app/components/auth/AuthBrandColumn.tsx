'use client';

import * as React from 'react';
import Link from 'next/link';
import { Anchor, Check } from 'lucide-react';

interface AuthBrandColumnProps {
  headline?: { line1: string; line2: string };
  description?: string;
  features?: string[];
}

const DEFAULT_HEADLINE = {
  line1: 'Verify every passage',
  line2: 'before leaving port',
};
const DEFAULT_DESCRIPTION =
  'Water-only routing, multi-model NOAA and ECMWF weather, and fail-closed safety checks in one briefing.';
const DEFAULT_FEATURES = [
  'Deterministic 20% UKC and vertical datum checks',
  'Five-agent review with hard NO-GO kernel veto',
  '620 nm red-light night watch mode and offline packets',
];

export function AuthBrandColumn({
  headline = DEFAULT_HEADLINE,
  description = DEFAULT_DESCRIPTION,
  features = DEFAULT_FEATURES,
}: AuthBrandColumnProps) {
  return (
    <div className="hidden lg:flex lg:w-1/2 relative overflow-hidden bg-[#12202E] border-r border-border text-[#F2F6F8]">
      <img
        src="/images/hero-atlantic-dawn.jpg"
        alt="Offshore cruising sloop sailing across North Atlantic swells"
        width={1600}
        height={900}
        className="absolute inset-0 h-full w-full object-cover object-[70%_50%]"
      />
      {/* Clean tonal gradient from deep slate bottom to quiet top mist for high text contrast */}
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-gradient-to-t from-[#0C1621]/95 via-[#0C1621]/65 to-[#0C1621]/35"
      />

      <div className="relative z-10 flex flex-col justify-between p-12 lg:p-16 w-full">
        <Link
          href="/"
          className="inline-flex items-center gap-2 w-fit text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 rounded-md"
        >
          <Anchor className="h-[18px] w-[18px]" strokeWidth={1.75} aria-hidden="true" />
          <span translate="no" className="font-display text-base font-semibold tracking-[-0.02em]">
            Helmwise
          </span>
        </Link>

        <div className="max-w-md">
          <h2 className="font-display text-4xl font-medium text-white leading-[1.12] tracking-[-0.025em]">
            {headline.line1}
            <br />
            {headline.line2}
          </h2>

          <p className="mt-4 text-sm sm:text-base text-white/80 leading-relaxed">{description}</p>

          <ul className="mt-8 space-y-3">
            {features.map((feature) => (
              <li key={feature} className="flex items-start gap-2.5 text-sm text-white/90">
                <Check
                  className="h-4 w-4 text-white/70 shrink-0 mt-0.5"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
                <span>{feature}</span>
              </li>
            ))}
          </ul>
        </div>

        <p className="font-mono-data tabular-nums text-xs text-white/65">
          20% UKC, 20% weather buffer, 30% reserves — SOLAS Ch. V decision support
        </p>
      </div>
    </div>
  );
}
