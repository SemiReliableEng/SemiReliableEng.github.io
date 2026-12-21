// Shared op-log sync module.
// See shared/AGENTS.md for API and invariants.

const APP_NAME_RE = /^[a-z][a-z0-9-]*$/;
const DEVICE_ID_RE = /^[a-zA-Z0-9_-]+$/;
const USERNAME_RE = /^[a-zA-Z0-9-]+$/;
const REPO_RE = /^[a-zA-Z0-9._-]+$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const OP_FILE_RE = /^[A-Za-z0-9_-]+\.json$/;

const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024; // 20 MB decoded payload cap
const MAX_OPS_PER_FILE = 50_000;
const FORBIDDEN_ENTITY_IDS = new Set(['__proto__', 'constructor', 'prototype']);

const BLOB_REF_RE = /^[a-zA-Z0-9._-]+$/;
const BLOB_REF_MAX_LEN = 128;

let _pushChain = Promise.resolve();

function isValidOp(op) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) return false;
  if (typeof op.opId !== 'string' || op.opId.trim() === '') return false;
  if (Object.hasOwn(op, 'entityId') && op.entityId !== undefined && op.entityId !== null) {
    if (
      typeof op.entityId !== 'string' ||
      op.entityId === '' ||
      FORBIDDEN_ENTITY_IDS.has(op.entityId)
    ) {
      return false;
    }
  }
  return true;
}

function assertValidBlobRef(ref) {
  if (
    typeof ref !== 'string' ||
    ref.length === 0 ||
    ref.length > BLOB_REF_MAX_LEN ||
    !BLOB_REF_RE.test(ref) ||
    ref === '.' ||
    ref === '..' ||
    ref.includes('..')
  ) {
    throw new Error(`invalid blob ref: ${JSON.stringify(ref)}`);
  }
}

// ── Path safety ────────────────────────────────────────────────────────────

export function buildPath(appName, rel) {
  if (typeof appName !== 'string' || !APP_NAME_RE.test(appName)) {
    throw new Error(`invalid appName: ${JSON.stringify(appName)}`);
  }
  if (typeof rel !== 'string' || rel === '') {
    throw new Error(`invalid relative path: ${JSON.stringify(rel)}`);
  }
  if (rel.startsWith('/')) {
    throw new Error(`absolute path not allowed: ${rel}`);
  }
  if (rel.includes('\x00')) {
    throw new Error('NUL byte in path');
  }
  if (rel.endsWith('/')) {
    throw new Error(`trailing slash not allowed: ${rel}`);
  }
  const parts = rel.split('/');
  for (const p of parts) {
    if (p === '' || p === '.' || p === '..' || !PATH_SEGMENT_RE.test(p)) {
      throw new Error(`invalid path segment in ${JSON.stringify(rel)}`);
    }
  }
  return `apps/${appName}/${rel}`;
}

// ── Base64 (works in Node and browser) ─────────────────────────────────────

function encodeBase64Bytes(bytes) {
  if (typeof bytes.toBase64 === 'function') {
    return bytes.toBase64();
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let bin = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 8192) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 8192, len)));
  }
  return btoa(bin);
}

export function encodeBase64Utf8(str) {
  if (typeof Uint8Array.prototype.toBase64 === 'function') {
    return new TextEncoder().encode(str).toBase64();
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(str, 'utf-8').toString('base64');
  }
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 8192) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 8192, len)));
  }
  return btoa(bin);
}

export function decodeBase64Utf8(b64) {
  const cleaned = String(b64).replace(/\s/g, '');
  if (typeof Uint8Array.fromBase64 === 'function') {
    return new TextDecoder().decode(Uint8Array.fromBase64(cleaned));
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(cleaned, 'base64').toString('utf-8');
  }
  const bin = atob(cleaned);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

// ── Storage fallback ───────────────────────────────────────────────────────

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
}

// ── Main factory ───────────────────────────────────────────────────────────

