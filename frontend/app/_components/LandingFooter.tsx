import Link from 'next/link';
import { Anchor } from 'lucide-react';

const PRODUCT_LINKS = [
  { label: 'Capabilities', href: '/#capabilities' },
  { label: 'Verification', href: '/#process' },
  { label: 'Pricing & credits', href: '/pricing' },
  { label: 'Documentation', href: '/docs' },
];

const APP_LINKS = [
  { label: 'Passage planner', href: '/planner' },
  { label: 'Log in', href: '/login' },
  { label: 'Create account', href: '/signup' },
  { label: 'Contact', href: '/contact' },
];

const LEGAL_LINKS = [
  { label: 'Privacy policy', href: '/privacy' },
  { label: 'Terms of service', href: '/terms' },
  { label: 'Cookie policy', href: '/cookies' },
];

export function LandingFooter() {
  return (
    <footer
      data-testid="footer"
      className="border-t border-border bg-background px-4 pt-16 pb-10 sm:px-6 lg:px-8 text-muted-foreground"
    >
      <div className="mx-auto max-w-6xl">
        <div className="grid gap-10 md:grid-cols-4 mb-12">
          <div>
            <div className="flex items-center gap-2 mb-3 text-foreground">
              <Anchor
                className="h-[18px] w-[18px] text-primary"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <span
                translate="no"
                className="font-display text-base font-semibold tracking-[-0.02em]"
              >
                Helmwise
              </span>
            </div>
            <p className="text-sm leading-relaxed">
              Offshore and coastal passage planning built around deterministic maritime safety
              margins.
            </p>
          </div>

          <div>
            <h4 className="text-sm font-medium text-foreground mb-3">Platform</h4>
            <ul className="space-y-2.5 text-sm">
              {PRODUCT_LINKS.map((item) => (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    className="hover:text-foreground transition-colors duration-150"
                  >
                    {item.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h4 className="text-sm font-medium text-foreground mb-3">Account</h4>
            <ul className="space-y-2.5 text-sm">
              {APP_LINKS.map((item) => (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    className="hover:text-foreground transition-colors duration-150"
                  >
                    {item.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h4 className="text-sm font-medium text-foreground mb-3">Legal</h4>
            <ul className="space-y-2.5 text-sm">
              {LEGAL_LINKS.map((item) => (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    className="hover:text-foreground transition-colors duration-150"
                  >
                    {item.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className="pt-8 border-t border-border grid gap-4 md:grid-cols-4 md:gap-10 items-baseline text-xs">
          <p className="font-mono-data tabular-nums md:col-span-1" suppressHydrationWarning>
            &copy; {new Date().getFullYear()} Helmwise
          </p>
          <p className="md:col-span-3 leading-relaxed text-pretty">
            Decision-support tool only —{' '}
            <strong className="font-medium text-foreground">not for primary navigation</strong>.
            Always verify waypoints, depths, vertical datums, and hazards against official
            hydrographic charts and Notices to Mariners (SOLAS Ch. V Reg. 34).
          </p>
        </div>
      </div>
    </footer>
  );
}
