import Link from "next/link";
import { Anchor } from "lucide-react";

const PRODUCT_LINKS = [
  { label: "Features", href: "/features" },
  { label: "Pricing", href: "/pricing" },
  { label: "Documentation", href: "/docs" },
  { label: "Changelog", href: "/changelog" },
];

const LEGAL_LINKS = [
  { label: "Privacy Policy", href: "/privacy" },
  { label: "Terms of Service", href: "/terms" },
  { label: "Cookie Policy", href: "/cookies" },
];

export function LandingFooter() {
  return (
    <footer
      data-testid="footer"
      className="px-4 pt-16 pb-10 sm:px-6 lg:px-8 border-t border-white/[0.06]"
      style={{ background: "hsl(var(--bg-deep))" }}
    >
      <div className="mx-auto max-w-7xl">
        <div className="grid gap-10 md:grid-cols-4 mb-14">
          <div>
            <div className="flex items-center gap-2.5 mb-5">
              <div
                className="w-9 h-9 rounded-xl flex items-center justify-center"
                style={{
                  background: "rgba(0,242,195,0.1)",
                  border: "1px solid rgba(0,242,195,0.2)",
                }}
              >
                <Anchor
                  className="h-4 w-4"
                  style={{ color: "hsl(var(--seafoam))" }}
                />
              </div>
              <span className="font-display text-lg font-bold text-white">
                Helmwise
              </span>
            </div>
            <p className="text-sm leading-relaxed text-white/35">
              AI-powered passage planning for modern sailors. Navigate with
              confidence.
            </p>
          </div>

          <div>
            <h4 className="text-xs font-bold uppercase tracking-widest mb-5 text-white/30">
              Product
            </h4>
            <ul className="space-y-3 text-sm">
              {PRODUCT_LINKS.map((item) => (
                <li key={item.href}>
                  <Link href={item.href} className="footer-link">
                    {item.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h4 className="text-xs font-bold uppercase tracking-widest mb-5 text-white/30">
              Company
            </h4>
            <ul className="space-y-3 text-sm">
              {["About", "Blog", "Careers", "Contact"].map((item) => (
                <li key={item}>
                  <Link href={`/${item.toLowerCase()}`} className="footer-link">
                    {item}
                  </Link>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h4 className="text-xs font-bold uppercase tracking-widest mb-5 text-white/30">
              Legal
            </h4>
            <ul className="space-y-3 text-sm">
              {LEGAL_LINKS.map((item) => (
                <li key={item.href}>
                  <Link href={item.href} className="footer-link">
                    {item.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className="pt-8 flex flex-col sm:flex-row items-center justify-between gap-4 border-t border-white/[0.06]">
          <p
            className="font-mono-data text-xs text-white/[0.22]"
            suppressHydrationWarning
          >
            &copy; {new Date().getFullYear()} Helmwise. All rights reserved.
          </p>
        </div>
      </div>
    </footer>
  );
}
