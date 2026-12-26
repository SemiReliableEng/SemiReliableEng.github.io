/**
 * Marginalia WAL data-layer primitives — ingest validation, field sanitization,
 * per-device compaction coverage rule, and prototype-safe materialization.
 *
 * Zero top-level browser side effects: imported directly by index.html,
 * sync-ui.mjs, and unit tests in Node without regex slicing or new Function().
 */
import {
  MAX_SHORT_STR,
  MAX_URL_STR,
  MAX_TEXT_STR,
  sanitizeStoredCoverUrl,
} from './utils.mjs';

export const ENTITY_ID_RE = /^[be]_\d{10,16}$/;
export const BOOK_ID_RE = /^b_\d{10,16}$/;
export const ENTRY_ID_RE = /^e_\d{10,16}$/;
export const DEVICE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const KNOWN_OPS = new Set([
  'add-book', 'update-book', 'delete-book',
  'add-entry', 'update-entry', 'delete-entry',
]);
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export function sanitizeString(val, maxLen = MAX_SHORT_STR) {
  if (val == null) return '';
  if (typeof val === 'string') return val.slice(0, maxLen);
  if (typeof val === 'number' || typeof val === 'boolean') return String(val).slice(0, maxLen);
  return '';
}

export function clampTs(val, now = Date.now()) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null;
  return Math.min(val, now + MAX_CLOCK_SKEW_MS);
}

export function sanitizeBookData(raw, isPatch = false, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const has = (k) => Object.hasOwn(raw, k);
  if (!isPatch || has('title')) out.title = sanitizeString(raw.title, MAX_SHORT_STR);
  if (!isPatch || has('author')) out.author = sanitizeString(raw.author, MAX_SHORT_STR);
  if (!isPatch || has('year')) out.year = sanitizeString(raw.year, 32);
  if (!isPatch || has('cover')) out.cover = sanitizeStoredCoverUrl(raw.cover);
  if (has('googleId')) {
    out.googleId = raw.googleId == null ? null : sanitizeString(raw.googleId, 200);
  }
  if (has('kind') && raw.kind === 'quote_book') {
    out.kind = 'quote_book';
  }
  if (has('addedAt')) {
    const ts = clampTs(raw.addedAt, now);
    out.addedAt = ts !== null ? ts : 0;
  } else if (!isPatch) {
    out.addedAt = 0;
  }
  if (has('startedAt')) {
    if (raw.startedAt === '' || raw.startedAt == null) out.startedAt = '';
    else {
      const ts = clampTs(raw.startedAt, now);
      out.startedAt = ts !== null ? ts : '';
    }
  }
  if (has('finishedAt')) {
    if (raw.finishedAt === '' || raw.finishedAt == null) out.finishedAt = '';
    else {
      const ts = clampTs(raw.finishedAt, now);
      out.finishedAt = ts !== null ? ts : '';
    }
  }
  if (has('rating')) {
    if (typeof raw.rating === 'number' && Number.isFinite(raw.rating)) {
      out.rating = Math.max(0, Math.min(5, raw.rating));
    } else if (raw.rating === '' || raw.rating == null) {
      out.rating = '';
    }
  }
  if (has('review')) out.review = sanitizeString(raw.review, MAX_TEXT_STR);
  return out;
}

export function sanitizeEntryData(raw, isPatch = false, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const has = (k) => Object.hasOwn(raw, k);
  if (!isPatch) {
    if (typeof raw.bookId !== 'string' || !BOOK_ID_RE.test(raw.bookId) || FORBIDDEN_KEYS.has(raw.bookId)) {
      return null;
    }
    out.bookId = raw.bookId;
  } else if (has('bookId')) {
    if (typeof raw.bookId !== 'string' || !BOOK_ID_RE.test(raw.bookId) || FORBIDDEN_KEYS.has(raw.bookId)) {
      return null;
    }
    out.bookId = raw.bookId;
  }
  if (!isPatch || has('type')) {
    out.type = raw.type === 'note' ? 'note' : 'quote';
  }
  if (!isPatch || has('text')) out.text = sanitizeString(raw.text, MAX_TEXT_STR);
  if (has('location')) out.location = sanitizeString(raw.location, MAX_SHORT_STR);
  if (has('author')) out.author = sanitizeString(raw.author, MAX_SHORT_STR);
  if (has('source')) out.source = sanitizeString(raw.source, MAX_SHORT_STR);
  if (has('url')) out.url = sanitizeString(raw.url, MAX_URL_STR);
  if (has('date')) out.date = sanitizeString(raw.date, 64);
  if (has('notes')) out.notes = sanitizeString(raw.notes, MAX_TEXT_STR);
  if (has('createdAt')) {
    const ts = clampTs(raw.createdAt, now);
    out.createdAt = ts !== null ? ts : 0;
  } else if (!isPatch) {
    out.createdAt = 0;
  }
  if (has('userAdded')) out.userAdded = Boolean(raw.userAdded);
  return out;
}

