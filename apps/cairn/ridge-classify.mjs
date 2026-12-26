/**
 * Cairn Ridge Trail classification & worker orchestration controller —
 * encapsulates snapped-view geometry resolution, main-thread cached matching,
 * zero-copy Float64Array Web Worker dispatch (`./ridge-worker.mjs`), epoch
 * cancellation, and ~8 ms rAF main-thread fallback when Worker is unavailable.
 *
 * Zero top-level browser side effects: Worker, location, rAF, and performance
 * are only accessed inside exported factory methods.
 */
import {
  buildRidgeArcs,
  buildRidgeEdgeIndex,
  matchHikeToRidge,
  buildSnappedView,
} from './geo.mjs';
import {
  packMatchForCache,
  unpackMatchFromCache,
} from './storage.mjs';
import { packCoordsBuffer } from './ridge-worker.mjs';

const EMPTY_MATCH = Object.freeze({
  projs: [],
  matched: [],
  runs: [],
  stats: Object.freeze({
    anchors: 0,
    anchoredM: 0,
    grownM: 0,
    bridgedM: 0,
    spikes: 0,
    matchedM: 0,
    totalM: 0,
  }),
});

export function createRidgeClassifier(deps) {
  const {
    map,
    getHikes,
    getRidgeSegments,
    getRidgeFingerprint = () => null,
    isRidgeVisible,
    isRidgeFilterOn = () => false,
    ensureRidgeData,
    getSelectedHikeId = () => null,
    ridgeRunsCache,
    snappedCache,
    hikeCoveredSamplesCache,
    hikeLayerMap,
    trackLodCache,
    cairnStorage,
    syncHikeMapLayers = () => {},
    bringBundleOverlayToFront = () => {},
    invalidateCoverageSig = () => {},
    recomputeCoverage = () => {},
    updateSidebar = () => {},
    createWorker = () => new Worker('./ridge-worker.mjs', { type: 'module' }),
    cancelRaf = (id) => cancelAnimationFrame(id),
    requestRaf = (fn) => requestAnimationFrame(fn),
    nowMs = () => performance.now(),
  } = deps;

  let ridgeEdgeIndex = null;
  let ridgeArcs = null;

  let ridgeWorker = null;
  let ridgeWorkerReady = false;
  let ridgeWorkerFailed = false;
  let ridgeWorkerInitPromise = null;
  let ridgeWorkerReqSeq = 0;
  const ridgeWorkerPending = new Map(); // reqId -> { type, epoch, resolve, reject }

  let ridgeClassifyEpoch = 0;
  let ridgeClassifyRaf = 0;

  function snappedView(h) {
    if (!h?.coords?.length) return { coords: [], runs: [] };
    let v = snappedCache.get(h.id);
    if (!v) {
      const segs = getRidgeSegments();
      if (!ridgeArcs) ridgeArcs = buildRidgeArcs(segs);
      snappedCache.set(h.id, v = buildSnappedView(h, classifyHikeAgainstRidge(h), segs, ridgeArcs));
    }
    return v;
  }

  // The geometry every consumer should read: snapped when the hike's toggle is
  // on, raw otherwise. Coverage, rendering and stats all go through this so
  // they can never disagree about which version of a track they are looking at.
  function hikePoints(h) {
    if (!h?.coords?.length) return [];
    return h.snapped && ensureRidgeData() ? snappedView(h).coords : h.coords;
  }

  // Match result for a hike: { projs, matched, runs, stats }. Cached by hike id —
  // the id is content-addressed over the coords and the ridge data is static, so
  // an entry can never go stale, only orphaned, which renderAll() prunes.
  function classifyHikeAgainstRidge(h) {
    if (!h?.coords?.length) {
      return {
        projs: [],
        matched: [],
        runs: [],
        stats: { ...EMPTY_MATCH.stats },
      };
    }
    const cached = ridgeRunsCache.get(h.id);
    if (cached) {
      if (h._onRidge === undefined) h._onRidge = cached.runs.some((r) => r.onRidge);
      return cached;
    }
    const segs = getRidgeSegments();
    if (!ridgeEdgeIndex) ridgeEdgeIndex = buildRidgeEdgeIndex(segs);
    if (!ridgeArcs) ridgeArcs = buildRidgeArcs(segs);
    const match = matchHikeToRidge(h.coords, ridgeEdgeIndex, ridgeArcs, segs);
    ridgeRunsCache.set(h.id, match);
    h._onRidge = match.runs.some((r) => r.onRidge);
    const fp = getRidgeFingerprint();
    if (fp && cairnStorage) {
      cairnStorage.putRidgeCacheEntry(h.id, fp, { matchPacked: packMatchForCache(match) }).catch(() => {});
    }
    return match;
  }

  function canUseRidgeWorker() {
    return !ridgeWorkerFailed &&
      typeof Worker !== 'undefined' &&
      typeof location !== 'undefined' &&
      location.protocol !== 'file:';
  }

  function failRidgeWorker(err) {
    ridgeWorkerFailed = true;
    ridgeWorkerReady = false;
    ridgeWorkerInitPromise = null;
    if (ridgeWorker) {
      try { ridgeWorker.terminate(); } catch {}
      ridgeWorker = null;
    }
    for (const pending of ridgeWorkerPending.values()) {
      pending.reject(err || new Error('Ridge worker failed'));
    }
    ridgeWorkerPending.clear();
  }

  function ensureRidgeWorker() {
    if (!canUseRidgeWorker() || !ensureRidgeData()) return Promise.resolve(null);
    if (ridgeWorkerReady && ridgeWorker) return Promise.resolve(ridgeWorker);
    if (ridgeWorkerInitPromise) return ridgeWorkerInitPromise;

    ridgeWorkerInitPromise = new Promise((resolve) => {
      let worker;
      try {
        worker = createWorker();
      } catch (err) {
        failRidgeWorker(err);
        resolve(null);
        return;
      }
      ridgeWorker = worker;
      const initReqId = ++ridgeWorkerReqSeq;
      ridgeWorkerPending.set(initReqId, {
        type: 'init',
        epoch: -1,
        resolve: () => {
          ridgeWorkerReady = true;
          resolve(worker);
        },
        reject: () => {
          resolve(null);
        },
      });

      worker.onmessage = (ev) => {
        const msg = ev?.data;
        if (!msg || typeof msg !== 'object') return;
        const pending = ridgeWorkerPending.get(msg.reqId);
        if (!pending) return;
        ridgeWorkerPending.delete(msg.reqId);
        if (msg.type === 'error') {
          const err = new Error(msg.message || 'Ridge worker error');
          if (pending.type === 'init') failRidgeWorker(err);
          pending.reject(err);
          return;
        }
        pending.resolve(msg);
      };

      worker.onerror = (err) => {
        failRidgeWorker(err instanceof Error ? err : new Error('Ridge worker error'));
      };
      worker.onmessageerror = () => {
        failRidgeWorker(new Error('Ridge worker message error'));
      };

      try {
        worker.postMessage({ type: 'init', reqId: initReqId, ridgeSegments: getRidgeSegments() });
      } catch (err) {
        failRidgeWorker(err);
        resolve(null);
      }
    });

    return ridgeWorkerInitPromise;
  }

  function classifyHikeInWorker(worker, h, epoch) {
    return new Promise((resolve, reject) => {
      if (epoch !== ridgeClassifyEpoch || !worker || !ridgeWorkerReady) {
        resolve(null);
        return;
      }
      const reqId = ++ridgeWorkerReqSeq;
      ridgeWorkerPending.set(reqId, { type: 'classify', epoch, resolve, reject });
      try {
        const coordsBuf = packCoordsBuffer(h.coords);
        worker.postMessage(
          { type: 'classify', reqId, id: h.id, coordsBuf, snapped: !!h.snapped },
          [coordsBuf.buffer]
        );
      } catch (err) {
        ridgeWorkerPending.delete(reqId);
        reject(err);
      }
    });
  }

  function cancelRidgeClassification() {
    ridgeClassifyEpoch++;
    if (ridgeClassifyRaf) {
      cancelRaf(ridgeClassifyRaf);
      ridgeClassifyRaf = 0;
    }
    for (const [reqId, pending] of ridgeWorkerPending.entries()) {
      if (pending.type === 'classify') {
        ridgeWorkerPending.delete(reqId);
        pending.resolve(null);
      }
    }
  }

  function hikeBboxIntersectsView(h, b) {
    const lod = trackLodCache?.get(h.coords);
    if (lod && lod.bounds) {
      const [[minLat, minLon], [maxLat, maxLon]] = lod.bounds;
      return !(maxLat < b.getSouth() || minLat > b.getNorth() || maxLon < b.getWest() || minLon > b.getEast());
    }
    const p0 = h.coords?.[0];
    return p0 ? b.contains([p0.lat, p0.lon]) : false;
  }

  function scheduleRidgeClassification() {
    cancelRidgeClassification();
    if (!isRidgeVisible() || !ensureRidgeData()) return;

    const hikes = getHikes();
    const selectedHikeId = getSelectedHikeId();
    const viewBounds = map.getBounds();
    const priority = (h) => {
      if (h.id === selectedHikeId) return 0;
      if (hikeBboxIntersectsView(h, viewBounds)) return 1;
      if (h.snapped) return 2;
      return 3;
    };
    const unclassifiedQueue = [];
    for (let i = 0; i < hikes.length; i++) {
      const h = hikes[i];
      if (!h.coords || !h.coords.length) continue;
      if (ridgeRunsCache.has(h.id)) {
        syncHikeMapLayers(h, true);
      } else {
        unclassifiedQueue.push({ id: h.id, prio: priority(h) });
      }
    }
    if (selectedHikeId) {
      const selBundle = hikeLayerMap.get(selectedHikeId);
      if (selBundle) bringBundleOverlayToFront(selBundle, true);
    }
    if (!unclassifiedQueue.length) return;

    unclassifiedQueue.sort((a, b) => a.prio - b.prio);
    const unclassifiedIds = unclassifiedQueue.map((item) => item.id);
    const epoch = ridgeClassifyEpoch;

    const startMainThreadFallback = (startIdx) => {
      if (epoch !== ridgeClassifyEpoch || !isRidgeVisible() || !ensureRidgeData()) return;
      let idx = startIdx;
      const step = () => {
        ridgeClassifyRaf = 0;
        if (epoch !== ridgeClassifyEpoch || !isRidgeVisible() || !ensureRidgeData()) return;
        const deadline = nowMs() + 8;
        let processed = 0;
        const curHikes = getHikes();
        while (idx < unclassifiedIds.length) {
          const id = unclassifiedIds[idx++];
          if (!hikeLayerMap.has(id)) continue; // deleted while queued
          const h = curHikes.find((x) => x.id === id);
          if (!h || !h.coords?.length) continue;
          if (!ridgeRunsCache.has(id)) {
            classifyHikeAgainstRidge(h);
          }
          syncHikeMapLayers(h);
          processed++;
          if (processed >= 1 && nowMs() >= deadline) break;
        }
        if (idx < unclassifiedIds.length) {
          ridgeClassifyRaf = requestRaf(step);
        } else {
          invalidateCoverageSig();
          recomputeCoverage();
          if (isRidgeFilterOn()) updateSidebar();
        }
      };
      ridgeClassifyRaf = requestRaf(step);
    };

    if (!canUseRidgeWorker()) {
      startMainThreadFallback(0);
      return;
    }

    (async () => {
      const worker = await ensureRidgeWorker();
      if (epoch !== ridgeClassifyEpoch || !isRidgeVisible() || !ensureRidgeData()) return;
      if (!worker) {
        startMainThreadFallback(0);
        return;
      }
      let idx = 0;
      while (idx < unclassifiedIds.length) {
        if (epoch !== ridgeClassifyEpoch || !isRidgeVisible() || !ensureRidgeData()) return;
        const id = unclassifiedIds[idx];
        if (!hikeLayerMap.has(id)) { idx++; continue; }
        const h = getHikes().find((x) => x.id === id);
        if (!h || !h.coords?.length) { idx++; continue; }
        if (ridgeRunsCache.has(id)) {
          syncHikeMapLayers(h, true);
          idx++;
          continue;
        }
        let res;
        try {
          res = await classifyHikeInWorker(worker, h, epoch);
        } catch {
          startMainThreadFallback(idx);
          return;
        }
        idx++;
        if (epoch !== ridgeClassifyEpoch || !isRidgeVisible()) return;
        if (!res || res.type !== 'classified') continue;
        const liveHike = getHikes().find((x) => x.id === id);
        if (!liveHike || !liveHike.coords?.length) continue;
        const match = unpackMatchFromCache(res.matchPacked);
        if (!match) continue;
        ridgeRunsCache.set(id, match);
        liveHike._onRidge = match.runs.some((r) => r.onRidge);
        const snapped = !!liveHike.snapped;
        const hasSnappedCov = Boolean(snapped && res.coveredSnapped);
        const covIndices = hasSnappedCov ? res.coveredSnapped : res.coveredRaw;
        if (covIndices) {
          hikeCoveredSamplesCache.set(id, {
            snapped: hasSnappedCov,
            indices: covIndices,
            coveredRaw: res.coveredRaw || null,
            coveredSnapped: res.coveredSnapped || null,
          });
        }
        const fp = getRidgeFingerprint();
        if (fp && cairnStorage) {
          const cacheEntry = {
            matchPacked: res.matchPacked,
            coveredRaw: res.coveredRaw || null,
          };
          if (res.coveredSnapped) cacheEntry.coveredSnapped = res.coveredSnapped;
          cairnStorage.putRidgeCacheEntry(id, fp, cacheEntry).catch(() => {});
        }
        syncHikeMapLayers(liveHike, true);
        const selId = getSelectedHikeId();
        if (selId) {
          const selBundle = hikeLayerMap.get(selId);
          if (selBundle) bringBundleOverlayToFront(selBundle, true);
        }
      }
      if (epoch !== ridgeClassifyEpoch || !isRidgeVisible()) return;
      invalidateCoverageSig();
      recomputeCoverage();
      if (isRidgeFilterOn()) updateSidebar();
    })();
  }

  return {
    snappedView,
    hikePoints,
    classifyHikeAgainstRidge,
    canUseRidgeWorker,
    ensureRidgeWorker,
    classifyHikeInWorker,
    cancelRidgeClassification,
    scheduleRidgeClassification,
    _internals: {
      getEpoch: () => ridgeClassifyEpoch,
      getPendingSize: () => ridgeWorkerPending.size,
      isWorkerReady: () => ridgeWorkerReady,
      setWorkerReadyForTest: (ready) => { ridgeWorkerReady = ready; },
    },
  };
}
