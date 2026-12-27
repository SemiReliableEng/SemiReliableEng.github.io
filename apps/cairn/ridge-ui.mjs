/**
 * Cairn Bay Area Ridge Trail UI controller — section popups, highlight layer,
 * bbox-pruned nearest-section hit resolution, sidebar cards (untouched /
 * partial / done), search/region/status/in-view filtering, and sorting.
 *
 * Zero top-level browser side effects: DOM, window, document, timers, and
 * Leaflet are only touched inside exported factory methods.
 */
import {
  haversine,
  formatAllTrailsExploreUrl,
  computeDynamicOffset,
  getQuadrantPopupOptions,
} from './geo.mjs';
import { esc, formatGoogleMapsUrl, safeHttpUrl } from './utils.mjs';

export const SECTION_DONE_PCT = 98;

export function createRidgeUI(deps) {
  const {
    map,
    getL = () => globalThis.L,
    getEl = (id) => document.getElementById(id),
    getRidgeDetail,
    getRidgeSegments,
    getRidgeTotalKm,
    getPathToSectionId = () => null,
    isRidgeVisible,
    toggleRidgeTrail,
    getSidebarTab,
    isInViewFilterOn,
    getInViewBounds,
    sectionIntersectsBounds,
    syncViewSwitcherHeader = () => {},
    dispDist,
    rawDist,
    getLastLocatedLatLng = () => null,
    isNarrow = () => false,
    closeHikeList = () => {},
    markProgrammaticMove = () => {},
    fitBoundsProgrammatic = () => {},
    clearHikeSelectionAndPopup = () => {},
  } = deps;

  let ridgeHighlightLayer = null;
  let ridgePopup = null;
  let ridgeSectionMap = new Map();
  let ridgeSidebarDirty = true;
  let selectedRidgeSectionId = null;
  let ridgeSearchTimer = null;

  function ridgePopupHTML() {
    const segs = getRidgeSegments();
    return `<div style="font-family:'Playfair Display',serif;font-size:13px;color:#2c2416">Bay Area Ridge Trail</div>
     <div style="font-size:11px;color:#6b5e4a;margin-top:3px">${dispDist(getRidgeTotalKm())} total · ${segs ? segs.length : 0} segments</div>`;
  }

  function indexRidgeDetail(detail) {
    const sections = detail?.sections || [];
    for (const sec of sections) {
      sec._searchText = [sec.name, sec.county, sec.region, sec.parkManagers, sec.permit]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
    }
    ridgeSectionMap = new Map(sections.map((s) => [s.id, s]));
  }

  function clearRidgeHighlight() {
    if (ridgeHighlightLayer) {
      map.removeLayer(ridgeHighlightLayer);
      ridgeHighlightLayer = null;
    }
  }

  function closeRidgePopup({ clearSelection = true } = {}) {
    if (ridgePopup) {
      const prev = ridgePopup;
      ridgePopup = null;
      if (map.hasLayer(prev)) map.closePopup(prev);
    }
    if (clearSelection && selectedRidgeSectionId) {
      selectRidgeSection(null);
    }
  }

  function refreshOpenRidgePopup() {
    if (ridgePopup && map.hasLayer(ridgePopup) && selectedRidgeSectionId) {
      const sec = ridgeSectionMap.get(selectedRidgeSectionId);
      if (sec) {
        ridgePopup.setContent(ridgeSectionPopupHTML(sec));
        if (ridgePopup._container && ridgePopup._quadrant && ridgePopup.options) {
          ridgePopup.options.offset = computeDynamicOffset(ridgePopup._quadrant, ridgePopup._container);
          ridgePopup.update?.();
        }
      }
    }
  }

  function ridgeSectionPopupHTML(sec) {
    if (!sec) return '';
    const pct = Math.min(100, Math.max(0, Number(sec.pct) || 0));
    const isDone = pct >= SECTION_DONE_PCT;
    const subText = [sec.county, sec.region].filter(Boolean).join(' · ');

    const badges = [];
    if (sec.permit) {
      badges.push(`<span class="ridge-badge ridge-badge-permit">${esc(sec.permit)}</span>`);
    }
    const extraTypes = (sec.trailTypes || []).filter((t) => t && t !== 'Primary' && !(t === 'Restricted' && sec.permit));
    if (sec.restricted && !sec.permit && !extraTypes.includes('Restricted')) {
      extraTypes.push('Restricted');
    }
    for (const t of extraTypes) {
      badges.push(`<span class="ridge-badge ridge-badge-type">${esc(t)}</span>`);
    }

    const alltrailsUrl = safeHttpUrl(sec.alltrailsUrl, ['alltrails.com']);
    const exploreUrl = safeHttpUrl(formatAllTrailsExploreUrl(sec.uncoveredBbox || sec.bbox), ['alltrails.com']);
    const brtUrl = safeHttpUrl(sec.brtUrl, ['ridgetrail.org']);

    const ctas = [];
    if (alltrailsUrl) {
      ctas.push(`<a class="ridge-cta ridge-cta-primary" href="${esc(alltrailsUrl)}" target="_blank" rel="noopener noreferrer">AllTrails Route ↗</a>`);
    }
    if (exploreUrl) {
      const cls = alltrailsUrl ? 'ridge-cta ridge-cta-secondary' : 'ridge-cta ridge-cta-primary';
      ctas.push(`<a class="${cls}" href="${esc(exploreUrl)}" target="_blank" rel="noopener noreferrer">Explore Area on AllTrails ↗</a>`);
    }

    const links = [];
    if (brtUrl) {
      links.push(`<a href="${esc(brtUrl)}" target="_blank" rel="noopener noreferrer">Ridge Trail Guide ↗</a>`);
    }
    if (sec.endpoints?.start) {
      const startUrl = formatGoogleMapsUrl(sec.endpoints.start.lat, sec.endpoints.start.lon);
      if (startUrl) {
        links.push(`<a href="${esc(startUrl)}" target="_blank" rel="noopener noreferrer" aria-label="Open ${esc(sec.name)} start in Google Maps">Start ↗</a>`);
      }
    }
    if (sec.endpoints?.end) {
      const endUrl = formatGoogleMapsUrl(sec.endpoints.end.lat, sec.endpoints.end.lon);
      if (endUrl) {
        links.push(`<a href="${esc(endUrl)}" target="_blank" rel="noopener noreferrer" aria-label="Open ${esc(sec.name)} end in Google Maps">End ↗</a>`);
      }
    }

    const rightStat = isDone
      ? `<span class="ridge-popup-done">Completed ✓</span>`
      : `<span class="ridge-popup-left">${dispDist(sec.uncoveredKm)} left</span>`;

    return `<div class="popup-name">${esc(sec.name)}</div>
    ${subText ? `<div class="ridge-popup-sub">${esc(subText)}</div>` : ''}
    ${badges.length ? `<div class="ridge-badges">${badges.join('')}</div>` : ''}
    <div class="ridge-popup-bar-bg"><div class="ridge-popup-bar-fill${isDone ? ' done' : ''}" style="width:${pct.toFixed(1)}%"></div></div>
    <div class="ridge-popup-stats">
      <span class="ridge-popup-cov">${rawDist(sec.coveredKm).toFixed(1)}/${dispDist(sec.totalKm)} (${Math.round(pct)}%)</span>
      ${rightStat}
    </div>
    ${ctas.length ? `<div class="ridge-cta-stack">${ctas.join('')}</div>` : ''}
    ${links.length ? `<div class="ridge-meta-links">${links.join('')}</div>` : ''}`;
  }

  function getRidgeSectionAnchor(sec) {
    if (!sec) return null;
    const Lref = getL();
    if (sec.uncoveredRuns && sec.uncoveredRuns.length) {
      let best = sec.uncoveredRuns[0];
      for (const r of sec.uncoveredRuns) {
        if (r.lengthKm > best.lengthKm) best = r;
      }
      if (best.coords && best.coords.length) {
        const mid = best.coords[Math.floor(best.coords.length / 2)];
        return Lref.latLng(mid[0], mid[1]);
      }
    }
    if (sec.coveredRuns && sec.coveredRuns.length) {
      const c0 = sec.coveredRuns[0];
      if (c0.length) {
        const mid = c0[Math.floor(c0.length / 2)];
        return Lref.latLng(mid[0], mid[1]);
      }
    }
    if (sec.center) return Lref.latLng(sec.center.lat, sec.center.lon);
    return null;
  }

  function updateRidgeSelectionHighlight() {
    clearRidgeHighlight();
    const ridgeSegments = getRidgeSegments();
    if (!isRidgeVisible() || !selectedRidgeSectionId || !ridgeSegments) return;
    const sec = ridgeSectionMap.get(selectedRidgeSectionId);
    if (!sec) return;

    const Lref = getL();
    const layers = [];
    const covCoords = (sec.coveredRuns || []).filter((c) => c.length >= 2);
    const uncovCoords = (sec.uncoveredRuns || []).map((r) => r.coords).filter((c) => c.length >= 2);
    if (covCoords.length) {
      layers.push(Lref.polyline(covCoords, {
        color: '#ffffff', weight: 6, opacity: 0.7, lineCap: 'round', lineJoin: 'round', pane: 'ridgePane', interactive: false,
      }));
      layers.push(Lref.polyline(covCoords, {
        color: '#d97706', weight: 3.5, opacity: 0.7, dashArray: '5 4', lineCap: 'round', lineJoin: 'round', pane: 'ridgePane', interactive: false,
      }));
    }
    if (uncovCoords.length) {
      layers.push(Lref.polyline(uncovCoords, {
        color: '#ffffff', weight: 8, opacity: 0.95, lineCap: 'round', lineJoin: 'round', pane: 'ridgePane', interactive: false,
      }));
      layers.push(Lref.polyline(uncovCoords, {
        color: '#b45309', weight: 5, opacity: 0.98, lineCap: 'round', lineJoin: 'round', pane: 'ridgePane', interactive: false,
      }));
    }
    if (!layers.length) {
      const fallback = (sec.pathIndices || [])
        .map((pIdx) => ridgeSegments[pIdx])
        .filter((seg) => seg && seg.length >= 2)
        .map((seg) => seg.map((c) => [c.lat, c.lon]));
      if (fallback.length) {
        layers.push(Lref.polyline(fallback, {
          color: '#ffffff', weight: 8, opacity: 0.95, lineCap: 'round', lineJoin: 'round', pane: 'ridgePane', interactive: false,
        }));
        layers.push(Lref.polyline(fallback, {
          color: '#b45309', weight: 5, opacity: 0.98, lineCap: 'round', lineJoin: 'round', pane: 'ridgePane', interactive: false,
        }));
      }
    }
    if (layers.length) {
      ridgeHighlightLayer = Lref.layerGroup(layers).addTo(map);
    }
  }

  function selectRidgeSection(secId) {
    selectedRidgeSectionId = (secId && ridgeSectionMap.has(secId)) ? secId : null;
    if (selectedRidgeSectionId) {
      clearHikeSelectionAndPopup();
    }
    if (typeof document !== 'undefined') {
      document.querySelector?.('.ridge-item.active')?.classList.remove('active');
      if (selectedRidgeSectionId) {
        for (const el of document.querySelectorAll?.('#ridge-list .ridge-item') || []) {
          if (el.dataset.secId === selectedRidgeSectionId) {
            el.classList.add('active');
            if (getSidebarTab() === 'ridge') {
              el.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
            }
            break;
          }
        }
      }
    }
    updateRidgeSelectionHighlight();
  }

  function getRidgeSectionCoords(sec) {
    if (!sec) return [];
    const ridgeSegments = getRidgeSegments();
    const pts = [];
    if (ridgeSegments && Array.isArray(sec.pathIndices)) {
      for (const pIdx of sec.pathIndices) {
        const seg = ridgeSegments[pIdx];
        if (!seg?.length) continue;
        for (let i = 0; i < seg.length; i++) pts.push(seg[i]);
      }
    }
    if (pts.length) return pts;
    for (const r of sec.uncoveredRuns || []) {
      if (!r?.coords?.length) continue;
      for (let i = 0; i < r.coords.length; i++) pts.push(r.coords[i]);
    }
    for (const c of sec.coveredRuns || []) {
      if (!c?.length) continue;
      for (let i = 0; i < c.length; i++) pts.push(c[i]);
    }
    return pts;
  }

  function showRidgeSectionPopup(secId, anchorLatLng) {
    const sec = ridgeSectionMap.get(secId);
    if (!sec) return;
    const Lref = getL();
    const anchor = anchorLatLng
      ? Lref.latLng(anchorLatLng.lat, anchorLatLng.lng !== undefined ? anchorLatLng.lng : anchorLatLng.lon)
      : getRidgeSectionAnchor(sec);
    if (!anchor) return;

    // Clear reference before closing any previous popup so its remove listener
    // does not clear the newly selected section.
    closeRidgePopup({ clearSelection: false });
    selectRidgeSection(sec.id);

    const initialOpt = getQuadrantPopupOptions(anchor, getRidgeSectionCoords(sec), null, 'cairn-ridge-popup');
    const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1024;
    const maxW = Math.min(276, Math.max(200, vw - 64));
    const minW = Math.min(220, Math.max(180, vw - 80));
    // Open with autoPan disabled first so measuring the rendered container and
    // applying the exact dynamic offset triggers only a single autoPan.
    const popup = Lref.popup({
      offset: initialOpt.offset,
      className: initialOpt.className,
      maxWidth: maxW,
      minWidth: minW,
      autoPan: false,
      autoPanPaddingTopLeft: [16, 16],
      autoPanPaddingBottomRight: [16, isNarrow() ? 104 : 32],
    })
      .setLatLng(anchor)
      .setContent(ridgeSectionPopupHTML(sec))
      .openOn(map);
    popup._quadrant = initialOpt.quadrant;

    if (popup._container) {
      if (Lref.DomEvent?.disableClickPropagation) {
        Lref.DomEvent.disableClickPropagation(popup._container);
      }
      if (popup.options) {
        popup.options.offset = computeDynamicOffset(initialOpt.quadrant, popup._container);
      }
    }
    markProgrammaticMove(700);
    if (popup.options) popup.options.autoPan = true;
    popup.update?.();

    ridgePopup = popup;
    if (typeof document !== 'undefined' && document.fonts && document.fonts.status !== 'loaded' && document.fonts.ready) {
      document.fonts.ready.then(() => {
        if (ridgePopup === popup && map.hasLayer(popup) && popup._container && popup._quadrant && popup.options) {
          popup.options.offset = computeDynamicOffset(popup._quadrant, popup._container);
          popup.update?.();
        }
      });
    }
    popup.on('remove', () => {
      if (ridgePopup === popup) {
        ridgePopup = null;
        selectRidgeSection(null);
      }
    });
  }

  function findNearestRidgeSection(latlng) {
    const ridgeDetail = getRidgeDetail();
    const ridgeSegments = getRidgeSegments();
    const pathToSectionId = getPathToSectionId();
    if (!latlng || !ridgeDetail?.sections?.length || !ridgeSegments?.length) return null;
    const pLat = latlng.lat;
    const pLon = latlng.lng !== undefined ? latlng.lng : latlng.lon;
    if (!Number.isFinite(pLat) || !Number.isFinite(pLon)) return null;
    const latM = 111320;
    const lonM = 111320 * Math.cos((pLat * Math.PI) / 180);
    let bestSecId = null;
    let bestD2 = Infinity;

    for (const sec of ridgeDetail.sections) {
      const box = sec.bbox;
      if (box) {
        const dLatDeg = pLat < box.minLat ? (box.minLat - pLat) : (pLat > box.maxLat ? (pLat - box.maxLat) : 0);
        const dLonDeg = pLon < box.minLon ? (box.minLon - pLon) : (pLon > box.maxLon ? (pLon - box.maxLon) : 0);
        const bdy = dLatDeg * latM;
        const bdx = dLonDeg * lonM;
        if (bdx * bdx + bdy * bdy >= bestD2) continue;
      }
      for (const pIdx of (sec.pathIndices || [])) {
        const seg = ridgeSegments[pIdx];
        if (!seg || seg.length < 2) continue;
        const ownerId = (pathToSectionId && pathToSectionId[pIdx]) || sec.id;
        for (let i = 1; i < seg.length; i++) {
          const a = seg[i - 1];
          const b = seg[i];
          const px = (pLon - a.lon) * lonM;
          const py = (pLat - a.lat) * latM;
          const bx = (b.lon - a.lon) * lonM;
          const by = (b.lat - a.lat) * latM;
          const len2 = bx * bx + by * by;
          const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / len2));
          const dx = px - t * bx;
          const dy = py - t * by;
          const d2 = dx * dx + dy * dy;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestSecId = ownerId;
          }
        }
      }
    }
    return bestSecId;
  }

  function filterRidgeSections() {
    const allSections = getRidgeDetail()?.sections || [];
    const q = (getEl('ridge-search')?.value || '').trim().toLowerCase();
    const regionVal = getEl('ridge-region')?.value || 'all';
    const statusVal = getEl('ridge-status')?.value || 'remaining';
    const inViewOn = isInViewFilterOn();
    const bounds = getInViewBounds();
    const displayed = allSections.filter((sec) => {
      if (inViewOn && bounds && !sectionIntersectsBounds(sec, bounds)) return false;
      if (regionVal !== 'all' && sec.region !== regionVal) return false;
      const pct = Number(sec.pct) || 0;
      if (statusVal === 'remaining' && pct >= SECTION_DONE_PCT) return false;
      if (statusVal === 'partial' && !(pct > 0 && pct < SECTION_DONE_PCT)) return false;
      if (statusVal === 'untouched' && pct !== 0) return false;
      if (statusVal === 'completed' && pct < SECTION_DONE_PCT) return false;
      if (q) {
        const hay = sec._searchText ?? [sec.name, sec.county, sec.region, sec.parkManagers, sec.permit]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return { allSections, displayed };
  }

  function updateRidgeCountBadge(displayedCount, allSections) {
    const countEl = getEl('ridge-count');
    if (!countEl) return;
    if (!Array.isArray(allSections) || !allSections.length) {
      countEl.textContent = '—';
      countEl.title = 'Ridge Trail sections';
      syncViewSwitcherHeader();
      return;
    }
    const total = allSections.length;
    const remaining = allSections.reduce((n, s) => n + ((Number(s.pct) || 0) < SECTION_DONE_PCT ? 1 : 0), 0);
    countEl.textContent = displayedCount === total
      ? String(total)
      : `${displayedCount}/${total}`;
    countEl.title = displayedCount === total
      ? `${remaining} remaining of ${total} sections`
      : `${displayedCount} matching · ${remaining} remaining of ${total} sections`;
    syncViewSwitcherHeader();
  }

  function markRidgeSidebarDirty() {
    if (getSidebarTab() === 'ridge') {
      updateRidgeSidebar();
      return;
    }
    ridgeSidebarDirty = true;
    const ridgeDetail = getRidgeDetail();
    if (!ridgeDetail || !Array.isArray(ridgeDetail.sections)) {
      updateRidgeCountBadge(0, null);
      return;
    }
    const { allSections, displayed } = filterRidgeSections();
    updateRidgeCountBadge(displayed.length, allSections);
  }

  function updateRidgeSidebar() {
    const list = getEl('ridge-list');
    if (!list) return;
    const ridgeDetail = getRidgeDetail();
    if (!ridgeDetail || !Array.isArray(ridgeDetail.sections)) {
      updateRidgeCountBadge(0, null);
      return;
    }
    ridgeSidebarDirty = false;
    const sortMode = getEl('ridge-sort')?.value || 'uncovered';
    const { allSections, displayed } = filterRidgeSections();

    let refPt = null;
    const distBySec = new Map();
    if (sortMode === 'nearest') {
      const rawRef = getLastLocatedLatLng() || map.getCenter();
      if (rawRef && Number.isFinite(rawRef.lat)) {
        refPt = { lat: rawRef.lat, lon: rawRef.lng !== undefined ? rawRef.lng : rawRef.lon };
        for (const sec of displayed) {
          distBySec.set(sec.id, sec.center ? haversine(refPt, sec.center) : Infinity);
        }
      }
    }

    displayed.sort((a, b) => {
      if (sortMode === 'nearest') {
        const da = distBySec.get(a.id) ?? Infinity;
        const db = distBySec.get(b.id) ?? Infinity;
        if (da !== db) return da - db;
        return (a.sectionNumber ?? 9999) - (b.sectionNumber ?? 9999);
      }
      if (sortMode === 'almost') {
        const aDone = (a.pct || 0) >= SECTION_DONE_PCT ? 1 : 0;
        const bDone = (b.pct || 0) >= SECTION_DONE_PCT ? 1 : 0;
        if (aDone !== bDone) return aDone - bDone;
        if (b.pct !== a.pct) return (b.pct || 0) - (a.pct || 0);
        return (a.uncoveredKm || 0) - (b.uncoveredKm || 0);
      }
      if (sortMode === 'shortest') {
        const aDone = (a.pct || 0) >= SECTION_DONE_PCT ? 1 : 0;
        const bDone = (b.pct || 0) >= SECTION_DONE_PCT ? 1 : 0;
        if (aDone !== bDone) return aDone - bDone;
        if (a.uncoveredKm !== b.uncoveredKm) return (a.uncoveredKm || 0) - (b.uncoveredKm || 0);
        return (a.sectionNumber ?? 9999) - (b.sectionNumber ?? 9999);
      }
      if (sortMode === 'order') {
        const diff = (a.sectionNumber ?? 9999) - (b.sectionNumber ?? 9999);
        return diff !== 0 ? diff : String(a.id).localeCompare(String(b.id));
      }
      // Default: 'uncovered' (Most uncovered)
      if (b.uncoveredKm !== a.uncoveredKm) return (b.uncoveredKm || 0) - (a.uncoveredKm || 0);
      return (a.sectionNumber ?? 9999) - (b.sectionNumber ?? 9999);
    });

    updateRidgeCountBadge(displayed.length, allSections);

    if (!displayed.length) {
      list.innerHTML = isInViewFilterOn()
        ? '<div class="empty-sidebar">No Ridge sections in this map area<br/><button type="button" class="empty-reset-btn" data-action="reset-in-view">Show all areas</button></div>'
        : '<div class="empty-sidebar">No Ridge sections match the current filter</div>';
      return;
    }

    list.innerHTML = displayed.map((sec) => {
      const sid = esc(sec.id);
      const pct = Math.min(100, Math.max(0, Number(sec.pct) || 0));
      const isDone = pct >= SECTION_DONE_PCT;
      const isPartial = pct > 0 && !isDone;
      const stateClass = isDone ? 'is-done' : isPartial ? 'is-partial' : 'is-untouched';
      const distKmAway = sortMode === 'nearest' ? distBySec.get(sec.id) : null;
      const locLabel = [sec.county || sec.region || '', Number.isFinite(distKmAway) ? `${dispDist(distKmAway)} away` : '']
        .filter(Boolean)
        .join(' · ');
      const permitHtml = sec.permit
        ? `<span class="ridge-badge ridge-badge-permit">${esc(sec.permit)}</span>`
        : '';
      const pctLabel = pct < 1 ? '&lt;1%' : `${Math.round(pct)}%`;
      const statsHtml = isDone
        ? `<span class="ridge-stat-done">Done ✓</span><span class="ridge-stat-cov">${dispDist(sec.totalKm)}</span>`
        : isPartial
          ? `<span class="ridge-stat-left">${dispDist(sec.uncoveredKm)} left</span><span class="ridge-stat-cov">${rawDist(sec.coveredKm).toFixed(1)}/${dispDist(sec.totalKm)} (${pctLabel})</span>`
          : `<span class="ridge-stat-untouched">${dispDist(sec.totalKm)}</span><span class="ridge-stat-cov">Not started</span>`;
      const barHtml = isDone || isPartial
        ? `<div class="ridge-mini-fill${isDone ? ' done' : ''}" style="width:${pct.toFixed(1)}%"></div>`
        : '';

      return `
    <div class="ridge-item ${stateClass}${sec.id === selectedRidgeSectionId ? ' active' : ''}" data-sec-id="${sid}" role="button" tabindex="0">
      <div class="ridge-item-name" title="${esc(sec.name)}">${esc(sec.name)}</div>
      <div class="ridge-item-sub">${locLabel ? `<span>${esc(locLabel)}</span>` : ''}${permitHtml}</div>
      <div class="ridge-mini-bar">${barHtml}</div>
      <div class="ridge-item-stats">${statsHtml}</div>
    </div>`;
    }).join('');
  }

  function flushRidgeSidebarIfDirty() {
    if (ridgeSidebarDirty) {
      updateRidgeSidebar();
    }
  }

  function onRidgeFilterChange() {
    updateRidgeSidebar();
  }

  function onRidgeSearchInput() {
    clearTimeout(ridgeSearchTimer);
    ridgeSearchTimer = setTimeout(() => {
      ridgeSearchTimer = null;
      updateRidgeSidebar();
    }, 100);
  }

  async function focusRidgeSection(secId) {
    if (!secId) return;
    const ridgeDetail = getRidgeDetail();
    if (ridgeDetail && !ridgeSectionMap.has(secId)) return;
    if (!isRidgeVisible()) {
      await toggleRidgeTrail(true);
    }
    const sec = ridgeSectionMap.get(secId);
    if (!sec) return;
    getEl('drop-zone')?.classList.add('hidden');
    const box = sec.uncoveredBbox || sec.bbox;
    if (box) {
      fitBoundsProgrammatic(
        [[box.minLat, box.minLon], [box.maxLat, box.maxLon]],
        { padding: [40, 40], maxZoom: 15 }
      );
    }
    const anchor = getRidgeSectionAnchor(sec);
    showRidgeSectionPopup(secId, anchor);
    if (isNarrow()) closeHikeList();
  }

  return {
    ridgePopupHTML,
    indexRidgeDetail,
    clearRidgeHighlight,
    closeRidgePopup,
    refreshOpenRidgePopup,
    isRidgePopupOpen: () => Boolean(ridgePopup && map.hasLayer(ridgePopup)),
    isRidgePopup: (popup) => Boolean(popup && popup === ridgePopup),
    getSelectedRidgeSectionId: () => selectedRidgeSectionId,
    ridgeSectionPopupHTML,
    getRidgeSectionAnchor,
    updateRidgeSelectionHighlight,
    selectRidgeSection,
    showRidgeSectionPopup,
    findNearestRidgeSection,
    filterRidgeSections,
    updateRidgeCountBadge,
    markRidgeSidebarDirty,
    updateRidgeSidebar,
    flushRidgeSidebarIfDirty,
    onRidgeFilterChange,
    onRidgeSearchInput,
    focusRidgeSection,
  };
}
