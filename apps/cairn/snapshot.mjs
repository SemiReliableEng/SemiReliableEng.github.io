// Pure snapshot and CRDT state primitives for cairn's WAL+snapshot sync pattern.
// Imported by apps/cairn/index.html and covered by apps/cairn/snapshot.test.mjs.
//
// Key divergence from marginalia's pattern: cairn entityIds are
// content-addressed (sha-256 of normalized coords in computeHikeId), so the
// same entityId can recur after a delete → re-import cycle. A naive
// `ts <= lastCompactedTs` rule would flag a post-delete re-add as covered
// by a snapshot whose live state reflects the deleted version, or leave a
// pre-re-add delete uncovered after compaction clears the tombstone. The
// timestamped tombstone-outcome rules below require that the snapshot's
// live/tombstone state and timestamps for the entityId cover the op.

const PACKED_SCALE = 1e5;
const PACKED_VERSION = 1;
const ENTITY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FORBIDDEN_ENTITY_IDS = new Set(['__proto__', 'constructor', 'prototype']);

export const MAX_POINTS_PER_HIKE = 200_000;
export const MAX_NAME_LEN = 200;
export const MAX_DATE_LEN = 64;
export const MAX_NOTES_LEN = 4000;
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

export function isValidEntityId(id) {
  return typeof id === 'string' && ENTITY_ID_RE.test(id) && !FORBIDDEN_ENTITY_IDS.has(id);
}

function isValidPoint(pt) {
  if (!Array.isArray(pt) || pt.length < 2) return false;
  const lat = pt[0];
  const lon = pt[1];
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) return false;
  if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) return false;
  if (pt.length >= 3 && pt[2] !== undefined && pt[2] !== null && (typeof pt[2] !== 'number' || !Number.isFinite(pt[2]))) {
    return false;
  }
  return true;
}

function sanitizePointsArray(pts) {
  if (!Array.isArray(pts) || pts.length < 1 || pts.length > MAX_POINTS_PER_HIKE) return null;
  const out = new Array(pts.length);
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    if (!isValidPoint(pt)) return null;
    out[i] = [pt[0], pt[1], (typeof pt[2] === 'number' && Number.isFinite(pt[2])) ? pt[2] : 0];
  }
  return out;
}

export function isValidPackedPoints(pp) {
  if (!pp || typeof pp !== 'object' || Array.isArray(pp)) return false;
  if (pp.v !== PACKED_VERSION) return false;
  const scale = (typeof pp.scale === 'number' && Number.isFinite(pp.scale) && pp.scale > 0)
    ? pp.scale
    : PACKED_SCALE;
  if (!Array.isArray(pp.lats) || !Array.isArray(pp.lons) || pp.lats.length !== pp.lons.length) return false;
  const hasEles = pp.eles !== undefined;
  if (hasEles && (!Array.isArray(pp.eles) || pp.eles.length !== pp.lats.length)) return false;
  let total = 0;
  for (let c = 0; c < pp.lats.length; c++) {
    const lats = pp.lats[c];
    const lons = pp.lons[c];
    const eles = hasEles ? pp.eles[c] : null;
    if (!Array.isArray(lats) || !Array.isArray(lons) || lats.length !== lons.length) return false;
    if (hasEles && (!Array.isArray(eles) || eles.length !== lats.length)) return false;
    total += lats.length;
    if (total > MAX_POINTS_PER_HIKE) return false;
    let lat = 0, lon = 0;
    for (let i = 0; i < lats.length; i++) {
      const dLat = lats[i];
      const dLon = lons[i];
      if (typeof dLat !== 'number' || !Number.isFinite(dLat)) return false;
      if (typeof dLon !== 'number' || !Number.isFinite(dLon)) return false;
      if (hasEles && (typeof eles[i] !== 'number' || !Number.isFinite(eles[i]))) return false;
      lat = i === 0 ? dLat : lat + dLat;
      lon = i === 0 ? dLon : lon + dLon;
      const degLat = lat / scale;
      const degLon = lon / scale;
      if (degLat < -90 || degLat > 90 || degLon < -180 || degLon > 180) return false;
    }
  }
  return total >= 1;
}

export function pickAllowedMeta(m, baseMeta = null, isUpdate = false) {
  const out = baseMeta ? { ...baseMeta } : {};
  if (!m || typeof m !== 'object' || Array.isArray(m)) return out;
  if (typeof m.name === 'string') out.name = m.name.slice(0, MAX_NAME_LEN);
  if (typeof m.date === 'string') out.date = m.date.slice(0, MAX_DATE_LEN);
  if (typeof m.distKm === 'number' && Number.isFinite(m.distKm) && m.distKm >= 0) out.distKm = m.distKm;
  if (typeof m.elevGain === 'number' && Number.isFinite(m.elevGain) && m.elevGain >= 0) out.elevGain = m.elevGain;
  if (isUpdate) {
    if (m.snapped !== undefined) out.snapped = !!m.snapped;
    if (typeof m.notes === 'string') {
      if (m.notes === '') delete out.notes;
      else out.notes = m.notes.slice(0, MAX_NOTES_LEN);
    }
  } else {
    if (m.snapped) out.snapped = true;
    if (typeof m.notes === 'string' && m.notes) out.notes = m.notes.slice(0, MAX_NOTES_LEN);
  }
  return out;
}

function sanitizeUpdateMeta(m) {
  const out = {};
  if (!m || typeof m !== 'object' || Array.isArray(m)) return out;
  if (typeof m.name === 'string') out.name = m.name.slice(0, MAX_NAME_LEN);
  if (typeof m.date === 'string') out.date = m.date.slice(0, MAX_DATE_LEN);
  if (typeof m.distKm === 'number' && Number.isFinite(m.distKm) && m.distKm >= 0) out.distKm = m.distKm;
  if (typeof m.elevGain === 'number' && Number.isFinite(m.elevGain) && m.elevGain >= 0) out.elevGain = m.elevGain;
  if (m.snapped !== undefined) out.snapped = !!m.snapped;
  // Preserve empty string on update-hike so clearing notes still propagates.
  if (typeof m.notes === 'string') out.notes = m.notes.slice(0, MAX_NOTES_LEN);
  return out;
}

