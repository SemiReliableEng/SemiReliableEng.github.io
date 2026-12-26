// Pure, side-effect-free formatting, escaping, sorting, and URL validation
// helpers for Cairn. Imported directly by index.html and unit-tested without
// regex slicing or new Function().

export function esc(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatGoogleMapsUrl(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return '';
  return `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lon.toFixed(6)}`;
}

export function compareHikesByDateDesc(a, b) {
  const da = typeof a.dateMs === 'number' && !Number.isNaN(a.dateMs) ? a.dateMs : -Infinity;
  const db = typeof b.dateMs === 'number' && !Number.isNaN(b.dateMs) ? b.dateMs : -Infinity;
  return db === da ? 0 : (db > da ? 1 : -1);
}

export function safeHttpUrl(url, allowedHosts = null) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return '';
    if (Array.isArray(allowedHosts) && allowedHosts.length) {
      const host = u.hostname.toLowerCase();
      const ok = allowedHosts.some(h => {
        const ah = String(h).toLowerCase();
        return host === ah || host.endsWith('.' + ah);
      });
      if (!ok) return '';
    }
    return u.href;
  } catch {
    return '';
  }
}
