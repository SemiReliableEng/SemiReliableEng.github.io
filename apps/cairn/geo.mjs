// Pure geometry, GPX parsing, popup quadrant placement, Bay Area Ridge Trail
// matching/coverage, and slippy-map tile target math for Cairn.

// ── Constants ────────────────────────────────────────────────────────────────

export const RIDGE_BUCKET = 0.0005;      // ~56 m of latitude, ~44 m of longitude at 37.8°N
export const ANCHOR_SNAP_M = 30;         // tight radius that seeds an anchor
export const ANCHOR_MIN_M = 60;          // minimum seed run length in metres
export const GROW_SNAP_M = 120;          // widened radius once an anchor is vouching
export const GROW_SLACK_PTS = 8;         // bad projections a flood may step over before giving up
export const BACKTRACK_TOL_M = 20;       // tolerance for small arc noise against run direction
export const SPIKE_NEIGHBOR_M = 20;      // neighbor agreement tolerance in spike repair
export const ARC_SLACK_M = 50;           // tolerance when testing arc advance against ground advance
export const BRIDGE_MAX_M = 1000;        // longest ridge gap two anchors may bridge over
export const BRIDGE_DETOUR = 1.6;        // max detour ratio between raw track and ridge gap
export const JUNCTION_M = 60;            // ridge segments this close are treated as joined
export const MIN_RUN_M = 150;            // reference run threshold in metres
export const RIDGE_RUN_MIN_M = 40;       // minimum smoothed run length before collapsing into neighbors
export const COVERAGE_M = 30;            // max distance (m) to credit ridge trail coverage
export const COVERAGE_SAMPLE_M = 25;     // max sub-segment sample spacing (m) for coverage
export const COVERAGE_STEP_KM = 0.025;   // max sub-segment sample spacing (km) for coverage
export const RIDGE_TOTAL_KM = 820.8;     // nominal Bay Area Ridge Trail total length (km)
export const BEAK_INSET = 12;            // popup corner beak inset (px)
export const TILE_PREFETCH_ZOOMS = [10, 11, 12, 13, 14, 15];
export const MAX_GPX_BYTES = 25 * 1024 * 1024;   // 25 MB GPX text size cap
export const MAX_GPX_POINTS = 200_000;           // max trkpt/rtept count per GPX
export const MIN_ELE_M = -500;                   // minimum plausible elevation (m)
export const MAX_ELE_M = 10000;                  // maximum plausible elevation (m)
export const MAX_PROBE_RADIUS = 16;              // max spatial grid bucket probe radius
export const MAX_TILE_TARGETS = 20000;           // max total target tiles from computeTileTargetSet
export const MAX_TILE_STEPS_PER_SEGMENT = 2000;  // max interpolation steps per track segment
export const MAX_HIKE_SPAN_DEG = 5;              // max plausible hike bbox span (deg) for tile prefetch

// ── 1. Distance & Basic Geo Helpers ──────────────────────────────────────────

const DEG_TO_RAD = Math.PI / 180;

function haversineScalars(aLat, aLon, bLat, bLon) {
  const R = 6371;
  const dLat = (bLat - aLat) * DEG_TO_RAD;
  const dLon = (bLon - aLon) * DEG_TO_RAD;
  const x = Math.sin(dLat / 2) ** 2 +
    Math.cos(aLat * DEG_TO_RAD) * Math.cos(bLat * DEG_TO_RAD) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

export function haversine(a, b) {
  return haversineScalars(a.lat, a.lon, b.lat, b.lon);
}

export function distM(a, b) {
  const latM = 111320;
  const lonM = 111320 * Math.cos(a.lat * Math.PI / 180);
  return Math.hypot((b.lat - a.lat) * latM, (b.lon - a.lon) * lonM);
}

// ── 2. Trailing Vehicle Auto-Trim ────────────────────────────────────────────

export function trimTrailingVehicle(pts) {
  const n = Array.isArray(pts) ? pts.length : 0;
  if (n < 15) return { coords: pts || [], trimmedKm: 0 };
  if (!Number.isFinite(pts[0]?.timeMs) || !Number.isFinite(pts[n - 1]?.timeMs)) {
    return { coords: pts, trimmedKm: 0 };
  }

  const V_CAR_MPS = 18.0 / 3.6;                 // 18 km/h = 5.0 m/s (~11.2 mph)
  const V_STATIONARY_MPS = 2.5 / 3.6;           // 2.5 km/h = ~0.694 m/s (~1.5 mph)
  const MAX_START_PROXIMITY_M = 300.0;          // 300 m radius from start
  const MAX_SEARCH_TIME_MS = 3600 * 1000;       // 1 hour
  const MAX_BOARDING_WINDOW_MS = 10 * 60 * 1000;// 10 minutes boarding search window
  const MIN_CAR_DIST_M = 200.0;                 // at least 200 m driving in tail

  // Conservative tail-first fast check before allocating 4 full-length Float64Arrays:
  // smoothedSpeed(i) is a weighted average of stepSpeeds over [i-20, i+20], so it can
  // only reach V_CAR_MPS if at least one raw segment in that window reaches V_CAR_MPS.
  // The main onset loop returns untouched if accumTailDist > 500 m or (tEnd - ti) > 1 h
  // before seeing any car-speed point. If no segment in that tail + 20-pt lookbehind
  // reaches V_CAR_MPS - 1e-6, the full algorithm is provably a no-op.
  const tEnd = pts[n - 1].timeMs;
  const V_CAR_FAST_MPS = V_CAR_MPS - 1e-6;
  let fastTailDist = 0;
  let mayHaveCar = false;
  let stopIdx = 1;
  for (let i = n - 1; i >= 1; i--) {
    const ti = pts[i].timeMs;
    if (Number.isFinite(ti) && (tEnd - ti) > MAX_SEARCH_TIME_MS) {
      stopIdx = i + 1;
      break;
    }
    const d = distM(pts[i - 1], pts[i]);
    const tPrev = pts[i - 1].timeMs;
    const speed = (Number.isFinite(ti) && Number.isFinite(tPrev))
      ? d / Math.max(0.1, (ti - tPrev) / 1000)
      : d;
    if (speed >= V_CAR_FAST_MPS) {
      mayHaveCar = true;
      break;
    }
    fastTailDist += d;
    if (fastTailDist > 501) {
      stopIdx = i;
      break;
    }
  }
  if (!mayHaveCar) {
    const lookLo = Math.max(1, stopIdx - 20);
    for (let i = stopIdx - 1; i >= lookLo; i--) {
      const d = distM(pts[i - 1], pts[i]);
      const ti = pts[i].timeMs;
      const tPrev = pts[i - 1].timeMs;
      const speed = (Number.isFinite(ti) && Number.isFinite(tPrev))
        ? d / Math.max(0.1, (ti - tPrev) / 1000)
        : d;
      if (speed >= V_CAR_FAST_MPS) {
        mayHaveCar = true;
        break;
      }
    }
  }
  if (!mayHaveCar) {
    return { coords: pts, trimmedKm: 0 };
  }

  const stepDists = new Float64Array(n);
  const stepDts = new Float64Array(n);
  const stepSpeeds = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const d = distM(pts[i - 1], pts[i]);
    stepDists[i] = d;
    if (Number.isFinite(pts[i].timeMs) && Number.isFinite(pts[i - 1].timeMs)) {
      const dt = Math.max(0.1, (pts[i].timeMs - pts[i - 1].timeMs) / 1000);
      stepDts[i] = dt;
      stepSpeeds[i] = d / dt;
    } else {
      stepDts[i] = 1.0;
      stepSpeeds[i] = d;
    }
  }

  const smoothedCache = new Float64Array(n).fill(-1);
  function smoothedSpeed(i) {
    if (smoothedCache[i] >= 0) return smoothedCache[i];
    const t0 = pts[i].timeMs;
    if (!Number.isFinite(t0)) {
      smoothedCache[i] = stepSpeeds[i];
      return stepSpeeds[i];
    }
    let wDist = 0;
    let wDt = 0;
    const lo = Math.max(1, i - 20);
    const hi = Math.min(n - 1, i + 20);
    for (let j = lo; j <= hi; j++) {
      const tj = pts[j].timeMs;
      if (Number.isFinite(tj) && Math.abs(tj - t0) <= 7500) {
        wDist += stepDists[j];
        wDt += stepDts[j];
      }
    }
    const s = wDt > 0 ? (wDist / wDt) : stepSpeeds[i];
    smoothedCache[i] = s;
    return s;
  }

  let accumTailDist = 0;
  let highSpeedDist = 0;
  let onsetIdx = -1;

  for (let i = n - 1; i >= 1; i--) {
    const ti = pts[i].timeMs;
    if (Number.isFinite(ti) && (tEnd - ti) > MAX_SEARCH_TIME_MS) break;
    accumTailDist += stepDists[i];
    const speed = smoothedSpeed(i);
    if (speed >= V_CAR_MPS) {
      highSpeedDist += stepDists[i];
      onsetIdx = i;
    } else {
      if (onsetIdx !== -1 && highSpeedDist >= MIN_CAR_DIST_M) {
        break;
      } else if (onsetIdx === -1 && accumTailDist > 500) {
        return { coords: pts, trimmedKm: 0 };
      }
    }
  }

  if (onsetIdx === -1 || highSpeedDist < MIN_CAR_DIST_M) {
    return { coords: pts, trimmedKm: 0 };
  }

  const startPt = pts[0];
  const tOnset = pts[onsetIdx].timeMs;
  const isLoopNearStart = distM(startPt, pts[onsetIdx]) <= 1000;
  let firstDwellIdx = -1;
  let startProxDwellIdx = -1;

  for (let i = onsetIdx; i >= 1; i--) {
    const ti = pts[i].timeMs;
    if (Number.isFinite(ti) && Number.isFinite(tOnset) && (tOnset - ti) > MAX_BOARDING_WINDOW_MS) {
      break;
    }
    const speed = stepSpeeds[i];
    const isStationary = speed <= V_STATIONARY_MPS || smoothedSpeed(i) <= V_STATIONARY_MPS;
    if (isStationary) {
      if (firstDwellIdx === -1) firstDwellIdx = i;
      if (distM(startPt, pts[i]) <= MAX_START_PROXIMITY_M) {
        startProxDwellIdx = i;
        break;
      }
      if (!isLoopNearStart) {
        break;
      }
    }
  }

  const cutIdx = startProxDwellIdx !== -1
    ? startProxDwellIdx
    : (firstDwellIdx !== -1 ? firstDwellIdx : onsetIdx);
  if (cutIdx <= 5 || cutIdx >= n - 1) {
    return { coords: pts, trimmedKm: 0 };
  }

  let trimmedMeters = 0;
  for (let i = cutIdx + 1; i < n; i++) {
    trimmedMeters += stepDists[i];
  }

  return {
    coords: pts.slice(0, cutIdx + 1),
    trimmedKm: trimmedMeters / 1000,
  };
}

// ── 3. GPX Parser ────────────────────────────────────────────────────────────

export function parseGPX(text, filename = '', domParser = null) {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_GPX_BYTES) return null;
  const parser = domParser || (typeof globalThis.DOMParser === 'function' ? new globalThis.DOMParser() : null);
  if (!parser) throw new Error('DOMParser is required to parse GPX');

  const xml = typeof parser.parseFromString === 'function'
    ? parser.parseFromString(text, 'text/xml')
    : parser(text, 'text/xml');
  if (!xml || xml.querySelector?.('parsererror')) return null;

  const nameNode =
    xml.querySelector?.('trk > name') ||
    xml.querySelector?.('metadata > name') ||
    xml.querySelector?.('rte > name') ||
    xml.querySelector?.('trk > name, metadata > name, rte > name, name') ||
    xml.querySelector?.('name');
  const rawName = nameNode?.textContent?.trim() || String(filename || '').replace(/\.gpx$/i, '');
  const name = rawName.slice(0, 200);

  let date = '';
  let dateMs = 0;
  const te = xml.querySelector?.('metadata time') || xml.querySelector?.('time');
  if (te && te.textContent) {
    const d = new Date(te.textContent.trim());
    if (Number.isFinite(d.getTime())) {
      date = d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
      dateMs = new Date(date).getTime() || d.getTime();
    }
  }

  let pts = Array.from(xml.querySelectorAll?.('trkpt') || []);
  if (!pts.length) pts = Array.from(xml.querySelectorAll?.('rtept') || []);
  if (!pts.length || pts.length > MAX_GPX_POINTS) return null;

  const rawCoords = pts.map((p) => {
    const rawLat = parseFloat(p.getAttribute('lat'));
    const rawLon = parseFloat(p.getAttribute('lon'));
    const rawEle = parseFloat(p.querySelector?.('ele')?.textContent);
    const ele = Number.isFinite(rawEle)
      ? Math.max(MIN_ELE_M, Math.min(MAX_ELE_M, rawEle))
      : 0;
    const rawTime = p.querySelector?.('time')?.textContent;
    const parsedTime = rawTime ? new Date(rawTime).getTime() : NaN;
    const timeMs = Number.isFinite(parsedTime) ? parsedTime : null;
    return { lat: rawLat, lon: rawLon, ele, timeMs };
  }).filter((c) =>
    Number.isFinite(c.lat) && Math.abs(c.lat) <= 90 &&
    Number.isFinite(c.lon) && Math.abs(c.lon) <= 180
  );

  if (rawCoords.length < 2) return null;

  const { coords, trimmedKm } = trimTrailingVehicle(rawCoords);
  if (coords.length < 2) return null;

  let distKm = 0;
  for (let i = 1; i < coords.length; i++) {
    distKm += haversine(coords[i - 1], coords[i]);
  }
  let elevGain = 0;
  for (let i = 1; i < coords.length; i++) {
    const d = coords[i].ele - coords[i - 1].ele;
    if (d > 0) elevGain += d;
  }

  if (!Number.isFinite(distKm) || distKm < 0 || !Number.isFinite(elevGain) || elevGain < 0) {
    return null;
  }

  return {
    name,
    date,
    dateMs,
    coords: coords.map((c) => ({ lat: c.lat, lon: c.lon, ele: c.ele })),
    distKm: Math.round(distKm * 10) / 10,
    elevGain: Math.round(elevGain),
    trimmedKm: trimmedKm > 0 ? Math.round(trimmedKm * 10) / 10 : 0,
  };
}