export function validateOp(op, nowMs = Date.now()) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) return null;
  if (!isValidEntityId(op.entityId)) return null;
  if (typeof op.op !== 'string' || op.op.length === 0 || op.op.length > 64) return null;
  if (typeof op.ts !== 'number' || !Number.isFinite(op.ts) || op.ts < 0) return null;

  const maxTs = nowMs + MAX_FUTURE_SKEW_MS;
  const ts = Math.min(op.ts, maxTs);
  const base = {
    opId: typeof op.opId === 'string' ? op.opId.slice(0, 128) : '',
    op: op.op,
    entityId: op.entityId,
    ts,
    ...(typeof op.deviceId === 'string' ? { deviceId: op.deviceId.slice(0, 64) } : {}),
  };

  if (op.op === 'add-hike') {
    const d = op.data;
    if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
    if (d.pointsPacked !== undefined) {
      if (!isValidPackedPoints(d.pointsPacked)) return null;
      return {
        ...base,
        data: {
          pointsPacked: d.pointsPacked,
          meta: pickAllowedMeta(d.meta, null, false),
        },
      };
    }
    const rawPts = Array.isArray(d.points) ? d.points : (Array.isArray(d.coords) ? d.coords : null);
    const pts = sanitizePointsArray(rawPts);
    if (!pts) return null;
    const rawMeta = (d.meta && typeof d.meta === 'object' && !Array.isArray(d.meta)) ? d.meta : d;
    return {
      ...base,
      data: {
        points: pts,
        meta: pickAllowedMeta(rawMeta, null, false),
      },
    };
  }

  if (op.op === 'update-hike') {
    const d = op.data;
    const rawMeta = (d && typeof d === 'object' && !Array.isArray(d))
      ? ((d.meta && typeof d.meta === 'object' && !Array.isArray(d.meta)) ? d.meta : d)
      : {};
    return {
      ...base,
      data: { meta: sanitizeUpdateMeta(rawMeta) },
    };
  }

  if (op.op === 'delete-hike') {
    return { ...base, data: null };
  }

  // Forward-compat: keep unknown op types structurally valid so absorbIntoSnapshot
  // can advance lastCompactedTs while skipping execution.
  return { ...base, data: null };
}

