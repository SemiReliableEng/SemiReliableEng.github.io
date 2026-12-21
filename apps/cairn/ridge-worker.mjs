// Dedicated module Web Worker for Cairn Bay Area Ridge Trail classification,
// snapping, and coverage computation. Keeps heavy spatial-grid matching off
// the UI thread with zero-copy ArrayBuffer transfers (see AGENTS.md §4.7).

import {
  buildRidgeEdgeIndex,
  buildRidgeArcs,
  buildRidgeCoverageSamples,
  buildRidgeSampleIndex,
  matchHikeToRidge,
  computeHikeCoveredSamples,
  buildSnappedView,
} from './geo.mjs';

/**
 * Pack an array of `{ lat, lon, ele }` (or `[lat, lon, ele]`) points into a
 * contiguous Float64Array of length `3 * n` (`[lat0, lon0, ele0, ...]`) suitable
 * for zero-copy transfer to the worker.
 */
export function packCoordsBuffer(coords) {
  const n = Array.isArray(coords) ? coords.length : 0;
  const buf = new Float64Array(n * 3);
  for (let i = 0, o = 0; i < n; i++, o += 3) {
    const p = coords[i];
    if (Array.isArray(p)) {
      buf[o] = p[0];
      buf[o + 1] = p[1];
      buf[o + 2] = p[2] ?? 0;
    } else {
      buf[o] = p.lat;
      buf[o + 1] = p.lon;
      buf[o + 2] = p.ele ?? 0;
    }
  }
  return buf;
}

/**
 * Reconstruct `[{ lat, lon, ele }]` coords from a transferred `Float64Array`
 * (or `ArrayBuffer`) of length `3 * n`.
 */
export function unpackCoordsBuffer(coordsBuf) {
  let arr;
  if (coordsBuf instanceof Float64Array) {
    arr = coordsBuf;
  } else if (coordsBuf instanceof ArrayBuffer) {
    if (coordsBuf.byteLength % 24 !== 0) {
      throw new Error('coordsBuf byteLength must be a multiple of 24');
    }
    arr = new Float64Array(coordsBuf);
  } else {
    throw new Error('coordsBuf must be a Float64Array or ArrayBuffer');
  }
  if (arr.length % 3 !== 0) {
    throw new Error('coordsBuf length must be a multiple of 3');
  }
  const n = arr.length / 3;
  const coords = new Array(n);
  for (let i = 0, o = 0; i < n; i++, o += 3) {
    coords[i] = { lat: arr[o], lon: arr[o + 1], ele: arr[o + 2] };
  }
  return coords;
}

/**
 * Pack a `matchHikeToRidge` result (`{ matched, runs, projs, stats }`) into
 * compact TypedArrays aligned with `storage.mjs`'s `ridgeCache` schema so the
 * main thread can both hydrate the match and persist it without re-packing.
 *
 * `arc` uses `Float64Array` so `buildSnappedView()` reproduces bit-identical
 * snapped coordinates and runs across worker/IDB round-trips.
 */
export function packMatch(match) {
  const matchedSrc = match?.matched || [];
  const projsSrc = match?.projs || [];
  const n = matchedSrc.length;

  const matched = new Uint8Array(n);
  const segIdx = new Int16Array(n);
  const arc = new Float64Array(n);
  const d = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    matched[i] = matchedSrc[i] ? 1 : 0;
    const pr = projsSrc[i];
    if (pr && pr.segIdx !== undefined && pr.segIdx !== null && pr.segIdx >= 0) {
      segIdx[i] = pr.segIdx;
      arc[i] = pr.arc;
      d[i] = pr.d ?? pr.distM ?? 0;
    } else {
      segIdx[i] = -1;
      arc[i] = 0;
      d[i] = 0;
    }
  }

  const runs = Array.isArray(match?.runs)
    ? match.runs.map((r) => ({ onRidge: Boolean(r.onRidge), start: r.start, end: r.end }))
    : [];
  const stats = match?.stats
    ? { ...match.stats }
    : { anchors: 0, anchoredM: 0, grownM: 0, bridgedM: 0, spikes: 0, matchedM: 0, totalM: 0 };

  return { matched, segIdx, arc, d, runs, stats };
}

/**
 * Reconstruct `{ projs, matched, runs, stats }` from a `matchPacked` payload.
 */