export function validateOp(op, now = Date.now()) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) return null;
  if (typeof op.opId !== 'string' || !op.opId || op.opId.length > 128 || FORBIDDEN_KEYS.has(op.opId)) return null;
  if (typeof op.op !== 'string' || !KNOWN_OPS.has(op.op)) return null;
  if (typeof op.deviceId !== 'string' || !DEVICE_ID_RE.test(op.deviceId) || FORBIDDEN_KEYS.has(op.deviceId)) return null;
  const ts = clampTs(op.ts, now);
  if (ts === null) return null;
  if (typeof op.entityId !== 'string' || FORBIDDEN_KEYS.has(op.entityId)) return null;
  const isBookOp = op.op.endsWith('-book');
  const isEntryOp = op.op.endsWith('-entry');
  if (isBookOp && !BOOK_ID_RE.test(op.entityId)) return null;
  if (isEntryOp && !ENTRY_ID_RE.test(op.entityId)) return null;

  let data = {};
  if (op.op === 'add-book') {
    data = sanitizeBookData(op.data, false, now);
  } else if (op.op === 'update-book') {
    data = sanitizeBookData(op.data, true, now);
  } else if (op.op === 'add-entry') {
    data = sanitizeEntryData(op.data, false, now);
  } else if (op.op === 'update-entry') {
    data = sanitizeEntryData(op.data, true, now);
  }
  if (data === null) return null;

  return {
    opId: op.opId,
    op: op.op,
    entityId: op.entityId,
    data,
    ts,
    deviceId: op.deviceId,
  };
}

export function validateSnapshot(raw, currentSnap = null, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.version !== 1 && raw.version !== 2) return null;
  const lastCompactedTs = clampTs(raw.lastCompactedTs, now);
  if (lastCompactedTs === null) return null;
  if (!raw.live || typeof raw.live !== 'object' || Array.isArray(raw.live)) return null;
  if (raw.tombstones != null && (typeof raw.tombstones !== 'object' || Array.isArray(raw.tombstones))) return null;
  if (raw.compactedByDevice != null && (typeof raw.compactedByDevice !== 'object' || Array.isArray(raw.compactedByDevice))) return null;

  // Reject rollback snapshots whose lastCompactedTs regresses below our cached snapshot.
  if (currentSnap && typeof currentSnap.lastCompactedTs === 'number' && lastCompactedTs < currentSnap.lastCompactedTs) {
    return null;
  }

  const live = Object.create(null);
  for (const [eid, st] of Object.entries(raw.live)) {
    if (FORBIDDEN_KEYS.has(eid)) continue;
    if (BOOK_ID_RE.test(eid)) {
      const clean = sanitizeBookData(st, false, now);
      if (clean) live[eid] = clean;
    } else if (ENTRY_ID_RE.test(eid)) {
      const clean = sanitizeEntryData(st, false, now);
      if (clean) live[eid] = clean;
    }
  }

  const tombstones = Object.create(null);
  if (raw.tombstones) {
    for (const [eid, tsVal] of Object.entries(raw.tombstones)) {
      if (FORBIDDEN_KEYS.has(eid) || !ENTITY_ID_RE.test(eid)) continue;
      const ts = clampTs(tsVal, now);
      if (ts !== null) tombstones[eid] = ts;
    }
  }

  let compactedByDevice;
  if (raw.compactedByDevice) {
    compactedByDevice = Object.create(null);
    for (const [devId, tsVal] of Object.entries(raw.compactedByDevice)) {
      if (FORBIDDEN_KEYS.has(devId) || !DEVICE_ID_RE.test(devId)) continue;
      const ts = clampTs(tsVal, now);
      if (ts !== null) compactedByDevice[devId] = ts;
    }
    // Reject rollback if any per-device high-water mark regresses.
    if (currentSnap && currentSnap.compactedByDevice) {
      for (const [devId, prevTs] of Object.entries(currentSnap.compactedByDevice)) {
        const nextTs = compactedByDevice[devId];
        if (typeof prevTs === 'number' && (typeof nextTs !== 'number' || nextTs < prevTs)) {
          return null;
        }
      }
    }
  } else if (currentSnap && currentSnap.compactedByDevice) {
    // Reject v2 -> v1 downgrade that omits per-device high-water marks.
    return null;
  }

  const out = {
    version: compactedByDevice ? 2 : 1,
    lastCompactedTs,
    live,
    tombstones,
  };
  if (compactedByDevice) out.compactedByDevice = compactedByDevice;
  return out;
}

