import { readJsonSyncSafe, writeJsonAtomicSync } from './json-store.mjs';
import { sanitizeWindowBounds } from './ui-prefs.mjs';

const UUID_RE = /^[0-9a-f-]{36}$/i;
const WINDOW_LAYOUT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function sanitizeWindowLayoutSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const seenDetached = new Set();
  const detachedItems = [];
  if (Array.isArray(raw.detachedItems)) {
    for (let i = 0; i < raw.detachedItems.length; i += 1) {
      const it = raw.detachedItems[i];
      const cid = String(it?.cascadeId || '').trim();
      if (!UUID_RE.test(cid)) continue;
      const key = cid.toLowerCase();
      if (seenDetached.has(key)) continue;
      seenDetached.add(key);
      detachedItems.push({
        cascadeId: cid,
        title: String(it?.title || '').trim(),
        bounds: sanitizeWindowBounds(it?.bounds),
      });
      if (detachedItems.length >= 8) break;
    }
  }

  const mainItems = [];
  if (Array.isArray(raw.mainItems)) {
    for (let i = 0; i < raw.mainItems.length; i += 1) {
      const it = raw.mainItems[i];
      if (!it || typeof it !== 'object') continue;
      const cid = String(it.cascadeId || '').trim();
      mainItems.push({
        cascadeId: UUID_RE.test(cid) ? cid : '',
        fullTitle: String(it.fullTitle || '').trim(),
        shortTitle: String(it.shortTitle || '').trim(),
        bounds: sanitizeWindowBounds(it.bounds),
      });
      if (mainItems.length >= 8) break;
    }
  }

  if (detachedItems.length === 0 && mainItems.length === 0) return null;

  const rawFocus = raw.focusTarget && typeof raw.focusTarget === 'object' ? raw.focusTarget : null;
  const focusCid = String(rawFocus?.cascadeId || '').trim();
  const focusTarget = rawFocus
    ? {
        detached: Boolean(rawFocus.detached),
        cascadeId: UUID_RE.test(focusCid) ? focusCid : '',
        fullTitle: String(rawFocus.fullTitle || '').trim(),
        shortTitle: String(rawFocus.shortTitle || '').trim(),
        bounds: sanitizeWindowBounds(rawFocus.bounds),
      }
    : null;

  const expectedMainCount = Math.max(
    mainItems.length,
    focusTarget && !focusTarget.detached ? 1 : 0,
    Number.isFinite(Number(raw.expectedMainCount)) ? Math.max(0, Math.round(Number(raw.expectedMainCount))) : 0
  );
  const accountEmail = String(raw.accountEmail || '').trim().toLowerCase();
  const updatedAt =
    Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0
      ? Math.round(Number(raw.updatedAt))
      : 0;

  return {
    version: 1,
    updatedAt,
    accountEmail,
    expectedMainCount,
    mainItems,
    detachedItems,
    focusTarget,
  };
}

export function buildWindowLayoutSignature(snapshot) {
  const clean = sanitizeWindowLayoutSnapshot(snapshot);
  if (!clean) return '';
  return JSON.stringify({
    accountEmail: clean.accountEmail,
    expectedMainCount: clean.expectedMainCount,
    mainItems: clean.mainItems,
    detachedItems: clean.detachedItems,
    focusTarget: clean.focusTarget,
  });
}

export function readPersistedWindowLayout(
  filePath,
  { now = Date.now(), maxAgeMs = WINDOW_LAYOUT_MAX_AGE_MS } = {}
) {
  const parsed = readJsonSyncSafe(filePath);
  const clean = sanitizeWindowLayoutSnapshot(parsed);
  if (!clean) return null;
  if (maxAgeMs > 0 && clean.updatedAt > 0 && now - clean.updatedAt > maxAgeMs) {
    return null;
  }
  return clean;
}

export function writePersistedWindowLayout(filePath, snapshot, { now = Date.now() } = {}) {
  if (!filePath) return null;
  const clean = sanitizeWindowLayoutSnapshot({ ...snapshot, updatedAt: now });
  if (!clean) return null;
  writeJsonAtomicSync(filePath, clean);
  return clean;
}
