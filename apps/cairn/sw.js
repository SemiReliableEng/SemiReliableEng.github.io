// Cairn Service Worker — bump CACHE alongside APP_VERSION in index.html on
// every UI change. The two are compared on boot and any mismatch surfaces
// on the settings page as a stale-SW tell.
//
// Five caches:
//   CACHE             — app shell (versioned per release; deleted on activate
//                       when superseded).
//   VENDOR_CACHE      — pinned CDN dependencies (Leaflet, Chart.js, Google Fonts);
//                       preserved across app-shell bumps.
//   BASE_TILES_CACHE  — low-zoom Bay Area basemap precached on install so the
//                       map always renders something offline. Versioned only
//                       when the bbox/zoom range changes; survives shell bumps.
//   TILES_CACHE       — runtime + trail-prefetched tiles. Survives shell bumps
//                       so the page-side prefetch (z10-15 along Ridge Trail +
//                       imported hikes) doesn't get wiped on every UI release.
//   RIDGE_CACHE       — static Bay Area Ridge Trail geometry (ridge-trail.json);
//                       preserved across shell bumps.
const CACHE = 'cairn-v57';
const VENDOR_CACHE = 'cairn-vendor-v1';
const BASE_TILES_CACHE = 'cairn-tiles-base-v2';
const TILES_CACHE = 'cairn-tiles-v1';
const RIDGE_CACHE = 'cairn-ridge-v3';

// App shell + local assets precached on install. Relative URLs so this
// works under any path prefix (e.g. /apps/cairn/ on Pages).
//
// Every module that index.html imports must live here. Otherwise the SW's
// CACHE bumps in lockstep with index.html, but the local .mjs imports fall
// through to the runtime fetch path — which on a v(N-1) → vN upgrade can
// serve a stale .mjs from the browser's HTTP cache while serving the new
// index.html from the SW.
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './snapshot.mjs',
  './geo.mjs',
  './storage.mjs',
  './ridge-worker.mjs',
  './ridge-classify.mjs',
  './tile-prefetch.mjs',
  './elev-chart.mjs',
  './map-tools.mjs',
  './ridge-ui.mjs',
  './hikes-ui.mjs',
  './sync-ui.mjs',
  './utils.mjs',
  './shared/personal-sync.mjs',
];

// Immutable PWA icons (~533 KB total) live in VENDOR_CACHE rather than
// APP_SHELL so routine shell bumps don't re-fetch them with cache:'reload'.
const STATIC_ICONS = [
  './icon-192.png',
  './icon-512.png',
];

const MAX_RUNTIME_TILES = 4000;

const VENDOR_ASSETS = [
  {
    url: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css',
    integrity: 'sha384-c6Rcwz4e4CITMbu/NBmnNS8yN2sC3cUElMEMfP3vqqKFp7GOYaaBBCqmaWBjmkjb',
  },
  {
    url: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js',
    integrity: 'sha384-NElt3Op+9NBMCYaef5HxeJmU4Xeard/Lku8ek6hoPTvYkQPh3zLIrJP7KiRocsxO',
  },
  {
    url: 'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js',
    integrity: 'sha384-bs/nf9FbdNouRbMiFcrcZfLXYPKiPaGVGplVbv7dLGECccEXDW+S3zjqSKR5ZEaD',
  },
];
const VENDOR_INTEGRITY = new Map(VENDOR_ASSETS.map((a) => [a.url, a.integrity]));

// CDN deps are cached into VENDOR_CACHE so they survive app-shell bumps.
const CDN_HOSTS = new Set([
  'cdnjs.cloudflare.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
]);

// Esri World Topographic basemap tiles — runtime fetches go to TILES_CACHE so they survive
// app-shell version bumps.
const TILE_HOSTS = new Set([
  'server.arcgisonline.com',
  'services.arcgisonline.com',
]);

let tileTrimPromise = null;
async function trimRuntimeTiles(cache) {
  if (tileTrimPromise) return tileTrimPromise;
  tileTrimPromise = (async () => {
    const keys = await cache.keys();
    if (keys.length > MAX_RUNTIME_TILES) {
      const excess = keys.length - MAX_RUNTIME_TILES;
      await Promise.all(keys.slice(0, excess).map((k) => cache.delete(k)));
    }
  })().finally(() => { tileTrimPromise = null; });
  return tileTrimPromise;
}

