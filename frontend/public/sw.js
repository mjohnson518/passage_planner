// Service Worker for Helmwise PWA
const CACHE_NAME = 'helmwise-v2';
const DYNAMIC_CACHE = 'passage-planner-dynamic-v2';

// Static offline fallback assets only (never cache HTML `/` via cache-first)
const STATIC_ASSETS = ['/offline', '/manifest.json', '/icon.svg'];

// API routes to cache
const API_ROUTES = ['/api/auth/session', '/api/user/profile', '/api/passages'];

// Install event - cache static assets
self.addEventListener('install', (event) => {
  console.log('Service Worker: Installing...');

  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => {
        console.log('Service Worker: Caching static assets');
        return cache.addAll(STATIC_ASSETS);
      })
      .then(() => self.skipWaiting()),
  );
});

// Activate event - clean up old caches
self.addEventListener('activate', (event) => {
  console.log('Service Worker: Activating...');

  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) => {
        return Promise.all(
          cacheNames.flatMap((name) =>
            name !== CACHE_NAME && name !== DYNAMIC_CACHE ? [caches.delete(name)] : [],
          ),
        );
      })
      .then(() => self.clients.claim()),
  );
});

// Fetch event - serve from cache, fallback to network
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Skip chrome-extension, non-http(s), and local dev hosts so HMR never serves stale HTML
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1'
  ) {
    return;
  }

  // Handle API requests differently
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(handleAPIRequest(request));
    return;
  }

  // Handle static assets and pages
  event.respondWith(
    caches.match(request).then((response) => {
      if (response) {
        // Return cached version
        return response;
      }

      // Fetch from network and cache
      return fetch(request.clone())
        .then((response) => {
          // Don't cache non-successful responses
          if (!response || response.status !== 200 || response.type !== 'basic') {
            return response;
          }

          // Clone the response
          const responseToCache = response.clone();

          caches.open(DYNAMIC_CACHE).then((cache) => {
            cache.put(request, responseToCache);
          });

          return response;
        })
        .catch(() => {
          // Return offline page for navigation requests
          if (request.destination === 'document') {
            return caches.match('/offline');
          }
        });
    }),
  );
});

