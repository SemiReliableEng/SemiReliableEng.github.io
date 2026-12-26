// Cairn GitHub sync, snapshot/blob IO, weekly compaction, settings modal, and
// settings footer version line. Extracted from index.html (Option A modularization).
// Zero top-level browser side effects so Node unit/linkage tests can import cleanly.

import {
  PersonalSync,
  buildPath,
  encodeBase64Utf8,
  decodeBase64Utf8,
} from './shared/personal-sync.mjs';

export function initSyncUI(state = window.cairnState, { autoBoot = true } = {}) {
  const $ = id => document.getElementById(id);

  const APP_NAME = 'cairn';
  const SETTINGS_KEY = 'cairn_gh_settings';
  const SNAPSHOT_SHA_KEY = 'cairn_snapshot_sha';
  const SNAPSHOT_ETAG_KEY = 'cairn_snapshot_etag';
  const COMPACT_SLOT_KEY = 'cairn_compaction_slot';
  const LAST_COMPACTION_KEY = 'cairn_last_compaction_at';
  const SYNC_LOG_MAX = 40;
  const syncLog = [];

  // Grace window: ops within this many ms of now are NOT absorbed during
  // compaction. Keeps a freshly-created op from another device whose push
  // is still in flight out of the snapshot until it's had a chance to land.
  const COMPACT_GRACE_MS = 5 * 60 * 1000;
  // Minimum between successful compactions. Combined with a per-device
  // random weekly slot to spread compaction timing across devices.
  const COMPACT_MIN_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
  // Minimum number of absorb-eligible ops to bother running a compaction.
  const COMPACT_MIN_OPS = 10;

  if (!state) throw new Error('cairnState not initialized — inline <script type="module"> must run first');

  function getSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }
  function setSettings(s) {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  }
  function clearSettings() {
    localStorage.removeItem(SETTINGS_KEY);
  }

  function renderSyncLog(force = false) {
    if (!force && !$('modal-settings')?.classList.contains('open')) return;
    const el = $('sync-log');
    if (el) {
      el.textContent = syncLog.length ? syncLog.join('\n') : 'No sync activity yet.';
      el.scrollTop = el.scrollHeight;
    }
  }

  function appendLog(line) {
    const ts = new Date().toTimeString().slice(0, 8);
    syncLog.push(`[${ts}] ${line}`);
    while (syncLog.length > SYNC_LOG_MAX) syncLog.shift();
    renderSyncLog(false);
  }

  function setStatus(kind, label) {
    const pill = $('sync-status');
    const lbl = $('sync-label');
    if (!pill || !lbl) return;
    pill.classList.remove('syncing', 'ok', 'error');
    if (kind && kind !== 'local') pill.classList.add(kind);
    lbl.textContent = label;
  }

  // Initial status: if unconfigured we say "local"; otherwise we'll update
  // once the first push/pull emits a status event.
  setStatus(null, getSettings() ? 'idle' : 'local');

  const sync = PersonalSync.create({
    appName: APP_NAME,
    deviceId: state.DEVICE_ID,
    getSettings,
    getDeviceOps: () => state.getDeviceOps(),
    onOpsMerged: (allOps) => state.onOpsMerged(allOps),
  });
  sync.on('log', appendLog);
  sync.on('status', setStatus);

  const _schedulePush = sync.schedulePush.bind(sync);
  const _pushNow = sync.pushNow.bind(sync);
  const _pull = sync.pull.bind(sync);
  let lastPullSuccessAt = 0;

  // ── Snapshot IO (app-layer; the shared module is ops-only today) ─────
  // Hard-coded under apps/cairn/ so it inherits the same isolation the
  // module enforces for ops. If/when this pattern stabilizes across both
  // apps it's a candidate for extraction into personal-sync.mjs.
  const SNAPSHOT_REL = 'snapshot.json';
  const USERNAME_RE = /^[a-zA-Z0-9-]+$/;
  const REPO_RE = /^[a-zA-Z0-9._-]+$/;
  function assertValidRepoSettings(settings) {
    if (!settings || typeof settings.username !== 'string' || !USERNAME_RE.test(settings.username)) {
      throw new Error('Invalid GitHub username');
    }
    if (
      typeof settings.repo !== 'string' ||
      !REPO_RE.test(settings.repo) ||
      settings.repo === '.' ||
      settings.repo === '..'
    ) {
      throw new Error('Invalid GitHub repository name');
    }
  }
  function snapshotUrl(settings) {
    assertValidRepoSettings(settings);
    const rel = buildPath(APP_NAME, SNAPSHOT_REL);
    return `https://api.github.com/repos/${settings.username}/${settings.repo}/contents/${rel}`;
  }
  function ghHeaders(token) {
    return {
      Authorization: `token ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/vnd.github.v3+json',
    };
  }
  function b64encode(str) { return encodeBase64Utf8(str); }
  function b64decode(b64) { return decodeBase64Utf8(b64); }

  async function fetchSnapshot(settings) {
    assertValidRepoSettings(settings);
    let cachedSha = null;
    let cachedEtag = null;
    try {
      cachedSha = localStorage.getItem(SNAPSHOT_SHA_KEY) || null;
      cachedEtag = localStorage.getItem(SNAPSHOT_ETAG_KEY) || null;
    } catch {}
    const headers = ghHeaders(settings.token);
    const canReuseLocal = !!state.snapshot && !!(cachedSha || cachedEtag);
    if (canReuseLocal) {
      headers['If-None-Match'] = cachedEtag || `"${cachedSha}"`;
    }
    const res = await fetch(snapshotUrl(settings), { headers });
    if (res.status === 304 && canReuseLocal) {
      return { snapshot: state.snapshot, sha: cachedSha, etag: cachedEtag, notModified: true };
    }
    if (res.status === 404) return { snapshot: null, sha: null, etag: null, notModified: false };
    if (!res.ok) throw new Error(`snapshot GET ${res.status}`);
    const etag = res.headers?.get?.('etag') || null;
    const data = await res.json().catch(() => ({}));
    // Short-circuit BEFORE fetching >1MB /git/blobs/{sha}, base64 decoding,
    // JSON parsing, or writing to localStorage when remote SHA matches local.
    if (canReuseLocal && data?.sha && cachedSha && data.sha === cachedSha) {
      if (etag) { try { localStorage.setItem(SNAPSHOT_ETAG_KEY, etag); } catch {} }
      return { snapshot: state.snapshot, sha: data.sha, etag, notModified: true };
    }
    let b64 = data?.content;
    // Contents API returns empty content for files >1MB. Fall back to git blob API.
    if (!b64 && data?.sha) {
      if (!/^[a-f0-9]{40}$/i.test(data.sha)) {
        throw new Error(`invalid snapshot blob sha: ${data.sha}`);
      }
      const blobRes = await fetch(
        `https://api.github.com/repos/${settings.username}/${settings.repo}/git/blobs/${data.sha}`,
        { headers: ghHeaders(settings.token) }
      );
      if (!blobRes.ok) {
        throw new Error(`snapshot blob GET ${blobRes.status}`);
      }
      const blobData = await blobRes.json().catch(() => ({}));
      if (blobData?.encoding === 'base64') b64 = blobData.content;
    }
    if (!b64) return { snapshot: null, sha: data?.sha || null, etag, notModified: false };
    const parsed = JSON.parse(b64decode(b64));
    return { snapshot: parsed, sha: data.sha, etag, notModified: false };
  }

  async function putSnapshot(settings, snap, sha, message) {
    const body = {
      message: message || `apps/${APP_NAME}/snapshot.json: compaction`,
      content: b64encode(JSON.stringify(snap)),
      ...(sha ? { sha } : {}),
    };
    const res = await fetch(snapshotUrl(settings), {
      method: 'PUT',
      headers: ghHeaders(settings.token),
      body: JSON.stringify(body),
    });
    if (res.status === 409 || res.status === 422) return { status: 'conflict' };
    if (!res.ok) return { status: 'error', code: res.status };
    const data = await res.json().catch(() => ({}));
    return { status: 'ok', sha: data?.content?.sha };
  }

  // ── Remote track blobs (content-addressed immutable geometry) ────────
  const BLOB_FETCH_CONCURRENCY = 4;
  const BLOB_UPLOAD_CONCURRENCY = 3;
  const blobFetchInFlight = new Set();

  async function ensureMissingBlobs(snap) {
    if (!snap || !getSettings()) return 0;
    const allMissing = state.findMissingBlobRefs(snap, state.blobMap, state.ops);
    const missing = allMissing.filter(ref => !blobFetchInFlight.has(ref));
    if (!missing.length) return 0;
    for (const ref of missing) blobFetchInFlight.add(ref);

    appendLog(`↻ Downloading ${missing.length} track blob(s)…`);
    const hadAnyCoords = state.hikes.some(h => h.coords && h.coords.length > 0);
    const fetched = [];
    let failed = 0;
    let cursor = 0;

    const worker = async () => {
      while (cursor < missing.length) {
        const ref = missing[cursor++];
        try {
          const raw = await sync.getBlob(ref);
          if (!raw) {
            failed++;
            continue;
          }
          const parsed = JSON.parse(raw);
          const pointsPacked = parsed?.pointsPacked;
          if (state.isValidPackedPoints(pointsPacked)) {
            state.blobMap.set(ref, pointsPacked);
            fetched.push({ blobRef: ref, pointsPacked });
          } else {
            failed++;
          }
        } catch (e) {
          failed++;
          appendLog(`⚠ Blob fetch failed (${ref}): ${e.message}`);
        } finally {
          blobFetchInFlight.delete(ref);
        }
      }
    };

    const count = Math.min(BLOB_FETCH_CONCURRENCY, missing.length);
    await Promise.all(Array.from({ length: count }, worker));

    if (fetched.length) {
      await state.saveBlobs(fetched);
      state.materializeInto(state.hikes);
      if (state.hikes.length) state.dropZoneHide();
      state.renderAll();
      state.syncEmptyState();
      if (!hadAnyCoords && state.hikes.some(h => h.coords && h.coords.length > 0)) {
        state.fitAllHikes();
      }
      state.tilePrefetchSchedule();
      appendLog(`✓ Loaded ${fetched.length} track blob(s)${failed ? ` (${failed} failed)` : ''}`);
    } else if (failed) {
      appendLog(`⚠ Failed to load ${failed} track blob(s)`);
    }
    return fetched.length;
  }
  state.ensureBlobsLoaded = ensureMissingBlobs;

  // ── Pull wrapper: refresh snapshot alongside ops ─────────────────────
  // Fetch the remote snapshot first so that the filter-covered-ops pass in
  // onOpsMerged uses the newest snapshot. On the 404-empty-ops path the
  // module returns early without invoking onOpsMerged, so if we just
  // updated the snapshot we trigger a local re-materialize ourselves.
  sync.pull = async () => {
    await state.ready;
    const settings = getSettings();
    let snapshotChanged = false;
    if (settings) {
      try {
        appendLog('↻ Fetching snapshot…');
        const { snapshot: rawRemoteSnap, sha, etag, notModified } = await fetchSnapshot(settings);
        if (notModified) {
          appendLog('✓ Snapshot unchanged');
        } else if (rawRemoteSnap) {
          const remoteSnap = state.validateSnapshot(rawRemoteSnap);
          if (!remoteSnap) {
            appendLog('⚠ Rejected invalid remote snapshot');
          } else if (!state.isMonotonicSnapshot(remoteSnap, state.snapshot)) {
            appendLog(`⚠ Refused non-monotonic snapshot rollback (${remoteSnap.lastCompactedTs} < ${state.snapshot?.lastCompactedTs})`);
          } else {
            state.snapshot = remoteSnap;
            if (await state.saveSnapshotToStorage(remoteSnap)) {
              if (sha) localStorage.setItem(SNAPSHOT_SHA_KEY, sha);
              if (etag) localStorage.setItem(SNAPSHOT_ETAG_KEY, etag);
              else localStorage.removeItem(SNAPSHOT_ETAG_KEY);
            } else {
              appendLog('⚠ Snapshot storage quota exceeded');
            }
            snapshotChanged = true;
            const liveCount = Object.keys(remoteSnap.live || {}).length;
            appendLog(`✓ Snapshot loaded (${liveCount} live hikes)`);
          }
        } else {
          appendLog('↳ No remote snapshot');
        }
      } catch (e) {
        appendLog(`⚠ Snapshot fetch failed: ${e.message}`);
      }
    }
    const result = await _pull();
    if (result && result.ok !== false) {
      lastPullSuccessAt = Date.now();
    }
    if (snapshotChanged && result && result.initialized === false) {
      state.onOpsMerged(state.ops);
    }
    if (settings && state.snapshot) {
      await ensureMissingBlobs(state.snapshot);
    }
    return result;
  };

  // ── Push wrapper: empty-after-coverage case deletes the remote file ──
  // After compaction absorbs our ops into the snapshot, getDeviceOps()
  // returns [] and the shared module would skip the PUT silently — leaving
  // a stale file (potentially many MB) sitting on GitHub. Delete it instead.
  let pushInFlight = false;
  let pushPending = false;
  async function deleteDeviceFile(settings) {
    assertValidRepoSettings(settings);
    const sha = localStorage.getItem('cairn_device_ops_sha');
    if (!sha) return;
    const url = `https://api.github.com/repos/${settings.username}/${settings.repo}/contents/${buildPath(APP_NAME, `ops/${state.DEVICE_ID}.json`)}`;
    try {
      const res = await fetch(url, {
        method: 'DELETE',
        headers: ghHeaders(settings.token),
        body: JSON.stringify({
          message: `apps/${APP_NAME}/ops/${state.DEVICE_ID}: absorbed into snapshot`,
          sha,
        }),
      });
      if (res.ok) {
        localStorage.removeItem('cairn_device_ops_sha');
        appendLog('✓ Device file absorbed into snapshot; removed remote');
      } else {
        appendLog(`✗ Device file delete failed: ${res.status}`);
      }
    } catch (e) {
      appendLog(`✗ Device file delete error: ${e.message}`);
    }
  }

  sync.schedulePush = () => {
    if (pushInFlight) {
      pushPending = true;
      return;
    }
    if (getSettings()) _schedulePush();
  };
  sync.pushNow = async (opts) => {
    await state.ready;
    const settings = getSettings();
    if (!settings) return false;
    if (pushInFlight) {
      pushPending = true;
      return true;
    }
    pushInFlight = true;
    try {
      if (state.getDeviceOps().length === 0) {
        await deleteDeviceFile(settings);
        return true;
      }
      return await _pushNow(opts);
    } finally {
      pushInFlight = false;
      if (pushPending) {
        pushPending = false;
        if (getSettings()) _schedulePush();
      }
    }
  };

  // ── Compaction ───────────────────────────────────────────────────────
  function getOrInitSlot() {
    const raw = localStorage.getItem(COMPACT_SLOT_KEY);
    if (raw) { try { return JSON.parse(raw); } catch {} }
    const slot = {
      dow: Math.floor(Math.random() * 7),
      hour: Math.floor(Math.random() * 24),
      minute: Math.floor(Math.random() * 60),
    };
    localStorage.setItem(COMPACT_SLOT_KEY, JSON.stringify(slot));
    return slot;
  }
  function nextSlotAfter(afterMs, slot) {
    const d = new Date(afterMs);
    d.setUTCSeconds(0, 0);
    d.setUTCHours(slot.hour, slot.minute);
    if (d.getTime() <= afterMs) d.setUTCDate(d.getUTCDate() + 1);
    const delta = (slot.dow - d.getUTCDay() + 7) % 7;
    d.setUTCDate(d.getUTCDate() + delta);
    return d.getTime();
  }

  let compactionInFlight = false;
  async function maybeCompact() {
    await state.ready;
    if (compactionInFlight) return;
    const settings = getSettings();
    if (!settings) return;
    const last = +localStorage.getItem(LAST_COMPACTION_KEY) || 0;
    const slot = getOrInitSlot();
    const scheduled = last === 0 ? 0 : nextSlotAfter(last, slot);
    if (Date.now() < scheduled) return;
    if (last && Date.now() - last < COMPACT_MIN_INTERVAL_MS) return;

    compactionInFlight = true;
    try {
      await runCompaction(settings);
    } catch (e) {
      appendLog(`✗ Compaction error: ${e.message}`);
    } finally {
      compactionInFlight = false;
    }
  }

  const KNOWN_OPS = new Set(['add-hike', 'update-hike', 'delete-hike']);

  async function runCompaction(settings) {
    let retries = 3;
    let attempt = 0;
    while (retries-- > 0) {
      // Skip redundant immediate second pull if a pull succeeded < 5 s ago
      // (conflict retries always re-pull to fetch the latest remote snapshot).
      if (attempt > 0 || Date.now() - lastPullSuccessAt >= 5000) {
        await sync.pull();
      }
      attempt++;
      const baseSnap = state.snapshot || { version: 1, lastCompactedTs: 0, live: {}, tombstones: {} };
      const baseSha = localStorage.getItem(SNAPSHOT_SHA_KEY) || null;

      // Absorb-eligible ops: newer than snapshot cutoff, older than the grace
      // window, and of a type the snapshot understands.
      const cutoff = Date.now() - COMPACT_GRACE_MS;
      const toAbsorb = state.ops.filter(op =>
        KNOWN_OPS.has(op.op) &&
        op.ts <= cutoff &&
        (op.op === 'update-hike' ? op.ts > baseSnap.lastCompactedTs : !state.isOpCoveredBySnapshot(op, baseSnap))
      );
      const blobsToExternalize = state.collectBlobsToExternalize(baseSnap, toAbsorb, cutoff);
      if (toAbsorb.length < COMPACT_MIN_OPS && blobsToExternalize.length < COMPACT_MIN_OPS) {
        appendLog(`… Compaction skipped (${toAbsorb.length} eligible op(s), ${blobsToExternalize.length} inline blob(s))`);
        localStorage.setItem(LAST_COMPACTION_KEY, String(Date.now()));
        return;
      }

      // Upload immutable track blobs before shrinking snapshot.json entries
      // to { blobRef, meta, ts, metaTs }. Any failed upload stays inline.
      const externalizedBlobs = new Set();
      if (blobsToExternalize.length) {
        appendLog(`↻ Externalizing ${blobsToExternalize.length} track blob(s)…`);
        const uploadedLocal = [];
        let blobFailed = 0;
        let cursor = 0;
        const uploadWorker = async () => {
          while (cursor < blobsToExternalize.length) {
            const item = blobsToExternalize[cursor++];
            try {
              const res = await sync.putBlob(
                item.ref,
                JSON.stringify({ v: 1, pointsPacked: item.pointsPacked })
              );
              if (res && res.ok) {
                externalizedBlobs.add(item.ref);
                state.blobMap.set(item.ref, item.pointsPacked);
                uploadedLocal.push({ blobRef: item.ref, pointsPacked: item.pointsPacked });
              } else {
                blobFailed++;
              }
            } catch (e) {
              blobFailed++;
              appendLog(`⚠ Blob upload failed (${item.ref}): ${e.message}`);
            }
          }
        };
        const workers = Math.min(BLOB_UPLOAD_CONCURRENCY, blobsToExternalize.length);
        await Promise.all(Array.from({ length: workers }, uploadWorker));
        if (uploadedLocal.length) {
          await state.saveBlobs(uploadedLocal);
        }
        if (blobFailed) {
          appendLog(`⚠ ${blobFailed} blob upload(s) failed — keeping inline in snapshot`);
        }
      }

      if (toAbsorb.length === 0 && externalizedBlobs.size === 0) {
        appendLog('⚠ Compaction aborted — no ops absorbed and no blobs externalized');
        return;
      }

      const newSnap = state.absorbIntoSnapshot(baseSnap, toAbsorb, cutoff, { externalizedBlobs });
      appendLog(`Compacting ${toAbsorb.length} ops into snapshot${externalizedBlobs.size ? ` (${externalizedBlobs.size} blob(s) externalized)` : ''}…`);

      const result = await putSnapshot(
        settings, newSnap, baseSha,
        `apps/${APP_NAME}/snapshot.json: absorb ${toAbsorb.length} op(s)${externalizedBlobs.size ? `, externalize ${externalizedBlobs.size} blob(s)` : ''}`,
      );
      if (result.status === 'conflict') {
        appendLog('⚠ Snapshot conflict; re-pulling and retrying…');
        continue;
      }
      if (result.status !== 'ok') {
        appendLog(`✗ Snapshot PUT failed: ${result.code}`);
        return;
      }
      if (result.sha) localStorage.setItem(SNAPSHOT_SHA_KEY, result.sha);
      localStorage.removeItem(SNAPSHOT_ETAG_KEY);

      // Commit locally: swap in the new snapshot and drop covered ops.
      // Compaction is state-preserving, so skip re-materializing and renderAll().
      state.snapshot = newSnap;
      const remainingOps = state.ops.filter(op => !state.isOpCoveredBySnapshot(op, newSnap));
      if (await state.saveSnapshotToStorage(newSnap)) {
        state.ops = remainingOps;
        state.saveOps();
      } else {
        // Free quota by persisting pruned ops first, then retry snapshot write.
        state.ops = remainingOps;
        await state.saveOps();
        if (!(await state.saveSnapshotToStorage(newSnap))) {
          appendLog('⚠ Local snapshot write failed after pruning ops');
        }
      }
      state.markSyncStateApplied?.();
      localStorage.setItem(LAST_COMPACTION_KEY, String(Date.now()));
      appendLog(`✓ Compacted ${toAbsorb.length} op(s) into snapshot`);

      // Upload our now-thinner device file (or delete it if empty).
      sync.schedulePush();
      return;
    }
    appendLog('✗ Compaction gave up after 3 retries');
  }

  // Seed our local snapshot to remote when the remote lacks one. Needed
  // after a first-time or repo-switched connection where the local state
  // got compacted locally but the new remote has nothing in snapshot.json.
  // Idempotent: only PUTs when SNAPSHOT_SHA_KEY is absent.
  async function seedSnapshotIfNeeded() {
    await state.ready;
    const settings = getSettings();
    if (!settings) return;
    if (!state.snapshot) return;
    if (localStorage.getItem(SNAPSHOT_SHA_KEY)) return;
    // Upload any externalized blobRef entries from local blobMap before
    // PUTting snapshot.json so the new remote repo is self-contained.
    const blobEntries = [];
    let missingLocal = 0;
    for (const entry of Object.values(state.snapshot.live || {})) {
      if (entry && !entry.pointsPacked && typeof entry.blobRef === 'string' && entry.blobRef) {
        const packed = state.blobMap.get(entry.blobRef);
        if (packed) {
          blobEntries.push({ ref: entry.blobRef, pointsPacked: packed });
        } else {
          missingLocal++;
        }
      }
    }
    if (missingLocal > 0) {
      appendLog(`✗ Snapshot seed aborted (${missingLocal} referenced blob(s) missing locally)`);
      return;
    }
    if (blobEntries.length) {
      appendLog(`↳ Seeding ${blobEntries.length} track blob(s) to remote…`);
      let failed = 0;
      let cursor = 0;
      const uploadWorker = async () => {
        while (cursor < blobEntries.length) {
          const item = blobEntries[cursor++];
          try {
            const res = await sync.putBlob(
              item.ref,
              JSON.stringify({ v: 1, pointsPacked: item.pointsPacked })
            );
            if (!res || !res.ok) failed++;
          } catch (e) {
            failed++;
            appendLog(`⚠ Seed blob upload failed (${item.ref}): ${e.message}`);
          }
        }
      };
      const workers = Math.min(BLOB_UPLOAD_CONCURRENCY, blobEntries.length);
      await Promise.all(Array.from({ length: workers }, uploadWorker));
      if (failed) {
        appendLog(`✗ Snapshot seed aborted (${failed} blob upload(s) failed)`);
        return;
      }
    }
    appendLog('↳ Seeding local snapshot to remote…');
    const result = await putSnapshot(
      settings, state.snapshot, null,
      `apps/${APP_NAME}/snapshot.json: seed`,
    );
    if (result.status === 'ok' && result.sha) {
      localStorage.setItem(SNAPSHOT_SHA_KEY, result.sha);
      localStorage.removeItem(SNAPSHOT_ETAG_KEY);
      appendLog('✓ Snapshot seeded');
    } else {
      appendLog(`✗ Snapshot seed failed: ${result.code || result.status}`);
    }
  }

  window.cairnSync = sync;

  // ── settings modal + handlers ────────────────────────────────────
  window.openSettings = () => {
    const s = getSettings() || {};
    $('gh-username').value = s.username || '';
    $('gh-repo').value = s.repo || 'personal-data';
    const tokenEl = $('gh-token');
    tokenEl.value = '';
    tokenEl.placeholder = s.token ? 'Saved — leave blank to keep current token' : 'github_pat_…';
    $('gh-status-row').style.display = 'none';

    // Sync the Offline Tiles section to whatever the prefetch state is now.
    const tileCb = $('tile-prefetch-checkbox');
    if (tileCb && window.tilePrefetchEnabled) tileCb.checked = window.tilePrefetchEnabled();
    if (window.refreshTileStatus) window.refreshTileStatus(true);
    if (window.updateTilePauseBtn) window.updateTilePauseBtn();
    refreshPersistButton();
    $('modal-settings').classList.add('open');
    renderSyncLog(true);
    if (window.renderLocateLog) window.renderLocateLog(true);
  };

  // Reflect the bucket's persisted-storage state on the Storage button. The
  // passive boot-time `requestPersistentStorage()` call is sometimes denied
  // because Chrome's auto-grant heuristic prefers a call made inside a user
  // gesture; the button is the user-gesture path, and this function keeps it
  // disabled with a "Persistent ✓" label whenever `persisted()` already says
  // we're good.
  async function refreshPersistButton() {
    const btn = $('btn-request-persistent');
    const status = $('persist-status');
    if (!btn || !status) return;
    status.style.display = 'none';
    status.textContent = '';
    if (!navigator.storage?.persist) {
      btn.disabled = true;
      btn.textContent = 'Not supported';
      status.textContent = 'This browser does not expose the Storage API.';
      status.style.display = 'block';
      return;
    }
    try {
      if (await navigator.storage.persisted()) {
        btn.disabled = true;
        btn.textContent = 'Persistent ✓';
        status.textContent = 'Local data is protected from browser eviction.';
        status.style.display = 'block';
      } else {
        btn.disabled = false;
        btn.textContent = 'Request persistent storage';
      }
    } catch {}
  }

  window.requestPersistent = async () => {
    const btn = $('btn-request-persistent');
    const status = $('persist-status');
    if (!btn || !status || !navigator.storage?.persist) return;
    btn.disabled = true;
    btn.textContent = 'Requesting…';
    status.style.display = 'none';
    try {
      const granted = await navigator.storage.persist();
      if (granted) {
        btn.textContent = 'Persistent ✓';
        status.textContent = '✓ Granted. Reload to update the version line.';
      } else {
        btn.disabled = false;
        btn.textContent = 'Request persistent storage';
        status.textContent = '✗ Denied. Try bookmarking the page in regular Chrome (not the PWA window) or granting notification permission, then try again.';
      }
    } catch (e) {
      btn.disabled = false;
      btn.textContent = 'Request persistent storage';
      status.textContent = `✗ Error: ${e.message}`;
    }
    status.style.display = 'block';
  };
  window.closeSettings = () => {
    $('gh-token').value = '';
    $('modal-settings').classList.remove('open');
  };

  function showGhStatus(msg, isError) {
    const row = $('gh-status-row');
    const el = $('gh-status-msg');
    el.textContent = msg;
    el.style.color = isError ? '#ba1a1a' : 'var(--ink-soft)';
    row.style.display = 'block';
  }

  window.saveGitHubSettings = async () => {
    const existing = getSettings() || {};
    const username = $('gh-username').value.trim();
    const repo = $('gh-repo').value.trim();
    const enteredToken = $('gh-token').value.trim();
    const token = enteredToken || existing.token || '';
    if (!username || !repo || !token) {
      showGhStatus('All three fields are required.', true);
      return;
    }
    try {
      assertValidRepoSettings({ username, repo });
    } catch (e) {
      showGhStatus(e.message, true);
      return;
    }
    showGhStatus('Testing connection…', false);
    try {
      const res = await fetch(`https://api.github.com/repos/${username}/${repo}`, {
        headers: { Authorization: `token ${token}`, Accept: 'application/vnd.github.v3+json' },
      });
      if (!res.ok) {
        showGhStatus(`GitHub responded ${res.status}. Check repo name, token scope.`, true);
        return;
      }
      const repoInfo = await res.json().catch(() => ({}));
      if (repoInfo.private === false) {
        showGhStatus('Refusing public repository — use a private repo for GPS data', true);
        return;
      }
    } catch (e) {
      showGhStatus(`Network error: ${e.message}`, true);
      return;
    }
    setSettings({ username, repo, token });
    const tokenEl = $('gh-token');
    tokenEl.value = '';
    tokenEl.placeholder = 'Saved — leave blank to keep current token';
    // Switching repos invalidates cached SHAs (they point at the old repo).
    localStorage.removeItem('cairn_device_ops_sha');
    localStorage.removeItem(SNAPSHOT_SHA_KEY);
    localStorage.removeItem(SNAPSHOT_ETAG_KEY);
    showGhStatus('✓ Connected. Pulling existing data…', false);
    appendLog(`✓ Settings saved (${username}/${repo})`);
    await sync.pull();
    await seedSnapshotIfNeeded();
    await sync.pushNow();
  };

  // Manual Sync Now: also fire a notification (with an OK action) when it
  // settles. Fired only on the manual path — not on visibility-change auto
  // pulls — so the user isn't pinged in the background. Beyond the obvious
  // "you can close the tab now" signal, the OK click is the user gesture
  // Chrome's site-engagement counter cares about, which is the heuristic
  // behind auto-granting `navigator.storage.persist()`. So a few rounds of
  // sync+ack is also the practical path off "best-effort" on this origin.
  async function notifySync(success, body) {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission !== 'granted') return;
    if (!('serviceWorker' in navigator)) return;
    try {
      const reg = await navigator.serviceWorker.ready;
      await reg.showNotification(success ? 'Cairn · sync complete' : 'Cairn · sync failed', {
        body: body || '',
        tag: 'cairn-sync',
        icon: './icon-192.png',
        badge: './icon-192.png',
        actions: [{ action: 'ok', title: 'OK' }],
        requireInteraction: false,
      });
    } catch {}
  }
  window.syncNow = async () => {
    try {
      const ok = await sync.syncNow();
      const s = getSettings();
      if (ok) {
        notifySync(true, s ? `${s.username}/${s.repo}` : 'Cairn · sync complete');
        await maybeCompact();
      } else {
        notifySync(false, 'Cairn · sync failed');
      }
    } catch (e) {
      notifySync(false, e?.message || 'see sync log');
      throw e;
    }
  };
  window.syncPullOnly = async () => { await sync.pull(); };

  window.disconnectGitHub = () => {
    if (!confirm('Disconnect GitHub sync? Your local hikes are not affected.')) return;
    clearSettings();
    localStorage.removeItem('cairn_device_ops_sha');
    localStorage.removeItem(SNAPSHOT_SHA_KEY);
    localStorage.removeItem(SNAPSHOT_ETAG_KEY);
    setStatus(null, 'local');
    appendLog('✓ GitHub disconnected');
    $('gh-username').value = '';
    const tokenEl = $('gh-token');
    tokenEl.value = '';
    tokenEl.placeholder = 'github_pat_…';
    $('gh-status-row').style.display = 'none';
  };

  // Unregister the SW and clear Cairn's shell caches (cairn-vN), then reload.
  // localStorage, vendor, ridge, tile, and sibling-app caches are untouched.
  // Escape hatch for Android PWAs wedged on a stale shell cache.
  window.forceUpdate = async () => {
    if (!confirm('Force update? The app will reload and re-download assets. Your data is kept.')) return;
    try {
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(
          regs
            .filter(r => r.scope && (r.scope.includes('/cairn') || r.scope.startsWith(location.origin + location.pathname.replace(/[^/]*$/, ''))))
            .map(r => r.unregister())
        );
      }
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.filter(k => /^cairn-v\d+$/.test(k)).map(k => caches.delete(k)));
      }
    } catch (e) {
      appendLog(`⚠ Force update error: ${e.message}`);
    } finally {
      location.reload();
    }
  };

  // ── Boot ─────────────────────────────────────────────────────────
  if (autoBoot) {
    if (getSettings()) {
      (async () => {
        await state.ready;
        if (state.snapshot) {
          await ensureMissingBlobs(state.snapshot);
        }
        await sync.pull();
        await seedSnapshotIfNeeded();
        if (state.getDeviceOps().length) await sync.pushNow();
        await maybeCompact();
      })().catch(() => {});
    }

    // Pull again on tab focus so returning to the app picks up pushes from
    // other devices without a manual Sync Now. 10s floor against alt-tab spam.
    let lastAutoPull = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (!getSettings()) return;
      if (Date.now() - lastAutoPull < 10_000) return;
      lastAutoPull = Date.now();
      state.ready
        .then(() => sync.pull())
        .then(() => maybeCompact())
        .catch(() => {});
    });

    // ── Version line (settings footer) ──────────────────────────────
    // Composed from three async-resolved bits: APP_VERSION (sync), the active
    // SW's CACHE (postMessage), and the bucket's persisted-storage state
    // (`navigator.storage.persisted()`). Each part renders as soon as it
    // resolves; we re-render the full line after each so partial answers stay
    // truthful. A SW-CACHE mismatch is the stale-SW tell; "best-effort" warns
    // the user that the browser may evict the bucket under pressure (which is
    // how data has been disappearing across browser restarts on ChromeOS).
    (function renderVersionLine() {
      const el = $('app-version-line');
      if (!el) return;
      let swCache = null;
      let persisted = null;
      function render() {
        const parts = [`Version ${state.APP_VERSION}`];
        if (swCache && swCache !== state.APP_VERSION) parts.push(`SW: ${swCache}`);
        if (persisted === true) parts.push('persistent');
        else if (persisted === false) parts.push('best-effort');
        el.textContent = parts.join(' · ');
      }
      render();
      if (navigator.storage?.persisted) {
        navigator.storage.persisted().then((p) => { persisted = !!p; render(); }).catch(() => {});
      }
      if (!navigator.serviceWorker) return;
      navigator.serviceWorker.ready.then((reg) => {
        const target = reg.active || navigator.serviceWorker.controller;
        if (!target) return;
        const chan = new MessageChannel();
        chan.port1.onmessage = (ev) => {
          const c = ev.data && ev.data.cache;
          if (!c) return;
          swCache = c;
          render();
        };
        try { target.postMessage({ type: 'get-cache-version' }, [chan.port2]); } catch {}
      }).catch(() => {});
    })();
  }

  sync._internals = {
    fetchSnapshot,
    putSnapshot,
    ensureMissingBlobs,
    runCompaction,
    seedSnapshotIfNeeded,
    maybeCompact,
    forceUpdate: window.forceUpdate,
    getSettings,
    setSettings,
    clearSettings,
    getSyncLog: () => syncLog.slice(),
  };
  return sync;
}
