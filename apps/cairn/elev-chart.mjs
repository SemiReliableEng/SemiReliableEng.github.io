/**
 * Cairn elevation profile controller — lazy-loads Chart.js 4.4.1 (with SRI),
 * reuses a single Chart instance capped at DPR 2, syncs hover point markers on
 * the Leaflet map, and rescales units in place without rebuilding the chart.
 *
 * Zero top-level browser side effects: DOM, window, document, and Leaflet are
 * only touched inside exported functions / factory methods.
 */
import { haversine as defaultHaversine } from './geo.mjs';

export const CHART_JS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js';
export const CHART_JS_INTEGRITY = 'sha384-bs/nf9FbdNouRbMiFcrcZfLXYPKiPaGVGplVbv7dLGECccEXDW+S3zjqSKR5ZEaD';

/**
 * Creates a cached vertical fill-gradient resolver for Chart.js scriptable
 * dataset `backgroundColor`. Reads `chart._strokeColor` first, falling back to
 * `dataset.borderColor` on the initial synchronous render before `_strokeColor`
 * is attached to the chart instance.
 */
export function createElevFillGradient() {
  let cachedGrad = null;
  let cachedGradKey = '';
  return function getElevFillGradient(c) {
    const chart = c.chart;
    const color = chart._strokeColor || c.dataset?.borderColor || '#8b4513';
    const key = `${chart.height}|${color}`;
    if (cachedGrad && cachedGradKey === key) return cachedGrad;
    const g = chart.ctx.createLinearGradient(0, 0, 0, chart.height);
    g.addColorStop(0, color + '55');
    g.addColorStop(1, color + '05');
    cachedGrad = g;
    cachedGradKey = key;
    return g;
  };
}

/**
 * Subsamples hike track coordinates to at most ~`maxPoints + 1` points while
 * always preserving the final vertex and pinning the cumulative distance to
 * `distKm` so the x-axis right edge matches the hike's real total distance.
 */
export function sampleElevationProfile(coords, distKm, haversineFn = defaultHaversine, maxPoints = 300) {
  if (!coords || !coords.length) {
    return { cumKm: [], rawElesM: [], sampled: [] };
  }
  const step = Math.max(1, Math.ceil(coords.length / maxPoints));
  const idxs = [];
  for (let j = 0; j < coords.length; j += step) idxs.push(j);
  if (idxs.length && idxs[idxs.length - 1] !== coords.length - 1) {
    idxs.push(coords.length - 1);
  }
  const cumKm = [];
  const rawElesM = [];
  const sampled = [];
  let cum = 0;
  for (let k = 0; k < idxs.length; k++) {
    const j = idxs[k];
    if (k > 0) cum += haversineFn(coords[idxs[k - 1]], coords[j]);
    cumKm.push(cum);
    rawElesM.push(coords[j].ele);
    sampled.push(coords[j]);
  }
  if (cumKm.length && Number.isFinite(distKm)) {
    cumKm[cumKm.length - 1] = distKm;
  }
  return { cumKm, rawElesM, sampled };
}

/**
 * Factory for Cairn's elevation profile panel.
 */
