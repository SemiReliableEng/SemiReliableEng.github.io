// IndexedDB persistence and persistent Ridge match/coverage/blob cache for Cairn.
// Pure ESM with injectable `indexedDB` and graceful in-memory fallback when IDB is
// unavailable or open() fails (e.g. restricted private browsing).

export const RIDGE_CACHE_ALGO_VERSION = 1;
export const DEFAULT_DB_NAME = 'cairn-db';
export const DEFAULT_DB_VERSION = 1;

export const STORE_KV = 'kv';
export const STORE_RIDGE_CACHE = 'ridgeCache';
export const STORE_BLOBS = 'blobs';

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

// ── Pure Fingerprint & Match Packing Helpers ──────────────────────────────────

function fnvMixInt32(hash, val) {
  let h = hash;
  h ^= val & 0xFF;
  h = Math.imul(h, FNV_PRIME);
  h ^= (val >>> 8) & 0xFF;
  h = Math.imul(h, FNV_PRIME);
  h ^= (val >>> 16) & 0xFF;
  h = Math.imul(h, FNV_PRIME);
  h ^= (val >>> 24) & 0xFF;
  h = Math.imul(h, FNV_PRIME);
  return h >>> 0;
}

function fnvMixPoint(hash, pt) {
  if (!pt) return hash;
  const lat = Array.isArray(pt) ? pt[0] : pt.lat;
  const lon = Array.isArray(pt) ? pt[1] : (pt.lon !== undefined ? pt.lon : pt.lng);
  const qLat = Number.isFinite(lat) ? (Math.round(lat * 1e7) | 0) : 0;
  const qLon = Number.isFinite(lon) ? (Math.round(lon * 1e7) | 0) : 0;
  let h = fnvMixInt32(hash, qLat);
  h = fnvMixInt32(h, qLon);
  return h;
}

/**
 * Deterministic fast fingerprint for a Ridge Trail geometry array.
 * Incorporates RIDGE_CACHE_ALGO_VERSION, segment count, total vertex count,
 * and an FNV-1a hash over first/mid/last + strided vertex coordinates across
 * all segments so any ridge-trail.json refresh or algo bump invalidates cache.
 * Accepts either `[{lat, lon}][]` or `[lat, lon][][]`.
 */
export function computeRidgeFingerprint(ridgeSegments) {
  if (!Array.isArray(ridgeSegments) || ridgeSegments.length === 0) {
    return `v${RIDGE_CACHE_ALGO_VERSION}:0:0:${FNV_OFFSET_BASIS.toString(16).padStart(8, '0')}`;
  }

  const segCount = ridgeSegments.length;
  let totalVertices = 0;
  let h = fnvMixInt32(FNV_OFFSET_BASIS, RIDGE_CACHE_ALGO_VERSION);
  h = fnvMixInt32(h, segCount);

  for (let s = 0; s < segCount; s++) {
    const seg = ridgeSegments[s];
    const len = Array.isArray(seg) ? seg.length : 0;
    totalVertices += len;
    h = fnvMixInt32(h, len);
    if (len === 0) continue;

    // Always sample first, middle, and last vertices of every segment
    h = fnvMixPoint(h, seg[0]);
    h = fnvMixPoint(h, seg[len >>> 1]);
    h = fnvMixPoint(h, seg[len - 1]);

    // Stride across the segment (stride = 1 for segments <= 4096 vertices so every
    // vertex in ridge-trail.json is covered in <1 ms, bounded for huge inputs)
    const step = len > 4096 ? (len >> 11) : 1;
    for (let i = 0; i < len; i += step) {
      h = fnvMixPoint(h, seg[i]);
    }
  }

  const hex = (h >>> 0).toString(16).padStart(8, '0');
  return `v${RIDGE_CACHE_ALGO_VERSION}:${segCount}:${totalVertices}:${hex}`;
}

/**
 * Pack a matchHikeToRidge() result `{ matched, runs, projs, stats }` into a
 * compact structured-clone-friendly TypedArray bundle for IndexedDB & Workers.
 * Uses Float64Array for `arc` so buildSnappedView() produces bit-identical output.
 */