// ── 4. Popup Quadrant & Dynamic Offset Math ──────────────────────────────────

export function getClearestQuadrant(anchorLatLng, coords) {
  if (!coords?.length || !anchorLatLng) return 'ne';
  const isPixel = anchorLatLng.lat === undefined &&
    typeof anchorLatLng.x === 'number' &&
    typeof anchorLatLng.y === 'number';
  const lat0 = isPixel ? 0 : anchorLatLng.lat;
  const lon0 = isPixel ? 0 : (anchorLatLng.lng !== undefined ? anchorLatLng.lng : anchorLatLng.lon);
  const kx = isPixel ? 1 : Math.cos(lat0 * Math.PI / 180) * 111320;
  const ky = isPixel ? 1 : 111320;
  let wNE = 0, wNW = 0, wSE = 0, wSW = 0;

  for (let i = 0; i < coords.length; i++) {
    const c = coords[i];
    if (!c) continue;
    let dx, dy;
    if (isPixel || (c.lat === undefined && typeof c.x === 'number')) {
      dx = c.x - anchorLatLng.x;
      dy = anchorLatLng.y - c.y;
      if (Math.abs(dx) < 1e-7 && Math.abs(dy) < 1e-7) continue;
    } else {
      const cLat = Array.isArray(c) ? c[0] : c.lat;
      const cLon = Array.isArray(c) ? c[1] : (c.lng !== undefined ? c.lng : c.lon);
      const dLat = cLat - lat0;
      const dLon = cLon - lon0;
      if (Math.abs(dLat) < 1e-7 && Math.abs(dLon) < 1e-7) continue;
      dx = dLon * kx;
      dy = dLat * ky;
    }

    const dist = Math.hypot(dx, dy);
    const w = 1.0 / (dist + 50.0);

    if (dy >= 0) {
      if (dx >= 0) wNE += w;
      else wNW += w;
    } else {
      if (dx >= 0) wSE += w;
      else wSW += w;
    }
  }

  const weights = { ne: wNE, nw: wNW, se: wSE, sw: wSW };
  const quadOrder = ['ne', 'nw', 'sw', 'se'];

  let heaviest = 'ne';
  for (const q of quadOrder) {
    if (weights[q] > weights[heaviest]) heaviest = q;
  }
  if (weights[heaviest] === 0) return 'ne';

  const idx = quadOrder.indexOf(heaviest);
  const flank1 = quadOrder[(idx + 3) % 4];
  const flank2 = quadOrder[(idx + 1) % 4];
  const opposite = quadOrder[(idx + 2) % 4];

  if (weights[flank1] < weights[flank2]) {
    return flank1;
  } else if (weights[flank2] < weights[flank1]) {
    return flank2;
  } else {
    return weights[opposite] < weights[flank1] ? opposite : flank1;
  }
}

export function computeDynamicOffset(quad, containerOrW = null, maybeH = undefined) {
  let w = 240;
  let h = 190;
  if (typeof containerOrW === 'number' && Number.isFinite(containerOrW) && containerOrW > 0) {
    w = containerOrW;
    if (typeof maybeH === 'number' && Number.isFinite(maybeH) && maybeH > 0) {
      h = maybeH;
    }
  } else if (containerOrW && typeof containerOrW === 'object') {
    if (containerOrW.offsetWidth) w = containerOrW.offsetWidth;
    else if (containerOrW.width) w = containerOrW.width;
    if (containerOrW.offsetHeight) h = containerOrW.offsetHeight;
    else if (containerOrW.height) h = containerOrW.height;
  }
  // Leaflet positions left = -Math.round(w / 2) + offset.x, so right = left + w = Math.floor(w / 2) + offset.x.
  // Using Math.round for east (ne/se) and Math.floor for west (nw/sw) eliminates the 1px drift on odd widths.
  const eastShift = Math.round(w / 2) + BEAK_INSET;
  const westShift = Math.floor(w / 2) + BEAK_INSET;
  if (quad === 'ne') return [eastShift, -BEAK_INSET];
  if (quad === 'nw') return [-westShift, -BEAK_INSET];
  if (quad === 'se') return [eastShift, h + BEAK_INSET];
  if (quad === 'sw') return [-westShift, h + BEAK_INSET];
  return [0, 0];
}

export function getQuadrantPopupOptions(anchorLatLng, coords, container, baseClass = 'cairn-hike-popup') {
  const quad = getClearestQuadrant(anchorLatLng, coords);
  const offset = computeDynamicOffset(quad, container);
  return {
    quadrant: quad,
    offset,
    className: (baseClass ? baseClass + ' ' : '') + 'cairn-popup-' + quad,
  };
}

// ── 5. Optimized Bay Area Ridge Trail Engine ─────────────────────────────────

let lastRidgeSegments = null;
let lastRidgeArcs = null;

function normalizeSegments(ridgeSegments) {
  if (!Array.isArray(ridgeSegments)) return [];
  if (!ridgeSegments.length) return [];
  const firstPt = ridgeSegments[0]?.[0];
  if (firstPt && !Array.isArray(firstPt) && typeof firstPt.lat === 'number') {
    return ridgeSegments;
  }
  return ridgeSegments.map((seg) =>
    seg.map((p) => (Array.isArray(p) ? { lat: p[0], lon: p[1] } : p))
  );
}

export function buildRidgeArcs(ridgeSegments = lastRidgeSegments) {
  const segs = normalizeSegments(ridgeSegments);
  lastRidgeSegments = segs;
  const arcs = segs.map((seg) => {
    const arc = [0];
    for (let i = 1; i < seg.length; i++) {
      arc[i] = arc[i - 1] + distM(seg[i - 1], seg[i]);
    }
    return arc;
  });
  Object.defineProperty(arcs, '_segments', { value: segs, enumerable: false, configurable: true });
  lastRidgeArcs = arcs;
  return arcs;
}

export const buildRidgeArc = buildRidgeArcs;

export function buildRidgeEdgeIndex(ridgeSegments = lastRidgeSegments) {
  const segs = normalizeSegments(ridgeSegments);
  lastRidgeSegments = segs;
  const grid = new Map();

  let totalEdges = 0;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;

  for (let segIdx = 0; segIdx < segs.length; segIdx++) {
    const seg = segs[segIdx];
    if (seg.length < 2) continue;
    totalEdges += seg.length - 1;
    for (let i = 0; i < seg.length; i++) {
      const p = seg[i];
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }
  }

  const edges = new Array(totalEdges);
  const aLats = new Float64Array(totalEdges);
  const aLons = new Float64Array(totalEdges);
  const dLats = new Float64Array(totalEdges);
  const dLons = new Float64Array(totalEdges);
  const segIdxs = new Int32Array(totalEdges);
  const vis = new Int32Array(totalEdges);

  const bbox = totalEdges > 0 ? { minLat, maxLat, minLon, maxLon } : null;
  let minBLat = 0;
  let maxBLat = -1;
  let minBLon = 0;
  let maxBLon = -1;
  let coarseBits = null;
  let coarseW = 0;

  if (totalEdges > 0) {
    minBLat = Math.round(minLat / RIDGE_BUCKET) - 1;
    maxBLat = Math.round(maxLat / RIDGE_BUCKET) + 1;
    minBLon = Math.round(minLon / RIDGE_BUCKET) - 1;
    maxBLon = Math.round(maxLon / RIDGE_BUCKET) + 1;
    const cH = ((maxBLat - minBLat) >> 2) + 1;
    const cW = ((maxBLon - minBLon) >> 2) + 1;
    if (cH > 0 && cW > 0 && cH * cW <= 2_000_000) {
      coarseW = cW;
      coarseBits = new Uint8Array((cH * cW + 7) >> 3);
    }
  }

  let idx = 0;
  for (let segIdx = 0; segIdx < segs.length; segIdx++) {
    const seg = segs[segIdx];
    for (let i = 1; i < seg.length; i++) {
      const a = seg[i - 1];
      const b = seg[i];
      const dLat = b.lat - a.lat;
      const dLon = b.lon - a.lon;
      edges[idx] = { segIdx, vi: i - 1, a, b };
      aLats[idx] = a.lat;
      aLons[idx] = a.lon;
      dLats[idx] = dLat;
      dLons[idx] = dLon;
      segIdxs[idx] = segIdx;
      vis[idx] = i - 1;

      const span = Math.max(Math.abs(dLat), Math.abs(dLon));
      const steps = Math.max(1, Math.ceil(span / (RIDGE_BUCKET / 2)));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const bLat = Math.round((a.lat + dLat * t) / RIDGE_BUCKET);
        const bLon = Math.round((a.lon + dLon * t) / RIDGE_BUCKET);
        const key = ((bLat & 0xFFFF) << 16) | (bLon & 0xFFFF);
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        if (bucket[bucket.length - 1] !== idx) bucket.push(idx);
        if (coarseBits) {
          const bi = ((bLat - minBLat) >> 2) * coarseW + ((bLon - minBLon) >> 2);
          coarseBits[bi >> 3] |= (1 << (bi & 7));
        }
      }
      idx++;
    }
  }

  return {
    grid,
    edges,
    segments: segs,
    seenStamp: new Uint32Array(totalEdges),
    queryId: 0,
    bbox,
    minBLat,
    maxBLat,
    minBLon,
    maxBLon,
    coarseBits,
    coarseW,
    aLats,
    aLons,
    dLats,
    dLons,
    segIdxs,
    vis,
  };
}

export function projectToSeg(p, a, b) {
  const latM = 111320;
  const lonM = 111320 * Math.cos(p.lat * Math.PI / 180);
  const px = (p.lon - a.lon) * lonM;
  const py = (p.lat - a.lat) * latM;
  const bx = (b.lon - a.lon) * lonM;
  const by = (b.lat - a.lat) * latM;
  const len2 = bx * bx + by * by;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / len2));
  return {
    t,
    d: Math.hypot(px - t * bx, py - t * by),
    lat: a.lat + (b.lat - a.lat) * t,
    lon: a.lon + (b.lon - a.lon) * t,
  };
}

