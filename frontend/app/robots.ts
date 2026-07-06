export default function robots() {
  // Canonical production host, hardcoded so sitemap/host never point at a
  // stale env-configured domain.
  const base = 'https://helmwise.co'
  return {
    rules: {
      userAgent: '*',
      allow: '/',
      // Public share links carry sensitive (though redacted) passage data and
      // must not be indexed — defence in depth alongside the page-level noindex.
      disallow: '/p/',
    },
    sitemap: `${base}/sitemap.xml`,
    host: base,
  }
}


