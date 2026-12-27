// Marginalia Service Worker
const CACHE = 'marginalia-v60';
const VENDOR_CACHE = 'marginalia-vendor-v1';

// First-party app shell. Fetched with cache:'reload' on install (see below).
const APP_SHELL = [
  '/apps/marginalia/',
  '/apps/marginalia/index.html',
  '/apps/marginalia/manifest.json',
  '/apps/marginalia/shared/personal-sync.mjs',
  '/apps/marginalia/utils.mjs',
  '/apps/marginalia/snapshot.mjs',
  '/apps/marginalia/sync-helpers.mjs',
  '/apps/marginalia/sync-ui.mjs',
  '/apps/marginalia/ocr-ui.mjs',
  '/apps/marginalia/audio-ui.mjs',
  '/apps/marginalia/search-ui.mjs',
  '/apps/marginalia/book-detail-ui.mjs',
  '/apps/marginalia/shelf-ui.mjs',
  '/apps/marginalia/transcribe.mjs',
  '/apps/marginalia/transcribe-worker.mjs',
];

// Immutable PWA icons (~467 KB total) live in VENDOR_CACHE rather than
// APP_SHELL so routine shell bumps don't re-fetch them with cache:'reload'.
const STATIC_ICONS = [
  '/apps/marginalia/icon-192.png',
  '/apps/marginalia/icon-512.png',
];

// Pinned third-party assets. Versions pinned in URLs (and mirrored in
// ocr-ui.mjs / audio-ui.mjs), so the URL → bytes mapping is immutable; the
// browser's HTTP cache can be reused across SW upgrades. Tesseract URLs MUST
// stay in sync with the constants in ocr-ui.mjs — Tesseract.recognize is
// configured to fetch from these exact paths so SW cache hits cover the worker
// + WASM core + language data the very first time OCR runs on a device (which
// is the offline-in-flight case that motivated pre-caching). ~15MB total
// install download; trades device storage for guaranteed offline OCR.
const VENDORED = [
  'https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,600;1,400&family=DM+Sans:wght@300;400;500&display=swap',
  'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
  'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js',
  'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1/tesseract-core-simd-lstm.wasm.js',
  'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1/tesseract-core-simd-lstm.wasm',
  'https://tessdata.projectnaptha.com/4.0.0/eng.traineddata.gz',
  // Audio transcription library — jsDelivr's /+esm bundle (NOT the raw dist
  // file, which has unresolvable bare `onnxruntime-web/webgpu` imports). Pinned
  // to match TRANSFORMERS_URL in audio-ui.mjs. Unlike Tesseract, we deliberately
  // do NOT pre-cache the Whisper model (~40MB), the ORT sub-modules, or the
  // onnxruntime-web WASM here: that weight is dev-versioned and would bloat
  // every install for a feature that may go unused. Instead the runtime fetch
  // handler below caches them on the first online transcription (they're CORS
  // GETs, so res.ok is true and cache.put runs) — so offline audio works after
  // one online use. Only the entry module is pre-seeded.
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/+esm',
];

// Install: cache core assets. APP_SHELL is fetched with cache:'reload' so
// install bypasses the browser's HTTP cache (and any stale CDN edge). Without
// this, a SW that installs in the small window between a Pages deploy
// publishing sw.js and the same deploy propagating index.html through the
// CDN can pre-cache the *old* index.html under the new CACHE name — every
// subsequent normal reload then serves stale HTML even though the version
// line shows the new SW. The hard-reload-shows-vN-but-normal-reload-shows-
// v(N-1) symptom is exactly this race.
//
// VENDORED + STATIC_ICONS use the dedicated VENDOR_CACHE bucket so ~15MB of
// immutable WASM, model binaries, and PWA icons are preserved across shell releases.
self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const shellCache = await caches.open(CACHE);
    await shellCache.addAll(APP_SHELL.map(u => new Request(u, { cache: 'reload' })));
    const vendorCache = await caches.open(VENDOR_CACHE);
    const existing = new Set((await vendorCache.keys()).map(r => r.url));
    const vendorTasks = VENDORED
      .filter(u => !existing.has(u))
      .map(u => vendorCache.add(u).catch(() => {}));
    const iconTasks = STATIC_ICONS
      .filter(u => !existing.has(new URL(u, self.location).href))
      .map(u => vendorCache.add(u).catch(() => {}));
    await Promise.allSettled([...vendorTasks, ...iconTasks]);
    await self.skipWaiting();
  })());
});

