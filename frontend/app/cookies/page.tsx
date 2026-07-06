import Link from "next/link";
import type { Metadata } from "next";
import { Header } from "../components/layout/Header";
import { Anchor } from "lucide-react";

export const metadata: Metadata = {
  title: "Cookie Policy - Helmwise",
  description:
    "Helmwise Cookie Policy. Learn about the cookies we use and how to manage your cookie preferences.",
};

export default function CookiesPage() {
  const lastUpdated = "February 2026";

  return (
    <>
      <Header />

      <div className="min-h-screen px-4 py-16 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-4xl">
          <h1 className="font-display text-4xl mb-2">Cookie Policy</h1>
          <p className="text-muted-foreground mb-8">
            Last updated: {lastUpdated}
          </p>

          <div className="prose prose-slate dark:prose-invert max-w-none space-y-10">
            {/* Introduction */}
            <section>
              <h2 className="font-display text-2xl mb-4">What Are Cookies</h2>
              <p className="text-muted-foreground">
                Cookies are small text files stored on your device when you
                visit a website. They are widely used to make websites work more
                efficiently, provide a better user experience, and give site
                owners useful information. This policy explains what cookies
                Helmwise uses and how you can manage them.
              </p>
            </section>

            {/* Essential Cookies */}
            <section>
              <h2 className="font-display text-2xl mb-4">
                1. Essential Cookies
              </h2>
              <p className="text-muted-foreground mb-4">
                These cookies are strictly necessary for the Service to
                function. They cannot be disabled without breaking core
                functionality.
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-sm text-muted-foreground">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="text-left py-3 pr-4 font-semibold text-foreground">
                        Cookie
                      </th>
                      <th className="text-left py-3 pr-4 font-semibold text-foreground">
                        Purpose
                      </th>
                      <th className="text-left py-3 font-semibold text-foreground">
                        Duration
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-b border-border/50">
                      <td className="py-3 pr-4 font-mono text-xs">
                        auth_token
                      </td>
                      <td className="py-3 pr-4">
                        Secure, httpOnly authentication session token set by
                        Helmwise. Keeps you signed in and is cleared when you log
                        out. Not accessible to JavaScript.
                      </td>
                      <td className="py-3">Session</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </section>

            {/* Local storage for preferences */}
            <section>
              <h2 className="font-display text-2xl mb-4">
                2. Local Storage (Preferences)
              </h2>
              <p className="text-muted-foreground mb-4">
                Beyond the essential cookie above, Helmwise stores a small number
                of preferences in your browser&apos;s <strong>local storage</strong>{" "}
                rather than in cookies. Local storage stays on your device and is
                never transmitted to our servers automatically.
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-sm text-muted-foreground">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="text-left py-3 pr-4 font-semibold text-foreground">
                        Key
                      </th>
                      <th className="text-left py-3 pr-4 font-semibold text-foreground">
                        Purpose
                      </th>
                      <th className="text-left py-3 font-semibold text-foreground">
                        Type
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-b border-border/50">
                      <td className="py-3 pr-4 font-mono text-xs">
                        helmwise_cookie_consent
                      </td>
                      <td className="py-3 pr-4">
                        Records your response to the cookie/consent banner so we
                        don&apos;t ask again.
                      </td>
                      <td className="py-3">Local storage</td>
                    </tr>
                    <tr className="border-b border-border/50">
                      <td className="py-3 pr-4 font-mono text-xs">
                        helmwise_analytics_consent
                      </td>
                      <td className="py-3 pr-4">
                        Records whether you have opted in to anonymous product
                        analytics.
                      </td>
                      <td className="py-3">Local storage</td>
                    </tr>
                    <tr className="border-b border-border/50">
                      <td className="py-3 pr-4 font-mono text-xs">theme</td>
                      <td className="py-3 pr-4">
                        Stores your preferred color theme (light or dark mode).
                      </td>
                      <td className="py-3">Local storage</td>
                    </tr>
                    <tr className="border-b border-border/50">
                      <td className="py-3 pr-4 font-mono text-xs">
                        Supabase session
                      </td>
                      <td className="py-3 pr-4">
                        Your authentication session is also cached in local
                        storage by our authentication provider (Supabase) to keep
                        you signed in.
                      </td>
                      <td className="py-3">Local storage</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </section>

            {/* Analytics */}
            <section>
              <h2 className="font-display text-2xl mb-4">3. Analytics</h2>
              <p className="text-muted-foreground mb-4">
                We use Sentry for anonymous error and performance monitoring.
                Any product analytics are only collected after you opt in via
                the consent banner. We do <strong>not</strong> use cookies for
                advertising purposes, and we do not use third-party advertising
                cookies or tracking pixels.
              </p>
            </section>

            {/* Managing Cookies */}
            <section>
              <h2 className="font-display text-2xl mb-4">
                4. How to Manage Cookies
              </h2>
              <p className="text-muted-foreground mb-4">
                Most web browsers allow you to control cookies through their
                settings. You can typically find cookie management options in
                your browser&apos;s &ldquo;Settings,&rdquo;
                &ldquo;Preferences,&rdquo; or &ldquo;Privacy&rdquo; section.
              </p>
              <p className="text-muted-foreground mb-4">
                Common browser cookie settings:
              </p>
              <ul className="list-disc list-inside text-muted-foreground space-y-2 ml-4">
                <li>
                  <strong>Chrome:</strong> Settings &rarr; Privacy and Security
                  &rarr; Cookies and other site data
                </li>
                <li>
                  <strong>Firefox:</strong> Settings &rarr; Privacy &amp;
                  Security &rarr; Cookies and Site Data
                </li>
                <li>
                  <strong>Safari:</strong> Preferences &rarr; Privacy &rarr;
                  Manage Website Data
                </li>
                <li>
                  <strong>Edge:</strong> Settings &rarr; Cookies and site
                  permissions &rarr; Manage and delete cookies
                </li>
              </ul>
              <p className="text-muted-foreground mt-4">
                <strong>Please note:</strong> Blocking essential cookies will
                prevent you from signing in and using core features of Helmwise.
                Blocking preference cookies will reset your settings to defaults
                on each visit.
              </p>
            </section>

            {/* Contact */}
            <section>
              <h2 className="font-display text-2xl mb-4">5. Contact</h2>
              <p className="text-muted-foreground">
                For questions about our use of cookies, contact us at{" "}
                <a
                  href="mailto:privacy@helmwise.co"
                  className="text-primary hover:underline"
                >
                  privacy@helmwise.co
                </a>
                . For more information about how we handle your data, see our{" "}
                <Link href="/privacy" className="text-primary hover:underline">
                  Privacy Policy
                </Link>
                .
              </p>
            </section>
          </div>
        </div>
      </div>

      {/* Footer */}
      <footer className="px-4 py-12 sm:px-6 lg:px-8 border-t border-border">
        <div className="mx-auto max-w-7xl">
          <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <Anchor className="h-5 w-5 text-primary" />
              <span className="font-display font-bold">Helmwise</span>
            </div>
            <p
              className="text-sm text-muted-foreground"
              suppressHydrationWarning
            >
              &copy; {new Date().getFullYear()} Helmwise. All rights reserved.
            </p>
            <div className="flex gap-6 text-sm text-muted-foreground">
              <Link
                href="/terms"
                className="hover:text-primary transition-colors"
              >
                Terms
              </Link>
              <Link
                href="/privacy"
                className="hover:text-primary transition-colors"
              >
                Privacy
              </Link>
            </div>
          </div>
        </div>
      </footer>
    </>
  );
}