export function createElevChart(deps) {
  const {
    map,
    getL = () => globalThis.L,
    getEl = (id) => document.getElementById(id),
    resolveHike,
    haversine = defaultHaversine,
    rawDist,
    rawElev,
    distUnit,
    elevUnit,
    selectHike = () => {},
    clearRidgeSelection = () => {},
    isHikePopupOpen = () => false,
    loadChartJs: customLoadChartJs = null,
  } = deps;

  let chartJsPromise = null;
  let elevChart = null;
  let elevHoverMarker = null;
  let lastHoverIdx = -1;
  let elevShowSeq = 0;
  let elevCanvasWired = false;
  const getElevFillGradient = createElevFillGradient();

  function defaultLoadChartJs() {
    if (typeof window.Chart !== 'undefined') return Promise.resolve(window.Chart);
    if (!chartJsPromise) {
      chartJsPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = CHART_JS_URL;
        s.integrity = CHART_JS_INTEGRITY;
        s.crossOrigin = 'anonymous';
        s.onload = () => resolve(window.Chart);
        s.onerror = (err) => {
          chartJsPromise = null;
          reject(err);
        };
        document.head.appendChild(s);
      });
    }
    return chartJsPromise;
  }

  function loadChartJs() {
    return customLoadChartJs ? customLoadChartJs() : defaultLoadChartJs();
  }

  function isElevOpen() {
    return Boolean(getEl('elev-panel')?.classList.contains('open'));
  }

  function updateElevLabel(hikeId, name) {
    if (elevChart && elevChart._hikeId === hikeId && isElevOpen()) {
      const lbl = getEl('elev-label');
      if (lbl) lbl.textContent = 'Elevation · ' + name;
    }
  }

  function updateElevUnits() {
    if (!elevChart || !isElevOpen()) return;
    if (!elevChart._cumKm || !elevChart._rawElesM) return;
    elevChart.data.labels = elevChart._cumKm.map((d) => rawDist(d).toFixed(2));
    elevChart.data.datasets[0].data = elevChart._rawElesM.map((e) => +rawElev(e).toFixed(1));
    elevChart.update('none');
  }

  function showElevHoverPoint(coord) {
    if (!coord) return;
    const Lref = getL();
    if (!Lref) return;
    const ll = [coord.lat, coord.lon];
    if (!elevHoverMarker) {
      elevHoverMarker = Lref.circleMarker(ll, {
        radius: 6,
        color: '#fff',
        weight: 3,
        fillColor: '#211a14',
        fillOpacity: 1,
        interactive: false,
      });
    } else {
      elevHoverMarker.setLatLng(ll);
    }
    if (!map.hasLayer(elevHoverMarker)) elevHoverMarker.addTo(map);
  }

  function hideElevHoverPoint() {
    lastHoverIdx = -1;
    if (elevHoverMarker && map.hasLayer(elevHoverMarker)) map.removeLayer(elevHoverMarker);
  }

  async function showElev(idOrIdx, { preservePopup = false } = {}) {
    const resolved = resolveHike(idOrIdx);
    const h = resolved?.hike;
    const i = resolved?.idx;
    if (!h || !h.coords?.length) return;
    const seq = ++elevShowSeq;
    if (!preservePopup) {
      clearRidgeSelection();
      map.closePopup();
      selectHike(h.id);
    }
    const labelEl = getEl('elev-label');
    if (labelEl) labelEl.textContent = 'Elevation · ' + h.name;
    getEl('elev-panel')?.classList.add('open');

    let ChartCtor;
    try {
      ChartCtor = await loadChartJs();
    } catch (e) {
      console.warn('Failed to load Chart.js:', e);
      return;
    }
    if (seq !== elevShowSeq || !isElevOpen()) return;

    const { cumKm, rawElesM, sampled } = sampleElevationProfile(h.coords, h.distKm, haversine);
    const labels = cumKm.map((d) => rawDist(d).toFixed(2));
    const elevs = rawElesM.map((e) => +rawElev(e).toFixed(1));
    const strokeColor = h.color || '#8b4513';
    lastHoverIdx = -1;

    if (elevChart) {
      elevChart._strokeColor = strokeColor;
      elevChart.data.labels = labels;
      elevChart.data.datasets[0].data = elevs;
      elevChart.data.datasets[0].borderColor = strokeColor;
      elevChart.update('none');
    } else {
      const ctx = getEl('elev-canvas').getContext('2d');
      elevChart = new ChartCtor(ctx, {
        type: 'line',
        data: {
          labels,
          datasets: [{
            data: elevs,
            borderColor: strokeColor,
            borderWidth: 1.5,
            fill: true,
            backgroundColor: getElevFillGradient,
            pointRadius: 0,
            tension: 0.3,
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          devicePixelRatio: Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2),
          interaction: { mode: 'index', intersect: false },
          onHover: (_e, els, chart) => {
            const idx = els.length ? els[0].index : -1;
            if (idx === lastHoverIdx) return;
            lastHoverIdx = idx;
            if (idx >= 0) showElevHoverPoint(chart._sampled?.[idx]);
            else hideElevHoverPoint();
          },
          plugins: {
            legend: { display: false },
            tooltip: {
              mode: 'index',
              intersect: false,
              callbacks: {
                title: (items) => `${items[0].label} ${distUnit()}`,
                label: (item) => `${item.raw} ${elevUnit()}`,
              },
              backgroundColor: '#fcf0ea',
              titleColor: '#211a14',
              bodyColor: '#52443a',
              borderColor: '#d7c3b7',
              borderWidth: 1,
              titleFont: { family: 'DM Mono', size: 11 },
              bodyFont: { family: 'DM Mono', size: 11 },
            },
          },
          scales: {
            x: {
              ticks: {
                autoSkip: false,
                font: { family: 'DM Mono', size: 10 },
                color: '#52443a',
                callback: function (v) { return this.getLabelForValue(v) + distUnit(); },
              },
              // Force evenly-spaced ticks that always include index 0 and the last
              // point, so the total distance is labeled at the right edge. autoSkip
              // is off above so Chart.js can't cull the endpoint tick.
              afterBuildTicks: (axis) => {
                const last = (axis.chart?.data?.labels?.length || 0) - 1;
                if (last < 1) {
                  axis.ticks = last === 0 ? [{ value: 0 }] : axis.ticks;
                  return;
                }
                const want = Math.min(5, last + 1);
                const seen = new Set();
                axis.ticks = [];
                for (let k = 0; k < want; k++) {
                  const value = Math.round((k * last) / (want - 1));
                  if (!seen.has(value)) {
                    seen.add(value);
                    axis.ticks.push({ value });
                  }
                }
              },
              grid: { color: '#d7c3b722' },
              border: { color: '#d7c3b7' },
            },
            y: {
              ticks: {
                maxTicksLimit: 4,
                font: { family: 'DM Mono', size: 10 },
                color: '#52443a',
                callback: (v) => `${v}${elevUnit()}`,
              },
              grid: { color: '#d7c3b722' },
              border: { color: '#d7c3b7' },
            },
          },
        },
      });
      elevChart._strokeColor = strokeColor;
    }

    elevChart._hikeId = h.id;
    elevChart._hikeIdx = i;
    elevChart._sampled = sampled;
    elevChart._cumKm = cumKm;
    elevChart._rawElesM = rawElesM;

    // Clear the map marker when the cursor leaves the chart area (onHover only
    // fires while over the canvas) or when a mobile touch lifts.
    if (!elevCanvasWired) {
      elevCanvasWired = true;
      const elevCanvas = getEl('elev-canvas');
      if (elevCanvas) {
        elevCanvas.onmouseleave = hideElevHoverPoint;
        elevCanvas.ontouchend = hideElevHoverPoint;
        elevCanvas.onpointerup = hideElevHoverPoint;
      }
    }
  }

  function closeElev() {
    elevShowSeq++;
    getEl('elev-panel')?.classList.remove('open');
    hideElevHoverPoint();
    if (!isHikePopupOpen()) {
      selectHike(null);
    }
  }

  return {
    loadChartJs,
    showElev,
    closeElev,
    updateElevUnits,
    updateElevLabel,
    isElevOpen,
    showElevHoverPoint,
    hideElevHoverPoint,
    _getChart: () => elevChart,
  };
}
