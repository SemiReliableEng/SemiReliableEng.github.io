/**
 * Marginalia sync & PWA update helpers — GitHub API URL/SHA scope validation,
 * weekly compaction slot math, prototype-safe snapshot absorption, and
 * shell-scoped Force Update.
 *
 * Zero top-level browser side effects: browser globals are only touched inside
 * runForceUpdate() when invoked at runtime (or overridden via deps in tests).
 */
import { buildPath } from './shared/personal-sync.mjs';
import {
  FORBIDDEN_KEYS,
  ENTITY_ID_RE,
  DEVICE_ID_RE,
  validateOp,
} from './snapshot.mjs';

const DEFAULT_VALIDATORS = { FORBIDDEN_KEYS, ENTITY_ID_RE, DEVICE_ID_RE, validateOp };

export const SNAPSHOT_REL = 'snapshot.json';
export const GH_USERNAME_RE = /^[a-zA-Z0-9-]+$/;
export const GH_REPO_RE = /^[a-zA-Z0-9._-]+$/;
export const GH_SHA_RE = /^[a-f0-9]{40}$/;

export function validateGHRepoSettings(settings) {
  if (!settings || typeof settings.username !== 'string' || !GH_USERNAME_RE.test(settings.username)) {
    throw new Error(`Invalid GitHub username: ${JSON.stringify(settings?.username)}`);
  }
  if (
    typeof settings.repo !== 'string' ||
    !GH_REPO_RE.test(settings.repo) ||
    settings.repo === '.' ||
    settings.repo === '..'
  ) {
    throw new Error(`Invalid GitHub repo: ${JSON.stringify(settings?.repo)}`);
  }
}

export function assertSafeGitHubUrl(url, expectedPathname) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid GitHub URL: ${url}`);
  }
  if (parsed.origin !== 'https://api.github.com' || parsed.pathname !== expectedPathname || parsed.search || parsed.hash) {
    throw new Error(`GitHub URL outside allowed scope: ${url}`);
  }
  return parsed.href;
}

export function repoUrl(settings) {
  validateGHRepoSettings(settings);
  const expectedPath = `/repos/${settings.username}/${settings.repo}`;
  return assertSafeGitHubUrl(`https://api.github.com${expectedPath}`, expectedPath);
}

export function snapshotUrl(settings, appName = 'marginalia') {
  validateGHRepoSettings(settings);
  const relPath = buildPath(appName, SNAPSHOT_REL);
  const expectedPath = `/repos/${settings.username}/${settings.repo}/contents/${relPath}`;
  return assertSafeGitHubUrl(`https://api.github.com${expectedPath}`, expectedPath);
}

export function blobUrl(settings, sha) {
  validateGHRepoSettings(settings);
  if (typeof sha !== 'string' || !GH_SHA_RE.test(sha)) {
    throw new Error(`Invalid Git blob SHA: ${JSON.stringify(sha)}`);
  }
  const expectedPath = `/repos/${settings.username}/${settings.repo}/git/blobs/${sha}`;
  return assertSafeGitHubUrl(`https://api.github.com${expectedPath}`, expectedPath);
}

/**
 * Next UTC datetime strictly after `afterMs` that matches `(dow, hour, minute)`.
 */
export function nextSlotAfter(afterMs, slot) {
  const d = new Date(afterMs);
  d.setUTCSeconds(0, 0);
  d.setUTCHours(slot.hour, slot.minute);
  if (d.getTime() <= afterMs) d.setUTCDate(d.getUTCDate() + 1);
  const delta = (slot.dow - d.getUTCDay() + 7) % 7;
  d.setUTCDate(d.getUTCDate() + delta);
  return d.getTime();
}

/**
 * Absorb validated ops into a v2 snapshot with per-device high-water marks
 * (`compactedByDevice`) and null-prototype maps to prevent prototype pollution.
 */