export function projectOntoRidge(p, maxDist, index, arcs = lastRidgeArcs) {
  if (!p || !index || !index.grid || !index.edges) return null;
  const pLat = p.lat;
  const pLon = p.lon;
  if (!Number.isFinite(pLat) || !Number.isFinite(pLon)) return null;

  const latM = 111320;
  const lonM = latM * Math.cos(pLat * Math.PI / 180);

  // Fast coarse bbox early-out (immediately skips grid probe for hikes outside the Bay Area)
  const bbox = index.bbox;
  if (bbox) {
    const latMargin = maxDist / latM + RIDGE_BUCKET * 2;
    if (pLat < bbox.minLat - latMargin || pLat > bbox.maxLat + latMargin) return null;
    const cosRef = Math.max(Math.cos(Math.min(89, Math.max(Math.abs(bbox.minLat), Math.abs(bbox.maxLat))) * Math.PI / 180), 0.01);
    const lonMargin = maxDist / (latM * cosRef) + RIDGE_BUCKET * 2;
    if (pLon < bbox.minLon - lonMargin || pLon > bbox.maxLon + lonMargin) return null;
  } else if (index.edges.length === 0) {
    return null;
  }

  const latMPerBucket = RIDGE_BUCKET * latM;
  const lonMPerBucket = RIDGE_BUCKET * lonM;
  const rLat = Math.min(MAX_PROBE_RADIUS, Math.ceil(maxDist / Math.max(latMPerBucket, 1)) + 1);
  const rLon = Math.min(MAX_PROBE_RADIUS, Math.ceil(maxDist / Math.max(lonMPerBucket, 1)) + 1);
  const bLat = Math.round(pLat / RIDGE_BUCKET);
  const bLon = Math.round(pLon / RIDGE_BUCKET);

  let latLo = bLat - rLat;
  let latHi = bLat + rLat;
  let lonLo = bLon - rLon;
  let lonHi = bLon + rLon;

  const hasBucketBounds = index.minBLat !== undefined && index.maxBLat >= index.minBLat;
  if (hasBucketBounds) {
    if (latHi < index.minBLat || latLo > index.maxBLat ||
        lonHi < index.minBLon || lonLo > index.maxBLon) {
      return null;
    }
    if (latLo < index.minBLat) latLo = index.minBLat;
    if (latHi > index.maxBLat) latHi = index.maxBLat;
    if (lonLo < index.minBLon) lonLo = index.minBLon;
    if (lonHi > index.maxBLon) lonHi = index.maxBLon;
  }

  const coarseBits = index.coarseBits;
  const minBLat = index.minBLat;
  const minBLon = index.minBLon;
  const coarseW = index.coarseW;
  if (coarseBits) {
    const cLatLo = (latLo - minBLat) >> 2;
    const cLatHi = (latHi - minBLat) >> 2;
    const cLonLo = (lonLo - minBLon) >> 2;
    const cLonHi = (lonHi - minBLon) >> 2;
    let anyHit = false;
    outer: for (let cl = cLatLo; cl <= cLatHi; cl++) {
      const row = cl * coarseW;
      for (let cn = cLonLo; cn <= cLonHi; cn++) {
        const bi = row + cn;
        if (coarseBits[bi >> 3] & (1 << (bi & 7))) {
          anyHit = true;
          break outer;
        }
      }
    }
    if (!anyHit) return null;
  }

  let seenStamp = index.seenStamp;
  if (!seenStamp || seenStamp.length < index.edges.length) {
    seenStamp = index.seenStamp = new Uint32Array(index.edges.length);
    index.queryId = 0;
  }
  let queryId = (index.queryId = (index.queryId + 1) | 0);
  if (queryId <= 0) {
    seenStamp.fill(0);
    queryId = index.queryId = 1;
  }

  let bestD2 = maxDist * maxDist;
  let bestEi = -1;
  let bestT = 0;

  const grid = index.grid;
  const aLats = index.aLats;

  if (aLats) {
    const aLons = index.aLons;
    const dLats = index.dLats;
    const dLons = index.dLons;

    for (let curLat = latLo; curLat <= latHi; curLat++) {
      const latPart = (curLat & 0xFFFF) << 16;
      const cRow = coarseBits ? (((curLat - minBLat) >> 2) * coarseW) : 0;
      for (let curLon = lonLo; curLon <= lonHi; curLon++) {
        if (coarseBits) {
          const bi = cRow + ((curLon - minBLon) >> 2);
          if (!(coarseBits[bi >> 3] & (1 << (bi & 7)))) continue;
        }
        const bucket = grid.get(latPart | (curLon & 0xFFFF));
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k++) {
          const ei = bucket[k];
          if (seenStamp[ei] === queryId) continue;
          seenStamp[ei] = queryId;

          const px = (pLon - aLons[ei]) * lonM;
          const py = (pLat - aLats[ei]) * latM;
          const bx = dLons[ei] * lonM;
          const by = dLats[ei] * latM;
          const len2 = bx * bx + by * by;
          const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / len2));
          const dx = px - t * bx;
          const dy = py - t * by;
          const d2 = dx * dx + dy * dy;
          if (d2 > bestD2 || (bestEi !== -1 && d2 >= bestD2)) continue;
          bestD2 = d2;
          bestEi = ei;
          bestT = t;
        }
      }
    }

    if (bestEi === -1) return null;
    const segIdx = index.segIdxs[bestEi];
    const vi = index.vis[bestEi];
    const segArcs = arcs ? arcs[segIdx] : null;
    const edgeLen = segArcs
      ? (segArcs[vi + 1] - segArcs[vi])
      : distM(index.edges[bestEi].a, index.edges[bestEi].b);
    const baseArc = segArcs ? segArcs[vi] : 0;

    return {
      d: Math.sqrt(bestD2),
      segIdx,
      lat: aLats[bestEi] + dLats[bestEi] * bestT,
      lon: aLons[bestEi] + dLons[bestEi] * bestT,
      arc: baseArc + bestT * edgeLen,
    };
  }

  // Fallback for externally constructed index objects without SoA arrays
  const edges = index.edges;
  let bestEdge = null;
  let bestLat = 0;
  let bestLon = 0;

  for (let curLat = latLo; curLat <= latHi; curLat++) {
    const latPart = (curLat & 0xFFFF) << 16;
    for (let curLon = lonLo; curLon <= lonHi; curLon++) {
      const bucket = grid.get(latPart | (curLon & 0xFFFF));
      if (!bucket) continue;
      for (let k = 0; k < bucket.length; k++) {
        const ei = bucket[k];
        if (seenStamp[ei] === queryId) continue;
        seenStamp[ei] = queryId;

        const e = edges[ei];
        const a = e.a;
        const b = e.b;
        const px = (pLon - a.lon) * lonM;
        const py = (pLat - a.lat) * latM;
        const bx = (b.lon - a.lon) * lonM;
        const by = (b.lat - a.lat) * latM;
        const len2 = bx * bx + by * by;
        const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / len2));
        const dx = px - t * bx;
        const dy = py - t * by;
        const d2 = dx * dx + dy * dy;
        if (d2 > bestD2 || (bestEdge !== null && d2 >= bestD2)) continue;
        bestD2 = d2;
        bestEdge = e;
        bestT = t;
        bestLat = a.lat + (b.lat - a.lat) * t;
        bestLon = a.lon + (b.lon - a.lon) * t;
      }
    }
  }

  if (!bestEdge) return null;
  const segArcs = arcs ? arcs[bestEdge.segIdx] : null;
  const edgeLen = segArcs
    ? (segArcs[bestEdge.vi + 1] - segArcs[bestEdge.vi])
    : distM(bestEdge.a, bestEdge.b);
  const baseArc = segArcs ? segArcs[bestEdge.vi] : 0;

  return {
    d: Math.sqrt(bestD2),
    segIdx: bestEdge.segIdx,
    lat: bestLat,
    lon: bestLon,
    arc: baseArc + bestT * edgeLen,
  };
}

const ridgeEdgeIndexCache = new WeakMap();

export function findRidgePathAtPoint(lat, lon, edgeIndex = null, ridgeSegments = null, maxDistM = 60) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(maxDistM) || maxDistM <= 0) {
    return -1;
  }
  let idx = edgeIndex;
  if (!idx || !idx.grid || !idx.edges) {
    if (!Array.isArray(ridgeSegments) || !ridgeSegments.length) return -1;
    idx = ridgeEdgeIndexCache.get(ridgeSegments);
    if (!idx) {
      idx = buildRidgeEdgeIndex(ridgeSegments);
      ridgeEdgeIndexCache.set(ridgeSegments, idx);
    }
  }
  const pr = projectOntoRidge({ lat, lon }, maxDistM, idx, null);
  return pr ? pr.segIdx : -1;
}

export function pointAtArc(segIdx, arc, ridgeSegmentsOrArcs = null, maybeArcs = null) {
  let segs = lastRidgeSegments;
  let arcs = lastRidgeArcs;
  if (maybeArcs) {
    segs = normalizeSegments(ridgeSegmentsOrArcs);
    arcs = maybeArcs;
  } else if (Array.isArray(ridgeSegmentsOrArcs)) {
    if (typeof ridgeSegmentsOrArcs[0]?.[0] === 'number') {
      arcs = ridgeSegmentsOrArcs;
      segs = arcs._segments || lastRidgeSegments;
    } else {
      segs = normalizeSegments(ridgeSegmentsOrArcs);
    }
  }
  const seg = segs[segIdx];
  const a = arcs[segIdx];
  let lo = 0;
  let hi = a.length - 1;
  if (arc <= 0) return { lat: seg[0].lat, lon: seg[0].lon };
  if (arc >= a[hi]) return { lat: seg[hi].lat, lon: seg[hi].lon };
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (a[mid] <= arc) lo = mid;
    else hi = mid;
  }
  const span = a[hi] - a[lo];
  const t = span === 0 ? 0 : (arc - a[lo]) / span;
  return {
    lat: seg[lo].lat + (seg[hi].lat - seg[lo].lat) * t,
    lon: seg[lo].lon + (seg[hi].lon - seg[lo].lon) * t,
  };
}

export function repairArcSpikes(coords, projs) {
  let repaired = 0;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 1; i < projs.length - 1; i++) {
      const a = projs[i - 1];
      const b = projs[i];
      const c = projs[i + 1];
      if (!a || !b || !c) continue;
      if (a.segIdx !== b.segIdx || b.segIdx !== c.segIdx) continue;
      const dBA = Math.abs(b.arc - a.arc);
      const dBC = Math.abs(b.arc - c.arc);
      // Since step = distM(...) + distM(...) + ARC_SLACK_M >= ARC_SLACK_M, skip distM when trivially within slack
      if (dBA <= ARC_SLACK_M || dBC <= ARC_SLACK_M) continue;
      const step = distM(coords[i - 1], coords[i]) + distM(coords[i], coords[i + 1]) + ARC_SLACK_M;
      if (dBA <= step || dBC <= step) continue;
      if (Math.abs(c.arc - a.arc) > Math.max(step, SPIKE_NEIGHBOR_M)) continue;
      b.arc = (a.arc + c.arc) / 2;
      repaired++;
    }
  }
  return repaired;
}

export function seedRuns(projs) {
  const runs = [];
  let cur = null;
  for (let i = 0; i < projs.length; i++) {
    const pr = projs[i];
    if (!pr) {
      cur = null;
      continue;
    }
    if (cur && cur.segIdx === pr.segIdx) {
      const delta = pr.arc - cur.lastArc;
      if (cur.dir === 0) {
        if (delta !== 0) cur.dir = Math.sign(delta);
        cur.end = i;
        cur.lastArc = pr.arc;
        continue;
      }
      if (Math.sign(delta) === cur.dir || Math.abs(delta) < ANCHOR_SNAP_M) {
        cur.end = i;
        cur.lastArc = pr.arc;
        continue;
      }
    }
    cur = {
      segIdx: pr.segIdx,
      start: i,
      end: i,
      dir: 0,
      startArc: pr.arc,
      lastArc: pr.arc,
    };
    runs.push(cur);
  }
  return runs;
}

export function growAnchor(run, coords, projsWide) {
  const dir = run.dir || 1;
  const fits = (pr, from, sense) =>
    pr && pr.segIdx === run.segIdx && (pr.arc - from) * dir * sense > -ANCHOR_SNAP_M;

  let misses = 0;
  for (let i = run.start - 1; i >= 0; i--) {
    const pr = projsWide[i];
    if (fits(pr, run.startArc, -1)) {
      run.start = i;
      run.startArc = pr.arc;
      misses = 0;
    } else if (++misses > GROW_SLACK_PTS) {
      break;
    }
  }
  misses = 0;
  for (let i = run.end + 1; i < coords.length; i++) {
    const pr = projsWide[i];
    if (fits(pr, run.lastArc, 1)) {
      run.end = i;
      run.lastArc = pr.arc;
      misses = 0;
    } else if (++misses > GROW_SLACK_PTS) {
      break;
    }
  }
  return run;
}

export function canBridge(a, b, cum, ridgeSegments = lastRidgeSegments, arcs = lastRidgeArcs) {
  const trackGap = cum[b.start] - cum[a.end];
  if (a.segIdx === b.segIdx) {
    const ridgeGap = Math.abs(b.startArc - a.lastArc);
    if (ridgeGap > BRIDGE_MAX_M) return false;
    return trackGap <= Math.max(BRIDGE_DETOUR * Math.max(ridgeGap, ANCHOR_SNAP_M), 100) &&
      ridgeGap <= Math.max(BRIDGE_DETOUR * Math.max(trackGap, ANCHOR_SNAP_M), 100);
  }

  const segs = ridgeSegments ? normalizeSegments(ridgeSegments) : lastRidgeSegments;
  if (!segs || !segs[a.segIdx] || !segs[b.segIdx]) return false;
  const segA = segs[a.segIdx];
  const segB = segs[b.segIdx];

  const endAIdx = a.dir < 0 ? 0 : segA.length - 1;
  const endBIdx = b.dir < 0 ? segB.length - 1 : 0;
  const endA = segA[endAIdx];
  const endB = segB[endBIdx];
  if (distM(endA, endB) > JUNCTION_M) return false;
  if (trackGap > BRIDGE_MAX_M) return false;

  const resolvedArcs = arcs || lastRidgeArcs;
  const arcsA = resolvedArcs?.[a.segIdx];
  const arcsB = resolvedArcs?.[b.segIdx];
  if (arcsA && arcsB) {
    const endAArc = endAIdx === 0 ? 0 : arcsA[arcsA.length - 1];
    const endBArc = endBIdx === 0 ? 0 : arcsB[arcsB.length - 1];
    const ridgeGap = Math.abs(endAArc - a.lastArc) + Math.abs(b.startArc - endBArc);
    if (ridgeGap > BRIDGE_MAX_M) return false;
    return trackGap <= Math.max(ridgeGap * BRIDGE_DETOUR, 100);
  }

  return trackGap <= BRIDGE_MAX_M;
}