export function validateSnapshot(snap, nowMs = Date.now()) {
  if (!snap || typeof snap !== 'object' || Array.isArray(snap)) return null;
  if (snap.version !== 1) return null;
  if (typeof snap.lastCompactedTs !== 'number' || !Number.isFinite(snap.lastCompactedTs) || snap.lastCompactedTs < 0) {
    return null;
  }
  const maxTs = nowMs + MAX_FUTURE_SKEW_MS;
  if (snap.lastCompactedTs > maxTs) return null;

  if (snap.live !== undefined && (!snap.live || typeof snap.live !== 'object' || Array.isArray(snap.live))) {
    return null;
  }
  if (snap.tombstones !== undefined && (!snap.tombstones || typeof snap.tombstones !== 'object' || Array.isArray(snap.tombstones))) {
    return null;
  }

  const live = {};
  for (const [id, entry] of Object.entries(snap.live || {})) {
    if (!isValidEntityId(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    let cleanEntry = null;
    if (entry.pointsPacked !== undefined) {
      if (!isValidPackedPoints(entry.pointsPacked)) continue;
      cleanEntry = {
        pointsPacked: entry.pointsPacked,
        meta: pickAllowedMeta(entry.meta, null, false),
      };
    } else if (typeof entry.blobRef === 'string' && isValidEntityId(entry.blobRef)) {
      cleanEntry = {
        blobRef: entry.blobRef,
        meta: pickAllowedMeta(entry.meta, null, false),
      };
    } else if (Array.isArray(entry.points)) {
      const pts = sanitizePointsArray(entry.points);
      if (!pts) continue;
      cleanEntry = {
        points: pts,
        meta: pickAllowedMeta(entry.meta, null, false),
      };
    } else {
      continue;
    }
    if (typeof entry.ts === 'number' && Number.isFinite(entry.ts) && entry.ts >= 0) {
      cleanEntry.ts = Math.min(entry.ts, maxTs);
    }
    if (typeof entry.metaTs === 'number' && Number.isFinite(entry.metaTs) && entry.metaTs >= 0) {
      cleanEntry.metaTs = Math.min(entry.metaTs, maxTs);
    }
    live[id] = cleanEntry;
  }

  const tombstones = {};
  for (const [id, tombTs] of Object.entries(snap.tombstones || {})) {
    if (!isValidEntityId(id)) continue;
    if (typeof tombTs !== 'number' || !Number.isFinite(tombTs) || tombTs < 0) continue;
    tombstones[id] = Math.min(tombTs, maxTs);
  }

  return {
    version: 1,
    lastCompactedTs: snap.lastCompactedTs,
    live,
    tombstones,
  };
}

export function isMonotonicSnapshot(remoteSnap, cachedSnap) {
  if (!remoteSnap || typeof remoteSnap.lastCompactedTs !== 'number' || !Number.isFinite(remoteSnap.lastCompactedTs)) {
    return false;
  }
  if (!cachedSnap || typeof cachedSnap.lastCompactedTs !== 'number' || !Number.isFinite(cachedSnap.lastCompactedTs)) {
    return true;
  }
  return remoteSnap.lastCompactedTs >= cachedSnap.lastCompactedTs;
}

// Pack a [[lat, lon, ele], …] track into delta-encoded integer chunks.
// `chunkSize` defaults to a single chunk; smaller K trades a small size
// hit (one absolute base per chunk) for chunk-local random access if a
// future caller wants to decode partially. Encoding is lossy at the
// quantization step (Math.round to scale) but reconstruction across
// deltas is exact integer arithmetic — no drift with chunk length.
export function packPoints(coords, chunkSize, scale = PACKED_SCALE) {
  if (chunkSize && typeof chunkSize === 'object') {
    scale = chunkSize.scale;
    chunkSize = chunkSize.chunkSize;
  }
  const safeScale = (typeof scale === 'number' && Number.isFinite(scale) && scale > 0)
    ? scale
    : PACKED_SCALE;
  const out = { v: PACKED_VERSION, scale: safeScale, lats: [], lons: [], eles: [] };
  if (!Array.isArray(coords) || coords.length === 0) return out;
  const valid = [];
  const limit = Math.min(coords.length, MAX_POINTS_PER_HIKE);
  for (let i = 0; i < limit; i++) {
    const c = coords[i];
    if (
      Array.isArray(c) &&
      typeof c[0] === 'number' && Number.isFinite(c[0]) && c[0] >= -90 && c[0] <= 90 &&
      typeof c[1] === 'number' && Number.isFinite(c[1]) && c[1] >= -180 && c[1] <= 180
    ) {
      valid.push(c);
    }
  }
  const N = valid.length;
  if (N === 0) return out;
  const K = (typeof chunkSize === 'number' && Number.isFinite(chunkSize) && chunkSize > 0)
    ? Math.min(Math.floor(chunkSize), N)
    : N;
  for (let start = 0; start < N; start += K) {
    const end = Math.min(start + K, N);
    const lats = new Array(end - start);
    const lons = new Array(end - start);
    const eles = new Array(end - start);
    let prevLat = 0, prevLon = 0, prevEle = 0;
    for (let i = start; i < end; i++) {
      const c = valid[i];
      const lat = Math.round(c[0] * safeScale);
      const lon = Math.round(c[1] * safeScale);
      const ele = Number.isFinite(c[2]) ? Math.round(c[2]) : prevEle;
      const local = i - start;
      if (local === 0) {
        lats[0] = lat; lons[0] = lon; eles[0] = ele;
      } else {
        lats[local] = lat - prevLat;
        lons[local] = lon - prevLon;
        eles[local] = ele - prevEle;
      }
      prevLat = lat; prevLon = lon; prevEle = ele;
    }
    out.lats.push(lats);
    out.lons.push(lons);
    out.eles.push(eles);
  }
  return out;
}

// Reconstruct a [[lat, lon, ele], …] track from the packed shape. Iterates
// arbitrary chunk counts (each chunk's first entry is absolute, the rest
// are deltas) so an encoder change to non-default chunk size needs no
// decoder change.
export function unpackPoints(packed) {
  if (!packed || !Array.isArray(packed.lats)) return [];
  const scale = (typeof packed.scale === 'number' && Number.isFinite(packed.scale) && packed.scale > 0)
    ? packed.scale
    : PACKED_SCALE;
  const out = [];
  for (let c = 0; c < packed.lats.length; c++) {
    const lats = Array.isArray(packed.lats[c]) ? packed.lats[c] : [];
    const lons = Array.isArray(packed.lons?.[c]) ? packed.lons[c] : [];
    const eles = packed.eles?.[c];
    const hasEle = Array.isArray(eles);
    let lat = 0, lon = 0, ele = 0;
    for (let i = 0; i < lats.length; i++) {
      if (out.length >= MAX_POINTS_PER_HIKE) return out;
      const dLat = Number.isFinite(lats[i]) ? lats[i] : 0;
      const dLon = Number.isFinite(lons[i]) ? lons[i] : 0;
      const dEle = (hasEle && Number.isFinite(eles[i])) ? eles[i] : 0;
      lat = i === 0 ? dLat : lat + dLat;
      lon = i === 0 ? dLon : lon + dLon;
      ele = i === 0 ? dEle : ele + dEle;
      const degLat = lat / scale;
      const degLon = lon / scale;
      if (degLat >= -90 && degLat <= 90 && degLon >= -180 && degLon <= 180) {
        out.push([degLat, degLon, ele]);
      }
    }
  }
  return out;
}

function packedPointsLength(packed) {
  if (!packed || !Array.isArray(packed.lats)) return 0;
  let total = 0;
  for (let c = 0; c < packed.lats.length; c++) {
    const ch = packed.lats[c];
    if (Array.isArray(ch)) total += ch.length;
  }
  return total;
}

// One-pass reconstruction directly from `pointsPacked` integer deltas into
// `[{ lat, lon, ele }, …]` without allocating intermediate `[lat, lon, ele]`
// arrays. Applies the exact same input validation and hardening rules as
// `unpackPoints`.
export function unpackPointsToCoords(packed) {
  if (!packed || !Array.isArray(packed.lats)) return [];
  const scale = (typeof packed.scale === 'number' && Number.isFinite(packed.scale) && packed.scale > 0)
    ? packed.scale
    : PACKED_SCALE;
  const latChunks = packed.lats;
  const lonChunks = packed.lons;
  const eleChunks = packed.eles;
  let total = 0;
  for (let c = 0; c < latChunks.length; c++) {
    const lats = latChunks[c];
    if (Array.isArray(lats)) total += lats.length;
  }
  if (total === 0) return [];
  const cap = Math.min(total, MAX_POINTS_PER_HIKE);
  const out = new Array(cap);
  let idx = 0;
  for (let c = 0; c < latChunks.length && idx < cap; c++) {
    const lats = latChunks[c];
    if (!Array.isArray(lats) || lats.length === 0) continue;
    const lons = lonChunks?.[c];
    const hasLon = Array.isArray(lons);
    const eles = eleChunks?.[c];
    const hasEle = Array.isArray(eles);
    let lat = 0, lon = 0, ele = 0;
    for (let i = 0; i < lats.length && idx < cap; i++) {
      const dLat = Number.isFinite(lats[i]) ? lats[i] : 0;
      const dLon = (hasLon && Number.isFinite(lons[i])) ? lons[i] : 0;
      const dEle = (hasEle && Number.isFinite(eles[i])) ? eles[i] : 0;
      lat = i === 0 ? dLat : lat + dLat;
      lon = i === 0 ? dLon : lon + dLon;
      ele = i === 0 ? dEle : ele + dEle;
      const degLat = lat / scale;
      const degLon = lon / scale;
      if (degLat >= -90 && degLat <= 90 && degLon >= -180 && degLon <= 180) {
        out[idx++] = { lat: degLat, lon: degLon, ele };
      }
    }
  }
  if (idx !== out.length) out.length = idx;
  return out;
}

function isPackedObject(p) {
  return !!(p && typeof p === 'object' && !Array.isArray(p) && Array.isArray(p.lats));
}

function getBlobPacked(blobMap, ref) {
  if (!blobMap || !isValidEntityId(ref)) return null;
  const val = blobMap instanceof Map
    ? blobMap.get(ref)
    : (typeof blobMap === 'object' && Object.hasOwn(blobMap, ref) ? blobMap[ref] : null);
  return isPackedObject(val) ? val : null;
}

function extractPackedFromAddOp(op) {
  const d = (op && op.data) || {};
  const pp = d.pointsPacked;
  if (pp && pp.v === PACKED_VERSION && Array.isArray(pp.lats) && Array.isArray(pp.lons)) {
    return {
      pointsPacked: pp,
      rawMeta: d.meta && typeof d.meta === 'object' ? d.meta : {},
    };
  }
  const payload = readOpPayload(op);
  return {
    pointsPacked: packPoints(payload.points),
    rawMeta: payload.meta,
  };
}

// Read a snapshot live entry's track regardless of which on-disk shape it
// was written in (pointsPacked, externalized blobRef, or legacy points).
// Returned as the flat-pair [[lat, lon, ele], …] form that hydrateHike expects.
export function readSnapshotPoints(entry, blobMap = null) {
  if (!entry) return [];
  if (entry.pointsPacked) return unpackPoints(entry.pointsPacked);
  if (typeof entry.blobRef === 'string' && isValidEntityId(entry.blobRef)) {
    const packed = getBlobPacked(blobMap, entry.blobRef);
    return packed ? unpackPoints(packed) : [];
  }
  if (Array.isArray(entry.points)) return sanitizePointsArray(entry.points) || [];
  return [];
}

// Return an array of unique blobRef strings referenced by `snapshot.live`
// entries (that lack inline `pointsPacked`) which are not present in `blobMap`.
// When `ops` is provided, entities deleted by uncovered `delete-hike` ops
// (and not subsequently re-added by a later `add-hike` in `replayOrder`) are
// excluded so deleted hikes do not trigger redundant blob downloads.
export function findMissingBlobRefs(snapshot, blobMap = null, ops = null) {
  const live = (snapshot && snapshot.live) || {};
  let deletedIds = null;
  if (Array.isArray(ops) && ops.length > 0) {
    deletedIds = new Set();
    const relevant = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (!op || (op.op !== 'delete-hike' && op.op !== 'add-hike')) continue;
      if (!isValidEntityId(op.entityId)) continue;
      if (isOpCoveredBySnapshot(op, snapshot)) continue;
      const snapLiveTs = (Object.hasOwn(live, op.entityId) && typeof live[op.entityId]?.ts === 'number')
        ? live[op.entityId].ts
        : -Infinity;
      if ((op.ts || 0) < snapLiveTs) continue;
      relevant.push(op);
    }
    relevant.sort(replayOrder);
    for (let i = 0; i < relevant.length; i++) {
      const op = relevant[i];
      if (op.op === 'delete-hike') {
        deletedIds.add(op.entityId);
      } else if (op.op === 'add-hike') {
        deletedIds.delete(op.entityId);
      }
    }
  }
  const missing = new Set();
  for (const [id, entry] of Object.entries(live)) {
    if (!isValidEntityId(id) || !entry) continue;
    if (deletedIds && deletedIds.has(id)) continue;
    if (entry.pointsPacked) continue;
    const ref = entry.blobRef;
    if (!isValidEntityId(ref)) continue;
    const present = blobMap instanceof Set
      ? blobMap.has(ref)
      : getBlobPacked(blobMap, ref) !== null;
    if (!present) missing.add(ref);
  }
  return [...missing];
}

// Collect `{ ref, pointsPacked }` pairs that need to exist in remote blobs
// before compaction externalizes them: inspects both existing inline
// `snapshot.live` entries (`pointsPacked` or legacy `points`) and uncovered
// `add-hike` / `delete-hike` ops with `op.ts <= upToTs` (excluding entities
// deleted before `upToTs`).
export function collectBlobsToExternalize(snapshot, ops, upToTs) {
  const live = (snapshot && snapshot.live) || {};
  const hasCutoff = typeof upToTs === 'number' && Number.isFinite(upToTs);
  const pending = new Map();

  for (const [id, entry] of Object.entries(live)) {
    if (!isValidEntityId(id) || !entry) continue;
    if (entry.pointsPacked) {
      const pp = entry.pointsPacked;
      const packed = (pp.v === PACKED_VERSION && Array.isArray(pp.lats) && Array.isArray(pp.lons))
        ? pp
        : packPoints(unpackPoints(pp));
      pending.set(id, { ref: id, pointsPacked: packed });
    } else if (!entry.blobRef && Array.isArray(entry.points)) {
      pending.set(id, { ref: id, pointsPacked: packPoints(entry.points) });
    }
  }

  const eligible = [...(ops || [])]
    .filter((op) =>
      op &&
      typeof op.ts === 'number' &&
      !isOpCoveredBySnapshot(op, snapshot) &&
      (!hasCutoff || op.ts <= upToTs)
    )
    .sort(replayOrder);

  for (const op of eligible) {
    if (!isValidEntityId(op.entityId)) continue;
    if (op.op === 'add-hike') {
      const { pointsPacked } = extractPackedFromAddOp(op);
      pending.set(op.entityId, { ref: op.entityId, pointsPacked });
    } else if (op.op === 'delete-hike') {
      pending.delete(op.entityId);
    }
  }

  return Array.from(pending.values());
}

// Return an op's payload in `{ points, meta }` form regardless of which
// shape it was written in. Three shapes are accepted:
//   1. `{ pointsPacked, meta }` — current packed format
//   2. `{ points, meta }` — legacy split shape
//   3. `{ name, date, distKm, elevGain, coords }` — pre-split flat shape
// `points` in the returned object is always the unpacked
// [[lat,lon,ele], …] form.
export function readOpPayload(op) {
  const d = (op && op.data) || {};
  if (d.pointsPacked !== undefined || d.meta !== undefined || d.points !== undefined) {
    let points;
    if (d.pointsPacked) points = unpackPoints(d.pointsPacked);
    else if (Array.isArray(d.points)) points = sanitizePointsArray(d.points) || [];
    else points = [];
    return {
      points,
      meta: d.meta && typeof d.meta === 'object' ? d.meta : {},
    };
  }
  const { coords, ...meta } = d;
  return {
    points: Array.isArray(coords) ? (sanitizePointsArray(coords) || []) : [],
    meta,
  };
}

// Replay order. Every place that folds ops must agree on this, or a "later op
// wins" argument made in one place can be false in another.
export function replayOrder(a, b) {
  const tsA = (a && typeof a.ts === 'number') ? a.ts : 0;
  const tsB = (b && typeof b.ts === 'number') ? b.ts : 0;
  if (tsA !== tsB) return tsA - tsB;
  const idA = (a && a.opId) || '';
  const idB = (b && b.opId) || '';
  return idA < idB ? -1 : (idA > idB ? 1 : 0);
}

// Is `op`'s effect already absorbed into `snap`?
//
// Covered iff BOTH:
//   1. op.ts <= snap.lastCompactedTs (compactor had the chance to fold it in), AND
//   2. the snapshot's live/tombstone state and timestamp for op.entityId cover
//      this op's outcome.
export function isOpCoveredBySnapshot(op, snap) {
  if (!op || typeof op.ts !== 'number' || !Number.isFinite(op.ts) || !snap || typeof snap.lastCompactedTs !== 'number' || !Number.isFinite(snap.lastCompactedTs)) {
    return false;
  }
  if (!isValidEntityId(op.entityId)) return false;
  if ((op.ts || 0) > snap.lastCompactedTs) return false;
  const live = snap.live || {};
  const tomb = snap.tombstones || {};
  switch (op.op) {
    case 'add-hike':
    case 'delete-hike': {
      if (Object.hasOwn(live, op.entityId)) {
        const liveTs = typeof live[op.entityId]?.ts === 'number'
          ? live[op.entityId].ts
          : snap.lastCompactedTs;
        return (op.ts || 0) <= liveTs;
      }
      if (Object.hasOwn(tomb, op.entityId)) {
        return (op.ts || 0) <= tomb[op.entityId];
      }
      return false;
    }
    case 'update-hike': {
      if (Object.hasOwn(tomb, op.entityId)) {
        return (op.ts || 0) <= tomb[op.entityId];
      }
      if (Object.hasOwn(live, op.entityId)) {
        const entry = live[op.entityId];
        if (typeof entry?.ts === 'number' && (op.ts || 0) <= entry.ts) {
          return true;
        }
        if (typeof entry?.metaTs === 'number' && (op.ts || 0) <= entry.metaTs) {
          return true;
        }
        return false;
      }
      return false;
    }
    default:
      return false;
  }
}

// Fold `ops` into `base` and return a new snapshot. Ops are sorted by
// (ts, opId) so add-then-delete (or delete-then-readd) pairs in the same
// batch resolve to the final state.
// Optional `upToTs` restricts absorption to ops with `ts <= upToTs`.
// Optional `opts.externalizedBlobs` (a Set<string> of verified uploaded
// entityId refs) writes matching live entries — both newly absorbed and
// existing inline entries — as `{ blobRef: entityId, meta, ts, metaTs }`
// without `pointsPacked`. Entries not in `externalizedBlobs` retain inline
// `pointsPacked`. Optional `opts.nowMs` sets the clock reference for future
// timestamp clamping (default `Date.now()`). Also accepts
// `absorbIntoSnapshot(base, ops, opts)`.
export function absorbIntoSnapshot(base, ops, upToTs, opts = {}) {
  let cutoff = upToTs;
  let options = opts;
  if (cutoff && typeof cutoff === 'object') {
    options = cutoff;
    cutoff = undefined;
  }
  const hasCutoff = typeof cutoff === 'number' && Number.isFinite(cutoff);
  const nowMs = (typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs))
    ? options.nowMs
    : Date.now();
  const maxAllowedTs = nowMs + MAX_FUTURE_SKEW_MS;
  const rawExt = options && options.externalizedBlobs;
  const externalized = rawExt instanceof Set
    ? rawExt
    : (Array.isArray(rawExt) ? new Set(rawExt) : null);

  const live = {};
  for (const [id, entry] of Object.entries((base && base.live) || {})) {
    if (!isValidEntityId(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    let clean = null;
    if (entry.pointsPacked !== undefined) {
      if (!isValidPackedPoints(entry.pointsPacked)) continue;
      clean = (externalized && externalized.has(id))
        ? { blobRef: id, meta: pickAllowedMeta(entry.meta, null, false) }
        : { pointsPacked: entry.pointsPacked, meta: pickAllowedMeta(entry.meta, null, false) };
    } else if (typeof entry.blobRef === 'string' && isValidEntityId(entry.blobRef)) {
      clean = {
        blobRef: entry.blobRef,
        meta: pickAllowedMeta(entry.meta, null, false),
      };
    } else if (Array.isArray(entry.points)) {
      const pts = sanitizePointsArray(entry.points);
      if (!pts) continue;
      clean = (externalized && externalized.has(id))
        ? { blobRef: id, meta: pickAllowedMeta(entry.meta, null, false) }
        : { pointsPacked: packPoints(pts), meta: pickAllowedMeta(entry.meta, null, false) };
    } else {
      continue;
    }
    if (typeof entry.ts === 'number' && Number.isFinite(entry.ts) && entry.ts >= 0) {
      clean.ts = Math.min(entry.ts, maxAllowedTs);
    }
    if (typeof entry.metaTs === 'number' && Number.isFinite(entry.metaTs) && entry.metaTs >= 0) {
      clean.metaTs = Math.min(entry.metaTs, maxAllowedTs);
    }
    live[id] = clean;
  }
  const tombstones = {};
  for (const [id, ts] of Object.entries((base && base.tombstones) || {})) {
    if (isValidEntityId(id) && typeof ts === 'number' && Number.isFinite(ts) && ts >= 0) {
      tombstones[id] = Math.min(ts, maxAllowedTs);
    }
  }
  const rawBaseTs = (base && typeof base.lastCompactedTs === 'number' && Number.isFinite(base.lastCompactedTs) && base.lastCompactedTs >= 0)
    ? base.lastCompactedTs
    : 0;
  let maxTs = Math.min(rawBaseTs, maxAllowedTs);
  const validOps = [];
  for (const rawOp of (ops || [])) {
    const clean = validateOp(rawOp, nowMs);
    if (!clean) continue;
    if (hasCutoff && clean.ts > cutoff) continue;
    validOps.push(clean);
  }
  const sorted = validOps.sort(replayOrder);
  for (const op of sorted) {
    if (op.ts > maxTs) maxTs = op.ts;
    switch (op.op) {
      case 'add-hike': {
        const d = op.data;
        if (externalized && externalized.has(op.entityId)) {
          live[op.entityId] = {
            blobRef: op.entityId,
            meta: pickAllowedMeta(d.meta, null, false),
            ts: op.ts,
            metaTs: op.ts,
          };
        } else {
          const pointsPacked = d.pointsPacked
            ? d.pointsPacked
            : packPoints(d.points);
          live[op.entityId] = {
            pointsPacked,
            meta: pickAllowedMeta(d.meta, null, false),
            ts: op.ts,
            metaTs: op.ts,
          };
        }
        delete tombstones[op.entityId];
        break;
      }
      case 'update-hike': {
        if (Object.hasOwn(live, op.entityId)) {
          const prev = live[op.entityId];
          const nextMetaTs = Math.max(prev.metaTs || prev.ts || 0, op.ts || 0);
          live[op.entityId] = {
            ...prev,
            meta: pickAllowedMeta(op.data.meta, prev.meta, true),
            metaTs: nextMetaTs,
          };
        }
        break;
      }
      case 'delete-hike': {
        delete live[op.entityId];
        tombstones[op.entityId] = op.ts;
        break;
      }
      default:
        break;
    }
  }
  return { version: 1, lastCompactedTs: maxTs, live, tombstones };
}

// Our own repeated update-hike ops touching the *same field set* on the same
// hike: only the last survives replay, so the earlier ones are pure storage
// waste. Returns the key they collapse on, or null when the op must be kept.
export function updateCollapseKey(op, deviceId) {
  if (!op || op.op !== 'update-hike' || !isValidEntityId(op.entityId)) return null;
  if (deviceId !== undefined && op.deviceId !== deviceId) return null;
  const keys = Object.keys(op.data?.meta || {}).sort().join(',');
  return keys ? `${op.entityId}:${keys}` : null;
}

export function collapseOwnUpdates(opsList, deviceId) {
  if (!Array.isArray(opsList)) return [];
  const kept = new Map();
  const out = [];
  for (const op of opsList) {
    const key = (deviceId !== undefined ? (deviceId !== null && op?.deviceId === deviceId) : true)
      ? updateCollapseKey(op, deviceId)
      : null;
    if (!key) {
      out.push(op);
      continue;
    }
    const existing = kept.get(key);
    if (!existing || replayOrder(existing, op) < 0) kept.set(key, op);
  }
  return [...out, ...kept.values()];
}

export function minimalOpsForStorage(opsList, deviceId) {
  if (!Array.isArray(opsList)) return [];
  const keptAddDel = new Map(); // `${op}:${entityId}` → chosen op
  const rest = [];
  for (const op of opsList) {
    if (!op || !isValidEntityId(op.entityId)) continue;
    if (deviceId && op.deviceId === deviceId) {
      rest.push(op);
      continue;
    }
    if (op.op === 'add-hike' || op.op === 'delete-hike') {
      const key = `${op.op}:${op.entityId}`;
      const existing = keptAddDel.get(key);
      const prefer = !existing || replayOrder(existing, op) < 0;
      if (prefer) keptAddDel.set(key, op);
      continue;
    }
    rest.push(op);
  }
  return [...keptAddDel.values(), ...collapseOwnUpdates(rest, deviceId)].sort(replayOrder);
}

export function normalizeCoords(coordsObjArray) {
  if (!Array.isArray(coordsObjArray)) return [];
  const out = [];
  const limit = Math.min(coordsObjArray.length, MAX_POINTS_PER_HIKE);
  for (let i = 0; i < limit; i++) {
    const c = coordsObjArray[i];
    if (!c || typeof c.lat !== 'number' || !Number.isFinite(c.lat) || c.lat < -90 || c.lat > 90) continue;
    if (typeof c.lon !== 'number' || !Number.isFinite(c.lon) || c.lon < -180 || c.lon > 180) continue;
    out.push([
      +(c.lat.toFixed(5)),
      +(c.lon.toFixed(5)),
      Number.isFinite(c.ele) ? Math.round(c.ele) : 0,
    ]);
  }
  return out;
}

export function denormalizeCoords(pairs) {
  if (!Array.isArray(pairs)) return [];
  const out = [];
  const limit = Math.min(pairs.length, MAX_POINTS_PER_HIKE);
  for (let i = 0; i < limit; i++) {
    const c = pairs[i];
    if (!Array.isArray(c) || c.length < 2) continue;
    const lat = c[0];
    const lon = c[1];
    if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) continue;
    if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) continue;
    const ele = (typeof c[2] === 'number' && Number.isFinite(c[2])) ? c[2] : 0;
    out.push({ lat, lon, ele });
  }
  return out;
}