// Message: answer version queries from the page so the settings panel can
// display which CACHE is actually handling fetches. A mismatch between the
// SW's version and the HTML's declared APP_VERSION signals that the SW is
// stale and the next refresh will still serve old HTML out of cache.
self.addEventListener('message', e => {
  if (e.data && e.data.type === 'get-cache-version' && e.ports && e.ports[0]) {
    e.ports[0].postMessage({ cache: CACHE });
  }
});

// Sync-complete notifications fire from the page after the manual Sync Now
// path settles. Clicking the body or the OK action focuses an existing app
// window (or opens one). The click also pumps Chrome's site-engagement
// counter, which is the heuristic that gates auto-grant of
// `navigator.storage.persist()` — see sync-ui.mjs's notifySync().
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) {
      if ('focus' in c) return c.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow('/apps/marginalia/');
  })());
});

// Activate: clean up old Marginalia shell caches while preserving VENDOR_CACHE
// and sibling apps' caches on the shared origin
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keep = new Set([CACHE, VENDOR_CACHE]);
    const keys = await caches.keys();
    await Promise.all(
      keys.filter(k => k.startsWith('marginalia-') && !keep.has(k)).map(k => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

function isVendorHost(hostname) {
  return hostname === 'huggingface.co' || hostname.endsWith('.huggingface.co')
    || hostname === 'hf.co' || hostname.endsWith('.hf.co')
    || hostname === 'cdn.jsdelivr.net'
    || hostname === 'tessdata.projectnaptha.com'
    || hostname === 'fonts.googleapis.com'
    || hostname === 'fonts.gstatic.com';
}

// Fetch: network-first for API calls, cache-first for assets
self.addEventListener('fetch', e => {
  // Non-GET requests (e.g. Gemini POST) should bypass the SW entirely
  if (e.request.method !== 'GET') return;

  const url = new URL(e.request.url);

  // Always go to network for GitHub API, Google Books API, and Gemini API
  if (url.hostname === 'api.github.com' ||
      url.hostname === 'www.googleapis.com' ||
      url.hostname === 'openlibrary.org' ||
      url.hostname === 'covers.openlibrary.org' ||
      url.hostname === 'generativelanguage.googleapis.com') {
    e.respondWith(fetch(e.request).catch(() => new Response('', { status: 503 })));
    return;
  }

  // Cache-first for fonts, vendor libs, icons, and static assets, scoped
  // strictly to this app's dedicated cache buckets (VENDOR_CACHE vs CACHE) so
  // lookups never read across sibling apps' caches on the shared origin. On
  // offline fetch failure: only fall back to index.html for top-level
  // navigations (deep-link to the installed PWA still opens the app shell).
  // For sub-resources — scripts, WASM, data, images — return a real 503 instead.
  const isStaticIcon = url.origin === self.location.origin && STATIC_ICONS.includes(url.pathname);
  const targetCache = (isVendorHost(url.hostname) || isStaticIcon) ? VENDOR_CACHE : CACHE;
  e.respondWith(
    caches.open(targetCache).then(cache =>
      cache.match(e.request).then(cached => {
        if (cached) return cached;
        return fetch(e.request).then(res => {
          // Only cache full 200-class GET responses — Cache.put() throws on
          // non-GETs and on 206 Partial Content responses.
          if (res.ok && res.status !== 206 && e.request.method === 'GET') {
            const clone = res.clone();
            cache.put(e.request, clone).catch(() => {});
          }
          return res;
        }).catch(() => {
          if (e.request.mode === 'navigate') {
            return caches.open(CACHE).then(c => c.match('/apps/marginalia/index.html'));
          }
          return new Response('', { status: 503, statusText: 'Offline' });
        });
      })
    )
  );
});
