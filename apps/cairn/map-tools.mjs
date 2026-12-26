/**
 * Cairn map tools — one-shot GPS locate (pulsing marker, accuracy circle, and
 * persisted error log) plus the click-and-hold / right-click coordinate chip
 * with Google Maps deep-link and clipboard copy.
 *
 * Zero top-level browser side effects: DOM, localStorage, navigator, and
 * Leaflet are only touched inside exported factory methods.
 */
import { esc, formatGoogleMapsUrl } from './utils.mjs';

export const LOCATE_LOG_KEY = 'cairn_locate_log';
export const LOCATE_LOG_MAX = 20;
export const HOLD_MS = 500;
export const MOVE_THRESH = 8;

const IGNORE_HOLD_SELECTOR = '#drop-zone:not(.hidden), #locate-btn, #stats-chip, .leaflet-control, .leaflet-popup, .modal-overlay';

export function createMapTools(deps) {
  const {
    map,
    getL = () => globalThis.L,
    getEl = (id) => document.getElementById(id),
    isSettingsModalOpen = () => false,
    onLocationFound = () => {},
    now = () => Date.now(),
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = (id) => clearTimeout(id),
  } = deps;

  let locateLayer = null;
  let locateBusy = false;
  let lastLocatedLatLng = null;

  let coordMarker = null;
  let coordPopup = null;
  let suppressClickUntil = 0;

  function loadLocateLog() {
    try {
      const raw = localStorage.getItem(LOCATE_LOG_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch { return []; }
  }

  function saveLocateLog(entries) {
    try { localStorage.setItem(LOCATE_LOG_KEY, JSON.stringify(entries)); } catch {}
  }

  function renderLocateLog(force = false) {
    if (!force && !isSettingsModalOpen()) return;
    const el = getEl('locate-log');
    if (!el) return;
    const entries = loadLocateLog();
    el.textContent = entries.length ? entries.join('\n') : 'No location activity yet.';
    el.scrollTop = el.scrollHeight;
  }

  function appendLocateLog(line) {
    const ts = new Date().toTimeString().slice(0, 8);
    const entries = loadLocateLog();
    entries.push(`[${ts}] ${line}`);
    while (entries.length > LOCATE_LOG_MAX) entries.shift();
    saveLocateLog(entries);
    renderLocateLog(false);
  }

  function locateMe() {
    if (locateBusy) return;
    if (!('geolocation' in navigator) || !navigator.geolocation) {
      const msg = 'Geolocation not supported by this browser.';
      if (typeof alert === 'function') alert(msg);
      appendLocateLog('✗ ' + msg);
      return;
    }
    const btn = getEl('locate-btn');
    locateBusy = true;
    if (btn) btn.disabled = true;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        locateBusy = false;
        if (btn) btn.disabled = false;
        const { latitude, longitude, accuracy } = pos.coords;
        lastLocatedLatLng = { lat: latitude, lon: longitude };
        if (locateLayer) { map.removeLayer(locateLayer); locateLayer = null; }
        const Lref = getL();
        const dot = Lref.marker([latitude, longitude], {
          icon: Lref.divIcon({ className: 'locate-dot', iconSize: [16, 16] }),
          interactive: false,
          keyboard: false,
        });
        const ring = Lref.circle([latitude, longitude], {
          radius: Math.max(accuracy || 0, 1),
          color: '#1976d2',
          weight: 1,
          opacity: 0.6,
          fillColor: '#1976d2',
          fillOpacity: 0.12,
          interactive: false,
        });
        locateLayer = Lref.layerGroup([ring, dot]).addTo(map);
        // Zoom in close enough to be useful but not so close we lose context.
        // Cap at z=15 so a low-accuracy fix doesn't fly to street level.
        const targetZoom = Math.min(15, Math.max(map.getZoom(), 13));
        map.setView([latitude, longitude], targetZoom);
        onLocationFound(lastLocatedLatLng);
      },
      (err) => {
        locateBusy = false;
        if (btn) btn.disabled = false;
        const reason = err.code === err.PERMISSION_DENIED ? 'permission denied'
          : err.code === err.POSITION_UNAVAILABLE ? 'position unavailable'
          : err.code === err.TIMEOUT ? 'timed out'
          : 'unknown error';
        const msg = `Could not get your location: ${reason}.`;
        if (typeof alert === 'function') alert(msg);
        appendLocateLog(`✗ ${reason}${err.message ? ` — ${err.message}` : ''}`);
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
    );
  }

  function showCoordPopup(latlng) {
    if (!latlng || !Number.isFinite(latlng.lat) || !Number.isFinite(latlng.lng)) return;
    const lat = latlng.lat;
    const lng = latlng.lng;
    const gmapsUrl = formatGoogleMapsUrl(lat, lng);
    if (!gmapsUrl) return;
    const coordText = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    const Lref = getL();

    if (coordMarker) {
      map.removeLayer(coordMarker);
      coordMarker = null;
    }

    coordMarker = Lref.circleMarker([lat, lng], {
      radius: 5,
      fillColor: '#8b4513',
      color: '#ffffff',
      weight: 2,
      fillOpacity: 1,
      interactive: false,
    }).addTo(map);

    const html = `<div class="coord-pill">` +
      `<span class="coord-pill-text">${esc(coordText)}</span>` +
      `<button type="button" class="coord-pill-copy" data-action="copy-coord" data-coord="${esc(coordText)}" title="Copy coordinates" aria-label="Copy coordinates">Copy</button>` +
      `<a href="${esc(gmapsUrl)}" target="_blank" rel="noopener noreferrer" class="coord-pill-link" title="Open in Google Maps">` +
        `<span>Google Maps</span>` +
        `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>` +
      `</a>` +
    `</div>`;

    coordPopup = Lref.popup({
      className: 'coord-popup',
      offset: [0, -6],
      closeButton: false,
      autoPan: true,
    })
      .setLatLng([lat, lng])
      .setContent(html)
      .openOn(map);

    coordPopup.on('remove', () => {
      if (coordMarker) {
        map.removeLayer(coordMarker);
        coordMarker = null;
      }
      coordPopup = null;
    });
  }

  function copyCoord(text, btn) {
    navigator.clipboard?.writeText(text).then(() => {
      if (btn) {
        btn.textContent = 'Copied';
        setTimeoutFn(() => { btn.textContent = 'Copy'; }, 1500);
      }
    }).catch(() => {});
  }

  function wireCoordHold() {
    const mapEl = getEl('map');
    if (!mapEl) return;
    let holdTimer = null;
    let startX = 0;
    let startY = 0;

    function clearTimer() {
      if (holdTimer) {
        clearTimeoutFn(holdTimer);
        holdTimer = null;
      }
    }

    // Prevent system context menu on the map canvas
    mapEl.addEventListener('contextmenu', (e) => {
      if (!e.target?.closest?.('.modal-overlay, #sidebar')) {
        e.preventDefault();
      }
    });

    // Instant right-click on desktop
    map.on('contextmenu', (e) => {
      if (!e || !e.latlng) return;
      if (e.originalEvent?.target?.closest?.(IGNORE_HOLD_SELECTOR)) {
        return;
      }
      showCoordPopup(e.latlng);
    });

    // Pointerdown for click-and-hold (touch, stylus; desktop uses right-click contextmenu)
    mapEl.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse') return;
      if (e.target?.closest?.(IGNORE_HOLD_SELECTOR)) {
        return;
      }
      clearTimer();
      startX = e.clientX;
      startY = e.clientY;
      const holdCoords = { clientX: startX, clientY: startY };

      // Defer map.mouseEventToLatLng() into the 500 ms timer callback to avoid
      // forcing layout on every non-mouse pointerdown.
      holdTimer = setTimeoutFn(() => {
        holdTimer = null;
        suppressClickUntil = now() + 400;
        if (typeof navigator !== 'undefined' && navigator.vibrate) {
          try { navigator.vibrate(20); } catch {}
        }
        const holdLatLng = map.mouseEventToLatLng(holdCoords);
        if (holdLatLng) showCoordPopup(holdLatLng);
      }, HOLD_MS);
    });

    mapEl.addEventListener('pointermove', (e) => {
      if (holdTimer) {
        const dist = Math.hypot(e.clientX - startX, e.clientY - startY);
        if (dist > MOVE_THRESH) clearTimer();
      }
    });

    mapEl.addEventListener('pointerup', clearTimer);
    mapEl.addEventListener('pointercancel', clearTimer);
    mapEl.addEventListener('lostpointercapture', clearTimer);

    map.on('movestart zoomstart dragstart', clearTimer);

    // Prevent hike popups from overriding coord popup if click occurred right after long press
    map.on('popupopen', (e) => {
      if (e.popup !== coordPopup && now() < suppressClickUntil) {
        map.closePopup(e.popup);
        if (coordPopup) coordPopup.openOn(map);
      }
    });
  }

  return {
    loadLocateLog,
    saveLocateLog,
    renderLocateLog,
    appendLocateLog,
    locateMe,
    getLastLocatedLatLng: () => lastLocatedLatLng,
    showCoordPopup,
    copyCoord,
    isClickSuppressed: () => now() < suppressClickUntil,
    isCoordPopup: (popup) => Boolean(popup && popup === coordPopup),
    wireCoordHold,
  };
}