export function smoothRuns(coords, flags, cum = null) {
  if (!coords?.length || !flags?.length) return [];
  if (!cum) {
    cum = [0];
    for (let i = 1; i < coords.length; i++) {
      cum[i] = cum[i - 1] + distM(coords[i - 1], coords[i]);
    }
  }

  let first = { onRidge: flags[0], start: 0, end: 0, prev: null, next: null, dead: false };
  let tail = first;
  const queue = [first];
  for (let i = 1; i < flags.length; i++) {
    if (flags[i] === tail.onRidge) {
      tail.end = i;
      continue;
    }
    tail.next = { onRidge: flags[i], start: i, end: i, prev: tail, next: null, dead: false };
    tail = tail.next;
    queue.push(tail);
  }

  const lenOf = (r) => cum[r.end] - cum[r.start];
  while (queue.length) {
    const r = queue.pop();
    if (r.dead || lenOf(r) >= RIDGE_RUN_MIN_M) continue;
    const p = r.prev;
    const n = r.next;
    if (!p && !n) break;
    const merged = {
      onRidge: (p || n).onRidge,
      start: (p || r).start,
      end: (n || r).end,
      prev: p ? p.prev : null,
      next: n ? n.next : null,
      dead: false,
    };
    r.dead = true;
    if (p) p.dead = true;
    if (n) n.dead = true;
    if (merged.prev) merged.prev.next = merged;
    else first = merged;
    if (merged.next) merged.next.prev = merged;
    queue.push(merged);
  }

  const runs = [];
  for (let node = first; node; node = node.next) {
    runs.push({ onRidge: node.onRidge, start: node.start, end: node.end });
  }
  return runs;
}

export function matchHikeToRidge(coords, index, arcs = lastRidgeArcs, ridgeSegments = null) {
  if (!Array.isArray(coords) || !coords.length) {
    return {
      projs: [],
      matched: [],
      runs: [],
      stats: { anchors: 0, anchoredM: 0, grownM: 0, bridgedM: 0, spikes: 0, matchedM: 0, totalM: 0 },
    };
  }
  const segs = ridgeSegments
    ? normalizeSegments(ridgeSegments)
    : (index?.segments || arcs?._segments || lastRidgeSegments);
  const n = coords.length;
  const cum = new Float64Array(n);
  let minLat = coords[0].lat, maxLat = coords[0].lat;
  let minLon = coords[0].lon, maxLon = coords[0].lon;
  for (let i = 1; i < n; i++) {
    cum[i] = cum[i - 1] + distM(coords[i - 1], coords[i]);
    const lat = coords[i].lat;
    const lon = coords[i].lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }

  const bbox = index?.bbox;
  if (bbox) {
    const latMargin = GROW_SNAP_M / 111320 + RIDGE_BUCKET * 2;
    const cosRef = Math.max(Math.cos(Math.min(89, Math.max(Math.abs(bbox.minLat), Math.abs(bbox.maxLat))) * Math.PI / 180), 0.01);
    const lonMargin = GROW_SNAP_M / (111320 * cosRef) + RIDGE_BUCKET * 2;
    if (
      maxLat < bbox.minLat - latMargin ||
      minLat > bbox.maxLat + latMargin ||
      maxLon < bbox.minLon - lonMargin ||
      minLon > bbox.maxLon + lonMargin
    ) {
      return {
        projs: new Array(coords.length).fill(null),
        matched: new Array(coords.length).fill(false),
        runs: [{ onRidge: false, start: 0, end: coords.length - 1 }],
        stats: {
          anchors: 0,
          anchoredM: 0,
          grownM: 0,
          bridgedM: 0,
          spikes: 0,
          matchedM: 0,
          totalM: cum[cum.length - 1] || 0,
        },
      };
    }
  }

  const projTight = new Array(n);
  const rawTightArcs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const pr = projectOntoRidge(coords[i], ANCHOR_SNAP_M, index, arcs);
    projTight[i] = pr;
    if (pr) rawTightArcs[i] = pr.arc;
  }
  const spikes = repairArcSpikes(coords, projTight);
  const anchors = seedRuns(projTight)
    .filter((r) => cum[r.end] - cum[r.start] >= ANCHOR_MIN_M);
  const anchoredM = anchors.reduce((s, r) => s + (cum[r.end] - cum[r.start]), 0);

  let grownM = 0;
  let bridgedM = 0;
  const matched = new Array(n).fill(false);
  const projs = new Array(n).fill(null);

  if (anchors.length) {
    // Reuse projTight[i] for projWide[i] when non-null: the nearest edge <= ANCHOR_SNAP_M
    // is also the nearest within GROW_SNAP_M. Copy into a fresh object with the pre-repair
    // arc so repairArcSpikes(coords, projWide) does not alias or inherit projTight mutations.
    const projWide = new Array(n);
    for (let i = 0; i < n; i++) {
      const pt = projTight[i];
      if (pt) {
        projWide[i] = {
          d: pt.d,
          segIdx: pt.segIdx,
          lat: pt.lat,
          lon: pt.lon,
          arc: rawTightArcs[i],
        };
      } else {
        projWide[i] = projectOntoRidge(coords[i], GROW_SNAP_M, index, arcs);
      }
    }
    repairArcSpikes(coords, projWide);
    const seeds = anchors.map((r) => ({ start: r.start, end: r.end }));
    for (const r of anchors) growAnchor(r, coords, projWide);

    const reface = (r) => {
      r.dir = Math.sign(r.lastArc - r.startArc) || r.dir || 1;
    };
    anchors.forEach(reface);
    anchors.sort((x, y) => x.start - y.start || x.end - y.end);

    const merged = [anchors[0]];
    for (let i = 1; i < anchors.length; i++) {
      const prev = merged[merged.length - 1];
      const r = anchors[i];
      if (r.start <= prev.end + 1 && r.segIdx === prev.segIdx) {
        if (r.end > prev.end) {
          prev.end = r.end;
          prev.lastArc = r.lastArc;
        }
      } else {
        merged.push(r);
      }
    }
    merged.forEach(reface);

    const grownMask = new Uint8Array(n);
    for (const r of merged) {
      for (let j = r.start; j <= r.end; j++) grownMask[j] = 1;
    }
    for (let i = 0; i < merged.length; i++) {
      const r = merged[i];
      for (let j = r.start; j <= r.end; j++) {
        matched[j] = true;
        const cand = projWide[j] || projTight[j];
        if (cand && cand.segIdx === r.segIdx) {
          projs[j] = cand;
        }
      }
      const next = merged[i + 1];
      if (next && canBridge(r, next, cum, segs, arcs)) {
        for (let j = r.end + 1; j < next.start; j++) matched[j] = true;
      }
    }

    const covered = (mask) => {
      let m = 0;
      for (let i = 1; i < n; i++) {
        if (mask[i - 1] && mask[i]) m += cum[i] - cum[i - 1];
      }
      return m;
    };
    const seedMask = new Uint8Array(n);
    for (const r of seeds) {
      for (let j = r.start; j <= r.end; j++) seedMask[j] = 1;
    }
    grownM = covered(grownMask) - covered(seedMask);
    bridgedM = covered(matched) - covered(grownMask);
  }

  return {
    projs,
    matched,
    runs: smoothRuns(coords, matched, cum),
    stats: {
      anchors: anchors.length,
      anchoredM,
      grownM,
      bridgedM,
      spikes,
      matchedM: anchoredM + grownM + bridgedM,
      totalM: cum[n - 1] || 0,
    },
  };
}

export function ridgePathBetween(segIdx, arcFrom, arcTo, ridgeSegments = lastRidgeSegments, arcs = lastRidgeArcs) {
  const segs = ridgeSegments ? normalizeSegments(ridgeSegments) : lastRidgeSegments;
  const resolvedArcs = arcs || lastRidgeArcs;
  const seg = segs?.[segIdx];
  const a = resolvedArcs?.[segIdx];
  if (!seg || !a) return [];
  const n = Math.min(seg.length, a.length);
  if (!n) return [];
  const lo = Math.min(arcFrom, arcTo);
  const hi = Math.max(arcFrom, arcTo);
  if (!(lo < hi) || hi <= a[0] || lo >= a[n - 1]) return [];

  // First index where a[i] > lo (strict exclusive lower bound)
  let l = 0;
  let r = n;
  while (l < r) {
    const mid = (l + r) >>> 1;
    if (a[mid] <= lo) l = mid + 1;
    else r = mid;
  }
  const start = l;

  // First index where a[i] >= hi (strict exclusive upper bound)
  l = start;
  r = n;
  while (l < r) {
    const mid = (l + r) >>> 1;
    if (a[mid] < hi) l = mid + 1;
    else r = mid;
  }
  const end = l;

  const count = end - start;
  if (count <= 0) return [];
  const out = new Array(count);
  if (arcTo < arcFrom) {
    for (let i = end - 1, j = 0; i >= start; i--, j++) {
      out[j] = { lat: seg[i].lat, lon: seg[i].lon };
    }
  } else {
    for (let i = start, j = 0; i < end; i++, j++) {
      out[j] = { lat: seg[i].lat, lon: seg[i].lon };
    }
  }
  return out;
}

export function buildSnappedView(coordsOrHike, match = null, ridgeSegments = lastRidgeSegments, arcs = lastRidgeArcs) {
  const src = Array.isArray(coordsOrHike) ? coordsOrHike : (coordsOrHike?.coords || []);
  if (!src.length) return { coords: [], runs: [] };

  const segs = ridgeSegments ? normalizeSegments(ridgeSegments) : (arcs?._segments || lastRidgeSegments);
  const resolvedArcs = arcs || lastRidgeArcs;
  const { projs, matched } = match || { projs: [], matched: [] };

  const coords = [];
  const onRidge = [];
  let prev = null;
  const emit = (pt, on) => {
    coords.push(pt);
    onRidge.push(on);
  };

  for (let i = 0; i < src.length; i++) {
    const pr = matched[i] ? projs[i] : null;
    if (pr) {
      if (prev && prev.segIdx === pr.segIdx) {
        for (const v of ridgePathBetween(prev.segIdx, prev.arc, pr.arc, segs, resolvedArcs)) {
          emit({ lat: v.lat, lon: v.lon, ele: src[i].ele }, true);
        }
      } else if (prev && prev.segIdx !== pr.segIdx && segs && resolvedArcs) {
        const segA = segs[prev.segIdx];
        const segB = segs[pr.segIdx];
        const arcsA = resolvedArcs[prev.segIdx];
        const arcsB = resolvedArcs[pr.segIdx];
        if (segA && segB && arcsA && arcsB) {
          let bestDist = Infinity;
          let endAArc = 0;
          let startBArc = 0;
          let endAPt = null;
          let startBPt = null;
          for (const ia of [0, segA.length - 1]) {
            for (const ib of [0, segB.length - 1]) {
              const d = distM(segA[ia], segB[ib]);
              if (d < bestDist) {
                bestDist = d;
                endAArc = ia === 0 ? 0 : arcsA[arcsA.length - 1];
                startBArc = ib === 0 ? 0 : arcsB[arcsB.length - 1];
                endAPt = segA[ia];
                startBPt = segB[ib];
              }
            }
          }
          if (bestDist <= JUNCTION_M) {
            for (const v of ridgePathBetween(prev.segIdx, prev.arc, endAArc, segs, resolvedArcs)) {
              emit({ lat: v.lat, lon: v.lon, ele: src[i].ele }, true);
            }
            if (endAPt) emit({ lat: endAPt.lat, lon: endAPt.lon, ele: src[i].ele }, true);
            if (startBPt && distM(endAPt, startBPt) > 0.5) {
              emit({ lat: startBPt.lat, lon: startBPt.lon, ele: src[i].ele }, true);
            }
            for (const v of ridgePathBetween(pr.segIdx, startBArc, pr.arc, segs, resolvedArcs)) {
              emit({ lat: v.lat, lon: v.lon, ele: src[i].ele }, true);
            }
          }
        }
      }
      const pt = pointAtArc(pr.segIdx, pr.arc, segs, resolvedArcs);
      emit({ lat: pt.lat, lon: pt.lon, ele: src[i].ele }, true);
      prev = { segIdx: pr.segIdx, arc: pr.arc };
    } else if (!matched[i]) {
      emit(src[i], false);
      prev = null;
    }
  }

  if (!coords.length) {
    return {
      coords: src.slice(),
      runs: [{ onRidge: false, start: 0, end: src.length - 1 }],
    };
  }

  const runs = [];
  for (let i = 0; i < onRidge.length; i++) {
    const last = runs[runs.length - 1];
    if (last && last.onRidge === onRidge[i]) last.end = i;
    else runs.push({ onRidge: onRidge[i], start: i, end: i });
  }
  return { coords, runs };
}