export function unpackMatch(packed) {
  if (!packed) return null;
  const matchedArr = packed.matched || [];
  const segIdxArr = packed.segIdx || [];
  const arcArr = packed.arc || [];
  const dArr = packed.d || packed.distM || [];
  const latArr = packed.lat || null;
  const lonArr = packed.lon || null;
  const n = matchedArr.length;

  const matched = new Array(n);
  const projs = new Array(n);

  for (let i = 0; i < n; i++) {
    matched[i] = Boolean(matchedArr[i]);
    const si = segIdxArr[i];
    if (si !== undefined && si >= 0) {
      const pr = {
        segIdx: si,
        arc: arcArr[i],
        d: dArr[i] ?? 0,
      };
      if (latArr && lonArr) {
        pr.lat = latArr[i];
        pr.lon = lonArr[i];
      }
      projs[i] = pr;
    } else {
      projs[i] = null;
    }
  }

  const runs = Array.isArray(packed.runs)
    ? packed.runs.map((r) => ({ onRidge: Boolean(r.onRidge), start: r.start, end: r.end }))
    : [];
  const stats = packed.stats
    ? { ...packed.stats }
    : { anchors: 0, anchoredM: 0, grownM: 0, bridgedM: 0, spikes: 0, matchedM: 0, totalM: 0 };

  return { projs, matched, runs, stats };
}

function normalizeRidgeSegments(raw) {
  if (!Array.isArray(raw)) {
    throw new Error('init requires ridgeSegments array');
  }
  return raw.map((seg) => {
    if (!Array.isArray(seg)) return [];
    return seg.map((p) => (Array.isArray(p) ? { lat: p[0], lon: p[1] } : { lat: p.lat, lon: p.lon }));
  });
}

/**
 * Pure, testable message handler factory for the Ridge Trail worker.
 *
 * @param {(msg: object, transfer?: ArrayBuffer[]) => void} postMessageFn
 * @returns {(msg: object) => void}
 */
export function createRidgeWorkerHandler(postMessageFn) {
  if (typeof postMessageFn !== 'function') {
    throw new TypeError('postMessageFn must be a function');
  }

  let initialized = false;
  let ridgeSegments = null;
  let ridgeArcs = null;
  let ridgeEdgeIndex = null;
  let ridgeSamples = null;
  let ridgeSampleIndex = null;

  return function handleMessage(msg) {
    const reqId = msg?.reqId;
    const id = msg?.id;

    try {
      if (!msg || typeof msg !== 'object') {
        throw new Error('Invalid worker message');
      }

      switch (msg.type) {
        case 'init': {
          ridgeSegments = normalizeRidgeSegments(msg.ridgeSegments);
          ridgeArcs = buildRidgeArcs(ridgeSegments);
          ridgeEdgeIndex = buildRidgeEdgeIndex(ridgeSegments);
          ridgeSamples = buildRidgeCoverageSamples(ridgeSegments);
          ridgeSampleIndex = buildRidgeSampleIndex(ridgeSamples);
          initialized = true;

          postMessageFn({
            type: 'ready',
            reqId,
            sampleCount: ridgeSamples.count,
            totalKm: ridgeSamples.totalKm,
          });
          return;
        }

        case 'classify': {
          if (!initialized) {
            throw new Error('Ridge worker not initialized');
          }
          const coords = unpackCoordsBuffer(msg.coordsBuf);
          const match = matchHikeToRidge(coords, ridgeEdgeIndex, ridgeArcs, ridgeSegments);
          const coveredRaw = computeHikeCoveredSamples(coords, ridgeSampleIndex, ridgeSamples);

          let coveredSnapped = null;
          if (msg.snapped) {
            const view = buildSnappedView(coords, match, ridgeSegments, ridgeArcs);
            coveredSnapped = computeHikeCoveredSamples(view.coords, ridgeSampleIndex, ridgeSamples);
          }

          const matchPacked = packMatch(match);
          const transfer = [
            matchPacked.matched.buffer,
            matchPacked.segIdx.buffer,
            matchPacked.arc.buffer,
            matchPacked.d.buffer,
            coveredRaw.buffer,
          ];
          if (coveredSnapped) transfer.push(coveredSnapped.buffer);

          postMessageFn(
            {
              type: 'classified',
              reqId,
              id,
              matchPacked,
              coveredRaw,
              coveredSnapped,
            },
            transfer
          );
          return;
        }

        case 'coverage': {
          if (!initialized) {
            throw new Error('Ridge worker not initialized');
          }
          const coords = unpackCoordsBuffer(msg.coordsBuf);
          const covered = computeHikeCoveredSamples(coords, ridgeSampleIndex, ridgeSamples);

          postMessageFn(
            {
              type: 'coverage',
              reqId,
              id,
              snapped: Boolean(msg.snapped),
              covered,
            },
            [covered.buffer]
          );
          return;
        }

        default:
          throw new Error(`Unknown worker message type: ${String(msg.type)}`);
      }
    } catch (err) {
      postMessageFn({
        type: 'error',
        reqId,
        id,
        message: err?.message || String(err),
      });
    }
  };
}

if (
  typeof self !== 'undefined' &&
  typeof WorkerGlobalScope !== 'undefined' &&
  self instanceof WorkerGlobalScope
) {
  const handleMessage = createRidgeWorkerHandler((msg, transfer) => {
    if (transfer && transfer.length) self.postMessage(msg, transfer);
    else self.postMessage(msg);
  });
  self.onmessage = (event) => handleMessage(event.data);
}
