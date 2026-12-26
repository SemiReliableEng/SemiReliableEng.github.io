/**
 * Pure, side-effect-free formatting, escaping, URL sanitization, attribution,
 * OCR text cleanup, and book search normalization helpers for Marginalia.
 *
 * Imported directly by index.html / snapshot.mjs / ocr-ui.mjs and unit-tested
 * in Node without regex slicing or new Function().
 */

export const MAX_SHORT_STR = 500;
export const MAX_URL_STR = 2048;
export const MAX_TEXT_STR = 100_000;
export const MAX_COVER_DATA_URL = 512 * 1024;
export const SAFE_DATA_IMAGE_RE = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function esc(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Escape a string for literal use inside a RegExp.
export function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// HTML-escape `text`, then wrap case-insensitive occurrences of the query `q`
// in <mark>. Both sides are HTML-escaped first so a query containing &, <, >
// still matches the escaped text, and the result is injection-safe.
export function highlight(text, q) {
  const t = esc(text || '');
  if (!q) return t;
  try {
    return t.replace(new RegExp(escapeRegExp(esc(q)), 'gi'), (m) => `<mark>${m}</mark>`);
  } catch {
    return t;
  }
}

export function formatDate(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function formatDateInput(ts) {
  if (!ts && ts !== 0) return '';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

export function sanitizeHttpsCoverUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_STR) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'https:') return u.href;
  } catch {}
  return '';
}

export function sanitizeStoredCoverUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:')) {
    return (trimmed.length <= MAX_COVER_DATA_URL && SAFE_DATA_IMAGE_RE.test(trimmed)) ? trimmed : '';
  }
  return sanitizeHttpsCoverUrl(trimmed);
}

export function formatUrlDomain(url) {
  if (!url) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(url) ? url : 'https://' + url);
    return u.hostname.replace(/^www\./, '');
  } catch {
    return 'link';
  }
}

export function sanitizeQuoteUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_STR) return null;
  const hasHttpScheme = /^https?:\/\//i.test(trimmed);
  // Reject explicit non-HTTP(S) schemes (javascript:, data:, vbscript:, file:, etc.)
  // before normalizing bare hostnames like "nytimes.com/article" to https://.
  if (!hasHttpScheme && EXPLICIT_SCHEME_RE.test(trimmed)) return null;
  const normalized = hasHttpScheme ? trimmed : `https://${trimmed}`;
  try {
    const u = new URL(normalized);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.href;
    }
  } catch {}
  return null;
}

export function getEntryAttribution(entry, book) {
  if (!entry) {
    return { isQuoteBook: false, author: '', source: '', location: '', authorSource: '', primary: '', context: '', url: '' };
  }
  const isQuoteBook = book?.kind === 'quote_book';
  const author = entry.author || '';
  const source = entry.source || '';
  const location = entry.location || '';
  const title = book?.title || '';
  const authorSource = [author, source].filter(Boolean).join(', ');

  const primary = isQuoteBook
    ? (authorSource || location)
    : (title ? `${title}${book.author ? ', ' + book.author : ''}` : '');

  const context = isQuoteBook
    ? (authorSource ? `${authorSource} (from ${title || 'Collection'})` : (location ? `${location} (from ${title || 'Collection'})` : (title || 'Unknown')))
    : (title ? `${title}${book.author ? ' by ' + book.author : ''}` : 'Unknown');

  return {
    isQuoteBook,
    author,
    source,
    location,
    authorSource,
    primary,
    context,
    url: entry.url || '',
  };
}

// Normalise a Google Books API volume item
export function normaliseGoogle(item) {
  const v = item.volumeInfo || {};
  const rawCover = (v.imageLinks ? (v.imageLinks.thumbnail || v.imageLinks.smallThumbnail || '') : '').replace(/^http:\/\//i, 'https://');
  const cover = sanitizeHttpsCoverUrl(rawCover);
  return {
    id: 'gb_' + item.id,
    title: v.title || '',
    author: (v.authors || []).join(', '),
    year: v.publishedDate ? String(v.publishedDate).substring(0, 4) : '',
    cover,
    source: 'Google Books',
  };
}

// Normalise an Open Library search doc
export function normaliseOL(doc) {
  const coverId = (typeof doc.cover_i === 'number' && Number.isFinite(doc.cover_i)) ? doc.cover_i : null;
  const cover = coverId ? sanitizeHttpsCoverUrl(`https://covers.openlibrary.org/b/id/${coverId}-M.jpg`) : '';
  return {
    id: 'ol_' + (doc.key || doc.cover_edition_key || Math.random()),
    title: doc.title || '',
    author: (doc.author_name || []).join(', '),
    year: doc.first_publish_year ? String(doc.first_publish_year) : '',
    cover,
    source: 'Open Library',
  };
}

// Deduplicate book search results by normalized title + author
export function dedupeResults(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = ((item.title || '').trim() + '|' + (item.author || '').trim()).toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function cleanOCRText(raw) {
  return String(raw || '')
    .replace(/-\n/g, '')              // join hyphenated line breaks
    .replace(/\n{2,}/g, '\n\n')       // normalize paragraph breaks
    .replace(/(?<!\n)\n(?!\n)/g, ' ') // single newlines -> spaces
    .trim();
}

// A failed fetch() throws a TypeError in every browser (DOM spec), so that —
// together with navigator.onLine === false — distinguishes unreachable network
// from a real 4xx/5xx API error.
export function isOfflineError(err, nav = globalThis.navigator) {
  return err instanceof TypeError || nav?.onLine === false;
}

export function reportStorageError(err, label, { addSyncLog, showToast } = {}) {
  const isQuota = Boolean(err && (err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014));
  const msg = isQuota
    ? `Storage full — sync or free space so recent ${label} are not lost`
    : `Could not save ${label}: ${err?.message || err}`;
  if (typeof addSyncLog === 'function') addSyncLog(`⚠ ${msg}`);
  if (typeof showToast === 'function') showToast(msg);
  return msg;
}
