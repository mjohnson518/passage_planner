'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Compass, History, Ship, Settings } from 'lucide-react';
import { cn } from '../../lib/utils';
import { useAuth } from '../../contexts/AuthContext';

const navItems = [
  { name: 'Plan', href: '/planner', icon: Compass },
  { name: 'Passages', href: '/passages', icon: History },
  { name: 'Vessels', href: '/account/vessels', icon: Ship },
  { name: 'Settings', href: '/settings', icon: Settings },
];

const PUBLIC_PATHS = [
  '/',
  '/login',
  '/signup',
  '/reset-password',
  '/pricing',
  '/docs',
  '/about',
  '/contact',
  '/privacy',
  '/terms',
  '/cookies',
  '/p/',
];

export function MobileNav() {
  const pathname = usePathname() || '/';
  const { user, loading } = useAuth();

  const isPublic = PUBLIC_PATHS.some((p) =>
    p.endsWith('/') ? pathname.startsWith(p) : pathname === p,
  );
  if (loading || !user || isPublic) {
    return null;
  }

  return (
    <nav
      aria-label="Mobile cockpit navigation"
      className="lg:hidden fixed bottom-0 left-0 right-0 z-50 bg-background/95 backdrop-blur-xl border-t border-border safe-bottom"
    >
      <div className="grid grid-cols-4 gap-1 px-2 py-1.5">
        {navItems.map((item) => {
          const isActive = pathname === item.href || pathname.startsWith(`${item.href}/`);
          const Icon = item.icon;
          return (
            <Link
              key={item.href}
              href={item.href}
              className={cn(
                'flex flex-col items-center justify-center py-2 px-2 rounded-xl transition-colors',
                isActive
                  ? 'bg-primary/15 text-primary font-semibold'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <Icon className="h-5 w-5 mb-0.5" />
              <span className="text-[11px]">{item.name}</span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