export function absorbIntoSnapshot(base, ops, validators = DEFAULT_VALIDATORS) {
  const { FORBIDDEN_KEYS: forbidden, ENTITY_ID_RE: entityRe, DEVICE_ID_RE: deviceRe, validateOp: checkOp } = validators;
  const live = Object.create(null);
  const tombstones = Object.create(null);
  const compactedByDevice = Object.create(null);

  if (base?.tombstones && typeof base.tombstones === 'object') {
    for (const [eid, ts] of Object.entries(base.tombstones)) {
      if (!forbidden.has(eid) && entityRe.test(eid) && typeof ts === 'number' && Number.isFinite(ts)) {
        tombstones[eid] = ts;
      }
    }
  }
  if (base?.live && typeof base.live === 'object') {
    for (const [eid, st] of Object.entries(base.live)) {
      if (!forbidden.has(eid) && entityRe.test(eid) && !Object.hasOwn(tombstones, eid) && st && typeof st === 'object') {
        live[eid] = { ...st };
      }
    }
  }
  if (base?.compactedByDevice && typeof base.compactedByDevice === 'object') {
    for (const [devId, ts] of Object.entries(base.compactedByDevice)) {
      if (!forbidden.has(devId) && deviceRe.test(devId) && typeof ts === 'number' && Number.isFinite(ts)) {
        compactedByDevice[devId] = ts;
      }
    }
  }

  const validOps = [];
  for (const rawOp of (Array.isArray(ops) ? ops : [])) {
    const clean = checkOp(rawOp);
    if (clean) validOps.push(clean);
  }
  const sorted = validOps.sort((a, b) => a.ts - b.ts || a.opId.localeCompare(b.opId));
  let maxTs = (typeof base?.lastCompactedTs === 'number' && Number.isFinite(base.lastCompactedTs))
    ? base.lastCompactedTs
    : 0;

  for (const op of sorted) {
    if (op.ts > maxTs) maxTs = op.ts;
    const prevDevTs = Object.hasOwn(compactedByDevice, op.deviceId) ? compactedByDevice[op.deviceId] : 0;
    if (op.ts > prevDevTs) compactedByDevice[op.deviceId] = op.ts;

    const eid = op.entityId;
    switch (op.op) {
      case 'add-book':
      case 'add-entry':
        if (!Object.hasOwn(tombstones, eid) && !Object.hasOwn(live, eid)) {
          live[eid] = { ...op.data };
        }
        break;
      case 'update-book':
      case 'update-entry':
        if (!Object.hasOwn(tombstones, eid) && Object.hasOwn(live, eid)) {
          Object.assign(live[eid], op.data);
        }
        break;
      case 'delete-book':
      case 'delete-entry':
        delete live[eid];
        tombstones[eid] = Math.max(Object.hasOwn(tombstones, eid) ? tombstones[eid] : 0, op.ts);
        break;
    }
  }
  return { version: 2, lastCompactedTs: maxTs, compactedByDevice, live, tombstones };
}

/**
 * Unregister Marginalia's SW registrations and delete only its shell caches
 * (`/^marginalia-v\d+$/`), preserving `localStorage`, `marginalia-vendor-v1`,
 * and sibling apps' caches on the shared origin, then reload.
 */
export async function runForceUpdate({
  confirmFn = (msg) => globalThis.confirm(msg),
  navigatorObj = globalThis.navigator,
  windowObj = globalThis.window,
  cachesObj = globalThis.caches,
  locationObj = globalThis.location,
  onError = () => {},
} = {}) {
  if (!confirmFn('Force update? The app will reload and re-download assets. Your data is kept.')) {
    return false;
  }
  try {
    if (navigatorObj && 'serviceWorker' in navigatorObj && navigatorObj.serviceWorker) {
      const regs = await navigatorObj.serviceWorker.getRegistrations();
      const scopePrefix = locationObj
        ? locationObj.origin + locationObj.pathname.replace(/[^/]*$/, '')
        : '';
      await Promise.all(
        regs
          .filter((r) => r.scope && (r.scope.includes('/marginalia') || (scopePrefix && r.scope.startsWith(scopePrefix))))
          .map((r) => r.unregister())
      );
    }
    if (windowObj && 'caches' in windowObj && cachesObj) {
      const keys = await cachesObj.keys();
      await Promise.all(keys.filter((k) => /^marginalia-v\d+$/.test(k)).map((k) => cachesObj.delete(k)));
    }
  } catch (e) {
    onError(e);
  } finally {
    // Bypass HTTP cache too — Android Chrome can still serve index.html from
    // the memory cache after SW is gone.
    locationObj?.reload?.();
  }
  return true;
}
