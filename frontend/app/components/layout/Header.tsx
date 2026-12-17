'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState, useEffect } from 'react';
import { Menu, X, Anchor, Moon, Sun, Eye } from 'lucide-react';
import { useTheme } from 'next-themes';
import { useAuth } from '../../contexts/AuthContext';
import { useSocket } from '../../contexts/SocketContext';
import { Button } from '../ui/button';
import { cn } from '../../lib/utils';
import { HeaderUserMenu } from './_components/HeaderUserMenu';
import { HeaderMobileMenu } from './_components/HeaderMobileMenu';

function readDemoMode(): boolean {
  return typeof window !== 'undefined' && localStorage.getItem('helmwise_demo_mode') === 'true';
}

export function Header() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [mounted, setMounted] = useState(false);
  const { theme, setTheme, resolvedTheme } = useTheme();
  const { user, signOut } = useAuth();
  const { connected, agentStatuses } = useSocket();
  const pathname = usePathname();
  const isDemoMode = mounted && readDemoMode();

  useEffect(() => {
    // oxlint-disable-next-line react-doctor/no-initialize-state
    setMounted(true);

    const handleScroll = () => {
      setScrolled(window.scrollY > 16);
    };
    handleScroll();
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  const isAuthenticated = user || isDemoMode;
  const isLandingPage = pathname === '/';

  const navigation = [
    { name: 'Dashboard', href: '/dashboard', requireAuth: true },
    { name: 'Plan passage', href: '/planner', requireAuth: true },
    { name: 'My passages', href: '/passages', requireAuth: true },
    { name: 'Anchorages', href: '/anchorages', requireAuth: false },
    { name: 'Anchor watch', href: '/anchor', requireAuth: false },
    { name: 'Provisioning', href: '/provisioning', requireAuth: false },
    { name: 'Pricing', href: '/pricing', requireAuth: false },
  ];

  const landingAnchors = [
    { name: 'Capabilities', href: '#capabilities' },
    { name: 'Verification', href: '#process' },
    { name: 'Pricing', href: '#pricing' },
  ];

  const desktopNavItems =
    isLandingPage && !isAuthenticated
      ? landingAnchors
      : navigation.filter((item) => !item.requireAuth || isAuthenticated);

  const activeAgents = Object.keys(agentStatuses).length;
  const displayName = user?.email?.split('@')[0] || (isDemoMode ? 'Demo' : '');

  const handleSignOut = () => {
    if (isDemoMode) {
      localStorage.removeItem('helmwise_demo_mode');
      window.location.href = '/login';
    } else {
      signOut();
    }
  };

  // Cycle Daylight -> Chartroom Dark -> 620nm Red Night Watch
  const toggleTheme = () => {
    if (theme === 'night-watch') {
      setTheme('light');
    } else if (resolvedTheme === 'dark') {
      setTheme('night-watch');
    } else {
      setTheme('dark');
    }
  };

  const lightingLabel =
    theme === 'night-watch'
      ? 'Night watch red mode active — switch to daylight'
      : resolvedTheme === 'dark'
        ? 'Chartroom dark active — switch to red night watch'
        : 'Daylight mode active — switch to chartroom dark';

  return (
    <header
      className={cn(
        'sticky top-0 z-50 w-full border-b transition-[background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
        scrolled
          ? 'bg-background/92 backdrop-blur-md border-border'
          : isLandingPage
            ? 'bg-background/75 backdrop-blur-md border-border/50'
            : 'bg-background/90 backdrop-blur-md border-border/70',
      )}
    >
      <nav
        data-testid="header-nav"
        aria-label="Primary"
        className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 sm:px-6 lg:px-8"
      >
        {/* Wordmark + flat single-color glyph */}
        <div className="flex items-center gap-8">
          <Link
            href="/"
            data-testid="header-logo"
            className="inline-flex items-center gap-2 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
          >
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
          </Link>

          {/* Desktop Navigation */}
          <div className="hidden lg:flex lg:items-center lg:gap-1">
            {desktopNavItems.map((item) => (
              <Link
                key={item.name}
                href={item.href}
                className={cn(
                  'px-3 py-1.5 rounded-md text-sm font-normal transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  pathname === item.href
                    ? 'text-foreground font-medium bg-secondary'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {item.name}
              </Link>
            ))}
          </div>
        </div>

        {/* Right side: quiet lighting switch, text Log in, one primary button */}
        <div className="flex items-center gap-2">
          {isDemoMode && (
            <span className="hidden lg:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-secondary text-xs text-muted-foreground">
              Demo mode
            </span>
          )}

          {isAuthenticated && activeAgents > 0 && (
            <span className="hidden lg:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-secondary font-mono-data tabular-nums text-xs text-muted-foreground">
              <span className="h-1.5 w-1.5 rounded-full bg-success" aria-hidden="true" />
              {activeAgents} active
            </span>
          )}

          {mounted && (
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={lightingLabel}
              title={lightingLabel}
              className={cn(
                'inline-flex h-9 w-9 items-center justify-center rounded-lg border border-transparent text-muted-foreground hover:text-foreground hover:bg-secondary/80 transition-[transform,background-color,color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                theme === 'night-watch' &&
                  'text-destructive border-destructive/40 bg-destructive/10',
              )}
            >
              {theme === 'night-watch' ? (
                <Eye className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
              ) : resolvedTheme === 'dark' ? (
                <Moon className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
              ) : (
                <Sun className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
              )}
            </button>
          )}

          {isAuthenticated ? (
            <HeaderUserMenu
              displayName={displayName}
              isDemoMode={isDemoMode}
              userEmail={user?.email}
              onSignOut={handleSignOut}
            />
          ) : (
            <div className="hidden lg:flex items-center gap-3 pl-1">
              <Link
                href="/login"
                className="px-2 py-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
              >
                Log in
              </Link>
              <Link href="/signup">
                <Button size="sm" className="h-9 px-4 rounded-lg text-sm">
                  Start free
                </Button>
              </Link>
            </div>
          )}

          {/* Mobile menu trigger */}
          <Button
            variant="ghost"
            size="icon"
            className="lg:hidden h-9 w-9"
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
            aria-label={mobileMenuOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={mobileMenuOpen}
            aria-controls="mobile-menu"
          >
            {mobileMenuOpen ? (
              <X className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            ) : (
              <Menu className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            )}
          </Button>
        </div>
      </nav>

      <HeaderMobileMenu
        open={mobileMenuOpen}
        navigation={navigation}
        isAuthenticated={!!isAuthenticated}
        isDemoMode={isDemoMode}
        pathname={pathname}
        mounted={mounted}
        resolvedTheme={resolvedTheme}
        onToggleTheme={toggleTheme}
        onSignOut={handleSignOut}
        onClose={() => setMobileMenuOpen(false)}
      />
    </header>
  );
}
