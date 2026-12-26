/**
 * Marginalia GitHub sync orchestration, snapshot IO, weekly compaction,
 * settings handlers, Force Update, and settings footer version line.
 *
 * Extracted from index.html (Option A modularization). Zero top-level browser
 * side effects so Node unit/linkage tests can import and invoke directly with
 * `{ autoBoot: false }`.
 */
import {
  PersonalSync,
  encodeBase64Utf8,
  decodeBase64Utf8,
} from './shared/personal-sync.mjs';
import {
  GH_SHA_RE,
  repoUrl,
  snapshotUrl,
  blobUrl,
  nextSlotAfter,
  absorbIntoSnapshot,
  runForceUpdate,
} from './sync-helpers.mjs';

const APP_NAME = 'marginalia';
const SHA_MIGRATED_KEY = 'marginalia_sha_migrated_v2';
const SNAPSHOT_SHA_KEY = 'marginalia_snapshot_sha';
const COMPACT_SLOT_KEY = 'marginalia_compaction_slot';
const LAST_COMPACTION_KEY = 'marginalia_last_compaction_at';

// Grace window: ops within this many ms of now are NOT absorbed into the
// snapshot during compaction. Prevents dropping a freshly-created op from
// another device whose push is still in flight.
const COMPACT_GRACE_MS = 5 * 60 * 1000;
// Minimum between successful compactions. Combined with a per-device random
// weekly slot to spread compaction timing across devices.
const COMPACT_MIN_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
// Minimum number of absorb-eligible ops to bother running a compaction.
const COMPACT_MIN_OPS = 10;

