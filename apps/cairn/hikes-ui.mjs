/**
 * Cairn Hikes UI controller — stats chip, distance bands, hike popup & inline
 * metadata/notes editor, snap-to-trail toggle, O(1) track selection styling,
 * sidebar list with search/sort/in-view/On-Ridge filters, empty-state chrome,
 * and undoable toast snackbar.
 *
 * Zero top-level browser side effects: DOM, window, document, timers, and
 * Leaflet are only touched inside exported functions / factory methods.
 */
import {
  COVERAGE_M,
  getClearestQuadrant,
  computeDynamicOffset,
  getQuadrantPopupOptions,
} from './geo.mjs';
import { esc, compareHikesByDateDesc } from './utils.mjs';

const KM_TO_MI = 0.621371;
const intFmt = new Intl.NumberFormat();

/**
 * Fixed-threshold distance classification (miles, regardless of active display
 * units) used to tint mileage badges in the hike sidebar.
 */
export function distBandClass(distKm) {
  const mi = (Number(distKm) || 0) * KM_TO_MI;
  if (mi < 5) return 'dist-1';
  if (mi < 10) return 'dist-2';
  if (mi < 15) return 'dist-3';
  return 'dist-4';
}

export function createHikesUI(deps) {
  const {
    map,
    getL = () => globalThis.L,
    getEl = (id) => document.getElementById(id),
    getHikes,
    getHikeLayerMap = () => null,
    getRidgeRunsCache = () => new Map(),
    isRidgeVisible = () => false,
    getRidgeCoverageKm = () => null,
    getRidgeTotalKm = () => null,
    ensureRidgeData = () => false,
    loadRidgeStatic = async () => {},
    loadRidgeCacheForCurrentData = async () => {},
    snappedView = () => ({ coords: [], runs: [] }),
    hikePoints = (h) => h?.coords || [],
    classifyHikeAgainstRidge = () => ({ runs: [], stats: { anchors: 0, matchedM: 0, totalM: 0, bridgedM: 0 } }),
    getTrackLOD = () => null,
    dispDist,
    dispElev,
    rawDist,
    rawElev,
    distUnit,
    elevUnit,
    getSidebarTab = () => 'hikes',
    isInViewFilterOn = () => false,
    getInViewBounds = () => null,
    hikeIntersectsBounds = () => true,
    syncViewSwitcherHeader = () => {},
    closeRidgePopup = () => {},
    applyOp = () => {},
    updateElevLabel = () => {},
    isNarrow = () => false,
    closeHikeList = () => {},
    markProgrammaticMove = () => {},
    fitBoundsProgrammatic = () => {},
    styleConstants = {
      TRACK_WEIGHT: 3,
      TRACK_WEIGHT_SELECTED: 6,
      TRACK_OPACITY: 0.85,
      TRACK_OPACITY_OFF_RIDGE: 0.25,
      TRACK_OPACITY_SELECTED: 1.0,
      START_MARKER_RADIUS: 4,
      START_MARKER_RADIUS_SELECTED: 6,
    },
    requestRaf = (fn) => requestAnimationFrame(fn),
    nowMs = () => performance.now(),
  } = deps;

  let hikePopup = null;
  let selectedHikeId = null;
  let prevSelectedHikeId = null;
  let ridgeFilterOn = false;
  let ridgeFilterClassifyEpoch = 0;
  let sidebarFilterRaf = 0;
  let toastTimer = null;

  function renderChip() {
    const hikes = getHikes();
    const chip = getEl('stats-chip');
    if (!chip) return;
    if (!hikes.length) {
      const clearIds = ['chip-dist', 'chip-elev', 'chip-total-line', 'chip-bart-val', 'chip-bart-line'];
      for (const id of clearIds) {
        const el = getEl(id);
        if (el) el.textContent = '';
      }
      const bg = getEl('chip-bart-group');
      const bl = getEl('chip-bart-line');
      if (bg) bg.style.display = 'none';
      if (bl) bl.style.display = 'none';
      chip.classList.remove('visible', 'expanded');
      return;
    }
    const dk = hikes.reduce((s, h) => s + (Number.isFinite(h.distKm) ? h.distKm : 0), 0);
    const em = hikes.reduce((s, h) => s + (Number.isFinite(h.elevGain) ? h.elevGain : 0), 0);
    const distStr = rawDist(dk).toFixed(1) + ' ' + distUnit();
    const elevStrLong = intFmt.format(Math.round(rawElev(em))) + ' ' + elevUnit();
    const elevStrShort = (rawElev(em) / 1000).toFixed(1) + 'K ' + elevUnit();
    getEl('chip-dist').textContent = distStr;
    getEl('chip-elev').textContent = elevStrLong;
    const totalLine = getEl('chip-total-line');
    totalLine.textContent = '';
    const lblTotal = document.createElement('span');
    lblTotal.className = 'chip-label';
    lblTotal.textContent = 'TOTAL';
    totalLine.append(lblTotal, distStr + ' · ' + elevStrShort);

    const bartGroup = getEl('chip-bart-group');
    const bartLine = getEl('chip-bart-line');
    const ridgeCoverageKm = getRidgeCoverageKm();
    const ridgeTotalKm = getRidgeTotalKm();
    const bartOn = isRidgeVisible() && ridgeCoverageKm !== null && ridgeTotalKm !== null && ridgeTotalKm > 0;
    if (bartOn) {
      const pct = Math.min(100, (ridgeCoverageKm / ridgeTotalKm) * 100);
      const miles = rawDist(ridgeCoverageKm).toFixed(1) + '/' + rawDist(ridgeTotalKm).toFixed(1) + ' ' + distUnit();
      getEl('chip-bart-val').textContent = miles;
      getEl('chip-bar-fill').style.transform = 'scaleX(' + (pct / 100).toFixed(4) + ')';
      getEl('chip-note').textContent = 'within ' + COVERAGE_M + ' m of Ridge Trail';
      bartGroup.style.display = 'block';
      bartLine.textContent = '';
      const lblBart = document.createElement('span');
      lblBart.className = 'chip-label';
      lblBart.textContent = 'BART';
      bartLine.append(lblBart, miles + ' · ' + pct.toFixed(1) + '%');
      bartLine.style.display = 'block';
    } else {
      bartGroup.style.display = 'none';
      bartLine.style.display = 'none';
    }
    chip.classList.add('visible');
  }

  function resolveHikeIdx(idOrIdx) {
    const hikes = getHikes();
    return typeof idOrIdx === 'string' ? hikes.findIndex((h) => h.id === idOrIdx) : idOrIdx;
  }

  function snapNote(h) {
    if (!ensureRidgeData()) return '';
    const s = classifyHikeAgainstRidge(h).stats;
    if (!s.anchors) return 'no Ridge Trail match';
    const pct = Math.round((100 * s.matchedM) / Math.max(s.totalM, 1));
    const note = `${pct}% matched to Ridge Trail`;
    return s.bridgedM >= 1
      ? `${note} · ${Math.round(s.bridgedM)} m inferred across gaps`
      : note;
  }

  function popupHTML(h) {
    const eid = esc(h.id);
    const notesHtml = h.notes ? `<div class="popup-notes">${esc(h.notes)}</div>` : '';
    return `<div class="popup-name">${esc(h.name)}</div>
  <div class="popup-stats">
    <div class="popup-row"><span class="popup-key">Date</span><span class="popup-val">${esc(h.date || '—')}</span></div>
    <div class="popup-row"><span class="popup-key">Distance</span><span class="popup-val">${dispDist(h.distKm)}</span></div>
    <div class="popup-row"><span class="popup-key">Elev gain</span><span class="popup-val">${dispElev(h.elevGain)}</span></div>
  </div>
  ${notesHtml}
  <div class="popup-actions">
    <button type="button" class="popup-elev-btn" data-action="show-elev" data-id="${eid}">↗ Elevation</button>
    <button type="button" class="popup-edit-btn" data-action="edit-hike" data-id="${eid}" title="Edit hike" aria-label="Edit hike">✎ Edit</button>
    <button type="button" class="popup-del-btn" data-action="delete-hike" data-id="${eid}" title="Delete hike" aria-label="Delete hike">🗑</button>
  </div>
  <div class="popup-actions tight">
    <button type="button" class="popup-snap-btn${h.snapped ? ' on' : ''}" data-action="toggle-snap" data-id="${eid}"
      aria-pressed="${h.snapped ? 'true' : 'false'}">${h.snapped ? '✓ Snapped to trail' : '⇥ Snap to trail'}</button>
  </div>
  <div class="popup-snap-note">${snapNote(h)}</div>`;
  }

  function showHikePopup(idOrIdx, anchorLatLng) {
    const hikes = getHikes();
    const i = resolveHikeIdx(idOrIdx);
    const h = hikes[i];
    if (!h || !h.coords?.length) return;
    const pts = h.snapped && ensureRidgeData() ? snappedView(h).coords : h.coords;
    if (!pts?.length) return;

    closeRidgePopup();

    const Lref = getL();
    const p0 = pts[0];
    const anchor = anchorLatLng
      ? Lref.latLng(anchorLatLng.lat, anchorLatLng.lng !== undefined ? anchorLatLng.lng : anchorLatLng.lon)
      : Lref.latLng(p0.lat, p0.lng !== undefined ? p0.lng : p0.lon);

    const initialOpt = getQuadrantPopupOptions(anchor, pts);

    if (hikePopup && map.hasLayer(hikePopup)) {
      map.closePopup(hikePopup);
    }
    // Open with autoPan disabled first so measuring the rendered container and
    // applying the exact dynamic offset triggers only a single autoPan.
    hikePopup = Lref.popup({
      offset: initialOpt.offset,
      className: initialOpt.className,
      autoPan: false,
      autoPanPadding: [20, 20],
    })
      .setLatLng(anchor)
      .setContent(popupHTML(h, i))
      .openOn(map);
    hikePopup._quadrant = initialOpt.quadrant;

    if (hikePopup._container) {
      if (Lref.DomEvent?.disableClickPropagation) {
        Lref.DomEvent.disableClickPropagation(hikePopup._container);
      }
      hikePopup.options.offset = computeDynamicOffset(initialOpt.quadrant, hikePopup._container);
    }
    markProgrammaticMove(700);
    hikePopup.options.autoPan = true;
    hikePopup.update();

    const activePopup = hikePopup;
    if (typeof document !== 'undefined' && document.fonts && document.fonts.status !== 'loaded' && document.fonts.ready) {
      document.fonts.ready.then(() => {
        if (hikePopup === activePopup && map.hasLayer(activePopup) && activePopup._container && activePopup._quadrant && activePopup.options) {
          activePopup.options.offset = computeDynamicOffset(activePopup._quadrant, activePopup._container);
          activePopup.update?.();
        }
      });
    }

    selectHike(h.id);
  }

  function isHikePopupOpen() {
    return !!(hikePopup && map.hasLayer(hikePopup) && (typeof hikePopup.isOpen !== 'function' || hikePopup.isOpen()));
  }

  function closeHikePopup() {
    if (hikePopup && map.hasLayer(hikePopup)) {
      map.closePopup(hikePopup);
    }
  }

  function refreshOpenHikePopup() {
    if (hikePopup && map.hasLayer(hikePopup) && selectedHikeId) {
      const idx = resolveHikeIdx(selectedHikeId);
      const h = getHikes()[idx];
      if (h) {
        hikePopup.setContent(popupHTML(h, idx));
        if (hikePopup._container && hikePopup._quadrant && hikePopup.options) {
          hikePopup.options.offset = computeDynamicOffset(hikePopup._quadrant, hikePopup._container);
          hikePopup.update?.();
        }
      }
    }
  }

  function editHike(idOrIdx) {
    const i = resolveHikeIdx(idOrIdx);
    const h = getHikes()[i];
    if (!h || !hikePopup || !map.hasLayer(hikePopup)) return;
    const eid = esc(h.id);
    const formHtml = `<form class="popup-edit-form" data-id="${eid}">
    <label>Name
      <input type="text" id="popup-edit-name" value="${esc(h.name)}" maxlength="200" aria-label="Hike name"/>
    </label>
    <label>Date
      <input type="text" id="popup-edit-date" value="${esc(h.date || '')}" maxlength="64" placeholder="e.g. Apr 3, 2024" aria-label="Hike date"/>
    </label>
    <label>Notes
      <textarea id="popup-edit-notes" rows="3" maxlength="4000" placeholder="Trail conditions, highlights…" aria-label="Notes">${esc(h.notes || '')}</textarea>
    </label>
    <div class="popup-actions">
      <button type="submit" class="popup-save-btn">Save</button>
      <button type="button" class="popup-cancel-btn" data-action="cancel-edit" data-id="${eid}">Cancel</button>
    </div>
  </form>`;
    hikePopup.setContent(formHtml);
    if (hikePopup._container) {
      const quad = hikePopup._quadrant || getClearestQuadrant(hikePopup.getLatLng(), hikePoints(h));
      hikePopup._quadrant = quad;
      hikePopup.options.offset = computeDynamicOffset(quad, hikePopup._container);
      hikePopup.update();
    }
    getEl('popup-edit-name')?.focus?.();
  }

  function cancelHikeEdit(idOrIdx) {
    const i = resolveHikeIdx(idOrIdx);
    const h = getHikes()[i];
    if (h && hikePopup && map.hasLayer(hikePopup)) {
      hikePopup.setContent(popupHTML(h, i));
      if (hikePopup._container && hikePopup._quadrant) {
        hikePopup.options.offset = computeDynamicOffset(hikePopup._quadrant, hikePopup._container);
        hikePopup.update();
      }
    }
  }

  function saveHikeEdit(idOrIdx) {
    const i = resolveHikeIdx(idOrIdx);
    const h = getHikes()[i];
    if (!h) return;
    const rawName = getEl('popup-edit-name')?.value ?? '';
    const rawDate = getEl('popup-edit-date')?.value ?? '';
    const rawNotes = getEl('popup-edit-notes')?.value ?? '';
    const name = rawName.trim().slice(0, 200) || h.name;
    const date = rawDate.trim().slice(0, 64);
    const notes = rawNotes.trim().slice(0, 4000);
    const parsedMs = date ? Date.parse(date) : NaN;
    const dateMs = Number.isFinite(parsedMs) ? parsedMs : -Infinity;
    // Meta-only edit: zero map layer rebuilds and zero coverage recomputation.
    applyOp('update-hike', h.id, { meta: { name, date, dateMs, notes } }, { metaOnly: true });
    const updatedIdx = resolveHikeIdx(h.id);
    const updatedHike = getHikes()[updatedIdx];
    if (updatedHike && hikePopup && map.hasLayer(hikePopup)) {
      hikePopup.setContent(popupHTML(updatedHike, updatedIdx));
      if (hikePopup._container && hikePopup._quadrant) {
        hikePopup.options.offset = computeDynamicOffset(hikePopup._quadrant, hikePopup._container);
        hikePopup.update();
      }
    }
    if (updatedHike) updateElevLabel(h.id, updatedHike.name);
  }

  async function toggleSnap(idOrIdx) {
    const i = resolveHikeIdx(idOrIdx);
    const h = getHikes()[i];
    if (!h || !h.coords?.length) return;
    if (!ensureRidgeData()) {
      await loadRidgeStatic();
    }
    await loadRidgeCacheForCurrentData();
    if (!h.snapped && !classifyHikeAgainstRidge(h).stats.anchors) {
      if (typeof alert === 'function') {
        alert('No part of this hike matches the Ridge Trail closely enough to snap to it.');
      }
      return;
    }
    applyOp('update-hike', h.id, { meta: { snapped: !h.snapped } });
    if (hikePopup && map.hasLayer(hikePopup)) {
      const updatedIdx = resolveHikeIdx(h.id);
      const updatedHike = getHikes()[updatedIdx];
      if (updatedHike) {
        hikePopup.setContent(popupHTML(updatedHike, updatedIdx));
        if (hikePopup._container && hikePopup._quadrant) {
          hikePopup.options.offset = computeDynamicOffset(hikePopup._quadrant, hikePopup._container);
          hikePopup.update();
        }
      } else {
        map.closePopup(hikePopup);
      }
    }
  }

  function selectedHikeIndex() {
    if (!selectedHikeId) return null;
    const idx = getHikes().findIndex((h) => h.id === selectedHikeId);
    return idx >= 0 ? idx : null;
  }

  function applyHikeSelectionStyle(h, isSelected, ridgeActive) {
    if (!h) return;
    const {
      TRACK_WEIGHT,
      TRACK_WEIGHT_SELECTED,
      TRACK_OPACITY,
      TRACK_OPACITY_OFF_RIDGE,
      TRACK_OPACITY_SELECTED,
      START_MARKER_RADIUS,
      START_MARKER_RADIUS_SELECTED,
    } = styleConstants;
    if (h.lines) {
      for (const item of h.lines) {
        const opacity = isSelected
          ? TRACK_OPACITY_SELECTED
          : (ridgeActive && !item.onRidge ? TRACK_OPACITY_OFF_RIDGE : TRACK_OPACITY);
        const weight = isSelected ? TRACK_WEIGHT_SELECTED : TRACK_WEIGHT;
        item.layer.setStyle({ opacity, weight });
        if (isSelected) item.layer.bringToFront();
      }
    }
    const markerRadius = isSelected ? START_MARKER_RADIUS_SELECTED : START_MARKER_RADIUS;
    if (h.startMarker) {
      h.startMarker.setStyle({ radius: markerRadius, weight: 2.5 });
      if (isSelected) h.startMarker.bringToFront();
    }
    if (h.endMarker && h.endMarker !== h.startMarker) {
      h.endMarker.setStyle({ radius: isSelected ? 5.5 : 3.5, weight: isSelected ? 2 : 1.5 });
      if (isSelected) h.endMarker.bringToFront();
    }
    if (isSelected) {
      if (h.layer) h.layer.bringToFront();
      const layerMap = getHikeLayerMap();
      const bundle = layerMap ? layerMap.get(h.id) : null;
      bundle?.hitStart?.bringToFront();
      bundle?.hitEnd?.bringToFront();
    }
  }

  function selectHike(i) {
    const hikes = getHikes();
    let nextId = null;
    if (typeof i === 'string') {
      nextId = hikes.some((h) => h.id === i) ? i : null;
    } else if (typeof i === 'number' && i >= 0 && i < hikes.length) {
      nextId = hikes[i]?.id || null;
    }
    if (nextId === selectedHikeId && prevSelectedHikeId === selectedHikeId) {
      return;
    }
    const prevId = prevSelectedHikeId;
    selectedHikeId = nextId;
    prevSelectedHikeId = nextId;

    if (typeof document !== 'undefined') {
      document.querySelector?.('.hike-item.active')?.classList.remove('active');
      if (nextId !== null) {
        const selIdx = selectedHikeIndex();
        const activeEl = document.querySelector?.(`.hike-item[data-i="${selIdx}"]`);
        if (activeEl) {
          activeEl.classList.add('active');
          const sidebarEl = getEl('sidebar');
          const shouldScroll = !isNarrow() || !sidebarEl || sidebarEl.classList.contains('open');
          if (shouldScroll) {
            activeEl.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
          }
        }
      }
    }
    const ridgeActive = isRidgeVisible() && ensureRidgeData();
    if (prevId && prevId !== nextId) {
      const prevHike = hikes.find((h) => h.id === prevId);
      if (prevHike) applyHikeSelectionStyle(prevHike, false, ridgeActive);
    }
    if (nextId) {
      const nextHike = hikes.find((h) => h.id === nextId);
      if (nextHike) applyHikeSelectionStyle(nextHike, true, ridgeActive);
    }
  }

  function clearStaleSelection(liveIds) {
    if (selectedHikeId && !liveIds.has(selectedHikeId)) {
      selectedHikeId = null;
      prevSelectedHikeId = null;
      closeHikePopup();
      return true;
    }
    return false;
  }

  function handleActionKey(e, fn) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fn();
    }
  }

  function handleHikeItemKey(e, id) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      focusHike(id);
    }
  }

  function expandStatsChip() {
    getEl('stats-chip')?.classList.add('expanded');
  }

  function onSidebarFilterChange() {
    if (sidebarFilterRaf) return;
    sidebarFilterRaf = requestRaf(() => {
      sidebarFilterRaf = 0;
      updateSidebar();
    });
  }

  async function toggleRidgeFilter() {
    ridgeFilterOn = !ridgeFilterOn;
    ridgeFilterClassifyEpoch++;
    const epoch = ridgeFilterClassifyEpoch;
    const btn = getEl('filter-ridge');
    if (btn) {
      btn.setAttribute('aria-pressed', ridgeFilterOn ? 'true' : 'false');
      btn.classList.toggle('active', ridgeFilterOn);
    }
    if (!ridgeFilterOn) {
      if (btn) btn.textContent = 'On Ridge';
      updateSidebar();
      return;
    }
    if (!ensureRidgeData()) {
      if (btn) btn.textContent = 'On Ridge…';
      await loadRidgeStatic();
      if (epoch !== ridgeFilterClassifyEpoch || !ridgeFilterOn) {
        if (btn) btn.textContent = 'On Ridge';
        return;
      }
    }
    await loadRidgeCacheForCurrentData();
    if (epoch !== ridgeFilterClassifyEpoch || !ridgeFilterOn) {
      if (btn) btn.textContent = 'On Ridge';
      return;
    }
    const ridgeRunsCache = getRidgeRunsCache();
    const pendingIds = getHikes()
      .filter((h) => h.coords?.length && !h.snapped && h._onRidge === undefined && !ridgeRunsCache.has(h.id))
      .map((h) => h.id);
    if (pendingIds.length && ensureRidgeData()) {
      if (btn) btn.textContent = 'On Ridge…';
      let idx = 0;
      const step = () => {
        if (epoch !== ridgeFilterClassifyEpoch || !ridgeFilterOn) {
          if (btn) btn.textContent = 'On Ridge';
          return;
        }
        const deadline = nowMs() + 8;
        let done = 0;
        const layerMap = getHikeLayerMap();
        const curHikes = getHikes();
        while (idx < pendingIds.length) {
          const id = pendingIds[idx++];
          if (layerMap && !layerMap.has(id)) continue;
          const h = curHikes.find((x) => x.id === id);
          if (!h || !h.coords?.length) continue;
          classifyHikeAgainstRidge(h);
          done++;
          if (done >= 1 && nowMs() >= deadline) break;
        }
        if (idx < pendingIds.length) {
          requestRaf(step);
        } else {
          if (btn) btn.textContent = 'On Ridge';
          updateSidebar();
        }
      };
      requestRaf(step);
      return;
    }
    if (btn) btn.textContent = 'On Ridge';
    updateSidebar();
  }

  function updateSidebar() {
    const hikes = getHikes();
    const list = getEl('hike-list');
    if (!list) return;
    if (!hikes.length) {
      list.innerHTML = '<div class="empty-sidebar">No hikes loaded yet</div>';
      const countEl = getEl('hike-count');
      if (countEl) countEl.textContent = '0';
      syncViewSwitcherHeader();
      return;
    }
    const q = (getEl('hike-search')?.value || '').trim().toLowerCase();
    const sortMode = getEl('hike-sort')?.value || 'date';
    const ridgeReady = ensureRidgeData();
    const ridgeRunsCache = getRidgeRunsCache();
    const inViewOn = isInViewFilterOn();
    const bounds = getInViewBounds();
    const idxById = new Map();
    const displayed = [];
    for (let i = 0; i < hikes.length; i++) {
      const h = hikes[i];
      idxById.set(h.id, i);
      if (inViewOn && bounds && !hikeIntersectsBounds(h, bounds)) continue;
      if (q) {
        const searchText = typeof h._searchText === 'string'
          ? h._searchText
          : (String(h.name || '') + '\0' + String(h.notes || '')).toLowerCase();
        if (!searchText.includes(q)) continue;
      }
      if (ridgeFilterOn) {
        if (ridgeReady) {
          const onRidge = h._onRidge !== undefined
            ? h._onRidge
            : (ridgeRunsCache.has(h.id) ? ridgeRunsCache.get(h.id).runs.some((r) => r.onRidge) : false);
          if (!h.snapped && !onRidge) continue;
        } else if (!h.snapped) {
          continue;
        }
      }
      displayed.push(h);
    }
    if (sortMode === 'distance') {
      displayed.sort((a, b) => (b.distKm || 0) - (a.distKm || 0));
    } else if (sortMode === 'elevation') {
      displayed.sort((a, b) => (b.elevGain || 0) - (a.elevGain || 0));
    } else {
      displayed.sort(compareHikesByDateDesc);
    }
    const countEl = getEl('hike-count');
    if (countEl) {
      countEl.textContent = displayed.length === hikes.length
        ? String(hikes.length)
        : `${displayed.length}/${hikes.length}`;
    }
    syncViewSwitcherHeader();
    const addMore = getEl('add-more-btn');
    if (addMore) addMore.style.display = getSidebarTab() === 'hikes' ? 'block' : 'none';
    if (!displayed.length) {
      list.innerHTML = inViewOn
        ? '<div class="empty-sidebar">No hikes in this map area<br/><button type="button" class="empty-reset-btn" data-action="reset-in-view">Show all areas</button></div>'
        : '<div class="empty-sidebar">No hikes match the current filter</div>';
      return;
    }
    list.innerHTML = displayed.map((h) => {
      const idx = idxById.get(h.id);
      const eid = esc(h.id);
      return `
    <div class="hike-item${h.id === selectedHikeId ? ' active' : ''}" data-i="${idx}" data-id="${eid}" role="button" tabindex="0">
      <div class="hike-name" title="${esc(h.name)}">${esc(h.name)}</div>
      <div class="hike-meta"><span class="hike-dist ${distBandClass(h.distKm)}">${dispDist(h.distKm)}</span><span class="hike-elev">${dispElev(h.elevGain)}</span></div>
      <div class="hike-date">${esc(h.date || 'No date')}</div>
    </div>`;
    }).join('');
  }

  function focusHike(idOrIdx) {
    const i = resolveHikeIdx(idOrIdx);
    const h = getHikes()[i];
    if (h) {
      const pts = hikePoints(h);
      if (pts && pts.length) {
        const lod = getTrackLOD(pts);
        const bounds = lod?.bounds || (h.layer ? h.layer.getBounds() : null);
        if (bounds) fitBoundsProgrammatic(bounds, { padding: [40, 40] });
        const Lref = getL();
        showHikePopup(h.id, Lref.latLng(pts[0].lat, pts[0].lon));
      }
    }
    if (isNarrow()) closeHikeList();
  }

  function syncEmptyState() {
    const empty = !getHikes().length;
    const tab = getSidebarTab();
    const showDrop = empty && tab !== 'ridge';
    if (showDrop) closeRidgePopup();
    getEl('drop-zone')?.classList.toggle('hidden', !showDrop);
    const addMore = getEl('add-more-btn');
    if (addMore) addMore.style.display = (empty || tab !== 'hikes') ? 'none' : 'block';
    if (empty) {
      const countEl = getEl('hike-count');
      if (countEl) countEl.textContent = '0';
      syncViewSwitcherHeader();
    }
  }

  function showToast(message, { undoLabel = 'Undo', onUndo = null, durationMs = 5000 } = {}) {
    const toast = getEl('toast');
    const undoBtn = getEl('toast-undo');
    if (!toast || !undoBtn) return;
    const dismiss = () => { toast.classList.remove('show'); clearTimeout(toastTimer); toastTimer = null; };
    const lbl = getEl('toast-label');
    if (lbl) lbl.textContent = message;
    if (typeof onUndo === 'function') {
      undoBtn.textContent = undoLabel;
      undoBtn.style.display = '';
      undoBtn.onclick = () => { dismiss(); onUndo(); };
    } else {
      undoBtn.style.display = 'none';
      undoBtn.onclick = null;
    }
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(dismiss, durationMs);
  }

  function showUndoToast(message, onUndo) {
    showToast(message, { undoLabel: 'Undo', onUndo, durationMs: 30000 });
  }

  return {
    renderChip,
    expandStatsChip,
    resolveHikeIdx,
    popupHTML,
    showHikePopup,
    isHikePopupOpen,
    closeHikePopup,
    refreshOpenHikePopup,
    editHike,
    cancelHikeEdit,
    saveHikeEdit,
    snapNote,
    toggleSnap,
    getSelectedHikeId: () => selectedHikeId,
    selectedHikeIndex,
    applyHikeSelectionStyle,
    selectHike,
    clearStaleSelection,
    isRidgeFilterOn: () => ridgeFilterOn,
    cancelRidgeFilterClassification: () => { ridgeFilterClassifyEpoch++; },
    toggleRidgeFilter,
    onSidebarFilterChange,
    updateSidebar,
    focusHike,
    handleActionKey,
    handleHikeItemKey,
    syncEmptyState,
    showToast,
    showUndoToast,
  };
}