// ── Coverage Precomputation & Fast SMI Grid Evaluation ───────────────────────

const coverageSamplesCache = new WeakMap();

export const MIN_UNCOVERED_GAP_KM = 0.15; // ignore <150 m isolated GPS-jitter slivers in uncovered runs
const SECTION_DONE_PCT = 98;

function makeFallbackSections(count) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `sec-${idx}`,
    sectionNumber: idx + 1,
    name: `Ridge Trail Segment ${idx + 1}`,
    region: '',
    county: '',
    trailTypes: ['Primary'],
    restricted: false,
    pathIndices: [idx],
  }));
}

export function parseRidgeData(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.paths)) {
    const paths = raw.paths;
    const sections = Array.isArray(raw.sections) ? raw.sections : [];
    return { version: raw.version || 2, paths, sections };
  }
  if (Array.isArray(raw)) {
    return { version: 1, paths: raw, sections: makeFallbackSections(raw.length) };
  }
  return { version: 2, paths: [], sections: [] };
}

export function formatAllTrailsExploreUrl(bbox, { padRatio = 0.18, minPadDeg = 0.008 } = {}) {
  if (!bbox || !Number.isFinite(bbox.minLat) || !Number.isFinite(bbox.maxLat) ||
      !Number.isFinite(bbox.minLon) || !Number.isFinite(bbox.maxLon)) {
    return 'https://www.alltrails.com/explore';
  }
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const minLat = clamp(bbox.minLat, -90, 90);
  const maxLat = clamp(bbox.maxLat, -90, 90);
  const minLon = clamp(bbox.minLon, -180, 180);
  const maxLon = clamp(bbox.maxLon, -180, 180);
  const safePadRatio = Number.isFinite(padRatio) && padRatio >= 0 ? padRatio : 0.18;
  const safeMinPad = Number.isFinite(minPadDeg) && minPadDeg >= 0 ? minPadDeg : 0.008;
  const latSpan = Math.max(0, maxLat - minLat);
  const lonSpan = Math.max(0, maxLon - minLon);
  const midLat = (minLat + maxLat) / 2;
  const cosLat = Math.max(0.2, Math.cos(midLat * DEG_TO_RAD));
  const latPad = Math.max(safeMinPad, latSpan * safePadRatio);
  const lonPad = Math.max(safeMinPad / cosLat, lonSpan * safePadRatio);
  const n = clamp(maxLat + latPad, -90, 90).toFixed(5);
  const s = clamp(minLat - latPad, -90, 90).toFixed(5);
  const w = clamp(minLon - lonPad, -180, 180).toFixed(5);
  const e = clamp(maxLon + lonPad, -180, 180).toFixed(5);
  return `https://www.alltrails.com/explore?b_tl_lat=${n}&b_tl_lng=${w}&b_br_lat=${s}&b_br_lng=${e}`;
}

export function buildRidgeCoverageSamples(ridgeSegments) {
  if (!Array.isArray(ridgeSegments) || !ridgeSegments.length) {
    return {
      lats: new Float64Array(0),
      lons: new Float64Array(0),
      bLats: new Int32Array(0),
      bLons: new Int32Array(0),
      lonMs: new Float32Array(0),
      pieceKms: new Float32Array(0),
      pathOffsets: new Int32Array(1),
      pathEdgeOffsets: new Int32Array(1),
      edgeSampleOffsets: new Int32Array(1),
      pathTotalKms: new Float64Array(0),
      pathBboxes: new Float64Array(0),
      pathCoords: [],
      count: 0,
      totalKm: 0,
    };
  }

  const BUCKET = RIDGE_BUCKET;
  const numPaths = ridgeSegments.length;
  const pathEdgeOffsets = new Int32Array(numPaths + 1);
  let totalEdges = 0;
  for (let sIdx = 0; sIdx < numPaths; sIdx++) {
    pathEdgeOffsets[sIdx] = totalEdges;
    const seg = ridgeSegments[sIdx];
    if (Array.isArray(seg) && seg.length >= 2) {
      totalEdges += seg.length - 1;
    }
  }
  pathEdgeOffsets[numPaths] = totalEdges;

  const edgeKms = new Float64Array(totalEdges);
  const edgeSampleOffsets = new Int32Array(totalEdges + 1);
  const pathOffsets = new Int32Array(numPaths + 1);
  const pathTotalKms = new Float64Array(numPaths);
  const pathBboxes = new Float64Array(numPaths * 4);
  const pathCoords = new Array(numPaths);
  let totalSamples = 0;
  let edgeIdx = 0;

  for (let sIdx = 0; sIdx < numPaths; sIdx++) {
    pathOffsets[sIdx] = totalSamples;
    const seg = ridgeSegments[sIdx];
    const bOff = sIdx * 4;
    if (!Array.isArray(seg) || seg.length < 2) {
      pathCoords[sIdx] = [];
      pathBboxes[bOff] = NaN;
      pathBboxes[bOff + 1] = NaN;
      pathBboxes[bOff + 2] = NaN;
      pathBboxes[bOff + 3] = NaN;
      continue;
    }

    const isTuple = Array.isArray(seg[0]);
    const coords = isTuple ? seg : new Array(seg.length);
    const raw0 = seg[0];
    let aLat = isTuple ? raw0[0] : raw0.lat;
    let aLon = isTuple ? raw0[1] : raw0.lon;
    if (!isTuple) coords[0] = [aLat, aLon];
    let minLat = aLat;
    let maxLat = aLat;
    let minLon = aLon;
    let maxLon = aLon;

    for (let i = 1; i < seg.length; i++) {
      const rawB = seg[i];
      const bLat = Array.isArray(rawB) ? rawB[0] : rawB.lat;
      const bLon = Array.isArray(rawB) ? rawB[1] : rawB.lon;
      if (!isTuple) coords[i] = [bLat, bLon];
      if (bLat < minLat) minLat = bLat;
      if (bLat > maxLat) maxLat = bLat;
      if (bLon < minLon) minLon = bLon;
      if (bLon > maxLon) maxLon = bLon;

      const edgeKm = haversineScalars(aLat, aLon, bLat, bLon);
      const n = Math.max(1, Math.ceil(edgeKm * 1000 / COVERAGE_SAMPLE_M));
      edgeKms[edgeIdx] = edgeKm;
      edgeSampleOffsets[edgeIdx] = totalSamples;
      edgeIdx++;
      totalSamples += n;
      aLat = bLat;
      aLon = bLon;
    }

    pathCoords[sIdx] = coords;
    pathBboxes[bOff] = minLat;
    pathBboxes[bOff + 1] = maxLat;
    pathBboxes[bOff + 2] = minLon;
    pathBboxes[bOff + 3] = maxLon;
  }
  pathOffsets[numPaths] = totalSamples;
  edgeSampleOffsets[totalEdges] = totalSamples;

  const lats = new Float64Array(totalSamples);
  const lons = new Float64Array(totalSamples);
  const bLats = new Int32Array(totalSamples);
  const bLons = new Int32Array(totalSamples);
  const lonMs = new Float32Array(totalSamples);
  const pieceKms = new Float32Array(totalSamples);

  let idx = 0;
  let totalKm = 0;
  for (let sIdx = 0; sIdx < numPaths; sIdx++) {
    const coords = pathCoords[sIdx];
    if (coords.length < 2) continue;
    const eBase = pathEdgeOffsets[sIdx];
    let pKm = 0;
    for (let i = 1; i < coords.length; i++) {
      const a = coords[i - 1];
      const b = coords[i];
      const aLat = a[0];
      const aLon = a[1];
      const dLat = b[0] - aLat;
      const dLon = b[1] - aLon;
      const ge = eBase + (i - 1);
      const n = edgeSampleOffsets[ge + 1] - edgeSampleOffsets[ge];
      const pieceKm = Math.fround(edgeKms[ge] / n);
      pKm += pieceKm * n;
      for (let s = 0; s < n; s++) {
        const t = (s + 0.5) / n;
        const lat = aLat + dLat * t;
        const lon = aLon + dLon * t;
        lats[idx] = lat;
        lons[idx] = lon;
        bLats[idx] = Math.round(lat / BUCKET);
        bLons[idx] = Math.round(lon / BUCKET);
        lonMs[idx] = 111320 * Math.cos(lat * DEG_TO_RAD);
        pieceKms[idx] = pieceKm;
        idx++;
      }
    }
    pathTotalKms[sIdx] = pKm;
    totalKm += pKm;
  }

  const samples = {
    lats, lons, bLats, bLons, lonMs, pieceKms,
    pathOffsets, pathEdgeOffsets, edgeSampleOffsets,
    pathTotalKms, pathBboxes, pathCoords,
    count: totalSamples, totalKm,
  };
  coverageSamplesCache.set(ridgeSegments, samples);
  return samples;
}

function buildHikeCoverageGrid(hikes, hikePointsFn) {
  const BUCKET = RIDGE_BUCKET;
  const grid = new Map();
  if (!Array.isArray(hikes) || !hikes.length) return grid;

  for (let i = 0; i < hikes.length; i++) {
    const h = hikes[i];
    const pts = typeof hikePointsFn === 'function'
      ? hikePointsFn(h)
      : (Array.isArray(h) ? h : (h?.snappedCoords || h?.coords || []));
    for (let j = 0; j < pts.length; j++) {
      const c = pts[j];
      const lat = Array.isArray(c) ? c[0] : c.lat;
      const lon = Array.isArray(c) ? c[1] : c.lon;
      const key = ((Math.round(lat / BUCKET) & 0xFFFF) << 16) | (Math.round(lon / BUCKET) & 0xFFFF);
      let cell = grid.get(key);
      if (!cell) {
        cell = [];
        grid.set(key, cell);
      }
      cell.push(c);
    }
  }
  return grid;
}

function isNearHikeGrid(grid, rpLat, rpLon, bLat, bLon, lonM, maxD2) {
  const latM = 111320;
  // Since RIDGE_BUCKET * 111320 = 55.66 m > COVERAGE_M (30 m), Math.round bucket offset
  // for any point within 30 m is strictly within ±1 in latitude, and ±1 in longitude
  // whenever RIDGE_BUCKET * lonM > COVERAGE_M (everywhere below ~57.4°N).
  const rLat = 1;
  const rLon = (RIDGE_BUCKET * lonM > COVERAGE_M) ? 1 : 2;
  for (let dlat = -rLat; dlat <= rLat; dlat++) {
    const latPart = ((bLat + dlat) & 0xFFFF) << 16;
    for (let dlon = -rLon; dlon <= rLon; dlon++) {
      const pts = grid.get(latPart | ((bLon + dlon) & 0xFFFF));
      if (!pts) continue;
      for (let k = 0; k < pts.length; k++) {
        const p = pts[k];
        const pLat = Array.isArray(p) ? p[0] : p.lat;
        const pLon = Array.isArray(p) ? p[1] : p.lon;
        const dy = (pLat - rpLat) * latM;
        const dx = (pLon - rpLon) * lonM;
        if (dx * dx + dy * dy <= maxD2) return true;
      }
    }
  }
  return false;
}

function extendBbox(bbox, lat, lon) {
  if (!bbox) return { minLat: lat, maxLat: lat, minLon: lon, maxLon: lon };
  if (lat < bbox.minLat) bbox.minLat = lat;
  if (lat > bbox.maxLat) bbox.maxLat = lat;
  if (lon < bbox.minLon) bbox.minLon = lon;
  if (lon > bbox.maxLon) bbox.maxLon = lon;
  return bbox;
}

export function bboxesIntersect(a, b) {
  if (!a || !b) return false;
  return a.maxLat >= b.minLat && a.minLat <= b.maxLat &&
         a.maxLon >= b.minLon && a.minLon <= b.maxLon;
}

function segmentIntersectsBounds(x0, y0, x1, y1, minX, maxX, minY, maxY) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let t0 = 0;
  let t1 = 1;
  // Liang-Barsky parametric clipping against [minX, maxX] x [minY, maxY]
  const p0 = -dx, q0 = x0 - minX;
  const p1 =  dx, q1 = maxX - x0;
  const p2 = -dy, q2 = y0 - minY;
  const p3 =  dy, q3 = maxY - y0;
  const ps = [p0, p1, p2, p3];
  const qs = [q0, q1, q2, q3];
  for (let i = 0; i < 4; i++) {
    const p = ps[i];
    const q = qs[i];
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

export function polylineIntersectsBounds(coords, bounds) {
  if (!Array.isArray(coords) || !coords.length || !bounds) return false;
  const { minLat, maxLat, minLon, maxLon } = bounds;
  if (!Number.isFinite(minLat) || !Number.isFinite(maxLat) ||
      !Number.isFinite(minLon) || !Number.isFinite(maxLon)) {
    return false;
  }
  const first = coords[0];
  let prevLat = Array.isArray(first) ? first[0] : first?.lat;
  let prevLon = Array.isArray(first) ? first[1] : first?.lon;
  if (Number.isFinite(prevLat) && Number.isFinite(prevLon) &&
      prevLat >= minLat && prevLat <= maxLat && prevLon >= minLon && prevLon <= maxLon) {
    return true;
  }
  for (let i = 1; i < coords.length; i++) {
    const pt = coords[i];
    const lat = Array.isArray(pt) ? pt[0] : pt?.lat;
    const lon = Array.isArray(pt) ? pt[1] : pt?.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      prevLat = lat;
      prevLon = lon;
      continue;
    }
    if (lat >= minLat && lat <= maxLat && lon >= minLon && lon <= maxLon) {
      return true;
    }
    if (Number.isFinite(prevLat) && Number.isFinite(prevLon) &&
        segmentIntersectsBounds(prevLon, prevLat, lon, lat, minLon, maxLon, minLat, maxLat)) {
      return true;
    }
    prevLat = lat;
    prevLon = lon;
  }
  return false;
}