// Handle API requests with network-first strategy
async function handleAPIRequest(request) {
  try {
    // Try network first
    const networkResponse = await fetch(request);

    // Cache successful responses. Cache.put only accepts GET requests —
    // calling it for POST (e.g. /api/plan) throws and rejects the whole
    // handler, so guard on method.
    if (networkResponse.ok && request.method === 'GET') {
      const cache = await caches.open(DYNAMIC_CACHE);
      cache.put(request, networkResponse.clone());
    }

    if (networkResponse.ok) {
      // Also store passage plans in IndexedDB for offline cockpit viewing
      const url = new URL(request.url);
      if (
        (url.pathname === '/api/plan' || url.pathname === '/api/passage-planning/analyze') &&
        request.method === 'POST'
      ) {
        try {
          const responseClone = networkResponse.clone();
          const data = await responseClone.json();
          const planPayload = data.plan || (data.route ? data : null);
          if (planPayload && planPayload.status !== 'ROUTE_INFEASIBLE') {
            const db = await openDB();
            const tx = db.transaction('pending_passages', 'readwrite');
            tx.objectStore('pending_passages').put({
              id: planPayload.id || `plan-${Date.now()}`,
              data: planPayload,
              cachedAt: new Date().toISOString(),
            });
          }
        } catch (e) {
          // Non-critical: don't break the response if caching fails
        }
      }
    }

    return networkResponse;
  } catch (error) {
    // Fallback to cache for GET requests
    if (request.method === 'GET') {
      const cachedResponse = await caches.match(request);
      if (cachedResponse) {
        // SAFETY: Check staleness of cached weather/tidal API responses
        const isWeatherOrTidal = /\/(weather|tidal|forecast)/.test(request.url);
        if (isWeatherOrTidal) {
          const cachedDate = cachedResponse.headers.get('date');
          if (cachedDate) {
            const cacheAgeMs = Date.now() - new Date(cachedDate).getTime();
            const ONE_HOUR_MS = 60 * 60 * 1000;
            if (cacheAgeMs > ONE_HOUR_MS) {
              // Clone and add staleness header so the frontend can warn the user
              const headers = new Headers(cachedResponse.headers);
              headers.set('X-Stale-Data', 'true');
              headers.set('X-Cache-Age-Minutes', String(Math.round(cacheAgeMs / 60000)));
              return new Response(cachedResponse.body, {
                status: cachedResponse.status,
                statusText: cachedResponse.statusText,
                headers,
              });
            }
          }
        }
        return cachedResponse;
      }
    }

    // Return error response
    return new Response(JSON.stringify({ error: 'Offline - request failed' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

// Background sync for offline actions
self.addEventListener('sync', (event) => {
  console.log('Service Worker: Sync event', event.tag);

  if (event.tag === 'sync-passages') {
    event.waitUntil(syncPassages());
  } else if (event.tag === 'sync-analytics') {
    event.waitUntil(syncAnalytics());
  }
});

// Sync offline passage plans
async function syncPassages() {
  try {
    // Get pending passages from IndexedDB
    const db = await openDB();
    const tx = db.transaction('pending_passages', 'readonly');
    const store = tx.objectStore('pending_passages');
    const passages = await store.getAll();

    // Send each passage to the server concurrently — passages are independent.
    // Auth rides on the same-origin auth_token httpOnly cookie (credentials:
    // "include") — there is no token stored on the record. Only delete a
    // pending passage once the server has ACCEPTED it (res.ok); on 401/403/5xx
    // we leave it queued for the next sync rather than silently dropping it.
    await Promise.all(
      passages.map(async (passage) => {
        const res = await fetch('/api/passages', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(passage.data),
        });

        if (!res.ok) {
          // Keep the record; a later sync will retry.
          return;
        }

        // Remove from pending only after a confirmed successful sync
        const deleteTx = db.transaction('pending_passages', 'readwrite');
        await deleteTx.objectStore('pending_passages').delete(passage.id);
      }),
    );
  } catch (error) {
    console.error('Failed to sync passages:', error);
  }
}

// Sync offline analytics events
async function syncAnalytics() {
  try {
    const db = await openDB();
    const tx = db.transaction('offline_analytics', 'readonly');
    const store = tx.objectStore('offline_analytics');
    const events = await store.getAll();

    if (events.length === 0) return;

    // Batch send analytics events
    await fetch('/api/analytics/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: events.map((e) => e.data) }),
    });

    // Clear sent events
    const deleteTx = db.transaction('offline_analytics', 'readwrite');
    const deleteStore = deleteTx.objectStore('offline_analytics');
    for (const event of events) {
      deleteStore.delete(event.id);
    }
  } catch (error) {
    console.error('Failed to sync analytics:', error);
  }
}

// Push notifications
self.addEventListener('push', (event) => {
  // The backend (PushService) sends a structured JSON payload
  // { title, body, url, topic, ... }. Parse it and render the real title/body,
  // stashing the CTA url on the notification so the click handler can open it.
  // Fall back to plain text only if JSON parsing fails.
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch (e) {
      payload = { body: event.data.text() };
    }
  }

  const title = payload.title || 'Helmwise';
  const options = {
    body: payload.body || 'New update from Helmwise',
    icon: '/icon.svg',
    badge: '/icon.svg',
    vibrate: [100, 50, 100],
    tag: payload.tag,
    data: {
      dateOfArrival: Date.now(),
      url: payload.url || '/',
      topic: payload.topic,
    },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

// Notification click handler — open the CTA url the push carried, focusing an
// existing tab on that url when one is already open.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const targetUrl = (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.includes(targetUrl) && 'focus' in client) {
          return client.focus();
        }
      }
      return clients.openWindow(targetUrl);
    }),
  );
});

// Helper function to open IndexedDB
function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('HelmwiseDB', 1);

    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains('pending_passages')) {
        db.createObjectStore('pending_passages', { keyPath: 'id' });
      }

      if (!db.objectStoreNames.contains('offline_analytics')) {
        db.createObjectStore('offline_analytics', { keyPath: 'id' });
      }
    };
  });
}

// Listen for skip waiting message
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