function ghHeaders(token) {
  return {
    Authorization: `token ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/vnd.github.v3+json',
  };
}

export function initSyncUI(state = globalThis.marginaliaState, { autoBoot = true } = {}) {
  if (!state) throw new Error('marginaliaState not initialized');

  // One-time clear: pre-migration SHA pointed at top-level ops/<id>.json, now
  // the module writes apps/marginalia/ops/<id>.json. The module would self-heal
  // via the 422 fallback, but clearing up front avoids the extra round-trip.
  if (autoBoot && !localStorage.getItem(SHA_MIGRATED_KEY)) {
    localStorage.removeItem('marginalia_device_ops_sha');
    localStorage.setItem(SHA_MIGRATED_KEY, '1');
  }

  function getSettings() {
    const s = state.loadGHSettings();
    if (!s.username || !s.repo || !s.token) return null;
    return s;
  }

  // getDeviceOps feeds the module's push: strictly this device's ops, minus
  // any already covered by the snapshot. Foreign ops stay in our in-memory log
  // for materialization but never get written under our device filename — that
  // keeps per-device files honest even after a pull has merged everyone's ops
  // into localOps.
  function getDeviceOps() {
    const snap = state.snapshot;
    return state.localOps.filter((op) =>
      op.deviceId === state.DEVICE_ID && !state.isOpCoveredBySnapshot(op, snap)
    );
  }

  function onOpsMerged(allOps) {
    const snap = state.snapshot;
    const validated = [];
    for (const op of (Array.isArray(allOps) ? allOps : [])) {
      const clean = state.validateOp(op);
      if (clean) validated.push(clean);
    }
    const filtered = snap ? validated.filter((op) => !state.isOpCoveredBySnapshot(op, snap)) : validated;
    state.localOps = filtered;
    state.invalidateMaterialized();
    state.saveOpsToStorage();
    state.reloadDb();
    state.renderShelf();
  }

  const sync = PersonalSync.create({
    appName: APP_NAME,
    deviceId: state.DEVICE_ID,
    getSettings,
    getDeviceOps,
    onOpsMerged,
  });
  sync.on('log', state.addSyncLog);
  sync.on('status', state.setSyncStatus);

  state.setSyncStatus('', getSettings() ? 'idle' : 'local');

  // ── Snapshot IO (app-layer; the module is ops-only in v1) ────────────────
  async function fetchSnapshot(settings) {
    const res = await fetch(snapshotUrl(settings), { headers: ghHeaders(settings.token) });
    if (res.status === 404) return { snapshot: null, sha: null };
    if (!res.ok) throw new Error(`snapshot GET ${res.status}`);
    const data = await res.json();
    let b64 = data?.content;
    // Contents API returns empty content for files >1MB. Fall back to git blob API.
    if (!b64 && data?.sha) {
      const blobRes = await fetch(
        blobUrl(settings, data.sha),
        { headers: ghHeaders(settings.token) }
      );
      if (blobRes.ok) {
        const blobData = await blobRes.json();
        if (blobData?.encoding === 'base64') b64 = blobData.content;
      }
    }
    if (!b64) return { snapshot: null, sha: data?.sha || null };
    const parsed = JSON.parse(decodeBase64Utf8(b64));
    const validated = state.validateSnapshot(parsed, state.snapshot);
    if (!validated) {
      throw new Error('Remote snapshot failed validation or attempted rollback');
    }
    return { snapshot: validated, sha: data.sha };
  }

  async function putSnapshot(settings, snap, sha, message) {
    if (sha != null && (typeof sha !== 'string' || !GH_SHA_RE.test(sha))) {
      throw new Error(`Invalid snapshot SHA: ${JSON.stringify(sha)}`);
    }
    const body = {
      message: message || `apps/${APP_NAME}/snapshot.json: compaction`,
      content: encodeBase64Utf8(JSON.stringify(snap, null, 2)),
      ...(sha ? { sha } : {}),
    };
    const res = await fetch(snapshotUrl(settings), {
      method: 'PUT',
      headers: ghHeaders(settings.token),
      body: JSON.stringify(body),
    });
    if (res.status === 409 || res.status === 422) return { status: 'conflict' };
    if (!res.ok) return { status: 'error', code: res.status };
    const data = await res.json();
    return { status: 'ok', sha: data?.content?.sha };
  }

  // ── Pull wrapper: refresh snapshot alongside ops ─────────────────────────
  // Refresh snapshot before the module calls onOpsMerged so the
  // filter-covered-ops pass uses the latest snapshot.
  const _pull = sync.pull.bind(sync);
  sync.pull = async () => {
    const settings = getSettings();
    let snapshotChanged = false;
    let snapshotFailed = false;
    if (settings) {
      try {
        state.addSyncLog('↻ Fetching snapshot…');
        const { snapshot: remoteSnap, sha } = await fetchSnapshot(settings);
        if (remoteSnap) {
          state.snapshot = remoteSnap;
          state.saveSnapshotToStorage(remoteSnap);
          if (sha && GH_SHA_RE.test(sha)) localStorage.setItem(SNAPSHOT_SHA_KEY, sha);
          snapshotChanged = true;
          const liveKeys = Object.keys(remoteSnap.live || {});
          const books = liveKeys.filter((k) => k.startsWith('b_')).length;
          const entries = liveKeys.filter((k) => k.startsWith('e_')).length;
          state.addSyncLog(`✓ Snapshot loaded (${books} books, ${entries} entries)`);
        } else {
          state.addSyncLog('↳ No remote snapshot');
        }
      } catch (e) {
        snapshotFailed = true;
        state.addSyncLog(`⚠ Snapshot fetch failed: ${e.message}`);
      }
    }
    const result = await _pull();
    // On the 404-empty-ops path _pull() returns early, so refresh UI if
    // snapshot just updated.
    if (snapshotChanged && result && result.initialized === false) {
      onOpsMerged(state.localOps);
    }
    if (result && typeof result === 'object' && snapshotFailed) {
      return { ...result, snapshotFailed: true };
    }
    return result;
  };

  // ── Compaction ───────────────────────────────────────────────────────────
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

  let compactionInFlight = false;

  async function maybeCompact() {
    if (compactionInFlight) return;
    const settings = getSettings();
    if (!settings) return;
    const last = +localStorage.getItem(LAST_COMPACTION_KEY) || 0;
    const slot = getOrInitSlot();
    const scheduled = last === 0 ? 0 : nextSlotAfter(last, slot);
    if (Date.now() < scheduled) return;
    // Minimum age guard even if slot math says "yes" (e.g. clock skew).
    if (last && Date.now() - last < COMPACT_MIN_INTERVAL_MS) return;

    compactionInFlight = true;
    try {
      await runCompaction(settings);
    } catch (e) {
      state.addSyncLog(`✗ Compaction error: ${e.message}`);
    } finally {
      compactionInFlight = false;
    }
  }

  async function runCompaction(settings) {
    let retries = 3;
    while (retries-- > 0) {
      // 1. Fresh pull so our ops view is up to date. Abort if pull fails so we
      //    never compact a stale view or drop unseen foreign ops (MARG-04).
      const pullRes = await sync.pull();
      if (!pullRes || pullRes.ok === false || pullRes.snapshotFailed) {
        state.addSyncLog('⚠ Compaction aborted: pull failed');
        return false;
      }
      const baseSnap = state.snapshot || {
        version: 2,
        lastCompactedTs: 0,
        compactedByDevice: Object.create(null),
        live: Object.create(null),
        tombstones: Object.create(null),
      };
      const baseSha = localStorage.getItem(SNAPSHOT_SHA_KEY) || null;

      // 2. Identify absorb-eligible ops: not yet covered by baseSnap, older
      //    than the grace window, and belonging to an op type the snapshot
      //    understands (skip anything unknown for forward-compat).
      const cutoff = Date.now() - COMPACT_GRACE_MS;
      const knownOps = new Set(['add-book', 'update-book', 'delete-book', 'add-entry', 'update-entry', 'delete-entry']);
      const toAbsorb = state.localOps.filter((op) =>
        knownOps.has(op.op) && !state.isOpCoveredBySnapshot(op, baseSnap) && op.ts <= cutoff
      );
      if (toAbsorb.length < COMPACT_MIN_OPS) {
        state.addSyncLog(`… Compaction skipped (${toAbsorb.length} eligible op(s))`);
        localStorage.setItem(LAST_COMPACTION_KEY, String(Date.now()));
        return false;
      }

      // 3. Build next snapshot.
      const newSnap = absorbIntoSnapshot(baseSnap, toAbsorb, state);
      state.addSyncLog(`Compacting ${toAbsorb.length} ops into snapshot…`);

      // 4. PUT snapshot with optimistic SHA. Conflicts abort this attempt.
      const result = await putSnapshot(
        settings, newSnap, baseSha,
        `apps/${APP_NAME}/snapshot.json: absorb ${toAbsorb.length} op(s)`
      );
      if (result.status === 'conflict') {
        state.addSyncLog('⚠ Snapshot conflict; re-pulling and retrying…');
        continue;
      }
      if (result.status !== 'ok') {
        state.addSyncLog(`✗ Snapshot PUT failed: ${result.code}`);
        return false;
      }
      if (result.sha && GH_SHA_RE.test(result.sha)) localStorage.setItem(SNAPSHOT_SHA_KEY, result.sha);

      // 5. Commit locally: swap in new snapshot, drop covered ops, rematerialize.
      state.snapshot = newSnap;
      state.saveSnapshotToStorage(newSnap);
      state.localOps = state.localOps.filter((op) => !state.isOpCoveredBySnapshot(op, newSnap));
      state.invalidateMaterialized();
      state.saveOpsToStorage();
      state.reloadDb();
      state.renderShelf();
      localStorage.setItem(LAST_COMPACTION_KEY, String(Date.now()));
      state.addSyncLog(`✓ Compacted ${toAbsorb.length} op(s) into snapshot`);

      // 6. Next push will upload our now-thinner device file.
      sync.schedulePush();
      return true;
    }
    state.addSyncLog('✗ Compaction gave up after 3 retries');
    return false;
  }

  // ── Seed snapshot to remote when remote lacks one ────────────────────────
  async function seedSnapshotIfNeeded() {
    const settings = getSettings();
    if (!settings) return false;
    if (!state.snapshot) return false;
    if (localStorage.getItem(SNAPSHOT_SHA_KEY)) return false;
    state.addSyncLog('↳ Seeding local snapshot to remote…');
    const result = await putSnapshot(
      settings, state.snapshot, null,
      `apps/${APP_NAME}/snapshot.json: seed`
    );
    if (result.status === 'ok' && result.sha) {
      localStorage.setItem(SNAPSHOT_SHA_KEY, result.sha);
      state.addSyncLog('✓ Snapshot seeded');
      return true;
    }
    state.addSyncLog(`✗ Snapshot seed failed: ${result.code || result.status}`);
    return false;
  }

  // ── Settings handlers ────────────────────────────────────────────────────
  const toast = (msg) => (state.showToast || globalThis.showToast)?.(msg);

  window.saveGitHubSettings = async () => {
    const existing = state.loadGHSettings();
    const username = document.getElementById('gh-username').value.trim();
    const repo = document.getElementById('gh-repo').value.trim() || 'personal-data';
    const tokenInput = document.getElementById('gh-token').value.trim();
    const token = tokenInput || existing.token || '';
    if (!username || !token) { toast('Please fill in username and token'); return; }

    const row = document.getElementById('gh-status-row');
    const msg = document.getElementById('gh-status-msg');
    let targetUrl;
    try {
      targetUrl = repoUrl({ username, repo });
    } catch (e) {
      row.style.display = 'flex';
      msg.textContent = `✗ ${e.message}`;
      toast('Invalid GitHub username or repository name');
      return;
    }

    state.saveGHSettings({ username, repo, token });
    row.style.display = 'flex';
    msg.textContent = 'Testing connection…';
    state.addSyncLog('Testing GitHub connection…');

    try {
      const res = await fetch(targetUrl, {
        headers: { Authorization: `token ${token}`, Accept: 'application/vnd.github.v3+json' },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        msg.textContent = `✗ Error: ${err.message || res.status}`;
        state.addSyncLog(`✗ Connection failed: ${err.message || res.status}`);
        state.setSyncStatus('error', '✗ error');
        return;
      }
      msg.textContent = '✓ Connected! Performing initial sync…';
      state.addSyncLog(`✓ Connected to ${username}/${repo}`);
      state.updateSettingsFields();
      // Switching repos invalidates the device-ops SHA (points at the old repo)
      // and the snapshot SHA. Clear both so the first push/pull starts fresh.
      localStorage.removeItem('marginalia_device_ops_sha');
      localStorage.removeItem(SNAPSHOT_SHA_KEY);
      await sync.pull();
      await seedSnapshotIfNeeded();
      await sync.pushNow();
      msg.textContent = '✓ Connected and synced!';
    } catch (e) {
      msg.textContent = `✗ Network error: ${e.message}`;
      state.addSyncLog(`✗ Network error: ${e.message}`);
      state.setSyncStatus('error', '✗ offline');
    }
  };

  window.disconnectGitHub = () => {
    if (!confirm('Disconnect GitHub sync? Your local data will not be affected.')) return;
    localStorage.removeItem('marginalia_gh_settings');
    localStorage.removeItem('marginalia_device_ops_sha');
    localStorage.removeItem(SNAPSHOT_SHA_KEY);
    state.setSyncStatus('', 'local');
    state.updateSettingsFields();
    state.addSyncLog('Disconnected from GitHub');
    toast('GitHub disconnected');
  };

  window.forceUpdate = () => runForceUpdate({
    onError: (e) => state.addSyncLog(`⚠ Force update error: ${e.message}`),
  });

  // Manual Sync Now: also fire a notification (with an OK action) when it
  // settles. Fired only on the manual path — not on visibility-change auto
  // pulls — so the user isn't pinged in the background.
  async function notifySync(success, body) {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission !== 'granted') return;
    if (!('serviceWorker' in navigator)) return;
    try {
      const reg = await navigator.serviceWorker.ready;
      await reg.showNotification(success ? 'Marginalia · sync complete' : 'Marginalia · sync failed', {
        body: body || '',
        tag: 'marginalia-sync',
        icon: '/apps/marginalia/icon-192.png',
        badge: '/apps/marginalia/icon-192.png',
        actions: [{ action: 'ok', title: 'OK' }],
        requireInteraction: false,
      });
    } catch {}
  }

  window.syncNow = async () => {
    try {
      await sync.syncNow();
      await maybeCompact();
      const s = state.loadGHSettings();
      notifySync(true, s.username && s.repo ? `${s.username}/${s.repo}` : '');
    } catch (e) {
      notifySync(false, e?.message || 'see sync log');
      throw e;
    }
  };

  window.syncPull = async () => { await sync.pull(); };

  globalThis.marginaliaSync = sync;

  if (autoBoot) {
    // ── Boot: pull on load, opportunistic compaction, visibilitychange refresh.
    if (getSettings()) {
      (async () => {
        await sync.pull();
        await seedSnapshotIfNeeded();
        if (getDeviceOps().length) await sync.pushNow();
        await maybeCompact();
      })().catch(() => {});
    }

    let lastAutoPull = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (!getSettings()) return;
      if (Date.now() - lastAutoPull < 10_000) return;
      lastAutoPull = Date.now();
      sync.pull().then(() => maybeCompact()).catch(() => {});
    });

    // ── Version line in settings ──────────────────────────────────────────
    // Composed from three async-resolved bits: APP_VERSION (sync), the active
    // SW's CACHE (postMessage), and navigator.storage.persisted().
    (function renderVersionLine() {
      const el = document.getElementById('app-version-line');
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
    getSettings,
    getDeviceOps,
    onOpsMerged,
    fetchSnapshot,
    putSnapshot,
    getOrInitSlot,
    runCompaction,
    maybeCompact,
    seedSnapshotIfNeeded,
    notifySync,
    saveGitHubSettings: window.saveGitHubSettings,
    disconnectGitHub: window.disconnectGitHub,
    forceUpdate: window.forceUpdate,
    syncNow: window.syncNow,
    syncPull: window.syncPull,
  };
  return sync;
}