function findLocalEdgeForSample(edgeSampleOffsets, eBase, edgeCount, sampleIdx) {
  let lo = 0;
  let hi = edgeCount - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (edgeSampleOffsets[eBase + mid] <= sampleIdx) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

function buildRunCoordsFromEdges(coords, edgeSampleOffsets, eBase, edgeCount, loSample, hiSample) {
  const viStart = findLocalEdgeForSample(edgeSampleOffsets, eBase, edgeCount, loSample);
  const viEnd = findLocalEdgeForSample(edgeSampleOffsets, eBase, edgeCount, hiSample);

  const s0 = edgeSampleOffsets[eBase + viStart];
  const nStart = edgeSampleOffsets[eBase + viStart + 1] - s0;
  const kStart = loSample - s0;

  const e0 = edgeSampleOffsets[eBase + viEnd];
  const nEnd = edgeSampleOffsets[eBase + viEnd + 1] - e0;
  const kEnd = hiSample - e0;

  const out = [];
  if (kStart === 0) {
    out.push(coords[viStart]);
  } else {
    const t = kStart / nStart;
    const a = coords[viStart];
    const b = coords[viStart + 1];
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }

  for (let v = viStart + 1; v <= viEnd; v++) {
    out.push(coords[v]);
  }

  if (kEnd + 1 === nEnd) {
    out.push(coords[viEnd + 1]);
  } else {
    const t = (kEnd + 1) / nEnd;
    const a = coords[viEnd];
    const b = coords[viEnd + 1];
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }

  return out;
}

function makeUncoveredRunObject(coords, lengthKm, precomputedBbox = null) {
  let bbox = precomputedBbox;
  if (!bbox) {
    for (let i = 0; i < coords.length; i++) {
      bbox = extendBbox(bbox, coords[i][0], coords[i][1]);
    }
  }
  const lastIdx = coords.length - 1;
  return {
    coords,
    lengthKm,
    bbox,
    start: { lat: coords[0][0], lon: coords[0][1] },
    end: { lat: coords[lastIdx][0], lon: coords[lastIdx][1] },
  };
}

function extractPathRuns(samples, pIdx, startOff, endOff, coveredMask, pCovCount, minGapKm) {
  const sampleCount = endOff - startOff;
  if (sampleCount <= 0) return { coveredRuns: [], uncoveredRuns: [] };

  const { lats, lons, pieceKms, pathCoords, pathBboxes, pathEdgeOffsets, edgeSampleOffsets, pathTotalKms } = samples;
  const origCoords = pathCoords ? pathCoords[pIdx] : null;
  const hasGeom = !!(origCoords && origCoords.length >= 2 && pathEdgeOffsets && edgeSampleOffsets);

  const getPathBbox = () => {
    if (!pathBboxes) return null;
    const bOff = pIdx * 4;
    if (!Number.isFinite(pathBboxes[bOff])) return null;
    return {
      minLat: pathBboxes[bOff],
      maxLat: pathBboxes[bOff + 1],
      minLon: pathBboxes[bOff + 2],
      maxLon: pathBboxes[bOff + 3],
    };
  };

  // O(1) fast-path for 100%-uncovered or 100%-covered paths: emit original RDP vertices directly
  if (hasGeom && pCovCount === 0) {
    return {
      coveredRuns: [],
      uncoveredRuns: [makeUncoveredRunObject(origCoords, pathTotalKms[pIdx], getPathBbox())],
    };
  }
  if (hasGeom && pCovCount === sampleCount) {
    return {
      coveredRuns: [origCoords],
      uncoveredRuns: [],
    };
  }

  // Build raw alternating runs of covered/uncovered samples
  const rawRuns = [];
  for (let i = startOff; i < endOff; i++) {
    const cov = coveredMask ? coveredMask[i] === 1 : false;
    const last = rawRuns[rawRuns.length - 1];
    if (last && last.covered === cov) {
      last.end = i;
      last.lengthKm += pieceKms[i];
    } else {
      rawRuns.push({ covered: cov, start: i, end: i, lengthKm: pieceKms[i] });
    }
  }

  // Smooth out tiny uncovered GPS-jitter slivers (< minGapKm) adjacent to covered runs
  // (including leading/trailing trailhead slivers), leaving 100%-uncovered short paths untouched.
  if (rawRuns.length >= 2 && minGapKm > 0) {
    for (let r = 0; r < rawRuns.length; r++) {
      if (!rawRuns[r].covered && rawRuns[r].lengthKm < minGapKm) {
        const prevCov = r > 0 && rawRuns[r - 1].covered;
        const nextCov = r < rawRuns.length - 1 && rawRuns[r + 1].covered;
        if (prevCov || nextCov) {
          rawRuns[r].covered = true;
        }
      }
    }
  }

  // Coalesce adjacent runs of the same state
  const runs = [];
  for (let rIdx = 0; rIdx < rawRuns.length; rIdx++) {
    const r = rawRuns[rIdx];
    const last = runs[runs.length - 1];
    if (last && last.covered === r.covered) {
      last.end = r.end;
      last.lengthKm += r.lengthKm;
    } else {
      runs.push({ covered: r.covered, start: r.start, end: r.end, lengthKm: r.lengthKm });
    }
  }

  // Post-smoothing fast-path: if smoothing collapsed the entire path into a single run,
  // emit original RDP vertices directly with zero interpolation.
  if (hasGeom && runs.length === 1) {
    if (runs[0].covered) {
      return { coveredRuns: [origCoords], uncoveredRuns: [] };
    }
    return {
      coveredRuns: [],
      uncoveredRuns: [makeUncoveredRunObject(origCoords, runs[0].lengthKm, getPathBbox())],
    };
  }

  const coveredRuns = [];
  const uncoveredRuns = [];

  if (hasGeom) {
    const eBase = pathEdgeOffsets[pIdx];
    const edgeCount = pathEdgeOffsets[pIdx + 1] - eBase;
    for (let rIdx = 0; rIdx < runs.length; rIdx++) {
      const r = runs[rIdx];
      const coords = buildRunCoordsFromEdges(origCoords, edgeSampleOffsets, eBase, edgeCount, r.start, r.end);
      if (r.covered) {
        coveredRuns.push(coords);
      } else {
        uncoveredRuns.push(makeUncoveredRunObject(coords, r.lengthKm));
      }
    }
    return { coveredRuns, uncoveredRuns };
  }

  // Legacy fallback if caller supplied a synthetic coverageSamples without edge metadata
  for (let rIdx = 0; rIdx < runs.length; rIdx++) {
    const r = runs[rIdx];
    const lo = r.start;
    const hi = Math.min(endOff - 1, r.end + (rIdx < runs.length - 1 ? 1 : 0));
    if (hi <= lo && sampleCount > 1) continue;
    const coords = [];
    for (let i = lo; i <= hi; i++) {
      coords.push([lats[i], lons[i]]);
    }
    if (coords.length < 2) continue;
    if (r.covered) {
      coveredRuns.push(coords);
    } else {
      uncoveredRuns.push(makeUncoveredRunObject(coords, r.lengthKm));
    }
  }

  return { coveredRuns, uncoveredRuns };
}

export function computeRidgeCoverageDetail(
  hikes,
  ridgeSegments = lastRidgeSegments,
  sections = [],
  coverageSamples = null,
  hikePointsFn = null,
  { minGapKm = MIN_UNCOVERED_GAP_KM, coveredMask: precomputedMask = null } = {},
) {
  let samples = coverageSamples;
  if (!samples || typeof samples.count !== 'number' || !samples.pathOffsets) {
    if (ridgeSegments && typeof ridgeSegments.count === 'number' && ridgeSegments.pathOffsets) {
      samples = ridgeSegments;
    } else if (Array.isArray(ridgeSegments)) {
      samples = coverageSamplesCache.get(ridgeSegments) || buildRidgeCoverageSamples(ridgeSegments);
    }
  }
  if (!samples || !samples.count) {
    return { coveredKm: 0, totalKm: 0, sections: [], coveredRuns: [], uncoveredRuns: [] };
  }

  const {
    lats, lons, bLats, bLons, lonMs, pieceKms,
    pathOffsets, pathTotalKms, pathBboxes, pathCoords,
    count, totalKm,
  } = samples;
  const numPaths = pathTotalKms.length;
  const pathCoveredKms = new Float64Array(numPaths);
  const pathCoveredCounts = new Int32Array(numPaths);
  let coveredMask = null;
  let coveredKm = 0;

  if (precomputedMask && precomputedMask.length === count) {
    coveredMask = precomputedMask;
    for (let pIdx = 0; pIdx < numPaths; pIdx++) {
      const startOff = pathOffsets[pIdx];
      const endOff = pathOffsets[pIdx + 1];
      let pCov = 0;
      let pCovCount = 0;
      for (let i = startOff; i < endOff; i++) {
        if (coveredMask[i]) {
          const pk = pieceKms[i];
          pCov += pk;
          coveredKm += pk;
          pCovCount++;
        }
      }
      pathCoveredKms[pIdx] = pCov;
      pathCoveredCounts[pIdx] = pCovCount;
    }
  } else if (Array.isArray(hikes) && hikes.length) {
    const grid = buildHikeCoverageGrid(hikes, hikePointsFn);
    if (grid.size > 0) {
      coveredMask = new Uint8Array(count);
      const maxD2 = COVERAGE_M * COVERAGE_M;
      for (let pIdx = 0; pIdx < numPaths; pIdx++) {
        const startOff = pathOffsets[pIdx];
        const endOff = pathOffsets[pIdx + 1];
        let pCov = 0;
        let pCovCount = 0;
        for (let i = startOff; i < endOff; i++) {
          if (isNearHikeGrid(grid, lats[i], lons[i], bLats[i], bLons[i], lonMs[i], maxD2)) {
            coveredMask[i] = 1;
            const pk = pieceKms[i];
            pCov += pk;
            coveredKm += pk;
            pCovCount++;
          }
        }
        pathCoveredKms[pIdx] = pCov;
        pathCoveredCounts[pIdx] = pCovCount;
      }
    }
  }

  const pathRuns = new Array(numPaths);
  for (let pIdx = 0; pIdx < numPaths; pIdx++) {
    pathRuns[pIdx] = extractPathRuns(
      samples,
      pIdx,
      pathOffsets[pIdx],
      pathOffsets[pIdx + 1],
      coveredMask,
      pathCoveredCounts[pIdx],
      minGapKm,
    );
  }

  const effectiveSections = Array.isArray(sections) && sections.length
    ? sections
    : makeFallbackSections(numPaths);

  const allCoveredRuns = [];
  const allUncoveredRuns = [];
  const sectionStats = [];

  for (let sIdx = 0; sIdx < effectiveSections.length; sIdx++) {
    const sec = effectiveSections[sIdx];
    const pIndices = Array.isArray(sec.pathIndices) ? sec.pathIndices : [];
    let secTotalKm = 0;
    let secCoveredKm = 0;
    let bbox = null;
    let uncoveredBbox = null;
    const secCoveredRuns = [];
    const secUncoveredRuns = [];
    let longestUncovered = null;

    for (let k = 0; k < pIndices.length; k++) {
      const pIdx = pIndices[k];
      if (pIdx < 0 || pIdx >= numPaths) continue;
      secTotalKm += pathTotalKms[pIdx];
      secCoveredKm += pathCoveredKms[pIdx];

      if (pathBboxes) {
        const bOff = pIdx * 4;
        const pMinLat = pathBboxes[bOff];
        if (Number.isFinite(pMinLat)) {
          bbox = extendBbox(bbox, pMinLat, pathBboxes[bOff + 2]);
          bbox = extendBbox(bbox, pathBboxes[bOff + 1], pathBboxes[bOff + 3]);
        }
      } else {
        const startOff = pathOffsets[pIdx];
        const endOff = pathOffsets[pIdx + 1];
        for (let i = startOff; i < endOff; i++) {
          bbox = extendBbox(bbox, lats[i], lons[i]);
        }
      }

      const pr = pathRuns[pIdx];
      for (let c = 0; c < pr.coveredRuns.length; c++) {
        const coords = pr.coveredRuns[c];
        secCoveredRuns.push(coords);
        allCoveredRuns.push({ sectionId: sec.id, coords });
      }
      for (let u = 0; u < pr.uncoveredRuns.length; u++) {
        const ur = pr.uncoveredRuns[u];
        secUncoveredRuns.push(ur);
        allUncoveredRuns.push({ sectionId: sec.id, ...ur });
        uncoveredBbox = extendBbox(uncoveredBbox, ur.bbox.minLat, ur.bbox.minLon);
        uncoveredBbox = extendBbox(uncoveredBbox, ur.bbox.maxLat, ur.bbox.maxLon);
        if (!longestUncovered || ur.lengthKm > longestUncovered.lengthKm) {
          longestUncovered = ur;
        }
      }
    }

    const uncoveredKm = Math.max(0, secTotalKm - secCoveredKm);
    const pct = secTotalKm > 0 ? Math.min(100, (secCoveredKm / secTotalKm) * 100) : 0;
    const isDone = pct >= SECTION_DONE_PCT || secUncoveredRuns.length === 0;
    const focusBbox = (!isDone && uncoveredBbox) ? uncoveredBbox : bbox;
    const center = focusBbox
      ? { lat: (focusBbox.minLat + focusBbox.maxLat) / 2, lon: (focusBbox.minLon + focusBbox.maxLon) / 2 }
      : null;

    let endpoints = null;
    if (!isDone && longestUncovered) {
      endpoints = { start: longestUncovered.start, end: longestUncovered.end };
    } else {
      for (let k = 0; k < pIndices.length; k++) {
        const pIdx = pIndices[k];
        if (pIdx < 0 || pIdx >= numPaths) continue;
        const pts = pathCoords ? pathCoords[pIdx] : null;
        if (pts && pts.length >= 2) {
          endpoints = {
            start: { lat: pts[0][0], lon: pts[0][1] },
            end: { lat: pts[pts.length - 1][0], lon: pts[pts.length - 1][1] },
          };
          break;
        }
        const s0 = pathOffsets[pIdx];
        const e0 = pathOffsets[pIdx + 1] - 1;
        if (e0 >= s0) {
          endpoints = {
            start: { lat: lats[s0], lon: lons[s0] },
            end: { lat: lats[e0], lon: lons[e0] },
          };
          break;
        }
      }
    }

    sectionStats.push({
      ...sec,
      totalKm: secTotalKm,
      coveredKm: secCoveredKm,
      uncoveredKm,
      pct,
      bbox,
      uncoveredBbox: focusBbox,
      center,
      endpoints,
      coveredRuns: secCoveredRuns,
      uncoveredRuns: secUncoveredRuns,
      alltrailsExploreUrl: formatAllTrailsExploreUrl(focusBbox),
    });
  }

  return {
    coveredKm,
    totalKm,
    sections: sectionStats,
    coveredRuns: allCoveredRuns,
    uncoveredRuns: allUncoveredRuns,
  };
}

export function recomputeCoverageKm(hikes, ridgeSegments = lastRidgeSegments, coverageSamples = null, hikePointsFn = null) {
  if (!Array.isArray(hikes) || !hikes.length) return 0;

  let samples = coverageSamples;
  if (!samples || typeof samples.count !== 'number') {
    if (ridgeSegments && typeof ridgeSegments.count === 'number') {
      samples = ridgeSegments;
    } else if (Array.isArray(ridgeSegments)) {
      samples = coverageSamplesCache.get(ridgeSegments) || buildRidgeCoverageSamples(ridgeSegments);
    }
  }
  if (!samples || !samples.count) return 0;

  const grid = buildHikeCoverageGrid(hikes, hikePointsFn);
  if (grid.size === 0) return 0;

  const maxD2 = COVERAGE_M * COVERAGE_M;
  const { lats, lons, bLats, bLons, lonMs, pieceKms, count } = samples;
  let covered = 0;

  for (let i = 0; i < count; i++) {
    if (isNearHikeGrid(grid, lats[i], lons[i], bLats[i], bLons[i], lonMs[i], maxD2)) {
      covered += pieceKms[i];
    }
  }

  return covered;
}

export function buildRidgeSampleIndex(samples) {
  const grid = new Map();
  if (!samples || !samples.count) {
    return {
      grid,
      count: 0,
      bucket: RIDGE_BUCKET,
      bbox: null,
      seenStamp: new Uint32Array(0),
      queryId: 0,
    };
  }

  const { lats, lons, bLats, bLons, count } = samples;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;

  for (let i = 0; i < count; i++) {
    const lat = lats[i];
    const lon = lons[i];
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    const key = ((bLats[i] & 0xFFFF) << 16) | (bLons[i] & 0xFFFF);
    let cell = grid.get(key);
    if (!cell) {
      cell = [];
      grid.set(key, cell);
    }
    cell.push(i);
  }

  return {
    grid,
    count,
    bucket: RIDGE_BUCKET,
    bbox: { minLat, maxLat, minLon, maxLon },
    seenStamp: new Uint32Array(count),
    queryId: 0,
  };
}

export function computeHikeCoveredSamples(pts, sampleIndex, samples) {
  if (!Array.isArray(pts) || !pts.length || !sampleIndex || !sampleIndex.grid || !samples || !samples.count) {
    return new Uint32Array(0);
  }
  const bbox = sampleIndex.bbox;
  if (!bbox) return new Uint32Array(0);

  const count = samples.count;
  const { lats, lons, lonMs } = samples;
  const grid = sampleIndex.grid;
  const bucket = sampleIndex.bucket || RIDGE_BUCKET;
  const latM = 111320;
  const maxD2 = COVERAGE_M * COVERAGE_M;
  const latPad = COVERAGE_M / latM + bucket;

  let seenStamp = sampleIndex.seenStamp;
  if (!seenStamp || seenStamp.length < count) {
    seenStamp = sampleIndex.seenStamp = new Uint32Array(count);
    sampleIndex.queryId = 0;
  }
  let queryId = (sampleIndex.queryId = (sampleIndex.queryId + 1) | 0);
  if (queryId <= 0) {
    seenStamp.fill(0);
    queryId = sampleIndex.queryId = 1;
  }

  const hits = [];
  const minLatBound = bbox.minLat - latPad;
  const maxLatBound = bbox.maxLat + latPad;

  for (let j = 0; j < pts.length; j++) {
    const p = pts[j];
    const pLat = Array.isArray(p) ? p[0] : p.lat;
    if (pLat < minLatBound || pLat > maxLatBound) continue;
    const pLon = Array.isArray(p) ? p[1] : p.lon;

    const absLat = Math.abs(pLat);
    // At |lat| <= 55°, 1 longitude bucket >= 31.9 m > COVERAGE_M (30 m), so a 3x3 probe is exact.
    let rLon = 1;
    if (absLat <= 55) {
      const lonPad = COVERAGE_M / (latM * 0.57) + bucket;
      if (pLon < bbox.minLon - lonPad || pLon > bbox.maxLon + lonPad) continue;
    } else {
      const cosLat = Math.cos(pLat * Math.PI / 180);
      const lonMPerBucket = bucket * latM * cosLat;
      if (lonMPerBucket > 1e-6) {
        const lonPad = COVERAGE_M / (latM * cosLat) + bucket;
        if (pLon < bbox.minLon - lonPad || pLon > bbox.maxLon + lonPad) continue;
        rLon = Math.max(1, Math.ceil(COVERAGE_M / lonMPerBucket));
      } else {
        rLon = 2;
      }
    }

    const bLat = Math.round(pLat / bucket);
    const bLon = Math.round(pLon / bucket);

    for (let dlat = -1; dlat <= 1; dlat++) {
      const latPart = ((bLat + dlat) & 0xFFFF) << 16;
      for (let dlon = -rLon; dlon <= rLon; dlon++) {
        const cell = grid.get(latPart | ((bLon + dlon) & 0xFFFF));
        if (!cell) continue;
        for (let k = 0; k < cell.length; k++) {
          const si = cell[k];
          if (seenStamp[si] === queryId) continue;
          const dy = (pLat - lats[si]) * latM;
          const dx = (pLon - lons[si]) * lonMs[si];
          if (dx * dx + dy * dy <= maxD2) {
            seenStamp[si] = queryId;
            hits.push(si);
          }
        }
      }
    }
  }

  const out = new Uint32Array(hits.length);
  for (let i = 0; i < hits.length; i++) out[i] = hits[i];
  return out;
}

export function aggregateCoverageKm(coveredArrays, samples) {
  if (!samples || !samples.count) {
    return { coveredKm: 0, totalKm: samples?.totalKm || 0 };
  }
  const { count, pieceKms, totalKm } = samples;
  if (!coveredArrays) {
    return { coveredKm: 0, totalKm };
  }

  const mask = new Uint8Array(count);
  for (const arr of coveredArrays) {
    if (!arr || !arr.length) continue;
    for (let i = 0; i < arr.length; i++) {
      const si = arr[i];
      if (si < count) mask[si] = 1;
    }
  }

  let coveredKm = 0;
  for (let i = 0; i < count; i++) {
    if (mask[i]) coveredKm += pieceKms[i];
  }
  return { coveredKm, totalKm };
}

export function deterministicHikeColor(id, colors) {
  if (!Array.isArray(colors) || !colors.length) return '';
  const parsed = parseInt(String(id ?? '').slice(0, 8), 16);
  const idx = Number.isFinite(parsed) ? (Math.abs(parsed) % colors.length) : 0;
  return colors[idx];
}

// ── 6. Optimized Slippy Map Tile Math ────────────────────────────────────────

const MAX_MERCATOR_LAT = 85.05112878;

export function lonToX(lon, z) {
  const clamped = Math.max(-180, Math.min(180, lon));
  const n = 1 << z;
  return Math.max(0, Math.min(n - 1, Math.floor((clamped + 180) / 360 * n)));
}
export const lonToTileX = lonToX;

export function latToY(lat, z) {
  const clamped = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const r = clamped * Math.PI / 180;
  const n = 1 << z;
  return Math.max(0, Math.min(n - 1, Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n)));
}
export const latToTileY = latToY;