export function packMatchForCache(match) {
  if (!match || typeof match !== 'object') {
    return {
      matched: new Uint8Array(0),
      segIdx: new Int16Array(0),
      arc: new Float64Array(0),
      d: new Float32Array(0),
      runs: [],
      stats: {},
    };
  }

  // Guard if caller passes an already-packed object
  if (match.segIdx instanceof Int16Array && !Array.isArray(match.projs)) {
    const srcDist = match.d || match.distM;
    return {
      matched: match.matched instanceof Uint8Array ? new Uint8Array(match.matched) : new Uint8Array(match.segIdx.length),
      segIdx: new Int16Array(match.segIdx),
      arc: match.arc instanceof Float64Array ? new Float64Array(match.arc) : new Float64Array(match.arc || match.segIdx.length),
      d: srcDist instanceof Float32Array ? new Float32Array(srcDist) : new Float32Array(srcDist || match.segIdx.length),
      runs: Array.isArray(match.runs)
        ? match.runs.map((r) => ({ start: r.start, end: r.end, onRidge: !!r.onRidge }))
        : [],
      stats: match.stats && typeof match.stats === 'object' ? { ...match.stats } : {},
    };
  }

  const srcMatched = match.matched;
  const srcProjs = match.projs;
  const n = srcMatched ? srcMatched.length : (srcProjs ? srcProjs.length : 0);

  const matched = new Uint8Array(n);
  const segIdx = new Int16Array(n);
  const arc = new Float64Array(n);
  const d = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    matched[i] = srcMatched && srcMatched[i] ? 1 : 0;
    const pr = srcProjs ? srcProjs[i] : null;
    if (pr && typeof pr.segIdx === 'number' && pr.segIdx >= 0) {
      segIdx[i] = pr.segIdx;
      arc[i] = Number.isFinite(pr.arc) ? pr.arc : 0;
      const dist = Number.isFinite(pr.d)
        ? pr.d
        : (Number.isFinite(pr.distM) ? pr.distM : 0);
      d[i] = dist;
    } else {
      segIdx[i] = -1;
      arc[i] = 0;
      d[i] = 0;
    }
  }

  const runs = Array.isArray(match.runs)
    ? match.runs.map((r) => ({ start: r.start, end: r.end, onRidge: !!r.onRidge }))
    : [];
  const stats = match.stats && typeof match.stats === 'object' ? { ...match.stats } : {};

  return { matched, segIdx, arc, d, runs, stats };
}

/**
 * Reconstruct `{ projs, matched, runs, stats }` from a packed match object.
 */
export function unpackMatchFromCache(packed) {
  if (!packed || typeof packed !== 'object') return null;

  const srcMatched = packed.matched;
  const srcSegIdx = packed.segIdx;
  const srcArc = packed.arc;
  const srcDist = packed.d || packed.distM;
  const srcLat = packed.lat;
  const srcLon = packed.lon;
  const n = srcMatched ? srcMatched.length : (srcSegIdx ? srcSegIdx.length : 0);

  const matched = new Array(n);
  const projs = new Array(n);

  for (let i = 0; i < n; i++) {
    matched[i] = Boolean(srcMatched && srcMatched[i]);
    const si = srcSegIdx ? srcSegIdx[i] : -1;
    if (si >= 0) {
      const pr = {
        segIdx: si,
        arc: srcArc ? srcArc[i] : 0,
        d: srcDist ? srcDist[i] : 0,
      };
      if (srcLat && srcLon) {
        pr.lat = srcLat[i];
        pr.lon = srcLon[i];
      }
      projs[i] = pr;
    } else {
      projs[i] = null;
    }
  }

  const runs = Array.isArray(packed.runs)
    ? packed.runs.map((r) => ({ onRidge: !!r.onRidge, start: r.start, end: r.end }))
    : [];
  const stats = packed.stats && typeof packed.stats === 'object' ? { ...packed.stats } : {};

  return { projs, matched, runs, stats };
}

// ── Internal IDB & Coalescing Helpers ─────────────────────────────────────────