// Stable, content-addressed ID for a hike. Two uploads of the same GPX produce
// the same hikeId → importer skips the re-upload without creating an op.
export async function computeHikeId(coordsObjArray) {
  const normalized = normalizeCoords(coordsObjArray);
  const bytes = new TextEncoder().encode(JSON.stringify(normalized));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

// Flatten a snapshot live entry or op payload into the { id, name, date,
// dateMs, distKm, elevGain, snapped, notes, coords } shape that the render layer
// expects. `pointsOrPacked` may be a `pointsPacked` object (unpacked directly in
// one pass via `unpackPointsToCoords`), a flat `[[lat, lon, ele], …]` array, or
// null when reusing cached coords. Optional `existingCoordsMap` reuses
// already-decoded `{lat,lon,ele}` arrays for `id` so metadata edits / deletes
// don't re-unpack immutable tracks.
export function hydrateHike(id, pointsOrPacked, meta = {}, existingCoordsMap = null) {
  const m = pickAllowedMeta(meta, null, false);
  const name = typeof m.name === 'string' ? m.name : '';
  const date = typeof m.date === 'string' ? m.date : '';
  const t = date ? Date.parse(date) : NaN;
  const distKm = (typeof m.distKm === 'number' && Number.isFinite(m.distKm) && m.distKm >= 0) ? m.distKm : 0;
  const elevGain = (typeof m.elevGain === 'number' && Number.isFinite(m.elevGain) && m.elevGain >= 0) ? m.elevGain : 0;
  const isPacked = isPackedObject(pointsOrPacked);
  let coords = null;
  if (existingCoordsMap) {
    const cached = existingCoordsMap instanceof Map
      ? existingCoordsMap.get(id)
      : (Object.hasOwn(existingCoordsMap, id) ? existingCoordsMap[id] : null);
    if (Array.isArray(cached) && cached.length > 0) {
      const ptsLen = isPacked
        ? packedPointsLength(pointsOrPacked)
        : (Array.isArray(pointsOrPacked) ? pointsOrPacked.length : 0);
      if (ptsLen === 0 || cached.length === ptsLen) {
        coords = cached;
      }
    }
  }
  if (!coords) {
    coords = isPacked ? unpackPointsToCoords(pointsOrPacked) : denormalizeCoords(pointsOrPacked || []);
  }
  return {
    id,
    name,
    date,
    dateMs: Number.isNaN(t) ? -Infinity : t,
    distKm,
    elevGain,
    snapped: !!m.snapped,
    notes: typeof m.notes === 'string' ? m.notes : '',
    coords,
  };
}

// Replay ops in ts order into the target hikes array, seeded from the
// snapshot's live map. Supports both `materializeInto(target, snapshot, ops, blobMap)`
// and `materializeInto(target, { snapshot, ops, existingCoords, blobMap, nowMs })`.
export function materializeInto(target, snapshotOrOpts = null, opsArg = [], blobMapArg = null) {
  if (!Array.isArray(target)) return [];
  let snapshot = null;
  let ops = [];
  let existingCoords = null;
  let blobMap = null;
  let nowMs = Date.now();
  if (
    snapshotOrOpts &&
    typeof snapshotOrOpts === 'object' &&
    !Array.isArray(snapshotOrOpts) &&
    ('snapshot' in snapshotOrOpts || 'ops' in snapshotOrOpts || 'existingCoords' in snapshotOrOpts || 'blobMap' in snapshotOrOpts || 'nowMs' in snapshotOrOpts) &&
    !('live' in snapshotOrOpts) &&
    !('lastCompactedTs' in snapshotOrOpts)
  ) {
    snapshot = snapshotOrOpts.snapshot || null;
    ops = Array.isArray(snapshotOrOpts.ops) ? snapshotOrOpts.ops : [];
    existingCoords = snapshotOrOpts.existingCoords || null;
    blobMap = snapshotOrOpts.blobMap || null;
    if (typeof snapshotOrOpts.nowMs === 'number' && Number.isFinite(snapshotOrOpts.nowMs)) {
      nowMs = snapshotOrOpts.nowMs;
    }
  } else {
    snapshot = snapshotOrOpts;
    ops = Array.isArray(opsArg) ? opsArg : [];
    blobMap = blobMapArg || null;
  }

  const coordsMap = new Map();
  if (existingCoords instanceof Map) {
    for (const [k, v] of existingCoords.entries()) {
      if (isValidEntityId(k) && Array.isArray(v) && v.length > 0) coordsMap.set(k, v);
    }
  } else if (existingCoords && typeof existingCoords === 'object') {
    for (const [k, v] of Object.entries(existingCoords)) {
      if (isValidEntityId(k) && Array.isArray(v) && v.length > 0) coordsMap.set(k, v);
    }
  }
  for (const h of target) {
    if (h && isValidEntityId(h.id) && Array.isArray(h.coords) && h.coords.length > 0) {
      if (!coordsMap.has(h.id)) coordsMap.set(h.id, h.coords);
    }
  }

  const byId = new Map();
  const entityTs = new Map();
  const maxAllowedTs = nowMs + MAX_FUTURE_SKEW_MS;
  const live = (snapshot && snapshot.live && typeof snapshot.live === 'object' && !Array.isArray(snapshot.live))
    ? snapshot.live
    : {};
  const tomb = (snapshot && snapshot.tombstones && typeof snapshot.tombstones === 'object' && !Array.isArray(snapshot.tombstones))
    ? snapshot.tombstones
    : {};

  for (const [id, rawTombTs] of Object.entries(tomb)) {
    if (!isValidEntityId(id)) continue;
    if (typeof rawTombTs === 'number' && Number.isFinite(rawTombTs) && rawTombTs >= 0) {
      entityTs.set(id, Math.min(rawTombTs, maxAllowedTs));
    }
  }

  for (const [id, state] of Object.entries(live)) {
    if (!isValidEntityId(id) || !state || typeof state !== 'object' || Array.isArray(state)) continue;
    let hasBlobRef = false;
    let resolvedPacked = null;
    let legacyPts = null;
    let expectedLen = -1;

    if (state.pointsPacked !== undefined) {
      if (!isValidPackedPoints(state.pointsPacked)) continue;
      resolvedPacked = state.pointsPacked;
      expectedLen = packedPointsLength(resolvedPacked);
    } else if (typeof state.blobRef === 'string' && isValidEntityId(state.blobRef)) {
      hasBlobRef = true;
      const candidateBlob = getBlobPacked(blobMap, state.blobRef);
      if (candidateBlob && isValidPackedPoints(candidateBlob)) {
        resolvedPacked = candidateBlob;
        expectedLen = packedPointsLength(resolvedPacked);
      }
    } else if (Array.isArray(state.points)) {
      legacyPts = sanitizePointsArray(state.points);
      if (!legacyPts) continue;
      expectedLen = legacyPts.length;
    } else {
      continue;
    }

    const cached = coordsMap.get(id);
    const canReuse = Array.isArray(cached) && cached.length > 0 && (expectedLen < 0 || cached.length === expectedLen);
    let pts;
    if (canReuse) {
      pts = null;
    } else if (resolvedPacked) {
      pts = resolvedPacked;
    } else if (hasBlobRef) {
      pts = [];
    } else {
      pts = legacyPts;
    }
    const hydrated = hydrateHike(id, pts, state.meta || {}, canReuse ? coordsMap : null);
    if (hasBlobRef && !resolvedPacked && hydrated.coords.length === 0) {
      hydrated._blobPending = true;
    } else if (!hasBlobRef && !hydrated.coords.length) {
      continue;
    }
    if (hydrated.coords.length > 0 && !coordsMap.has(id)) {
      coordsMap.set(id, hydrated.coords);
    }
    byId.set(id, hydrated);
    if (typeof state.ts === 'number' && Number.isFinite(state.ts) && state.ts >= 0) {
      entityTs.set(id, Math.max(entityTs.get(id) || 0, Math.min(state.ts, maxAllowedTs)));
    }
  }

  const validOps = [];
  for (const rawOp of ops) {
    const clean = validateOp(rawOp, nowMs);
    if (clean) validOps.push(clean);
  }
  const sorted = validOps.sort(replayOrder);
  for (const op of sorted) {
    const opTs = op.ts;
    const snapTombTs = (Object.hasOwn(tomb, op.entityId) && typeof tomb[op.entityId] === 'number' && Number.isFinite(tomb[op.entityId]) && tomb[op.entityId] >= 0)
      ? Math.min(tomb[op.entityId], maxAllowedTs)
      : -Infinity;
    const snapLiveTs = (Object.hasOwn(live, op.entityId) && typeof live[op.entityId]?.ts === 'number' && Number.isFinite(live[op.entityId].ts) && live[op.entityId].ts >= 0)
      ? Math.min(live[op.entityId].ts, maxAllowedTs)
      : -Infinity;
    if (opTs < snapTombTs || opTs < snapLiveTs) continue;

    if (op.op === 'add-hike') {
      const d = op.data;
      const hasPacked = isPackedObject(d.pointsPacked);
      const expectedLen = hasPacked
        ? packedPointsLength(d.pointsPacked)
        : (Array.isArray(d.points) ? d.points.length : 0);
      const cached = coordsMap.get(op.entityId);
      const canReuse = Array.isArray(cached) && cached.length > 0 && cached.length === expectedLen;
      const pts = canReuse ? null : (hasPacked ? d.pointsPacked : d.points);
      const hydrated = hydrateHike(op.entityId, pts, d.meta, canReuse ? coordsMap : null);
      if (!hydrated.coords.length) continue;
      if (!coordsMap.has(op.entityId)) {
        coordsMap.set(op.entityId, hydrated.coords);
      }
      byId.set(op.entityId, hydrated);
      entityTs.set(op.entityId, opTs);
    } else if (op.op === 'update-hike') {
      const existing = byId.get(op.entityId);
      if (existing && opTs >= (entityTs.get(op.entityId) || 0)) {
        const merged = pickAllowedMeta(op.data.meta, {
          name: existing.name,
          date: existing.date,
          distKm: existing.distKm,
          elevGain: existing.elevGain,
          snapped: existing.snapped,
          notes: existing.notes,
        }, true);
        existing.name = typeof merged.name === 'string' ? merged.name : '';
        existing.date = typeof merged.date === 'string' ? merged.date : '';
        existing.dateMs = existing.date ? (Date.parse(existing.date) || 0) : 0;
        existing.distKm = typeof merged.distKm === 'number' ? merged.distKm : existing.distKm;
        existing.elevGain = typeof merged.elevGain === 'number' ? merged.elevGain : existing.elevGain;
        existing.snapped = !!merged.snapped;
        existing.notes = typeof merged.notes === 'string' ? merged.notes : '';
      }
    } else if (op.op === 'delete-hike') {
      byId.delete(op.entityId);
      entityTs.set(op.entityId, opTs);
    }
  }

  target.length = 0;
  for (const h of byId.values()) target.push(h);
  for (const h of target) {
    const t = h.date ? Date.parse(h.date) : NaN;
    h.dateMs = Number.isNaN(t) ? -Infinity : t;
  }
  target.sort((a, b) => (b.dateMs === a.dateMs ? 0 : (b.dateMs > a.dateMs ? 1 : -1)));
  return target;
}

/**
 * Computes a deterministic sync-state signature over (snapshotRev, snapSha,
 * lastCompactedTs, sorted opIds) so no-op sync pulls can skip persistence,
 * re-materialization, map re-renders, and tile-prefetch scheduling.
 */
export function computeSyncStateSig(snap, opList, snapshotRev = 0, snapSha = '') {
  const snapPart = `${snapshotRev}:${snapSha}:${snap ? (snap.lastCompactedTs || 0) : 0}`;
  const ids = (Array.isArray(opList) ? opList : []).map((o) => o.opId).sort();
  return `${snapPart}|${ids.length}|${ids.join(',')}`;
}

/**
 * Validates incoming merged ops, filters out ops already covered by `snapshot`,
 * and determines whether the resulting sync state differs from `lastAppliedSyncSig`.
 */
export function prepareMergedOps(
  mergedOps,
  snapshot,
  { snapshotRev = 0, snapSha = '', lastAppliedSyncSig = null } = {}
) {
  const validMerged = Array.isArray(mergedOps)
    ? mergedOps.map((o) => validateOp(o)).filter(Boolean)
    : [];
  const filteredOps = snapshot
    ? validMerged.filter((op) => !isOpCoveredBySnapshot(op, snapshot))
    : validMerged;
  const sig = computeSyncStateSig(snapshot, filteredOps, snapshotRev, snapSha);
  return {
    changed: sig !== lastAppliedSyncSig,
    filteredOps,
    sig,
  };
}