export function tileWidthM(z) {
  return 40075016.686 / (1 << z);
}

export function metersBetween(aLatOrPt, aLonOrPt, bLat, bLon) {
  if (typeof aLatOrPt === 'object' && aLatOrPt !== null && typeof aLonOrPt === 'object' && aLonOrPt !== null) {
    const a = Array.isArray(aLatOrPt) ? { lat: aLatOrPt[0], lon: aLatOrPt[1] } : aLatOrPt;
    const b = Array.isArray(aLonOrPt) ? { lat: aLonOrPt[0], lon: aLonOrPt[1] } : aLonOrPt;
    return haversine(a, b) * 1000;
  }
  return haversine({ lat: aLatOrPt, lon: aLonOrPt }, { lat: bLat, lon: bLon }) * 1000;
}

export function sampleSegmentTiles(points, z, stepMOrOut = null, maybeOut = null) {
  const stepM = typeof stepMOrOut === 'number' ? stepMOrOut : tileWidthM(z) / 4;
  const tileSet = (stepMOrOut instanceof Set ? stepMOrOut : maybeOut) || new Set();
  if (!Array.isArray(points) || !points.length) return tileSet;

  const getLat = (pt) => (Array.isArray(pt) ? pt[0] : pt?.lat);
  const getLon = (pt) => (Array.isArray(pt) ? pt[1] : pt?.lon);
  const add = (lat, lon) => {
    if (tileSet.size >= MAX_TILE_TARGETS) return;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    tileSet.add(`${z}/${lonToX(lon, z)}/${latToY(lat, z)}`);
  };

  add(getLat(points[0]), getLon(points[0]));
  for (let i = 1; i < points.length; i++) {
    if (tileSet.size >= MAX_TILE_TARGETS) break;
    const aLat = getLat(points[i - 1]);
    const aLon = getLon(points[i - 1]);
    const bLat = getLat(points[i]);
    const bLon = getLon(points[i]);
    if (!Number.isFinite(aLat) || !Number.isFinite(aLon) || !Number.isFinite(bLat) || !Number.isFinite(bLon)) continue;
    const dM = metersBetween(aLat, aLon, bLat, bLon);
    const steps = Math.min(MAX_TILE_STEPS_PER_SEGMENT, Math.max(1, Math.ceil(dM / stepM)));
    for (let s = 1; s <= steps; s++) {
      if (tileSet.size >= MAX_TILE_TARGETS) break;
      const t = s / steps;
      add(aLat + (bLat - aLat) * t, aLon + (bLon - aLon) * t);
    }
  }
  return tileSet;
}
export const sampleSegmentToTiles = sampleSegmentTiles;

const ridgeTileZ15Cache = new WeakMap();
const hikeTileZ15Cache = new WeakMap();

