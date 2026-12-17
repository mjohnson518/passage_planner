'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';

const CONSENT_KEY = 'helmwise_cookie_consent';

export function CookieConsent() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!localStorage.getItem(CONSENT_KEY)) {
      setVisible(true);
    }
  }, []);

  const accept = () => {
    localStorage.setItem(CONSENT_KEY, 'accepted');
    setVisible(false);
  };

  const reject = () => {
    localStorage.setItem(CONSENT_KEY, 'rejected');
    setVisible(false);
  };

  if (!visible) return null;

  return (
    // Non-modal consent banner: a native <dialog> would add a focus trap, backdrop, and Escape dismissal that would change this banner's behavior.
    // oxlint-disable-next-line react-doctor/prefer-html-dialog, react-doctor/prefer-tag-over-role
    <div
      role="dialog"
      aria-label="Cookie consent"
      className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 w-[min(calc(100%-2rem),46rem)] rounded-2xl border border-border/80 bg-card/95 backdrop-blur-xl px-5 py-3.5 shadow-2xl sm:flex sm:items-center sm:gap-4"
    >
      <p className="flex-1 text-xs sm:text-sm text-muted-foreground mb-3 sm:mb-0">
        We use essential cookies to operate this service, and optional analytics cookies to improve
        it.{' '}
        <Link href="/cookies" className="underline hover:text-foreground">
          Cookie Policy
        </Link>
      </p>
      <div className="flex gap-2 shrink-0">
        <button
          type="button"
          onClick={reject}
          className="rounded-lg border border-border bg-background/60 px-3.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted transition-colors"
        >
          Reject non-essential
        </button>
        <button
          type="button"
          onClick={accept}
          className="rounded-lg bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 transition-colors"
        >
          Accept all
        </button>
      </div>
    </div>
  );
}
