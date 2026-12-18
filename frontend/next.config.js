const path = require('path');
const withBundleAnalyzer =
  process.env.ANALYZE === 'true' ? require('webpack-bundle-analyzer').BundleAnalyzerPlugin : null;

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  outputFileTracingRoot: path.join(__dirname, '..'),
  reactStrictMode: true,

  typescript: {
    ignoreBuildErrors: false,
  },
  eslint: {
    ignoreDuringBuilds: false,
  },

  // CRITICAL: Disable CSS optimization (critters) that's causing build failures
  experimental: {
    scrollRestoration: true,
    optimizePackageImports: [
      'lucide-react',
      'date-fns',
      'recharts',
      '@radix-ui/react-checkbox',
      '@radix-ui/react-dialog',
      '@radix-ui/react-dropdown-menu',
      '@radix-ui/react-label',
      '@radix-ui/react-popover',
      '@radix-ui/react-progress',
      '@radix-ui/react-radio-group',
      '@radix-ui/react-scroll-area',
      '@radix-ui/react-select',
      '@radix-ui/react-slider',
      '@radix-ui/react-switch',
      '@radix-ui/react-tabs',
      '@radix-ui/react-toast',
    ],
  },

  images: {
    // Enable Next.js image optimization (was disabled, re-enabling for performance)
    remotePatterns: [
      { protocol: 'https', hostname: '**.supabase.co' },
      { protocol: 'https', hostname: '**.supabase.in' },
    ],
  },

  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(self)',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
        ],
      },
    ];
  },

  async rewrites() {
    const orchestratorUrl =
      process.env.ORCHESTRATOR_URL ||
      process.env.NEXT_PUBLIC_ORCHESTRATOR_URL ||
      'http://localhost:8080';

    const proxied = [
      'subscription',
      'entitlements',
      'ai',
      'founding-member',
      'fleet',
      'usage',
      'user',
      'users',
      'admin',
      'agents',
      'push',
      'passages',
      'profile',
      'vessels',
      'account',
      'float-plan-contacts',
      'anchorages',
      'sat-comm',
      'share',
      'geocode',
      'analytics',
      'plan',
      'passage-planning',
      'auth',
    ];

    return proxied.map((prefix) => ({
      source: `/api/${prefix}/:path*`,
      destination: `${orchestratorUrl}/api/${prefix}/:path*`,
    }));
  },

  async redirects() {
    return [
      // Footer/legacy link points at /documentation; the real page is /docs.
      { source: '/documentation', destination: '/docs', permanent: true },
    ];
  },

  webpack: (config, { isServer }) => {
    config.resolve.fallback = {
      ...config.resolve.fallback,
      fs: false,
      net: false,
      tls: false,
    };

    // Bundle analyzer — run with ANALYZE=true npm run build
    if (withBundleAnalyzer && !isServer) {
      config.plugins.push(
        new withBundleAnalyzer({
          analyzerMode: 'static',
          reportFilename: '../analyze/client.html',
          openAnalyzer: false,
        }),
      );
    }

    return config;
  },
};

// Wrap with Sentry so Next picks up sentry.client.config.ts, uploads
// source maps, and injects the tunnel route. Disable source-map upload
// noise locally by leaving SENTRY_AUTH_TOKEN unset — the plugin then
// skips the upload step but still wires the runtime configs.
// Only wrap with Sentry webpack plugin in production builds (or when SENTRY_AUTH_TOKEN is set)
// so local `next dev` boots in ~2s instead of crawling instrumentation & sourcemaps.
const useSentry = process.env.NODE_ENV === 'production' || Boolean(process.env.SENTRY_AUTH_TOKEN);

if (useSentry) {
  const { withSentryConfig } = require('@sentry/nextjs');
  module.exports = withSentryConfig(nextConfig, {
    silent: !process.env.CI,
    org: process.env.SENTRY_ORG,
    project: process.env.SENTRY_PROJECT,
    authToken: process.env.SENTRY_AUTH_TOKEN,
    widenClientFileUpload: true,
    hideSourceMaps: true,
  });
} else {
  module.exports = nextConfig;
}