function isPlausibleTrackForTiles(points) {
  if (!Array.isArray(points) || !points.length) return false;
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    const lat = Array.isArray(pt) ? pt[0] : pt?.lat;
    const lon = Array.isArray(pt) ? pt[1] : pt?.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (Math.abs(lat) > MAX_MERCATOR_LAT || Math.abs(lon) > 180) return false;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (maxLat - minLat > MAX_HIKE_SPAN_DEG || maxLon - minLon > MAX_HIKE_SPAN_DEG) {
      return false;
    }
  }
  return minLat <= maxLat;
}

function sampleSegmentZ15Packed(points, stepM, z15Set, maxTargets = MAX_TILE_TARGETS) {
  if (!Array.isArray(points) || !points.length || z15Set.size >= maxTargets) return;
  const maxZ = 15;
  const latM = 111320;
  // If |dLat| <= halfStepDeg and |dLon| <= halfStepDeg, then dM <= sqrt(2) * (stepM/2) < stepM,
  // guaranteeing steps === 1 without calling Math.cos/Math.hypot.
  const halfStepDeg = (stepM * 0.5) / latM;
  const getLat = (pt) => (Array.isArray(pt) ? pt[0] : pt?.lat);
  const getLon = (pt) => (Array.isArray(pt) ? pt[1] : pt?.lon);
  const add = (lat, lon) => {
    if (z15Set.size >= maxTargets) return;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const x = lonToX(lon, maxZ);
    const y = latToY(lat, maxZ);
    z15Set.add(((x & 0xFFFF) << 16) | (y & 0xFFFF));
  };

  let aLat = getLat(points[0]);
  let aLon = getLon(points[0]);
  add(aLat, aLon);

  for (let i = 1; i < points.length; i++) {
    if (z15Set.size >= maxTargets) break;
    const pt = points[i];
    const bLat = getLat(pt);
    const bLon = getLon(pt);
    if (!Number.isFinite(bLat) || !Number.isFinite(bLon)) continue;
    if (!Number.isFinite(aLat) || !Number.isFinite(aLon)) {
      add(bLat, bLon);
      aLat = bLat;
      aLon = bLon;
      continue;
    }
    const dLat = bLat - aLat;
    const dLon = bLon - aLon;
    if (Math.abs(dLat) <= halfStepDeg && Math.abs(dLon) <= halfStepDeg) {
      add(bLat, bLon);
    } else {
      const lonM = latM * Math.cos(aLat * Math.PI / 180);
      const dM = Math.hypot(dLat * latM, dLon * lonM);
      const steps = Math.min(MAX_TILE_STEPS_PER_SEGMENT, Math.max(1, Math.ceil(dM / stepM)));
      for (let s = 1; s <= steps; s++) {
        if (z15Set.size >= maxTargets) break;
        const t = s / steps;
        add(aLat + dLat * t, aLon + dLon * t);
      }
    }
    aLat = bLat;
    aLon = bLon;
  }
}

export function computeTileTargetSet(ridgeStatic = null, hikes = [], tileUrlFn = null, maxTargets = MAX_TILE_TARGETS) {
  const cap = (typeof maxTargets === 'number' && Number.isFinite(maxTargets) && maxTargets > 0)
    ? Math.floor(maxTargets)
    : MAX_TILE_TARGETS;
  const maxZ = 15;
  const stepM = tileWidthM(maxZ) / 4;
  let z15Set;

  if (Array.isArray(ridgeStatic) && ridgeStatic.length) {
    let cachedRidge = ridgeTileZ15Cache.get(ridgeStatic);
    if (!cachedRidge) {
      cachedRidge = new Set();
      for (let i = 0; i < ridgeStatic.length; i++) {
        sampleSegmentZ15Packed(ridgeStatic[i], stepM, cachedRidge, MAX_TILE_TARGETS);
      }
      ridgeTileZ15Cache.set(ridgeStatic, cachedRidge);
    }
    z15Set = new Set();
    for (const packed of cachedRidge) {
      if (z15Set.size >= cap) break;
      z15Set.add(packed);
    }
  } else {
    z15Set = new Set();
  }

  if (Array.isArray(hikes)) {
    for (let i = 0; i < hikes.length; i++) {
      if (z15Set.size >= cap) break;
      const h = hikes[i];
      const pts = Array.isArray(h) ? h : (h?.coords || []);
      if (!pts.length || !isPlausibleTrackForTiles(pts)) continue;
      let cachedHike = hikeTileZ15Cache.get(pts);
      if (!cachedHike) {
        cachedHike = new Set();
        sampleSegmentZ15Packed(pts, stepM, cachedHike, MAX_TILE_TARGETS);
        hikeTileZ15Cache.set(pts, cachedHike);
      }
      for (const packed of cachedHike) {
        if (z15Set.size >= cap) break;
        z15Set.add(packed);
      }
    }
  }

  const expanded = new Set();
  const useUrlFn = typeof tileUrlFn === 'function';

  for (const z of TILE_PREFETCH_ZOOMS) {
    if (expanded.size >= cap) break;
    const shift = maxZ - z;
    let baseZ;
    if (shift === 0) {
      baseZ = z15Set;
    } else {
      baseZ = new Set();
      for (const packed of z15Set) {
        const x = (packed >>> 16) >> shift;
        const y = (packed & 0xFFFF) >> shift;
        baseZ.add((x << 16) | y);
      }
    }

    const max = (1 << z) - 1;
    for (const packed of baseZ) {
      if (expanded.size >= cap) break;
      const x = packed >>> 16;
      const y = packed & 0xFFFF;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        if (nx < 0 || nx > max) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny > max) continue;
          expanded.add(useUrlFn ? tileUrlFn(z, nx, ny) : `${z}/${nx}/${ny}`);
          if (expanded.size >= cap) break;
        }
        if (expanded.size >= cap) break;
      }
    }
  }

  return expanded;
}

// ── 7. Zoom-Tiered RDP LOD & Hit-Geometry Helpers ────────────────────────────

export const LOD_EPSILONS = {
  hit: 0.000025, // ~2.8 m (<= 3 m invariant so z19 deviation stays within +-11 px hit radius)
  14: 0.000035,  // ~3.9 m (~1 px at z14, Bay Area latitude)
  12: 0.00013,   // ~14.5 m (~1 px at z12)
  10: 0.0005,    // ~55.7 m (~1 px at z10)
};

export function getLodTierForZoom(zoom) {
  if (zoom <= 10) return 10;
  if (zoom <= 12) return 12;
  if (zoom <= 14) return 14;
  return 'full';
}

function simplifyRangeRDP(points, epsilonDeg, startIdx, endIdx) {
  const n = endIdx - startIdx;
  if (n <= 0) return [];
  const first = points[startIdx];
  const isArr = Array.isArray(first);

  if (n === 1) {
    const lat = isArr ? first[0] : first.lat;
    const lon = isArr ? first[1] : (first.lon !== undefined ? first.lon : first.lng);
    return [[lat, lon]];
  }

  if (n === 2 || !(epsilonDeg > 0)) {
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const p = points[startIdx + i];
      const lat = isArr ? p[0] : p.lat;
      const lon = isArr ? p[1] : (p.lon !== undefined ? p.lon : p.lng);
      out[i] = [lat, lon];
    }
    return out;
  }

  const lats = new Float64Array(n);
  const lons = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = points[startIdx + i];
    lats[i] = isArr ? p[0] : p.lat;
    lons[i] = isArr ? p[1] : (p.lon !== undefined ? p.lon : p.lng);
  }

  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  const epsSq = epsilonDeg * epsilonDeg;
  // Iterative stack (pushing larger sub-interval first bounds stack height to O(log n))
  const stack = [0, n - 1];

  while (stack.length > 0) {
    const e = stack.pop();
    const s = stack.pop();
    const aLat = lats[s];
    const aLon = lons[s];
    const dLat = lats[e] - aLat;
    const dLon = lons[e] - aLon;
    const lenSq = dLat * dLat + dLon * dLon;

    let maxDistSq = -1;
    let maxIdx = s;

    if (lenSq === 0) {
      for (let i = s + 1; i < e; i++) {
        const ey = lats[i] - aLat;
        const ex = lons[i] - aLon;
        const dSq = ey * ey + ex * ex;
        if (dSq > maxDistSq) {
          maxDistSq = dSq;
          maxIdx = i;
        }
      }
    } else {
      const invLenSq = 1 / lenSq;
      for (let i = s + 1; i < e; i++) {
        const py = lats[i] - aLat;
        const px = lons[i] - aLon;
        let t = (py * dLat + px * dLon) * invLenSq;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const ey = py - t * dLat;
        const ex = px - t * dLon;
        const dSq = ey * ey + ex * ex;
        if (dSq > maxDistSq) {
          maxDistSq = dSq;
          maxIdx = i;
        }
      }
    }

    if (maxDistSq > epsSq) {
      keep[maxIdx] = 1;
      const leftLen = maxIdx - s;
      const rightLen = e - maxIdx;
      if (leftLen > 1 && rightLen > 1) {
        if (leftLen >= rightLen) {
          stack.push(s, maxIdx, maxIdx, e);
        } else {
          stack.push(maxIdx, e, s, maxIdx);
        }
      } else if (leftLen > 1) {
        stack.push(s, maxIdx);
      } else if (rightLen > 1) {
        stack.push(maxIdx, e);
      }
    }
  }

  let kept = 0;
  for (let i = 0; i < n; i++) kept += keep[i];
  const out = new Array(kept);
  for (let i = 0, j = 0; i < n; i++) {
    if (keep[i]) out[j++] = [lats[i], lons[i]];
  }
  return out;
}

export function simplifyPointsRDP(points, epsilonDeg) {
  if (!Array.isArray(points) || !points.length) return [];
  return simplifyRangeRDP(points, epsilonDeg, 0, points.length);
}

export function simplifyRunSlice(ll, start, end, epsilonDeg) {
  if (!Array.isArray(ll) || !ll.length) return [];
  const s = Math.max(0, start | 0);
  const e = Math.min(ll.length, (end | 0) + 2);
  if (s >= e) return [];
  return simplifyRangeRDP(ll, epsilonDeg, s, e);
}

export function buildTrackLOD(coords) {
  if (!Array.isArray(coords) || !coords.length) {
    return {
      fullLL: [],
      hitLL: [],
      tiers: { 10: [], 12: [], 14: [], full: [] },
      bounds: null,
    };
  }

  const n = coords.length;
  const isArr = Array.isArray(coords[0]);
  const fullLL = new Array(n);
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;

  for (let i = 0; i < n; i++) {
    const c = coords[i];
    const lat = isArr ? c[0] : c.lat;
    const lon = isArr ? c[1] : (c.lon !== undefined ? c.lon : c.lng);
    fullLL[i] = [lat, lon];
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }

  const hitLL = simplifyPointsRDP(fullLL, LOD_EPSILONS.hit);
  const t14 = simplifyPointsRDP(fullLL, LOD_EPSILONS[14]);
  const t12 = simplifyPointsRDP(t14, LOD_EPSILONS[12]);
  const t10 = simplifyPointsRDP(t12, LOD_EPSILONS[10]);

  return {
    fullLL,
    hitLL,
    tiers: { 10: t10, 12: t12, 14: t14, full: fullLL },
    bounds: [[minLat, minLon], [maxLat, maxLon]],
  };
}

export function buildRidgeLOD(ridgeSegments) {
  if (!Array.isArray(ridgeSegments) || !ridgeSegments.length) {
    return {
      tiers: { 10: [], 12: [], 14: [], full: [] },
      segBounds: [],
    };
  }

  const count = ridgeSegments.length;
  const full = new Array(count);
  const t14 = new Array(count);
  const t12 = new Array(count);
  const t10 = new Array(count);
  const segBounds = new Array(count);

  for (let s = 0; s < count; s++) {
    const seg = ridgeSegments[s];
    if (!Array.isArray(seg) || !seg.length) {
      full[s] = [];
      t14[s] = [];
      t12[s] = [];
      t10[s] = [];
      segBounds[s] = [Infinity, Infinity, -Infinity, -Infinity];
      continue;
    }

    const isArr = Array.isArray(seg[0]);
    const fullSeg = new Array(seg.length);
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLon = Infinity;
    let maxLon = -Infinity;

    for (let i = 0; i < seg.length; i++) {
      const p = seg[i];
      const lat = isArr ? p[0] : p.lat;
      const lon = isArr ? p[1] : (p.lon !== undefined ? p.lon : p.lng);
      fullSeg[i] = [lat, lon];
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
    }

    const s14 = simplifyPointsRDP(fullSeg, LOD_EPSILONS[14]);
    const s12 = simplifyPointsRDP(s14, LOD_EPSILONS[12]);
    const s10 = simplifyPointsRDP(s12, LOD_EPSILONS[10]);

    full[s] = fullSeg;
    t14[s] = s14;
    t12[s] = s12;
    t10[s] = s10;
    segBounds[s] = [minLat, minLon, maxLat, maxLon];
  }

  return {
    tiers: { 10: t10, 12: t12, 14: t14, full },
    segBounds,
  };
}