// Per-device high-water-mark coverage rule (MARG-04):
// An op from device D is covered by a v2 snapshot iff compactedByDevice[D]
// exists and op.ts <= compactedByDevice[D]. Because another device's compaction
// only advances compactedByDevice[D] for ops from D it actually observed and
// absorbed, offline edits on device D are never dropped when device B compacts.
// For legacy v1 snapshots lacking compactedByDevice, we only treat an op as
// covered if its entity outcome is provably present in live/tombstones, never
// dropping unpushed offline ops for an uncovered entity.
export function isOpCoveredBySnapshot(op, snap) {
  if (!snap || !op) return false;
  if (snap.compactedByDevice && typeof snap.compactedByDevice === 'object') {
    const devTs = Object.hasOwn(snap.compactedByDevice, op.deviceId)
      ? snap.compactedByDevice[op.deviceId]
      : undefined;
    if (typeof devTs === 'number' && Number.isFinite(devTs)) {
      return op.ts <= devTs;
    }
    return false;
  }
  if (typeof snap.lastCompactedTs !== 'number' || op.ts > snap.lastCompactedTs) {
    return false;
  }
  const hasLive = Boolean(snap.live && Object.hasOwn(snap.live, op.entityId));
  const hasTomb = Boolean(snap.tombstones && Object.hasOwn(snap.tombstones, op.entityId));
  if (op.op === 'add-book' || op.op === 'add-entry') {
    return hasLive || hasTomb;
  }
  if (op.op === 'delete-book' || op.op === 'delete-entry' || op.op === 'update-book' || op.op === 'update-entry') {
    return hasTomb;
  }
  return false;
}

// Seeded from the snapshot's `live` and `tombstones` maps (entities whose ops
// were compacted away), then ops replay on top. Tombstones are honored so
// deleted entities can never be resurrected by stale/replayed ops, and null-
// prototype maps prevent prototype pollution.
export function materialize(ops, snap) {
  const books = Object.create(null);
  const entries = Object.create(null);
  const tombstones = Object.create(null);
  if (snap && snap.tombstones && typeof snap.tombstones === 'object') {
    for (const [eid, ts] of Object.entries(snap.tombstones)) {
      if (!FORBIDDEN_KEYS.has(eid) && ENTITY_ID_RE.test(eid) && typeof ts === 'number' && Number.isFinite(ts)) {
        tombstones[eid] = ts;
      }
    }
  }
  if (snap && snap.live && typeof snap.live === 'object') {
    for (const [eid, st] of Object.entries(snap.live)) {
      if (FORBIDDEN_KEYS.has(eid) || Object.hasOwn(tombstones, eid)) continue;
      if (BOOK_ID_RE.test(eid)) {
        const clean = sanitizeBookData(st, false);
        if (clean) books[eid] = { ...clean, id: eid };
      } else if (ENTRY_ID_RE.test(eid)) {
        const clean = sanitizeEntryData(st, false);
        if (clean) entries[eid] = { ...clean, id: eid };
      }
    }
  }
  const validOps = [];
  for (const rawOp of (Array.isArray(ops) ? ops : [])) {
    const clean = validateOp(rawOp);
    if (clean) validOps.push(clean);
  }
  const sorted = validOps.sort((a, b) => a.ts - b.ts || a.opId.localeCompare(b.opId));
  for (const op of sorted) {
    const eid = op.entityId;
    switch (op.op) {
      case 'add-book':
        if (!Object.hasOwn(tombstones, eid) && !Object.hasOwn(books, eid)) {
          books[eid] = { ...op.data, id: eid };
        }
        break;
      case 'update-book':
        if (!Object.hasOwn(tombstones, eid) && Object.hasOwn(books, eid)) {
          Object.assign(books[eid], op.data);
          books[eid].id = eid;
        }
        break;
      case 'delete-book':
        delete books[eid];
        tombstones[eid] = op.ts;
        break;
      case 'add-entry':
        if (!Object.hasOwn(tombstones, eid) && !Object.hasOwn(entries, eid)) {
          entries[eid] = { ...op.data, id: eid };
        }
        break;
      case 'update-entry':
        if (!Object.hasOwn(tombstones, eid) && Object.hasOwn(entries, eid)) {
          Object.assign(entries[eid], op.data);
          entries[eid].id = eid;
        }
        break;
      case 'delete-entry':
        delete entries[eid];
        tombstones[eid] = op.ts;
        break;
    }
  }
  return {
    books: Object.values(books),
    entries: Object.values(entries),
  };
}
