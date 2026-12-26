// Offline map-tile prefetcher for Cairn.
// Caches Esri World Topographic tiles around the Ridge Trail and imported hikes
// at z10-15 so the map still renders on-trail when offline. Extracted from
// index.html (Option A modularization); zero top-level browser side effects so
// Node unit/linkage tests can import cleanly.
//
// Cache layout (matches sw.js):
//   cairn-tiles-base-v2  — z6-11 Bay Area, precached on SW install
//   cairn-tiles-v1       — z10-15 trail buffer + any runtime tile fetches

export const TILES_CACHE = 'cairn-tiles-v1';
export const BASE_TILES_CACHE = 'cairn-tiles-base-v2';
export const TILE_PREFETCH_ENABLED_KEY = 'cairn_tile_prefetch_enabled';
export const TILE_BYTES_KEY = 'cairn_tile_bytes_cached';

// Concurrency kept modest so the prefetch is polite to tile servers and doesn't
// starve the user's own map fetches when they pan around mid-prefetch.
const TILE_FETCH_CONCURRENCY = 3;
const TILE_PREFETCH_DELAY_MS = 5000;

export function humanBytes(n) {
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function tileUrl(z, x, y) {
  return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/${z}/${y}/${x}`;
}

export function createTilePrefetcher({
  getRidgeStatic,
  loadRidgeStatic,
  getHikes,
  computeTileTargetSetGeo,
  isSettingsModalOpen,
  getEl = (id) => document.getElementById(id),
}) {
  let tilePrefetchRunning = false;
  let tilePrefetchUserPaused = false;
  let tilePrefetchHiddenPaused = false;
  let tilePrefetchTimer = null;
  let tileTargetCount = 0;
  let tileCachedCount = 0;
  let lastTileStatusText = '—';

  function isTilePrefetchPaused() {
    return tilePrefetchUserPaused || tilePrefetchHiddenPaused;
  }

  function tileEnabled() {
    return localStorage.getItem(TILE_PREFETCH_ENABLED_KEY) === '1';
  }
  function setTileEnabled(on) {
    localStorage.setItem(TILE_PREFETCH_ENABLED_KEY, on ? '1' : '0');
  }
  function getTileBytes() {
    return Number(localStorage.getItem(TILE_BYTES_KEY) || 0);
  }
  function setTileBytes(n) {
    try { localStorage.setItem(TILE_BYTES_KEY, String(n)); } catch {}
  }

  // Network guard: skip prefetch on offline / save-data / 2G connections.
  // iOS Safari doesn't expose navigator.connection — there we just check
  // onLine and trust the user's settings toggle as the off-switch.
  function tileSkipReason() {
    if (!navigator.onLine) return 'offline';
    const c = navigator.connection;
    if (c?.saveData) return 'data saver on';
    if (c?.effectiveType === '2g' || c?.effectiveType === 'slow-2g') return 'slow connection';
    return null;
  }

  function computeTileTargetSet() {
    return computeTileTargetSetGeo(getRidgeStatic(), getHikes(), tileUrl);
  }

  function setTileStatus(text, force = false) {
    lastTileStatusText = text;
    if (!force && !isSettingsModalOpen()) return;
    const el = getEl('tile-status');
    if (el) el.textContent = text;
  }
  function flushTileStatus() {
    const el = getEl('tile-status');
    if (el) el.textContent = lastTileStatusText;
  }
  function refreshTileStatus(force = false) {
    // Show whatever's true even when not actively running, so the settings
    // section is informative on boot before the prefetch kicks off.
    if (tilePrefetchRunning) {
      if (force) flushTileStatus();
      return;
    }
    const total = tileTargetCount;
    const done = tileCachedCount;
    const bytes = getTileBytes();
    if (!total) {
      setTileStatus(`${done} tiles cached · ${humanBytes(bytes)}`, force);
      return;
    }
    if (done >= total) {
      setTileStatus(`Up to date · ${total} tiles · ${humanBytes(bytes)}`, force);
    } else if (tilePrefetchUserPaused) {
      setTileStatus(`Paused · ${done} / ${total} · ${humanBytes(bytes)}`, force);
    } else if (!tileEnabled()) {
      setTileStatus(`Auto-cache off · ${done} / ${total} · ${humanBytes(bytes)}`, force);
    } else {
      const reason = tileSkipReason();
      setTileStatus(reason
        ? `Waiting (${reason}) · ${done} / ${total} · ${humanBytes(bytes)}`
        : `Pending · ${done} / ${total} · ${humanBytes(bytes)}`, force);
    }
  }

  async function tilePrefetchRun({ force = false } = {}) {
    if (tilePrefetchRunning) return;
    if (!('caches' in window)) {
      setTileStatus('Cache Storage unavailable');
      return;
    }
    if (!force) {
      if (tilePrefetchUserPaused || !tileEnabled()) { refreshTileStatus(); return; }
      const skip = tileSkipReason();
      if (skip) { refreshTileStatus(); return; }
    }

    tilePrefetchRunning = true;
    tilePrefetchHiddenPaused = false;
    if (force) tilePrefetchUserPaused = false;

    try {
      if (!getRidgeStatic()) await loadRidgeStatic();
      const [cache, baseCache] = await Promise.all([
        caches.open(TILES_CACHE),
        caches.open(BASE_TILES_CACHE),
      ]);
      // Snapshot both tile caches once so we don't hit IndexedDB per-tile
      // or re-download z10-11 tiles already precached in BASE_TILES_CACHE.
      const [tileKeys, baseKeys] = await Promise.all([cache.keys(), baseCache.keys()]);
      const cachedSet = new Set([...tileKeys, ...baseKeys].map(r => r.url));
      const targets = [...computeTileTargetSet()];
      tileTargetCount = targets.length;
      const missing = targets.filter(u => !cachedSet.has(u));
      tileCachedCount = tileTargetCount - missing.length;

      if (!missing.length) {
        setTileStatus(`Up to date · ${tileTargetCount} tiles · ${humanBytes(getTileBytes())}`);
        return;
      }

      setTileStatus(`Caching · ${tileCachedCount} / ${tileTargetCount} · ${humanBytes(getTileBytes())}`);

      let bytes = getTileBytes();
      let i = 0;
      const next = () => (i < missing.length ? missing[i++] : null);

      const worker = async () => {
        while (true) {
          if (isTilePrefetchPaused() || (!force && !tileEnabled())) return;
          const url = next();
          if (!url) return;
          try {
            const res = await fetch(url, { mode: 'cors' });
            if (res.ok) {
              // Estimate size from Content-Length when present. Fallback is a
              // rough average so the byte counter still moves on responses without the header.
              const len = Number(res.headers.get('content-length')) || 20000;
              // When the Service Worker controls this page, sw.js durably writes
              // tile misses to TILES_CACHE via e.waitUntil — avoid double-writing.
              if (!navigator.serviceWorker?.controller) {
                await cache.put(url, res.clone());
              }
              bytes += len;
              tileCachedCount++;
              // Throttle the localStorage write: every 25 tiles is enough to
              // keep the UI honest without hammering storage.
              if (tileCachedCount % 25 === 0) setTileBytes(bytes);
              if (tileCachedCount % 10 === 0) {
                setTileStatus(`Caching · ${tileCachedCount} / ${tileTargetCount} · ${humanBytes(bytes)}`);
              }
            }
          } catch {
            // Swallow per-tile failures; the next prefetch run will pick up
            // whatever didn't land. Avoids one flaky tile aborting the batch.
          }
        }
      };

      await Promise.all(Array.from({ length: TILE_FETCH_CONCURRENCY }, worker));
      setTileBytes(bytes);
    } finally {
      tilePrefetchRunning = false;
      refreshTileStatus();
    }
  }

  function tilePrefetchSchedule() {
    if (tilePrefetchTimer) { clearTimeout(tilePrefetchTimer); tilePrefetchTimer = null; }
    if (!tileEnabled() || tilePrefetchUserPaused) { refreshTileStatus(); return; }
    // Defer past first paint and any in-flight sync so the prefetch doesn't
    // compete for bandwidth with the things the user is actively waiting on.
    tilePrefetchTimer = setTimeout(() => {
      tilePrefetchTimer = null;
      tilePrefetchRun();
    }, TILE_PREFETCH_DELAY_MS);
  }

  // Pause/resume hooks: while the tab is hidden we don't run new fetches
  // (battery + bandwidth politeness), and we pick back up on visible
  // without overriding an explicit manual user pause.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      tilePrefetchHiddenPaused = true;
    } else {
      tilePrefetchHiddenPaused = false;
      if (!tilePrefetchUserPaused && !tilePrefetchRunning) tilePrefetchSchedule();
    }
  });
  window.addEventListener('online', () => {
    if (!tilePrefetchUserPaused && !tilePrefetchRunning) tilePrefetchSchedule();
  });

  function togglePrefetchEnabled(on) {
    setTileEnabled(on);
    if (on) {
      tilePrefetchUserPaused = false;
      updatePauseBtn();
      tilePrefetchSchedule();
    } else {
      if (tilePrefetchTimer) { clearTimeout(tilePrefetchTimer); tilePrefetchTimer = null; }
      refreshTileStatus(true);
    }
  }

  function tilePrefetchPauseToggle() {
    if (tilePrefetchUserPaused) {
      tilePrefetchUserPaused = false;
      if (!tilePrefetchRunning) tilePrefetchRun();
    } else {
      tilePrefetchUserPaused = true;
    }
    updatePauseBtn();
    refreshTileStatus(true);
  }

  function updatePauseBtn() {
    const btn = getEl('tile-pause-btn');
    if (btn) btn.textContent = tilePrefetchUserPaused ? 'Resume' : 'Pause';
  }

  async function tilePrefetchForce() {
    // "Force re-cache" recomputes the target set and queues anything missing,
    // ignoring the connection guards. Useful after adding hikes or if the
    // user knows they're about to go offline.
    tilePrefetchUserPaused = false;
    tilePrefetchHiddenPaused = false;
    updatePauseBtn();
    await tilePrefetchRun({ force: true });
  }

  async function tileClearCache() {
    if (!confirm('Clear all cached map tiles? Offline coverage will be lost until the next prefetch.')) return;
    const prevUserPaused = tilePrefetchUserPaused;
    tilePrefetchHiddenPaused = true;
    // Wait for any in-flight fetches to settle so we don't race with cache.put.
    while (tilePrefetchRunning) await new Promise(r => setTimeout(r, 50));
    try {
      await caches.delete(TILES_CACHE);
    } catch {}
    setTileBytes(0);
    tileTargetCount = 0;
    tileCachedCount = 0;
    tilePrefetchHiddenPaused = false;
    tilePrefetchUserPaused = prevUserPaused;
    setTileStatus('Cleared', true);
    tilePrefetchSchedule();
  }

  return {
    tileEnabled,
    flushTileStatus,
    refreshTileStatus,
    tilePrefetchRun,
    tilePrefetchSchedule,
    togglePrefetchEnabled,
    tilePrefetchPauseToggle,
    updatePauseBtn,
    tilePrefetchForce,
    tileClearCache,
  };
}