function hasStore(db, name) {
  const names = db?.objectStoreNames;
  if (!names) return false;
  if (typeof names.contains === 'function') return names.contains(name);
  if (typeof names.has === 'function') return names.has(name);
  if (typeof names.includes === 'function') return names.includes(name);
  return false;
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

function toUint32ArrayOrNull(val) {
  if (val == null) return null;
  if (val instanceof Uint32Array) return val;
  if (ArrayBuffer.isView(val) || Array.isArray(val)) return new Uint32Array(val);
  return null;
}

function normalizeBlobEntries(entries) {
  const out = [];
  if (!entries) return out;
  if (entries instanceof Map) {
    for (const [blobRef, pointsPacked] of entries.entries()) {
      if (typeof blobRef === 'string' && blobRef) out.push({ blobRef, pointsPacked });
    }
  } else if (Array.isArray(entries)) {
    for (const item of entries) {
      if (Array.isArray(item) && typeof item[0] === 'string' && item[0]) {
        out.push({ blobRef: item[0], pointsPacked: item[1] });
      } else if (item && typeof item === 'object' && typeof item.blobRef === 'string' && item.blobRef) {
        out.push({ blobRef: item.blobRef, pointsPacked: item.pointsPacked });
      }
    }
  } else if (typeof entries === 'object') {
    for (const [blobRef, pointsPacked] of Object.entries(entries)) {
      if (typeof blobRef === 'string' && blobRef) out.push({ blobRef, pointsPacked });
    }
  }
  return out;
}

function createCoalescingWriter(writeFn) {
  let inFlight = null;
  let pending = false;
  let pendingValue = undefined;
  let pendingResolvers = [];
  let barrierDepth = 0;

  async function pump() {
    while (pending && barrierDepth === 0) {
      const value = pendingValue;
      const resolvers = pendingResolvers;
      pending = false;
      pendingValue = undefined;
      pendingResolvers = [];

      let ok = false;
      try {
        ok = await writeFn(value);
      } catch {
        ok = false;
      }
      for (let i = 0; i < resolvers.length; i++) {
        resolvers[i](ok);
      }
    }
    inFlight = null;
  }

  function kick() {
    if (!inFlight && pending && barrierDepth === 0) {
      inFlight = pump();
    }
  }

  return {
    enqueue(value) {
      return new Promise((resolve) => {
        pending = true;
        pendingValue = value;
        pendingResolvers.push(resolve);
        kick();
      });
    },
    async acquireBarrier() {
      barrierDepth++;
      if (pending) {
        const resolvers = pendingResolvers;
        pending = false;
        pendingValue = undefined;
        pendingResolvers = [];
        for (let i = 0; i < resolvers.length; i++) {
          resolvers[i](false);
        }
      }
      if (inFlight) {
        await inFlight;
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        barrierDepth = Math.max(0, barrierDepth - 1);
        kick();
      };
    },
  };
}

function resolveEmptySnapshot(emptySnapshot) {
  if (typeof emptySnapshot === 'function') return emptySnapshot();
  if (emptySnapshot !== undefined) return emptySnapshot;
  return null;
}

function safeReadLegacy(legacyStorage, key) {
  if (!legacyStorage || typeof legacyStorage.getItem !== 'function') return null;
  try {
    return legacyStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeRemoveLegacy(legacyStorage, key) {
  if (!legacyStorage || typeof legacyStorage.removeItem !== 'function') return;
  try {
    legacyStorage.removeItem(key);
  } catch {
    // Ignore storage removal errors
  }
}

function safeParseJson(raw) {
  if (typeof raw !== 'string' || !raw) return { ok: false, value: null };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, value: null };
  }
}

// ── Storage Factory ───────────────────────────────────────────────────────────

export function createCairnStorage({
  idb = globalThis.indexedDB,
  dbName = DEFAULT_DB_NAME,
  dbVersion = DEFAULT_DB_VERSION,
} = {}) {
  let db = null;
  let openPromise = null;
  let fallbackActive = !(idb && typeof idb.open === 'function');

  // In-memory fallback stores used when IndexedDB is unavailable or open() fails
  const memKv = new Map();
  const memRidgeCache = new Map();
  const memBlobs = new Map();

  function open() {
    if (db) return Promise.resolve(true);
    if (openPromise) return openPromise;

    if (!idb || typeof idb.open !== 'function') {
      fallbackActive = true;
      openPromise = Promise.resolve(false);
      return openPromise;
    }

    openPromise = new Promise((resolve) => {
      let req;
      try {
        req = idb.open(dbName, dbVersion);
      } catch {
        db = null;
        fallbackActive = true;
        resolve(false);
        return;
      }

      if (!req) {
        db = null;
        fallbackActive = true;
        resolve(false);
        return;
      }

      req.onupgradeneeded = (ev) => {
        const upgradeDb = ev?.target?.result || req.result;
        if (!upgradeDb) return;
        if (!hasStore(upgradeDb, STORE_KV)) {
          upgradeDb.createObjectStore(STORE_KV);
        }
        if (!hasStore(upgradeDb, STORE_RIDGE_CACHE)) {
          upgradeDb.createObjectStore(STORE_RIDGE_CACHE, { keyPath: 'hikeId' });
        }
        if (!hasStore(upgradeDb, STORE_BLOBS)) {
          upgradeDb.createObjectStore(STORE_BLOBS, { keyPath: 'blobRef' });
        }
      };

      let settled = false;
      const settle = (ok) => {
        if (settled) return false;
        settled = true;
        resolve(ok);
        return true;
      };

      req.onsuccess = (ev) => {
        const opened = ev?.target?.result || req.result;
        if (settled) {
          try { opened?.close?.(); } catch {}
          return;
        }
        if (!opened) {
          db = null;
          fallbackActive = true;
          settle(false);
          return;
        }
        db = opened;
        fallbackActive = false;
        db.onversionchange = () => {
          try { db?.close?.(); } catch {}
          db = null;
          openPromise = null;
        };
        settle(true);
      };

      req.onerror = () => {
        if (settled) return;
        db = null;
        fallbackActive = true;
        settle(false);
      };

      req.onblocked = () => {
        if (settled) return;
        db = null;
        fallbackActive = true;
        settle(false);
      };
    });

    return openPromise;
  }

  async function writeKvEntry(key, value) {
    const active = await open();
    if (!active || !db) {
      if (value == null) memKv.delete(key);
      else memKv.set(key, value);
      return true;
    }
    try {
      const tx = db.transaction([STORE_KV], 'readwrite');
      const store = tx.objectStore(STORE_KV);
      if (value == null) store.delete(key);
      else store.put(value, key);
      await txDone(tx);
      return true;
    } catch {
      return false;
    }
  }

  const snapshotWriter = createCoalescingWriter((snap) => writeKvEntry('snapshot', snap));
  const opsWriter = createCoalescingWriter((ops) => writeKvEntry('ops', Array.isArray(ops) ? ops : []));

  function saveSnapshot(snapshot) {
    return snapshotWriter.enqueue(snapshot == null ? null : snapshot);
  }

  function saveOps(ops) {
    // Shallow-copy the array at call time so synchronous caller mutations don't race
    const copy = Array.isArray(ops) ? ops.slice() : [];
    return opsWriter.enqueue(copy);
  }

  async function loadInitialState({
    legacyStorage,
    snapshotKey = 'cairn_snapshot',
    opsKey = 'cairn_ops',
    emptySnapshot,
  } = {}) {
    const active = await open();
    const blobs = new Map();
    let storedSnap = undefined;
    let storedOps = undefined;

    if (active && db) {
      try {
        const tx = db.transaction([STORE_KV, STORE_BLOBS], 'readonly');
        const kvStore = tx.objectStore(STORE_KV);
        const blobStore = tx.objectStore(STORE_BLOBS);
        const snapReq = kvStore.get('snapshot');
        const opsReq = kvStore.get('ops');
        const blobsReq = blobStore.getAll();
        const [snapVal, opsVal, blobRecords] = await Promise.all([
          reqToPromise(snapReq),
          reqToPromise(opsReq),
          reqToPromise(blobsReq),
          txDone(tx),
        ]);
        storedSnap = snapVal;
        storedOps = opsVal;
        if (Array.isArray(blobRecords)) {
          for (let i = 0; i < blobRecords.length; i++) {
            const rec = blobRecords[i];
            if (rec && typeof rec.blobRef === 'string') {
              blobs.set(rec.blobRef, rec.pointsPacked);
            }
          }
        }
      } catch {
        storedSnap = undefined;
        storedOps = undefined;
      }
    } else {
      storedSnap = memKv.get('snapshot');
      storedOps = memKv.get('ops');
      for (const [k, v] of memBlobs.entries()) {
        blobs.set(k, v);
      }
    }

    const hasIdbData = storedSnap !== undefined || storedOps !== undefined;
    let migrated = false;

    if (!hasIdbData && legacyStorage) {
      const rawSnap = safeReadLegacy(legacyStorage, snapshotKey);
      const rawOps = safeReadLegacy(legacyStorage, opsKey);

      if (rawSnap !== null || rawOps !== null) {
        const snapParsed = safeParseJson(rawSnap);
        const opsParsed = safeParseJson(rawOps);
        const parsedSnap = (snapParsed.ok && snapParsed.value && typeof snapParsed.value === 'object')
          ? snapParsed.value
          : null;
        const parsedOps = (opsParsed.ok && Array.isArray(opsParsed.value))
          ? opsParsed.value
          : [];
        const hasValidLegacy = (rawSnap !== null && snapParsed.ok) || (rawOps !== null && opsParsed.ok);

        if (active && db && hasValidLegacy) {
          try {
            const tx = db.transaction([STORE_KV], 'readwrite');
            const kvStore = tx.objectStore(STORE_KV);
            if (parsedSnap !== null) {
              kvStore.put(parsedSnap, 'snapshot');
            }
            kvStore.put(parsedOps, 'ops');
            kvStore.put({ schemaVersion: dbVersion, migratedAt: Date.now() }, 'meta');
            // Commit MUST succeed before removing legacy keys (zero data loss)
            await txDone(tx);
            safeRemoveLegacy(legacyStorage, snapshotKey);
            safeRemoveLegacy(legacyStorage, opsKey);
            migrated = true;
          } catch {
            // Preserve legacyStorage keys when IDB commit fails
            migrated = false;
          }
        } else if (!active && hasValidLegacy) {
          // Fallback mode: keep legacyStorage keys intact, mirror into memory
          if (parsedSnap !== null) memKv.set('snapshot', parsedSnap);
          memKv.set('ops', parsedOps);
        }

        return {
          snapshot: parsedSnap !== null ? parsedSnap : resolveEmptySnapshot(emptySnapshot),
          ops: parsedOps,
          blobs,
          migrated,
          usingFallback: fallbackActive,
        };
      }
    }

    return {
      snapshot: storedSnap !== undefined && storedSnap !== null
        ? storedSnap
        : resolveEmptySnapshot(emptySnapshot),
      ops: Array.isArray(storedOps) ? storedOps : [],
      blobs,
      migrated,
      usingFallback: fallbackActive,
    };
  }

  async function getAllRidgeCache(fingerprint) {
    const out = new Map();
    if (!fingerprint || typeof fingerprint !== 'string') return out;
    const active = await open();

    let records = [];
    if (active && db) {
      try {
        const tx = db.transaction([STORE_RIDGE_CACHE], 'readonly');
        const store = tx.objectStore(STORE_RIDGE_CACHE);
        const req = store.getAll();
        const [all] = await Promise.all([reqToPromise(req), txDone(tx)]);
        if (Array.isArray(all)) records = all;
      } catch {
        return out;
      }
    } else {
      records = Array.from(memRidgeCache.values());
    }

    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (!rec || rec.fingerprint !== fingerprint || typeof rec.hikeId !== 'string') continue;
      out.set(rec.hikeId, {
        match: rec.matchPacked ? unpackMatchFromCache(rec.matchPacked) : null,
        coveredRaw: toUint32ArrayOrNull(rec.coveredRaw),
        coveredSnapped: toUint32ArrayOrNull(rec.coveredSnapped),
      });
    }
    return out;
  }

  async function putRidgeCacheEntry(hikeId, fingerprint, entry = {}) {
    if (typeof hikeId !== 'string' || !hikeId || typeof fingerprint !== 'string' || !fingerprint) {
      return false;
    }
    const { match, matchPacked, coveredRaw, coveredSnapped } = entry || {};
    const packedInput = matchPacked !== undefined
      ? matchPacked
      : (match !== undefined ? (match ? packMatchForCache(match) : null) : undefined);

    const buildRecord = (existing) => {
      const sameFp = existing && existing.fingerprint === fingerprint;
      return {
        hikeId,
        fingerprint,
        matchPacked: packedInput !== undefined
          ? packedInput
          : (sameFp ? existing.matchPacked : null),
        coveredRaw: coveredRaw !== undefined
          ? toUint32ArrayOrNull(coveredRaw)
          : (sameFp ? existing.coveredRaw : null),
        coveredSnapped: coveredSnapped !== undefined
          ? toUint32ArrayOrNull(coveredSnapped)
          : (sameFp ? existing.coveredSnapped : null),
      };
    };

    const needsMerge = packedInput === undefined || coveredRaw === undefined || coveredSnapped === undefined;
    const active = await open();

    if (!active || !db) {
      const existing = needsMerge ? memRidgeCache.get(hikeId) : null;
      memRidgeCache.set(hikeId, buildRecord(existing));
      return true;
    }

    try {
      const tx = db.transaction([STORE_RIDGE_CACHE], 'readwrite');
      const store = tx.objectStore(STORE_RIDGE_CACHE);
      if (needsMerge) {
        const getReq = store.get(hikeId);
        getReq.onsuccess = () => {
          store.put(buildRecord(getReq.result));
        };
      } else {
        store.put(buildRecord(null));
      }
      await txDone(tx);
      return true;
    } catch {
      return false;
    }
  }

  async function pruneRidgeCache(validHikeIdsSet) {
    const valid = validHikeIdsSet instanceof Set
      ? validHikeIdsSet
      : new Set(validHikeIdsSet || []);
    const active = await open();

    if (!active || !db) {
      let deleted = 0;
      for (const id of Array.from(memRidgeCache.keys())) {
        if (!valid.has(id)) {
          memRidgeCache.delete(id);
          deleted++;
        }
      }
      return deleted;
    }

    try {
      const tx = db.transaction([STORE_RIDGE_CACHE], 'readwrite');
      const store = tx.objectStore(STORE_RIDGE_CACHE);
      let deleted = 0;
      const listReq = typeof store.getAllKeys === 'function' ? store.getAllKeys() : store.getAll();
      listReq.onsuccess = () => {
        const items = listReq.result || [];
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const key = typeof item === 'string' ? item : item?.hikeId;
          if (typeof key === 'string' && !valid.has(key)) {
            store.delete(key);
            deleted++;
          }
        }
      };
      await txDone(tx);
      return deleted;
    } catch {
      return 0;
    }
  }

  async function getBlob(blobRef) {
    if (typeof blobRef !== 'string' || !blobRef) return null;
    const active = await open();
    if (!active || !db) {
      return memBlobs.has(blobRef) ? memBlobs.get(blobRef) : null;
    }
    try {
      const tx = db.transaction([STORE_BLOBS], 'readonly');
      const store = tx.objectStore(STORE_BLOBS);
      const req = store.get(blobRef);
      const [rec] = await Promise.all([reqToPromise(req), txDone(tx)]);
      return rec ? rec.pointsPacked : null;
    } catch {
      return null;
    }
  }

  async function getBlobs(refs) {
    const out = new Map();
    const uniqueRefs = [];
    const seen = new Set();
    for (const ref of refs || []) {
      if (typeof ref === 'string' && ref && !seen.has(ref)) {
        seen.add(ref);
        uniqueRefs.push(ref);
      }
    }
    if (!uniqueRefs.length) return out;

    const active = await open();
    if (!active || !db) {
      for (let i = 0; i < uniqueRefs.length; i++) {
        const ref = uniqueRefs[i];
        if (memBlobs.has(ref)) out.set(ref, memBlobs.get(ref));
      }
      return out;
    }

    try {
      const tx = db.transaction([STORE_BLOBS], 'readonly');
      const store = tx.objectStore(STORE_BLOBS);
      const reqPromises = uniqueRefs.map((ref) => reqToPromise(store.get(ref)));
      const [results] = await Promise.all([Promise.all(reqPromises), txDone(tx)]);
      for (let i = 0; i < uniqueRefs.length; i++) {
        const rec = results[i];
        if (rec && rec.pointsPacked !== undefined) {
          out.set(uniqueRefs[i], rec.pointsPacked);
        }
      }
      return out;
    } catch {
      return out;
    }
  }

  async function getAllBlobs() {
    const out = new Map();
    const active = await open();
    if (!active || !db) {
      for (const [k, v] of memBlobs.entries()) out.set(k, v);
      return out;
    }
    try {
      const tx = db.transaction([STORE_BLOBS], 'readonly');
      const store = tx.objectStore(STORE_BLOBS);
      const req = store.getAll();
      const [records] = await Promise.all([reqToPromise(req), txDone(tx)]);
      if (Array.isArray(records)) {
        for (let i = 0; i < records.length; i++) {
          const rec = records[i];
          if (rec && typeof rec.blobRef === 'string') {
            out.set(rec.blobRef, rec.pointsPacked);
          }
        }
      }
      return out;
    } catch {
      return out;
    }
  }

  async function putBlob(blobRef, pointsPacked) {
    if (typeof blobRef !== 'string' || !blobRef) return false;
    const active = await open();
    if (!active || !db) {
      memBlobs.set(blobRef, pointsPacked);
      return true;
    }
    try {
      const tx = db.transaction([STORE_BLOBS], 'readwrite');
      const store = tx.objectStore(STORE_BLOBS);
      store.put({ blobRef, pointsPacked });
      await txDone(tx);
      return true;
    } catch {
      return false;
    }
  }

  async function putBlobs(entries) {
    const list = normalizeBlobEntries(entries);
    if (!list.length) return true;
    const active = await open();
    if (!active || !db) {
      for (let i = 0; i < list.length; i++) {
        memBlobs.set(list[i].blobRef, list[i].pointsPacked);
      }
      return true;
    }
    try {
      const tx = db.transaction([STORE_BLOBS], 'readwrite');
      const store = tx.objectStore(STORE_BLOBS);
      for (let i = 0; i < list.length; i++) {
        store.put(list[i]);
      }
      await txDone(tx);
      return true;
    } catch {
      return false;
    }
  }

  async function deleteBlobs(refs) {
    const uniqueRefs = [];
    const seen = new Set();
    for (const ref of refs || []) {
      if (typeof ref === 'string' && ref && !seen.has(ref)) {
        seen.add(ref);
        uniqueRefs.push(ref);
      }
    }
    if (!uniqueRefs.length) return true;

    const active = await open();
    if (!active || !db) {
      for (let i = 0; i < uniqueRefs.length; i++) {
        memBlobs.delete(uniqueRefs[i]);
      }
      return true;
    }
    try {
      const tx = db.transaction([STORE_BLOBS], 'readwrite');
      const store = tx.objectStore(STORE_BLOBS);
      for (let i = 0; i < uniqueRefs.length; i++) {
        store.delete(uniqueRefs[i]);
      }
      await txDone(tx);
      return true;
    } catch {
      return false;
    }
  }

  async function clearCaches() {
    const active = await open();
    if (!active || !db) {
      memRidgeCache.clear();
      memBlobs.clear();
      return true;
    }
    try {
      const tx = db.transaction([STORE_RIDGE_CACHE, STORE_BLOBS], 'readwrite');
      tx.objectStore(STORE_RIDGE_CACHE).clear();
      tx.objectStore(STORE_BLOBS).clear();
      await txDone(tx);
      return true;
    } catch {
      return false;
    }
  }

  async function clearAll() {
    const [releaseSnapshot, releaseOps] = await Promise.all([
      snapshotWriter.acquireBarrier(),
      opsWriter.acquireBarrier(),
    ]);
    try {
      const active = await open();
      if (!active || !db) {
        memKv.clear();
        memRidgeCache.clear();
        memBlobs.clear();
        return true;
      }
      try {
        const tx = db.transaction([STORE_KV, STORE_RIDGE_CACHE, STORE_BLOBS], 'readwrite');
        tx.objectStore(STORE_KV).clear();
        tx.objectStore(STORE_RIDGE_CACHE).clear();
        tx.objectStore(STORE_BLOBS).clear();
        await txDone(tx);
        return true;
      } catch {
        return false;
      }
    } finally {
      releaseSnapshot();
      releaseOps();
    }
  }

  function close() {
    if (db) {
      try { db.close(); } catch {}
    }
    db = null;
    openPromise = null;
  }

  return {
    get usingFallback() {
      return fallbackActive;
    },
    open,
    loadInitialState,
    saveSnapshot,
    saveOps,
    getAllRidgeCache,
    putRidgeCacheEntry,
    pruneRidgeCache,
    getBlob,
    getBlobs,
    getAllBlobs,
    putBlob,
    putBlobs,
    deleteBlobs,
    clearCaches,
    clearAll,
    close,
  };
}