export const PersonalSync = {
  create(opts) {
    if (!opts || typeof opts !== 'object') {
      throw new Error('PersonalSync.create: options required');
    }
    const { appName, deviceId, getSettings, getDeviceOps } = opts;

    if (typeof appName !== 'string' || !APP_NAME_RE.test(appName)) {
      throw new Error(`invalid appName: ${JSON.stringify(appName)}`);
    }
    if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId)) {
      throw new Error(`invalid deviceId: ${JSON.stringify(deviceId)}`);
    }
    if (typeof getSettings !== 'function') {
      throw new Error('getSettings function required');
    }
    if (typeof getDeviceOps !== 'function') {
      throw new Error('getDeviceOps function required');
    }

    return new Sync(opts);
  },
};

class Sync {
  constructor(opts) {
    this.appName = opts.appName;
    this.deviceId = opts.deviceId;
    this.getSettings = opts.getSettings;
    this.getDeviceOps = opts.getDeviceOps;
    this.onOpsMerged = opts.onOpsMerged || (() => {});
    this.fetch = opts.fetch || globalThis.fetch?.bind(globalThis);
    this.storage = opts.storage
      || (typeof localStorage !== 'undefined' ? localStorage : memoryStorage());
    this.debounceMs = opts.debounceMs ?? 1500;

    this._listeners = { log: [], status: [] };
    this._debounceTimer = null;
    this._batchDepth = 0;
    this._batchMessage = null;
    this._shaKey = `${this.appName}_device_ops_sha`;
    this._cachedFiles = new Map(); // filename -> { sha, ops }
    this.lastPullOk = null;
    this.lastPushOk = null;
  }

  // ── Events ──────────────────────────────────────────────────────────────