async function matchInCaches(cacheNames, req) {
  for (const name of cacheNames) {
    const c = await caches.open(name);
    const hit = await c.match(req);
    if (hit) return hit;
  }
  return undefined;
}

// ── base-tile precache list (z6-11 over Bay Area bbox) ────────────────
// Generated deterministically at SW load so the URL set lives next to the
// bbox/zoom params it's derived from.
const BASE_TILES = (() => {
  const bbox = { minLat: 36.8, maxLat: 38.5, minLon: -123.5, maxLon: -121.5 };
  const urls = [];
  const lonToX = (lon, z) => Math.floor((lon + 180) / 360 * (1 << z));
  const latToY = (lat, z) => {
    const r = lat * Math.PI / 180;
    return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * (1 << z));
  };
  for (let z = 6; z <= 11; z++) {
    const x0 = lonToX(bbox.minLon, z);
    const x1 = lonToX(bbox.maxLon, z);
    const y0 = latToY(bbox.maxLat, z);
    const y1 = latToY(bbox.minLat, z);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        urls.push(`https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/${z}/${y}/${x}`);
      }
    }
  }
  return urls;
})();

const BASE_TILES_CONCURRENCY = 3;

// Populate base tiles best-effort with bounded concurrency so the 227-tile
// Bay Area precache doesn't starve active viewport tiles or ridge-trail.json
// on first install. Skips any URL already cached in BASE_TILES_CACHE.
async function precacheBaseTiles() {
  try {
    const c = await caches.open(BASE_TILES_CACHE);
    const existing = new Set((await c.keys()).map((r) => r.url));
    const missing = BASE_TILES.filter((u) => !existing.has(u));
    if (missing.length === 0) return;
    let cursor = 0;
    const workerCount = Math.min(BASE_TILES_CONCURRENCY, missing.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < missing.length) {
        const u = missing[cursor++];
        await c.add(u).catch(() => {});
      }
    });
    await Promise.all(workers);
  } catch {}
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const shell = caches.open(CACHE).then((c) =>
      c.addAll(APP_SHELL.map((u) => new Request(u, { cache: 'reload' })))
    );
    const vendor = caches.open(VENDOR_CACHE).then(async (c) => {
      const existing = new Set((await c.keys()).map((r) => r.url));
      const vendorFetches = VENDOR_ASSETS
        .filter((a) => !existing.has(a.url))
        .map(async ({ url, integrity }) => {
          const res = await fetch(new Request(url, { mode: 'cors', credentials: 'omit', integrity }));
          if (res.ok) await c.put(url, res);
        });
      const iconFetches = STATIC_ICONS
        .filter((u) => !existing.has(new URL(u, self.location).href))
        .map((u) => c.add(u).catch(() => {}));
      await Promise.allSettled([...vendorFetches, ...iconFetches]);
    });
    const ridge = caches.open(RIDGE_CACHE).then(async (c) => {
      if (!await c.match('./ridge-trail.json')) {
        await c.add(new Request('./ridge-trail.json', { cache: 'reload' })).catch(() => {});
      }
    });
    await Promise.all([shell, vendor, ridge]);
    // Detached from install's waitUntil so install/skipWaiting completes fast
    // and never fails if Esri tiles are unavailable offline.
    precacheBaseTiles();
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keep = new Set([CACHE, VENDOR_CACHE, BASE_TILES_CACHE, TILES_CACHE, RIDGE_CACHE]);
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((k) => k.startsWith('cairn-') && !keep.has(k)).map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

// Answer version queries from the page so the settings panel can display
// which CACHE is actually handling fetches. A mismatch with the HTML's
// APP_VERSION signals the SW is stale and next refresh will still serve
// old HTML out of cache.
self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'get-cache-version' && e.ports && e.ports[0]) {
    e.ports[0].postMessage({ cache: CACHE });
  }
});

