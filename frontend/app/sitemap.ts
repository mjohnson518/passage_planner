import type { MetadataRoute } from 'next'

export default function sitemap(): MetadataRoute.Sitemap {
  // Canonical production host, hardcoded so sitemap URLs never point at a
  // stale env-configured domain.
  const base = 'https://helmwise.co'
  const now = new Date().toISOString()

  return [
    { url: `${base}/`, lastModified: now, changeFrequency: 'daily', priority: 1.0 },
    { url: `${base}/pricing`, lastModified: now, changeFrequency: 'weekly', priority: 0.8 },
    { url: `${base}/features`, lastModified: now, changeFrequency: 'weekly', priority: 0.8 },
    { url: `${base}/anchorages`, lastModified: now, changeFrequency: 'weekly', priority: 0.7 },
    { url: `${base}/anchor`, lastModified: now, changeFrequency: 'monthly', priority: 0.6 },
    { url: `${base}/provisioning`, lastModified: now, changeFrequency: 'monthly', priority: 0.6 },
    { url: `${base}/about`, lastModified: now, changeFrequency: 'monthly', priority: 0.7 },
    { url: `${base}/login`, lastModified: now, changeFrequency: 'monthly', priority: 0.6 },
    { url: `${base}/signup`, lastModified: now, changeFrequency: 'monthly', priority: 0.6 },
    { url: `${base}/contact`, lastModified: now, changeFrequency: 'monthly', priority: 0.6 },
    { url: `${base}/careers`, lastModified: now, changeFrequency: 'monthly', priority: 0.5 },
    { url: `${base}/onboarding`, lastModified: now, changeFrequency: 'monthly', priority: 0.5 },
    { url: `${base}/api-docs`, lastModified: now, changeFrequency: 'monthly', priority: 0.5 },
    { url: `${base}/privacy`, lastModified: now, changeFrequency: 'monthly', priority: 0.4 },
    { url: `${base}/terms`, lastModified: now, changeFrequency: 'monthly', priority: 0.4 },
    { url: `${base}/cookies`, lastModified: now, changeFrequency: 'monthly', priority: 0.4 },
  ]
}


