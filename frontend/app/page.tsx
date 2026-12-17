import type { Metadata } from 'next';
import Link from 'next/link';
import { Button } from './components/ui/button';
import { PricingSection } from './components/marketing/PricingSection';
import { Header } from './components/layout/Header';
import { LandingHero } from './_components/LandingHero';
import { LandingFeatures } from './_components/LandingFeatures';
import { LandingProcess } from './_components/LandingProcess';
import { LandingFooter } from './_components/LandingFooter';

export const metadata: Metadata = {
  title: 'Helmwise — Maritime Passage Planning',
  description:
    'Plan offshore and coastal passages with water-only routing, multi-model weather, tidal windows, and fail-closed maritime safety checks.',
};

export default function HomePage() {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: 'Helmwise',
    url: 'https://helmwise.co',
    description: 'Maritime passage planning with deterministic safety checks.',
    sameAs: [],
  };

  return (
    <>
      {/* JSON-LD structured data for SEO — statically derived */}
      {/* oxlint-disable-next-line react-doctor/no-danger */}
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <Header />

      <main id="main-content" className="flex-1">
        <LandingHero />
        <LandingFeatures />
        <LandingProcess />
        <PricingSection />

        {/* Quiet closing action */}
        <section className="border-t border-border bg-secondary/35 px-4 py-20 sm:px-6 lg:px-8 lg:py-24">
          <div className="mx-auto max-w-6xl flex flex-col md:flex-row md:items-end justify-between gap-8">
            <div className="max-w-xl">
              <h2 className="font-display text-3xl sm:text-[2.25rem] font-medium leading-[1.14] tracking-[-0.025em] text-foreground">
                Run your next passage through the safety kernel
              </h2>
              <p className="mt-3 text-sm sm:text-base leading-relaxed text-muted-foreground">
                Start with three free coastal passages a month on Harbor, pick up pay-as-you-go
                Voyage Credits for summer charters, or try Offshore Cruiser free for seven days.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3 shrink-0">
              <Link href="/signup">
                <Button size="lg">Plan a passage</Button>
              </Link>
              <Link href="/pricing">
                <Button size="lg" variant="outline">
                  Compare plans
                </Button>
              </Link>
            </div>
          </div>
        </section>
      </main>

      <LandingFooter />
    </>
  );
}