// Sync-complete notifications fire from the page after the manual Sync Now
// path settles. Clicking the body or the OK action focuses an existing app
// window (or opens one).
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) {
      if ('focus' in c) return c.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow('./');
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // GitHub sync API — always network, never cached. Offline → return an
  // empty 503 so the app's existing offline handling kicks in.
  if (url.hostname === 'api.github.com') {
    e.respondWith(fetch(req).catch(() => new Response('', { status: 503 })));
    return;
  }

  // Map tiles: cache-first across Cairn's own tile buckets only (avoids
  // probing unrelated origin caches like sibling apps). Misses are written
  // durably to TILES_CACHE via e.waitUntil with a bounded entry cap so
  // runtime browsing cannot exhaust origin storage quota and writes survive
  // SW spindown.
  if (TILE_HOSTS.has(url.hostname)) {
    let putPromise = null;
    const responsePromise = (async () => {
      const cached = await matchInCaches([TILES_CACHE, BASE_TILES_CACHE], req);
      if (cached) return cached;
      try {
        const res = await fetch(req);
        if (res.ok && (res.type === 'basic' || res.type === 'cors')) {
          const clone = res.clone();
          putPromise = caches.open(TILES_CACHE).then(async (c) => {
            await c.put(req, clone);
            await trimRuntimeTiles(c);
          }).catch(() => {});
        }
        return res;
      } catch {
        return new Response('', { status: 504 });
      }
    })();
    e.respondWith(responsePromise);
    e.waitUntil(responsePromise.then(() => putPromise, () => {}));
    return;
  }

  // CDN vendor dependencies: cache-first in Cairn's VENDOR_CACHE only, with
  // SRI enforcement for pinned vendor assets and durable waitUntil writes.
  if (CDN_HOSTS.has(url.hostname)) {
    let putPromise = null;
    const responsePromise = (async () => {
      const cache = await caches.open(VENDOR_CACHE);
      const cached = await cache.match(req);
      if (cached) return cached;
      try {
        const integrity = VENDOR_INTEGRITY.get(req.url);
        const fetchReq = integrity
          ? new Request(req.url, { mode: 'cors', credentials: 'omit', integrity })
          : req;
        const res = await fetch(fetchReq);
        if (res.ok && (res.type === 'basic' || res.type === 'cors')) {
          const clone = res.clone();
          putPromise = cache.put(req, clone).catch(() => {});
        }
        return res;
      } catch {
        return new Response('', { status: 504 });
      }
    })();
    e.respondWith(responsePromise);
    e.waitUntil(responsePromise.then(() => putPromise, () => {}));
    return;
  }

  // Same-origin app shell + static assets: cache-first scoped to RIDGE_CACHE
  // (with CACHE fallback) for ridge-trail.json, VENDOR_CACHE (with CACHE
  // fallback) for static icons, or CACHE for everything else. Navigations fall
  // back to index.html from CACHE when entirely offline so the app still boots.
  const scopePrefix = new URL('./', self.location).pathname;
  if (url.origin === self.location.origin && url.pathname.startsWith(scopePrefix)) {
    const isRidgeJson = url.pathname === `${scopePrefix}ridge-trail.json`;
    const isStaticIcon = STATIC_ICONS.some((p) => url.pathname === new URL(p, self.location).pathname);
    const targetCache = isRidgeJson ? RIDGE_CACHE : (isStaticIcon ? VENDOR_CACHE : CACHE);
    const searchCaches = isRidgeJson ? [RIDGE_CACHE, CACHE] : (isStaticIcon ? [VENDOR_CACHE, CACHE] : [CACHE]);
    let putPromise = null;
    const responsePromise = (async () => {
      const cached = await matchInCaches(searchCaches, req);
      if (cached) return cached;
      try {
        const fetchReq = isRidgeJson ? new Request(req, { cache: 'reload' }) : req;
        const res = await fetch(fetchReq);
        if (res.ok && (res.type === 'basic' || res.type === 'cors')) {
          const clone = res.clone();
          putPromise = caches.open(targetCache)
            .then((c) => c.put(req, clone))
            .catch(() => {});
        }
        return res;
      } catch {
        if (req.mode === 'navigate') {
          const shellCache = await caches.open(CACHE);
          const fallback = await shellCache.match('./index.html');
          if (fallback) return fallback;
        }
        return new Response('', { status: 504 });
      }
    })();
    e.respondWith(responsePromise);
    e.waitUntil(responsePromise.then(() => putPromise, () => {}));
  }
});