  on(event, fn) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(fn);
  }

  _emit(event, ...args) {
    for (const fn of this._listeners[event] || []) {
      try { fn(...args); } catch { /* never let a listener crash sync */ }
    }
  }

  _log(msg) { this._emit('log', msg); }
  _status(state, label) { this._emit('status', state, label); }

  // ── URL building & guardrails ───────────────────────────────────────────

  _settingsOrNull() {
    const s = this.getSettings() || {};
    if (!s.username || !s.repo || !s.token) return null;
    return s;
  }

  _assertValidSettingsRepo(settings) {
    if (!settings || typeof settings.username !== 'string' || !USERNAME_RE.test(settings.username)) {
      throw new Error(`invalid GitHub username: ${JSON.stringify(settings?.username)}`);
    }
    if (
      typeof settings.repo !== 'string' ||
      !REPO_RE.test(settings.repo) ||
      settings.repo === '.' ||
      settings.repo === '..'
    ) {
      throw new Error(`invalid GitHub repo: ${JSON.stringify(settings?.repo)}`);
    }
  }

  _contentsUrl(settings, relInApp) {
    const path = buildPath(this.appName, relInApp);
    const url = `https://api.github.com/repos/${settings.username}/${settings.repo}/contents/${path}`;
    this._assertSafeUrl(url, settings);
    return url;
  }

  // Git blob API fallback for files > 1MB (Contents API returns empty content
  // with encoding:"none" for those). The sha is read from the per-file
  // Contents API response already scoped under apps/{appName}/ and validated
  // against /^[a-f0-9]{40}$/.
  _blobUrl(settings, sha) {
    if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) {
      throw new Error(`invalid blob sha: ${JSON.stringify(sha)}`);
    }
    const url = `https://api.github.com/repos/${settings.username}/${settings.repo}/git/blobs/${sha}`;
    this._assertSafeBlobUrl(url, settings);
    return url;
  }

  _assertSafeUrl(url, settings) {
    this._assertValidSettingsRepo(settings);
    if (typeof url !== 'string') {
      throw new Error(`URL outside app scope: ${url}`);
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`URL outside app scope: ${url}`);
    }
    const prefix = `/repos/${settings.username}/${settings.repo}/contents/`;
    const rawExpectedPrefix = `https://api.github.com${prefix}`;
    if (!url.startsWith(rawExpectedPrefix)) {
      throw new Error(`URL outside app scope: ${url}`);
    }
    const expectedRelPath = url.slice(rawExpectedPrefix.length);
    const appPrefix = `apps/${this.appName}/`;
    if (
      !expectedRelPath.startsWith(appPrefix) ||
      expectedRelPath.length <= appPrefix.length ||
      expectedRelPath.includes('..') ||
      expectedRelPath.includes('//')
    ) {
      throw new Error(`URL outside app scope: ${url}`);
    }
    const relSegments = expectedRelPath.slice(appPrefix.length).split('/');
    for (const seg of relSegments) {
      if (seg === '' || seg === '.' || seg === '..' || !PATH_SEGMENT_RE.test(seg)) {
        throw new Error(`URL outside app scope: ${url}`);
      }
    }
    if (
      parsed.origin !== 'https://api.github.com' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== `/repos/${settings.username}/${settings.repo}/contents/${expectedRelPath}`
    ) {
      throw new Error(`URL outside app scope: ${url}`);
    }
  }

  _assertSafeBlobUrl(url, settings) {
    this._assertValidSettingsRepo(settings);
    if (typeof url !== 'string') {
      throw new Error(`blob URL outside repo: ${url}`);
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`blob URL outside repo: ${url}`);
    }
    const prefix = `/repos/${settings.username}/${settings.repo}/git/blobs/`;
    const rawExpectedPrefix = `https://api.github.com${prefix}`;
    if (!url.startsWith(rawExpectedPrefix)) {
      throw new Error(`blob URL outside repo: ${url}`);
    }
    const sha = url.slice(rawExpectedPrefix.length);
    if (!/^[a-f0-9]{40}$/.test(sha)) {
      throw new Error(`blob URL outside repo: ${url}`);
    }
    if (
      parsed.origin !== 'https://api.github.com' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== `${prefix}${sha}`
    ) {
      throw new Error(`blob URL outside repo: ${url}`);
    }
  }

  _headers(token) {
    return {
      'Authorization': `token ${token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/vnd.github.v3+json',
    };
  }

  _fetchGet(url, token) {
    return this.fetch(url, {
      method: 'GET',
      headers: this._headers(token),
      cache: 'no-store',
      redirect: 'error',
    });
  }

  _utf8ByteLength(str) {
    if (typeof Buffer !== 'undefined') {
      return Buffer.byteLength(str, 'utf-8');
    }
    return new TextEncoder().encode(str).length;
  }

  _decodeAndParseOps(b64, label) {
    const cleaned = String(b64).replace(/\s/g, '');
    const estBytes = Math.floor((cleaned.length * 3) / 4);
    if (estBytes > MAX_PAYLOAD_BYTES) {
      this._log(`⚠ Skipping oversized ops payload (${label}): ~${estBytes} bytes exceeds ${MAX_PAYLOAD_BYTES} limit`);
      return null;
    }
    let decoded;
    try {
      decoded = decodeBase64Utf8(cleaned);
    } catch (err) {
      this._log(`⚠ Skipping unreadable base64 payload (${label}): ${err.message}`);
      return null;
    }
    const actualBytes = this._utf8ByteLength(decoded);
    if (actualBytes > MAX_PAYLOAD_BYTES) {
      this._log(`⚠ Skipping oversized ops payload (${label}): ${actualBytes} bytes exceeds ${MAX_PAYLOAD_BYTES} limit`);
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(decoded);
    } catch (err) {
      this._log(`⚠ Skipping malformed JSON payload (${label}): ${err.message}`);
      return null;
    }
    if (!Array.isArray(parsed)) {
      this._log(`⚠ Skipping non-array ops payload (${label})`);
      return null;
    }
    if (parsed.length > MAX_OPS_PER_FILE) {
      this._log(`⚠ Skipping ops payload (${label}): ${parsed.length} ops exceeds ${MAX_OPS_PER_FILE} limit`);
      return null;
    }
    const valid = [];
    let dropped = 0;
    for (const op of parsed) {
      if (isValidOp(op)) {
        valid.push(op);
      } else {
        dropped++;
      }
    }
    if (dropped > 0) {
      this._log(`⚠ Ignored ${dropped} malformed op(s) in ${label}`);
    }
    return valid;
  }

  _timestamp() {
    return new Date().toISOString().substring(0, 16).replace('T', ' ');
  }

  _defaultMessage() {
    return `apps/${this.appName}/ops/${this.deviceId}: ${this._timestamp()}`;
  }

  // ── Push ────────────────────────────────────────────────────────────────

  schedulePush() {
    if (this._batchDepth > 0) return;
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      this.pushNow().catch(() => {});
    }, this.debounceMs);
  }

  pushNow(opts = {}) {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    const run = () => this._pushNowImpl(opts);
    const next = _pushChain.then(run, run);
    _pushChain = next.then(() => {}, () => {});
    return next;
  }

  async _pushNowImpl(opts = {}) {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }

    const settings = this._settingsOrNull();
    if (!settings) {
      this.lastPushOk = false;
      this._status('error', '✗ not configured');
      this._log('✗ GitHub settings not configured');
      return false;
    }

    const deviceOps = this.getDeviceOps() || [];
    if (deviceOps.length === 0) {
      this.lastPushOk = true;
      return true;
    }

    this._status('syncing', '⟳ syncing');
    const message = opts.message || this._defaultMessage();

    try {
      const newSha = await this._putWithRetry(settings, deviceOps, message);
      if (newSha) {
        this.storage.setItem(this._shaKey, newSha);
      }
      this.lastPushOk = true;
      this._status('ok', '✓ synced');
      this._log('✓ Pushed ops to GitHub');
      return true;
    } catch (e) {
      this.lastPushOk = false;
      this._status('error', '✗ offline');
      this._log(`✗ Push error: ${e.message}`);
      return false;
    }
  }

  async _refetchShaAndPut(url, settings, localOps, message) {
    const getRes = await this._fetchGet(url, settings.token);
    let freshSha = null;
    let opsToPush = localOps;
    if (getRes.ok) {
      const getData = await getRes.json();
      freshSha = getData?.sha || null;
      if (freshSha) this.storage.setItem(this._shaKey, freshSha);

      let b64 = getData?.content;
      if (
        !b64 &&
        getData?.encoding === 'none' &&
        typeof getData?.sha === 'string' &&
        /^[a-f0-9]{40}$/.test(getData.sha) &&
        !(typeof getData?.size === 'number' && getData.size > MAX_PAYLOAD_BYTES)
      ) {
        try {
          const blobUrl = this._blobUrl(settings, getData.sha);
          const blobRes = await this._fetchGet(blobUrl, settings.token);
          if (blobRes.ok) {
            const blobData = await blobRes.json();
            if (blobData?.encoding === 'base64') b64 = blobData.content;
          }
        } catch {
          // Proceed with localOps if blob fetch fails on conflict merge
        }
      }

      if (b64) {
        const remoteOps = this._decodeAndParseOps(b64, `ops/${this.deviceId}.json`);
        if (remoteOps !== null) {
          const seen = new Set();
          const merged = [];
          for (const op of localOps) {
            if (isValidOp(op) && !seen.has(op.opId)) {
              seen.add(op.opId);
              merged.push(op);
            }
          }
          let mergedRemote = 0;
          for (const op of remoteOps) {
            if (!seen.has(op.opId)) {
              seen.add(op.opId);
              merged.push(op);
              mergedRemote++;
            }
          }
          opsToPush = merged;
          if (mergedRemote > 0) {
            this._log(`↳ Merged ${mergedRemote} remote op(s) on push conflict`);
          }
        }
      }
    }
    const content = encodeBase64Utf8(JSON.stringify(opsToPush));
    const retryRes = await this._put(url, settings.token, {
      message,
      content,
      ...(freshSha ? { sha: freshSha } : {}),
    });
    if (retryRes.ok) {
      const data = await retryRes.json();
      return data?.content?.sha;
    }
    throw new Error(`push retry failed: ${retryRes.status}`);
  }

  async _putWithRetry(settings, deviceOps, message) {
    const url = this._contentsUrl(settings, `ops/${this.deviceId}.json`);
    const storedSha = this.storage.getItem(this._shaKey);
    const content = encodeBase64Utf8(JSON.stringify(deviceOps));

    const res = await this._put(url, settings.token, {
      message,
      content,
      ...(storedSha ? { sha: storedSha } : {}),
    });

    if (res.ok) {
      const data = await res.json();
      return data?.content?.sha;
    }

    if (res.status === 409) {
      this._log('⚠ SHA conflict on push, re-fetching…');
      return this._refetchShaAndPut(url, settings, deviceOps, message);
    }

    if (res.status === 422) {
      if (storedSha) {
        this._log('⚠ 422 on push, retrying without sha…');
        const retryRes = await this._put(url, settings.token, { message, content });
        if (retryRes.ok) {
          const data = await retryRes.json();
          return data?.content?.sha;
        }
        if (retryRes.status === 422 || retryRes.status === 409) {
          this._log('⚠ File exists remotely, re-fetching sha…');
          return this._refetchShaAndPut(url, settings, deviceOps, message);
        }
        throw new Error(`push fallback failed: ${retryRes.status}`);
      }
      this._log('⚠ 422 on push without sha, re-fetching sha…');
      return this._refetchShaAndPut(url, settings, deviceOps, message);
    }

    const errData = await res.json().catch(() => ({}));
    throw new Error(`push failed: ${res.status} ${errData?.message || ''}`.trim());
  }

  async _put(url, token, body) {
    return this.fetch(url, {
      method: 'PUT',
      headers: this._headers(token),
      redirect: 'error',
      body: JSON.stringify(body),
    });
  }

  // ── Pull ────────────────────────────────────────────────────────────────

  async pull() {
    const settings = this._settingsOrNull();
    if (!settings) {
      this.lastPullOk = false;
      this._status('error', '✗ not configured');
      return false;
    }

    this._status('syncing', '⟳ pulling');
    try {
      const dirUrl = this._contentsUrl(settings, 'ops');
      const dirRes = await this._fetchGet(dirUrl, settings.token);
      if (!dirRes.ok) {
        if (dirRes.status === 404) {
          // First boot against a fresh app subtree: no ops/ dir yet. Not an
          // error — the next push will create it. Clear any stale device-ops
          // SHA so the push PUTs without a sha (create, not update).
          this.storage.removeItem(this._shaKey);
          this.lastPullOk = true;
          this._status('ok', '✓ empty');
          this._log('↳ No remote ops yet — will seed on first push');
          return { initialized: false, ok: true };
        }
        throw new Error(`pull list failed: ${dirRes.status}`);
      }

      const listing = await dirRes.json();
      const rawListing = Array.isArray(listing) ? listing : [];
      const opFiles = [];
      for (const f of rawListing) {
        if (!f || f.type !== 'file' || typeof f.name !== 'string') continue;
        if (!OP_FILE_RE.test(f.name)) {
          this._log(`⚠ Skipping non-matching ops entry: ${f.name}`);
          continue;
        }
        opFiles.push(f);
      }

      const ourFile = opFiles.find((f) => f.name === `${this.deviceId}.json`);
      if (ourFile) {
        this.storage.setItem(this._shaKey, ourFile.sha);
      } else {
        this.storage.removeItem(this._shaKey);
      }

      const arrays = await Promise.all(opFiles.map(async (f) => {
        const cached = this._cachedFiles.get(f.name);
        if (cached && cached.sha === f.sha) {
          return cached.ops;
        }

        try {
          let fileUrl;
          try {
            fileUrl = this._contentsUrl(settings, `ops/${f.name}`);
          } catch (urlErr) {
            this._log(`⚠ Skipping unsafe ops filename ${f.name}: ${urlErr.message}`);
            return cached ? cached.ops : [];
          }

          const fileRes = await this._fetchGet(fileUrl, settings.token);
          if (!fileRes.ok) {
            throw new Error(`pull file ${f.name} failed: ${fileRes.status}`);
          }
          const fileData = await fileRes.json();
          if (typeof fileData?.size === 'number' && fileData.size > MAX_PAYLOAD_BYTES) {
            this._log(`⚠ Skipping oversized ops file ${f.name}: ${fileData.size} bytes exceeds ${MAX_PAYLOAD_BYTES} limit`);
            return cached ? cached.ops : [];
          }
          let b64 = fileData?.content;
          // Contents API returns empty content (encoding:"none") for files > 1MB.
          // Fall back to the git blob API, which handles up to 100MB.
          if (!b64 && fileData?.sha) {
            const blobUrl = this._blobUrl(settings, fileData.sha);
            const blobRes = await this._fetchGet(blobUrl, settings.token);
            if (!blobRes.ok) {
              throw new Error(`pull blob ${f.name} failed: ${blobRes.status}`);
            }
            const blobData = await blobRes.json();
            if (typeof blobData?.size === 'number' && blobData.size > MAX_PAYLOAD_BYTES) {
              this._log(`⚠ Skipping oversized ops blob ${f.name}: ${blobData.size} bytes exceeds ${MAX_PAYLOAD_BYTES} limit`);
              return cached ? cached.ops : [];
            }
            if (blobData?.encoding === 'base64') b64 = blobData.content;
          }
          if (!b64) {
            throw new Error(`pull file ${f.name} returned empty content`);
          }
          const ops = this._decodeAndParseOps(b64, f.name);
          if (ops === null) {
            return cached ? cached.ops : [];
          }
          this._cachedFiles.set(f.name, { sha: f.sha, ops });
          return ops;
        } catch (err) {
          if (cached) return cached.ops;
          throw err;
        }
      }));

      // Prune cached files that were deleted remotely
      const activeFileNames = new Set(opFiles.map(f => f.name));
      for (const name of this._cachedFiles.keys()) {
        if (!activeFileNames.has(name)) this._cachedFiles.delete(name);
      }

      let allOps = arrays.flat();

      // dedupe by opId and enforce basic op shape
      const seen = new Set();
      allOps = allOps.filter((op) => {
        if (!isValidOp(op)) return false;
        if (seen.has(op.opId)) return false;
        seen.add(op.opId);
        return true;
      });

      // merge local-only ops
      const localOps = this.getDeviceOps() || [];
      for (const op of localOps) {
        if (isValidOp(op) && !seen.has(op.opId)) {
          allOps.push(op);
          seen.add(op.opId);
        }
      }

      this.onOpsMerged(allOps);
      this.lastPullOk = true;
      this._status('ok', '✓ synced');
      this._log(`✓ Pulled ${allOps.length} op(s) from ${opFiles.length} file(s)`);
      return { initialized: true, ops: allOps, ok: true };
    } catch (e) {
      this.lastPullOk = false;
      this._status('error', '✗ offline');
      this._log(`✗ Pull error: ${e.message}`);
      return false;
    }
  }

  async syncNow() {
    this.lastPullOk = false;
    this.lastPushOk = true;
    const pullRes = await this.pull();
    const pullOk = Boolean(pullRes) && this.lastPullOk !== false;
    const pushRes = await this.pushNow();
    const pushOk = pushRes !== false && this.lastPushOk !== false;
    return pullOk && pushOk;
  }

  // ── Batch ───────────────────────────────────────────────────────────────

  async batch(fn, opts = {}) {
    this._batchDepth++;
    if (opts.message && !this._batchMessage) this._batchMessage = opts.message;
    try {
      await fn();
    } finally {
      this._batchDepth--;
      if (this._batchDepth === 0) {
        const message = this._batchMessage;
        this._batchMessage = null;
        await this.pushNow(message ? { message } : {});
      }
    }
  }

  // ── Content-addressed immutable blobs ───────────────────────────────────

  async putBlob(ref, data, opts = {}) {
    assertValidBlobRef(ref);
    let content;
    if (typeof data === 'string') {
      const byteLen = this._utf8ByteLength(data);
      if (byteLen > MAX_PAYLOAD_BYTES) {
        throw new Error(`putBlob ${ref} exceeds ${MAX_PAYLOAD_BYTES} byte limit (${byteLen} bytes)`);
      }
      content = encodeBase64Utf8(data);
    } else if (data instanceof Uint8Array) {
      if (data.byteLength > MAX_PAYLOAD_BYTES) {
        throw new Error(`putBlob ${ref} exceeds ${MAX_PAYLOAD_BYTES} byte limit (${data.byteLength} bytes)`);
      }
      content = encodeBase64Bytes(data);
    } else {
      throw new TypeError('putBlob: data must be a string or Uint8Array');
    }

    const settings = this._settingsOrNull();
    if (!settings) {
      throw new Error('GitHub settings not configured');
    }

    const url = this._contentsUrl(settings, `blobs/${ref}.json`);
    const { message } = opts || {};
    const commitMessage = message || `apps/${this.appName}/blobs/${ref}.json`;

    const res = await this._put(url, settings.token, {
      message: commitMessage,
      content,
    });

    if (res.ok) {
      const resData = await res.json().catch(() => ({}));
      return {
        ok: true,
        ref,
        sha: resData?.content?.sha || null,
        existed: false,
      };
    }

    // Immutable content-addressed blob: 422 ("sha" wasn't supplied) means the
    // file already exists at this content-addressed ref — treat as idempotent.
    if (res.status === 422) {
      return {
        ok: true,
        ref,
        sha: null,
        existed: true,
      };
    }

    const errData = await res.json().catch(() => ({}));
    throw new Error(`putBlob failed: ${res.status} ${errData?.message || ''}`.trim());
  }

  async getBlob(ref) {
    assertValidBlobRef(ref);
    const settings = this._settingsOrNull();
    if (!settings) {
      throw new Error('GitHub settings not configured');
    }

    const url = this._contentsUrl(settings, `blobs/${ref}.json`);
    const res = await this._fetchGet(url, settings.token);

    if (res.status === 404) return null;

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(`getBlob failed: ${res.status} ${errData?.message || ''}`.trim());
    }

    const data = await res.json();
    if (typeof data?.size === 'number' && data.size > MAX_PAYLOAD_BYTES) {
      throw new Error(`getBlob ${ref} exceeds ${MAX_PAYLOAD_BYTES} byte limit (${data.size} bytes)`);
    }
    let b64 = data?.content;
    const isZeroByteBase64 = b64 === '' && data?.encoding === 'base64' && data?.size === 0;

    // Contents API returns empty content (encoding:"none") for files > 1MB.
    // Fall back to the git blob API, verified via _assertSafeBlobUrl.
    if (!b64 && !isZeroByteBase64 && data?.sha) {
      const blobUrl = this._blobUrl(settings, data.sha);
      const blobRes = await this._fetchGet(blobUrl, settings.token);
      if (!blobRes.ok) {
        const errData = await blobRes.json().catch(() => ({}));
        throw new Error(`getBlob blob fallback failed: ${blobRes.status} ${errData?.message || ''}`.trim());
      }
      const blobData = await blobRes.json();
      if (typeof blobData?.size === 'number' && blobData.size > MAX_PAYLOAD_BYTES) {
        throw new Error(`getBlob ${ref} blob exceeds ${MAX_PAYLOAD_BYTES} byte limit (${blobData.size} bytes)`);
      }
      if (blobData?.encoding === 'base64') b64 = blobData.content;
    }

    if (isZeroByteBase64) return '';
    if (!b64) {
      throw new Error(`getBlob ${ref} returned empty content`);
    }

    const cleaned = String(b64).replace(/\s/g, '');
    const pad = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
    const estBytes = Math.floor((cleaned.length * 3) / 4) - pad;
    if (estBytes > MAX_PAYLOAD_BYTES) {
      throw new Error(`getBlob ${ref} exceeds ${MAX_PAYLOAD_BYTES} byte limit (~${estBytes} bytes)`);
    }
    const decoded = decodeBase64Utf8(cleaned);
    const actualBytes = this._utf8ByteLength(decoded);
    if (actualBytes > MAX_PAYLOAD_BYTES) {
      throw new Error(`getBlob ${ref} exceeds ${MAX_PAYLOAD_BYTES} byte limit (${actualBytes} bytes)`);
    }
    return decoded;
  }
}
