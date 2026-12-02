import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { getDbSignature, parseConversationUsageRecords } from './proto-metrics.mjs';
import { normalizePricingModel } from './token-pricing.mjs';

const UUID_DB_RE = /^[0-9a-f-]{36}\.db$/i;
const RESET_MATCH_TOLERANCE_MS = 10 * 60 * 1000;
const FULL_START_THRESHOLD = 0.995;
const DEPLETED_THRESHOLD = 0.015;
const MIN_EST_DELTA_FRAC_5H = 0.1;
const MIN_EST_DELTA_FRAC_WEEKLY = 0.05;
const DRIFT_MIN_DELTA_FRAC = 0.15;

function minEstDeltaForWindow(win) {
  return win === 'weekly' ? MIN_EST_DELTA_FRAC_WEEKLY : MIN_EST_DELTA_FRAC_5H;
}
const DRIFT_COST_RATIO_THRESHOLD = 0.25;
const MAX_HISTORY_PER_ACCOUNT = 240;
const RECENT_SEED_WINDOW_MS = 30 * 60 * 1000;

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizeWindow(bucket) {
  const win = String(bucket?.window || '').trim().toLowerCase();
  const id = String(bucket?.bucketId || '').trim().toLowerCase();
  const name = String(bucket?.displayName || '').trim().toLowerCase();
  if (win === '5h' || id.endsWith('-5h') || /5\s*h|five\s*hour/.test(name)) return '5h';
  if (win === 'weekly' || id.endsWith('-weekly') || /weekly|周/.test(name)) return 'weekly';
  return '';
}

export function classifyPoolKeyFromGroup(group) {
  const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
  const bucketIds = buckets.map((b) => String(b?.bucketId || '').toLowerCase()).join(' ');
  const hay = `${group?.displayName || ''} ${group?.description || ''} ${bucketIds}`.toLowerCase();
  if (/\b3p\b|3p-|claude|gpt|opus|sonnet|haiku|第三方/.test(hay)) return 'third_party';
  if (/argon/.test(hay) && !/gemini\s*models/.test(hay)) return 'argon';
  if (/gemini/.test(hay)) return 'gemini';
  const slug = String(group?.displayName || 'other')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'other';
}

export function classifyPoolKeyFromModel(model = '', modelLabel = '', knownPools = null) {
  const norm = normalizePricingModel(model, modelLabel);
  const hay = `${norm} ${model || ''} ${modelLabel || ''}`.toLowerCase();
  if (/claude|gpt|opus|sonnet|haiku/.test(hay)) return 'third_party';
  if (/argon/.test(hay) && knownPools?.has?.('argon')) return 'argon';
  return 'gemini';
}

export function shortPoolDisplayName(poolKey, groupName = '') {
  if (poolKey === 'third_party') return 'Claude / 第三方';
  if (poolKey === 'argon') return 'Gemini Argon';
  if (poolKey === 'gemini') return 'Gemini';
  return String(groupName || poolKey || '模型组').trim();
}

function formatModelDisplayName(canonical, rawModel = '', rawLabel = '') {
  const map = {
    'gemini-4-neon': 'Gemini 4 Neon',
    'gemini-4-carbon': 'Gemini 4 Carbon',
    'gemini-4-argon': 'Gemini 4 Argon',
    'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
    'gemini-3.8-flash': 'Gemini 3.8 Flash',
    'gemini-3.7-flash': 'Gemini 3.7 Flash',
    'gemini-3.6-flash': 'Gemini 3.6 Flash',
    'gemini-3.5-flash': 'Gemini 3.5 Flash',
    'gemini-3.1-pro': 'Gemini 3.1 Pro',
    'gemini-2.5-pro': 'Gemini 2.5 Pro',
    'gemini-2.5-flash': 'Gemini 2.5 Flash',
    'claude-opus-5.5': 'Claude Opus 5.5',
    'claude-sonnet-5.5': 'Claude Sonnet 5.5',
    'claude-opus-4.6': 'Claude Opus 4.6',
    'claude-sonnet-4.6': 'Claude Sonnet 4.6',
    'claude-opus-4.5': 'Claude Opus 4.5',
    'claude-sonnet-4.5': 'Claude Sonnet 4.5',
    'gpt-oss-120b': 'GPT-OSS 120B',
  };
  if (canonical && map[canonical]) return map[canonical];
  if (rawLabel) return rawLabel;
  if (rawModel) return rawModel;
  return '未知模型';
}

function readJsonSyncSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJsonAtomic(filePath, data) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data), 'utf8');
  await fsp.rename(tmp, filePath);
}

function writeJsonAtomicSync(filePath, data) {
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {}
}

function emptyUsageTotals() {
  return {
    usd: 0,
    tokens: 0,
    inputTokens: 0,
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    turns: 0,
    calls: 0,
  };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function startOfLocalDay(tsMs) {
  const d = new Date(tsMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function startOfLocalHour(tsMs) {
  const d = new Date(tsMs);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

function startOfLocalMonth(tsMs) {
  const d = new Date(tsMs);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function addLocalMonths(tsMs, count) {
  const d = new Date(tsMs);
  d.setMonth(d.getMonth() + count);
  return d.getTime();
}

function buildTimeBuckets(startMs, endMs, preset) {
  const spanMs = Math.max(1, endMs - startMs);
  const buckets = [];

  if (preset === '5h') {
    const step = 30 * 60 * 1000;
    const alignedStart = Math.floor(startMs / step) * step;
    for (let t = alignedStart; t < endMs; t += step) {
      const d = new Date(t);
      buckets.push({
        key: String(t),
        label: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
        startMs: t,
        endMs: t + step,
        usd: 0,
        cny: 0,
        totalTokens: 0,
        calls: 0,
      });
    }
    return buckets;
  }

  if (preset === 'today' || spanMs <= 48 * 3600 * 1000) {
    const step = 3600 * 1000;
    const alignedStart = startOfLocalHour(startMs);
    for (let t = alignedStart; t <= endMs; t += step) {
      const d = new Date(t);
      const label =
        spanMs > 24 * 3600 * 1000
          ? `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}h`
          : `${pad2(d.getHours())}:00`;
      buckets.push({
        key: String(t),
        label,
        startMs: t,
        endMs: t + step,
        usd: 0,
        cny: 0,
        totalTokens: 0,
        calls: 0,
      });
    }
    return buckets;
  }

  if (spanMs <= 45 * 24 * 3600 * 1000) {
    const step = 24 * 3600 * 1000;
    let t = startOfLocalDay(startMs);
    while (t <= endMs) {
      const d = new Date(t);
      const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      buckets.push({
        key: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
        label: `${d.getMonth() + 1}/${d.getDate()}`,
        startMs: t,
        endMs: next,
        usd: 0,
        cny: 0,
        totalTokens: 0,
        calls: 0,
      });
      t = next;
      if (buckets.length > 60) break;
    }
    return buckets;
  }

  if (spanMs <= 180 * 24 * 3600 * 1000) {
    const step = 7 * 24 * 3600 * 1000;
    let t = startOfLocalDay(startMs);
    while (t <= endMs) {
      const d = new Date(t);
      const next = t + step;
      buckets.push({
        key: String(t),
        label: `${d.getMonth() + 1}/${d.getDate()}`,
        startMs: t,
        endMs: next,
        usd: 0,
        cny: 0,
        totalTokens: 0,
        calls: 0,
      });
      t = next;
      if (buckets.length > 40) break;
    }
    return buckets;
  }

  let t = startOfLocalMonth(startMs);
  while (t <= endMs) {
    const d = new Date(t);
    const next = addLocalMonths(t, 1);
    buckets.push({
      key: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`,
      label: `${d.getFullYear()}/${pad2(d.getMonth() + 1)}`,
      startMs: t,
      endMs: next,
      usd: 0,
      cny: 0,
      totalTokens: 0,
      calls: 0,
    });
    t = next;
    if (buckets.length > 48) break;
  }
  return buckets;
}

export function createUsageStatsManager({
  stateDir,
  conversationsDir,
  pricingManager,
  log = () => {},
} = {}) {
  const cachePath = stateDir ? path.join(stateDir, 'usage-stats-cache.json') : '';
  const historyPath = stateDir ? path.join(stateDir, 'quota-history.json') : '';

  // Persistent cache of per-DB lightweight records: filename -> { sig, records }
  const savedCache = readJsonSyncSafe(cachePath);
  const fileCache = new Map();
  if (savedCache && savedCache.version === 1 && savedCache.files && typeof savedCache.files === 'object') {
    for (const [name, entry] of Object.entries(savedCache.files)) {
      if (entry && typeof entry.sig === 'string' && Array.isArray(entry.records)) {
        fileCache.set(name, entry);
      }
    }
  }

  // Persistent account quota cycle history store
  const savedHistory = readJsonSyncSafe(historyPath);
  const historyStore =
    savedHistory && savedHistory.version === 1 && savedHistory.accounts && typeof savedHistory.accounts === 'object'
      ? savedHistory
      : { version: 1, updatedAt: Date.now(), accounts: {} };

  let historySaveTimer = null;
  let historyDirty = false;
  let cacheDirty = false;
  let activeScanPromise = null;

  // Live DB tracking baselines for accurate active-account cycle attribution
  const trackerStartMs = Date.now();
  let lastAccountEmail = '';
  let lastAccountAnchorMs = trackerStartMs;
  const knownDbSigs = new Map(); // filename -> last seen sig
  const liveDbPoolTotals = new Map(); // filename -> Map<poolKey, totals>
  let cachedDirMtimeMs = -1;
  let cachedDbEntries = [];
  let lastDirReadAt = 0;
  let lastFlushScanAt = 0;

  function getSigMaxMtimeMs(sig) {
    if (!sig || typeof sig !== 'string') return 0;
    const [dbPart = '', walPart = ''] = sig.split('|');
    const dbMtime = Number(dbPart.split(':')[0] || 0);
    const walMtime = Number(walPart.split(':')[0] || 0);
    return Math.max(Number.isFinite(dbMtime) ? dbMtime : 0, Number.isFinite(walMtime) ? walMtime : 0);
  }

  function listConversationDbEntries(nowMs = Date.now(), { force = false } = {}) {
    if (!conversationsDir) return [];
    let dirMtime = -1;
    try {
      const st = fs.statSync(conversationsDir, { throwIfNoEntry: false });
      if (!st) return [];
      dirMtime = Number(st.mtimeMs || 0);
    } catch {
      return [];
    }
    if (!force && cachedDbEntries.length > 0 && dirMtime === cachedDirMtimeMs && nowMs - lastDirReadAt < 30_000) {
      return cachedDbEntries;
    }
    try {
      const entries = fs.readdirSync(conversationsDir);
      cachedDbEntries = entries.filter((name) => UUID_DB_RE.test(name));
      cachedDirMtimeMs = dirMtime;
      lastDirReadAt = nowMs;
      return cachedDbEntries;
    } catch {
      return cachedDbEntries;
    }
  }

  function getExchangeRate() {
    const rate = Number(pricingManager?.exchangeRate?.rate);
    return Number.isFinite(rate) && rate > 0 ? rate : 6.7118;
  }

  function scheduleHistorySave() {
    historyDirty = true;
    historyStore.updatedAt = Date.now();
    if (historySaveTimer) return;
    historySaveTimer = setTimeout(() => {
      historySaveTimer = null;
      if (!historyDirty) return;
      historyDirty = false;
      void writeJsonAtomic(historyPath, historyStore).catch(() => {});
    }, 1500);
  }

  function flushSync() {
    if (historySaveTimer) {
      clearTimeout(historySaveTimer);
      historySaveTimer = null;
    }
    if (historyDirty) {
      historyDirty = false;
      writeJsonAtomicSync(historyPath, historyStore);
    }
    if (cacheDirty) {
      cacheDirty = false;
      const filesObj = {};
      for (const [k, v] of fileCache.entries()) filesObj[k] = v;
      writeJsonAtomicSync(cachePath, { version: 1, updatedAt: Date.now(), files: filesObj });
    }
  }

  function ensureAccountBucket(email, planName = '') {
    const norm = normalizeEmail(email);
    if (!norm) return null;
    let acct = historyStore.accounts[norm];
    if (!acct || typeof acct !== 'object') {
      acct = {
        email: String(email || norm).trim(),
        planName: String(planName || '').trim(),
        knownPools: [],
        activeCycles: {},
        history: [],
      };
      historyStore.accounts[norm] = acct;
    }
    if (planName && String(planName).trim()) {
      acct.planName = String(planName).trim();
    }
    if (!acct.activeCycles || typeof acct.activeCycles !== 'object') acct.activeCycles = {};
    if (!Array.isArray(acct.history)) acct.history = [];
    if (!Array.isArray(acct.knownPools)) acct.knownPools = [];
    return acct;
  }

  function computeRecordCostUsd(rec) {
    const inputTokens = (Number(rec.uncachedIn) || 0) + (Number(rec.cachedIn) || 0);
    const outTokens = Number(rec.out) || 0;
    const cost = pricingManager.calculate(
      rec.model,
      {
        inputTokens,
        uncachedInputTokens: Number(rec.uncachedIn) || 0,
        cachedInputTokens: Number(rec.cachedIn) || 0,
        outputTokens: outTokens,
        thinkingTokens: Number(rec.think) || 0,
      },
      { modelLabel: rec.modelLabel, contextTier: rec.tier }
    );
    return {
      available: Boolean(cost?.available),
      usd: cost?.available ? Number(cost.total || 0) : 0,
      normalizedModel: cost?.normalizedModel || normalizePricingModel(rec.model, rec.modelLabel) || '',
      provider: cost?.provider || '',
    };
  }

  function aggregateRecordsByPool(records, knownPoolsSet, minTsMs = 0) {
    const byPool = new Map();
    const seenTurnsByPool = new Map();
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (minTsMs > 0 && Number(rec.tsMs || 0) < minTsMs) continue;
      const poolKey = classifyPoolKeyFromModel(rec.model, rec.modelLabel, knownPoolsSet);
      let tot = byPool.get(poolKey);
      if (!tot) {
        tot = emptyUsageTotals();
        byPool.set(poolKey, tot);
        seenTurnsByPool.set(poolKey, new Set());
      }
      const c = computeRecordCostUsd(rec);
      const uncached = Number(rec.uncachedIn) || 0;
      const cached = Number(rec.cachedIn) || 0;
      const out = Number(rec.out) || 0;
      const think = Number(rec.think) || 0;
      const inp = uncached + cached;
      tot.usd += c.usd;
      tot.inputTokens += inp;
      tot.uncachedInputTokens += uncached;
      tot.cachedInputTokens += cached;
      tot.outputTokens += out;
      tot.thinkingTokens += think;
      tot.tokens += inp + out;
      tot.calls += Number(rec.calls) || 0;
      if (rec.turnIdx >= 0) {
        seenTurnsByPool.get(poolKey).add(rec.turnIdx);
      }
    }
    for (const [poolKey, set] of seenTurnsByPool.entries()) {
      const tot = byPool.get(poolKey);
      if (tot) tot.turns = set.size;
    }
    return byPool;
  }

  function resolveKnownPoolsSet(email = '') {
    const norm = normalizeEmail(email);
    if (norm && historyStore.accounts[norm]) {
      return new Set(Array.isArray(historyStore.accounts[norm].knownPools) ? historyStore.accounts[norm].knownPools : []);
    }
    const merged = new Set();
    for (const acct of Object.values(historyStore.accounts || {})) {
      if (Array.isArray(acct?.knownPools)) {
        for (const k of acct.knownPools) merged.add(k);
      }
    }
    return merged;
  }

  function seedLiveBaselines({ onlyRecent = true, email = '' } = {}) {
    const now = Date.now();
    const dbNames = listConversationDbEntries(now, { force: true });
    if (dbNames.length === 0) return;
    const knownPoolsSet = resolveKnownPoolsSet(email);
    for (let i = 0; i < dbNames.length; i++) {
      const name = dbNames[i];
      const fullPath = path.join(conversationsDir, name);
      const sig = getDbSignature(fullPath);
      if (!sig) continue;
      knownDbSigs.set(name, sig);

      if (onlyRecent) {
        const mtime = getSigMaxMtimeMs(sig);
        if (now - mtime > RECENT_SEED_WINDOW_MS) continue;
      }
      const cached = fileCache.get(name);
      if (cached && cached.sig === sig) {
        liveDbPoolTotals.set(name, aggregateRecordsByPool(cached.records, knownPoolsSet, 0));
      } else {
        const parsed = parseConversationUsageRecords(fullPath);
        if (parsed.ok) {
          fileCache.set(name, { sig, records: parsed.records });
          cacheDirty = true;
          liveDbPoolTotals.set(name, aggregateRecordsByPool(parsed.records, knownPoolsSet, 0));
        }
      }
    }
  }

  // Seed baselines immediately on creation (fast: only recently modified DBs)
  seedLiveBaselines({ onlyRecent: true });

  function diffPoolTotals(prevMap, nextMap) {
    const deltas = new Map();
    for (const [poolKey, next] of nextMap.entries()) {
      const prev = prevMap?.get(poolKey) || emptyUsageTotals();
      const dTokens = Math.max(0, next.tokens - prev.tokens);
      const dUsd = Math.max(0, next.usd - prev.usd);
      if (dTokens <= 0 && dUsd <= 0) continue;
      deltas.set(poolKey, {
        usd: dUsd,
        tokens: dTokens,
        inputTokens: Math.max(0, next.inputTokens - prev.inputTokens),
        uncachedInputTokens: Math.max(0, next.uncachedInputTokens - prev.uncachedInputTokens),
        cachedInputTokens: Math.max(0, next.cachedInputTokens - prev.cachedInputTokens),
        outputTokens: Math.max(0, next.outputTokens - prev.outputTokens),
        thinkingTokens: Math.max(0, next.thinkingTokens - prev.thinkingTokens),
        turns: Math.max(0, next.turns - prev.turns),
        calls: Math.max(0, next.calls - prev.calls),
      });
    }
    return deltas;
  }

  function isPoolWaitingRollover(acct, poolKey, nowMs) {
    if (!acct || !acct.activeCycles) return true;
    let foundAny = false;
    for (const cycle of Object.values(acct.activeCycles)) {
      if (!cycle || cycle.poolKey !== poolKey) continue;
      foundAny = true;
      if (cycle.resetTs > 0 && nowMs >= cycle.resetTs) {
        return true;
      }
    }
    return !foundAny;
  }

  function applyPoolDeltasToActiveCycles(email, deltasByPool, nowMs = Date.now()) {
    const acct = ensureAccountBucket(email);
    if (!acct || deltasByPool.size === 0) return { changed: false, appliedPools: new Set() };
    let changed = false;
    const appliedPools = new Set();
    for (const [poolKey, d] of deltasByPool.entries()) {
      if (isPoolWaitingRollover(acct, poolKey, nowMs)) continue;
      let poolApplied = false;
      for (const cycle of Object.values(acct.activeCycles)) {
        if (!cycle || typeof cycle !== 'object' || cycle.poolKey !== poolKey) continue;
        if (cycle.resetTs > 0 && nowMs >= cycle.resetTs) continue;
        cycle.usedUsd = (Number(cycle.usedUsd) || 0) + d.usd;
        cycle.usedTokens = (Number(cycle.usedTokens) || 0) + d.tokens;
        cycle.inputTokens = (Number(cycle.inputTokens) || 0) + d.inputTokens;
        cycle.uncachedInputTokens = (Number(cycle.uncachedInputTokens) || 0) + d.uncachedInputTokens;
        cycle.cachedInputTokens = (Number(cycle.cachedInputTokens) || 0) + d.cachedInputTokens;
        cycle.outputTokens = (Number(cycle.outputTokens) || 0) + d.outputTokens;
        cycle.thinkingTokens = (Number(cycle.thinkingTokens) || 0) + d.thinkingTokens;
        cycle.turns = (Number(cycle.turns) || 0) + d.turns;
        cycle.calls = (Number(cycle.calls) || 0) + d.calls;
        cycle.lastDeltaAt = nowMs;
        poolApplied = true;
        changed = true;
      }
      if (poolApplied) appliedPools.add(poolKey);
    }
    if (changed) scheduleHistorySave();
    return { changed, appliedPools };
  }

  function handleAccountChangeIfNeeded(email, nowMs = Date.now()) {
    const norm = normalizeEmail(email);
    if (!norm) return;
    if (lastAccountEmail && lastAccountEmail !== norm) {
      // Account switched: re-baseline changed DBs so previous account's lingering writes don't bleed in
      lastAccountAnchorMs = nowMs;
      seedLiveBaselines({ onlyRecent: true, email: norm });
    }
    lastAccountEmail = norm;
  }

  function processChangedDbFile(filename, fullPath, email, knownPoolsSet, nowMs = Date.now()) {
    const sig = getDbSignature(fullPath);
    if (!sig) return false;
    const prevSig = knownDbSigs.get(filename);
    if (prevSig === sig && liveDbPoolTotals.has(filename)) return false;

    const parsed = parseConversationUsageRecords(fullPath);
    if (!parsed.ok) return false;

    // Read previous cached snapshot BEFORE overwriting fileCache so hot-restarts
    // and ongoing multi-tool turns diff accurately instead of falling back to turn startTsMs.
    const prevCached = fileCache.get(filename);
    fileCache.set(filename, { sig, records: parsed.records });
    cacheDirty = true;

    const nextTotals = aggregateRecordsByPool(parsed.records, knownPoolsSet, 0);
    let prevTotals = liveDbPoolTotals.get(filename);
    if (!prevTotals) {
      const anchorTotals = aggregateRecordsByPool(
        parsed.records.filter((r) => Number(r.tsMs || 0) < lastAccountAnchorMs),
        knownPoolsSet,
        0
      );
      if (prevCached && Array.isArray(prevCached.records)) {
        const cachedTotals = aggregateRecordsByPool(prevCached.records, knownPoolsSet, 0);
        prevTotals = new Map();
        for (const pk of new Set([...cachedTotals.keys(), ...anchorTotals.keys()])) {
          const ca = cachedTotals.get(pk);
          const an = anchorTotals.get(pk);
          if (!ca) {
            prevTotals.set(pk, an);
          } else if (!an) {
            prevTotals.set(pk, ca);
          } else {
            const merged = emptyUsageTotals();
            for (const f of Object.keys(merged)) {
              merged[f] = Math.max(Number(ca[f]) || 0, Number(an[f]) || 0);
            }
            prevTotals.set(pk, merged);
          }
        }
      } else {
        prevTotals = anchorTotals;
      }
    }

    if (!email) {
      knownDbSigs.set(filename, sig);
      liveDbPoolTotals.set(filename, nextTotals);
      return false;
    }

    const deltas = diffPoolTotals(prevTotals, nextTotals);
    if (deltas.size === 0) {
      knownDbSigs.set(filename, sig);
      liveDbPoolTotals.set(filename, nextTotals);
      return false;
    }

    const { changed, appliedPools } = applyPoolDeltasToActiveCycles(email, deltas, nowMs);
    const hasDeferredPools = [...deltas.keys()].some((k) => !appliedPools.has(k));
    if (!hasDeferredPools) {
      knownDbSigs.set(filename, sig);
      liveDbPoolTotals.set(filename, nextTotals);
    } else {
      // Advance baseline only for pools actually credited; leave deferred pools (waiting for
      // cycle rollover in recordQuotaSnapshot) unconsumed so they land cleanly in the new cycle.
      const mergedTotals = new Map(prevTotals);
      for (const poolKey of appliedPools) {
        const nextPool = nextTotals.get(poolKey);
        if (nextPool) mergedTotals.set(poolKey, nextPool);
      }
      liveDbPoolTotals.set(filename, mergedTotals);
    }
    return changed;
  }

  function flushModifiedDbsForAccount(email, nowMs = Date.now(), { force = false } = {}) {
    const norm = normalizeEmail(email);
    if (!norm || !conversationsDir) return false;
    if (!force && nowMs - lastFlushScanAt < 5000) return false;
    lastFlushScanAt = nowMs;

    const acct = historyStore.accounts[norm];
    const knownPoolsSet = new Set(Array.isArray(acct?.knownPools) ? acct.knownPools : []);
    const dbNames = listConversationDbEntries(nowMs, { force });
    let anyChanged = false;
    for (let i = 0; i < dbNames.length; i++) {
      const name = dbNames[i];
      const fullPath = path.join(conversationsDir, name);
      const sig = getDbSignature(fullPath);
      if (!sig) continue;
      if (knownDbSigs.get(name) === sig && liveDbPoolTotals.has(name)) continue;
      if (processChangedDbFile(name, fullPath, norm, knownPoolsSet, nowMs)) {
        anyChanged = true;
      }
    }
    return anyChanged;
  }

  function upsertHistoryFromCycle(acct, cycle, nowMs = Date.now()) {
    if (!acct || !cycle) return false;
    const deltaFrac = Math.max(0, (Number(cycle.startFrac) || 0) - (Number(cycle.minFrac) || 0));
    const usedTokens = Number(cycle.usedTokens) || 0;
    const usedUsd = Number(cycle.usedUsd) || 0;
    const isActual = Boolean(
      cycle.completedFull && cycle.startedFromFull && !cycle.incomplete && usedTokens > 0 && usedUsd > 0
    );
    if (!isActual && (usedTokens <= 0 || usedUsd <= 0 || deltaFrac < minEstDeltaForWindow(cycle.window) || cycle.incomplete)) {
      return false;
    }

    const fullUsd = isActual ? usedUsd : usedUsd / deltaFrac;
    const fullTokens = isActual ? usedTokens : Math.round(usedTokens / deltaFrac);
    if (!Number.isFinite(fullUsd) || fullUsd <= 0 || !Number.isFinite(fullTokens) || fullTokens <= 0) return false;

    const record = {
      id: cycle.id,
      email: acct.email,
      poolKey: cycle.poolKey,
      groupName: cycle.groupName || shortPoolDisplayName(cycle.poolKey),
      window: cycle.window,
      planName: cycle.planName || acct.planName || '',
      startTs: cycle.firstSeenAt || nowMs,
      endTs: cycle.completedAt || cycle.lastSeenAt || nowMs,
      resetTs: cycle.resetTs || 0,
      startFrac: Number(cycle.startFrac) || 0,
      endFrac: Number(cycle.minFrac) || 0,
      deltaFrac,
      mode: isActual ? 'actual' : 'est',
      incomplete: Boolean(cycle.incomplete),
      usedUsd,
      fullUsd: Number.isFinite(fullUsd) ? fullUsd : 0,
      usedTokens,
      fullTokens,
      inputTokens: Number(cycle.inputTokens) || 0,
      cachedInputTokens: Number(cycle.cachedInputTokens) || 0,
      outputTokens: Number(cycle.outputTokens) || 0,
      thinkingTokens: Number(cycle.thinkingTokens) || 0,
      turns: Number(cycle.turns) || 0,
      calls: Number(cycle.calls) || 0,
    };

    const idx = acct.history.findIndex((h) => h.id === cycle.id);
    if (idx >= 0) {
      acct.history[idx] = record;
    } else {
      acct.history.unshift(record);
      if (acct.history.length > MAX_HISTORY_PER_ACCOUNT) {
        acct.history.length = MAX_HISTORY_PER_ACCOUNT;
      }
    }
    return true;
  }

  function createFreshCycle({ poolKey, groupName, window, planName, frac, resetTime, resetTs, nowMs }) {
    const id = `${poolKey}:${window}:${resetTs || nowMs}:${Math.random().toString(36).slice(2, 7)}`;
    return {
      id,
      poolKey,
      groupName,
      window,
      planName: String(planName || '').trim(),
      resetTime: String(resetTime || '').trim(),
      resetTs: Number.isFinite(resetTs) && resetTs > 0 ? resetTs : 0,
      firstSeenAt: nowMs,
      lastSeenAt: nowMs,
      lastDeltaAt: 0,
      startFrac: frac,
      lastFrac: frac,
      minFrac: frac,
      lastFracUsedTokens: 0,
      startedFromFull: frac >= FULL_START_THRESHOLD,
      completedFull: false,
      completedAt: 0,
      incomplete: false,
      usedUsd: 0,
      usedTokens: 0,
      inputTokens: 0,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      turns: 0,
      calls: 0,
    };
  }

  function recordQuotaSnapshot({ email, planName = '', quota, nowMs = Date.now() } = {}) {
    const norm = normalizeEmail(email);
    const groups = Array.isArray(quota?.groups) ? quota.groups : [];
    if (!norm || groups.length === 0) return false;

    handleAccountChangeIfNeeded(norm, nowMs);
    const acct = ensureAccountBucket(email, planName);
    if (!acct) return false;

    // Record known pools for this account (so Argon pool routing works if present)
    const poolSet = new Set(acct.knownPools);
    for (const g of groups) {
      poolSet.add(classifyPoolKeyFromGroup(g));
    }
    acct.knownPools = [...poolSet];

    const effPlan = String(planName || acct.planName || '').trim();
    const bucketUpdates = [];
    const seenCycleKeys = new Set();
    let changed = false;
    let hadTransition = false;
    let hadQuotaDrop = false;

    // Step 1: Detect cycle transitions & archive expired/reset cycles BEFORE flushing new DB deltas
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const poolKey = classifyPoolKeyFromGroup(g);
      const groupName = String(g?.displayName || '').trim() || shortPoolDisplayName(poolKey);
      const buckets = Array.isArray(g?.buckets) ? g.buckets : [];

      for (let j = 0; j < buckets.length; j++) {
        const b = buckets[j];
        if (!b || b.disabled) continue;
        const win = normalizeWindow(b);
        if (!win) continue;
        const frac = Number(b.remainingFraction);
        if (!Number.isFinite(frac)) continue;
        const clampedFrac = Math.max(0, Math.min(1, frac));
        const resetTime = String(b.resetTime || '').trim();
        const resetTsRaw = Date.parse(resetTime);
        const resetTs = Number.isFinite(resetTsRaw) && resetTsRaw > 0 ? resetTsRaw : 0;

        const cycleKey = `${poolKey}::${win}`;
        seenCycleKeys.add(cycleKey);
        const prev = acct.activeCycles[cycleKey];

        if (!prev) {
          acct.activeCycles[cycleKey] = createFreshCycle({
            poolKey,
            groupName,
            window: win,
            planName: effPlan,
            frac: clampedFrac,
            resetTime,
            resetTs,
            nowMs,
          });
          changed = true;
          hadTransition = true;
          continue;
        }

        // Unstarted 100% waiting bucket: defined by never having observed <99.5% yet,
        // NOT by usedTokens === 0 (since onConversationUpdated may credit Turn 1 before sync-quota arrives).
        const wasWaitingFull =
          Number(prev.startFrac) >= FULL_START_THRESHOLD && Number(prev.minFrac) >= FULL_START_THRESHOLD;
        const stillFull = clampedFrac >= FULL_START_THRESHOLD;
        if (wasWaitingFull && stillFull) {
          prev.pendingResetShift = null;
          prev.resetTime = resetTime;
          prev.resetTs = resetTs;
          prev.lastSeenAt = nowMs;
          prev.groupName = groupName;
          if (effPlan) prev.planName = effPlan;
          continue;
        }

        const resetShifted =
          prev.resetTs > 0 &&
          resetTs > 0 &&
          Math.abs(resetTs - prev.resetTs) > RESET_MATCH_TOLERANCE_MS &&
          !(wasWaitingFull && clampedFrac < FULL_START_THRESHOLD && resetTs >= prev.resetTs - RESET_MATCH_TOLERANCE_MS);
        const fracJumpedUp = clampedFrac > prev.lastFrac + 0.05;
        const expiredResetToFull =
          prev.resetTs > 0 &&
          stillFull &&
          Number(prev.minFrac) < FULL_START_THRESHOLD &&
          (resetTs === 0 ? nowMs >= prev.resetTs : nowMs > prev.resetTs + RESET_MATCH_TOLERANCE_MS);
        const planChanged = Boolean(effPlan && prev.planName && effPlan !== prev.planName);

        // Guard against single-frame backend resetTime glitches while still well inside the active window.
        let confirmedResetShift = resetShifted;
        if (
          resetShifted &&
          !fracJumpedUp &&
          !expiredResetToFull &&
          !planChanged &&
          !wasWaitingFull &&
          nowMs < prev.resetTs - RESET_MATCH_TOLERANCE_MS
        ) {
          const pending = prev.pendingResetShift;
          if (pending && Math.abs(pending.resetTs - resetTs) <= RESET_MATCH_TOLERANCE_MS) {
            confirmedResetShift = true;
          } else {
            prev.pendingResetShift = { resetTs, seenAt: nowMs };
            continue;
          }
        } else if (!resetShifted) {
          prev.pendingResetShift = null;
        }

        if (confirmedResetShift || fracJumpedUp || expiredResetToFull || planChanged) {
          prev.pendingResetShift = null;
          upsertHistoryFromCycle(acct, prev, nowMs);
          acct.activeCycles[cycleKey] = createFreshCycle({
            poolKey,
            groupName,
            window: win,
            planName: effPlan,
            frac: clampedFrac,
            resetTime,
            resetTs,
            nowMs,
          });
          changed = true;
          hadTransition = true;
          continue;
        }

        if (clampedFrac < prev.lastFrac - 0.0005 || (wasWaitingFull && clampedFrac < FULL_START_THRESHOLD)) {
          hadQuotaDrop = true;
        }
        bucketUpdates.push({ cycle: prev, clampedFrac, resetTime, resetTs, groupName });
      }
    }

    // Archive and prune stale expired cycles missing from this snapshot so they cannot block pool rollover
    for (const [cycleKey, cycle] of Object.entries(acct.activeCycles)) {
      if (seenCycleKeys.has(cycleKey) || !cycle) continue;
      if (cycle.resetTs > 0 && nowMs > cycle.resetTs + RESET_MATCH_TOLERANCE_MS) {
        upsertHistoryFromCycle(acct, cycle, nowMs);
        delete acct.activeCycles[cycleKey];
        changed = true;
        hadTransition = true;
      }
    }

    // Step 2: Flush any pending local DB deltas into the now-current active cycles
    if (flushModifiedDbsForAccount(norm, nowMs, { force: hadTransition || hadQuotaDrop })) {
      changed = true;
    }

    // Step 3: Apply fraction progression, gap detection, and 100%->0% actual completion check
    for (let i = 0; i < bucketUpdates.length; i++) {
      const { cycle: prev, clampedFrac, resetTime, resetTs, groupName } = bucketUpdates[i];
      const drop = prev.lastFrac - clampedFrac;
      if (drop > 0.05) {
        const noLocalTokensSinceLastFrac = (Number(prev.usedTokens) || 0) <= (Number(prev.lastFracUsedTokens) || 0);
        const staleDelta = nowMs - (Number(prev.lastDeltaAt) || 0) > 15_000;
        if (noLocalTokensSinceLastFrac && staleDelta) {
          prev.incomplete = true;
          changed = true;
        }
      }

      if (Math.abs(clampedFrac - prev.lastFrac) >= 0.0001) {
        prev.lastFrac = clampedFrac;
        prev.lastFracUsedTokens = Number(prev.usedTokens) || 0;
        if (clampedFrac < prev.minFrac) prev.minFrac = clampedFrac;
        changed = true;
      }
      prev.lastSeenAt = nowMs;
      if (resetTime) prev.resetTime = resetTime;
      if (resetTs > 0) prev.resetTs = resetTs;
      prev.groupName = groupName;
      if (effPlan) prev.planName = effPlan;

      // If started from 100% and reached exhausted (<1.5%) continuously with priced usage -> record as actual!
      if (
        !prev.completedFull &&
        prev.startedFromFull &&
        !prev.incomplete &&
        prev.minFrac < DEPLETED_THRESHOLD &&
        (Number(prev.usedTokens) || 0) > 0 &&
        (Number(prev.usedUsd) || 0) > 0
      ) {
        prev.completedFull = true;
        prev.completedAt = nowMs;
        upsertHistoryFromCycle(acct, prev, nowMs);
        changed = true;
      } else if (prev.completedFull) {
        upsertHistoryFromCycle(acct, prev, nowMs);
      }
    }

    if (changed) scheduleHistorySave();
    return changed;
  }

  function onConversationUpdated({ email, dbPath, nowMs = Date.now() } = {}) {
    const norm = normalizeEmail(email);
    if (!norm || !dbPath) return false;
    const filename = path.basename(dbPath);
    if (!UUID_DB_RE.test(filename)) return false;
    handleAccountChangeIfNeeded(norm, nowMs);
    const acct = historyStore.accounts[norm];
    const knownPoolsSet = new Set(Array.isArray(acct?.knownPools) ? acct.knownPools : []);
    return processChangedDbFile(filename, dbPath, norm, knownPoolsSet, nowMs);
  }

  /**
   * 3-tier priority rule for resolving displayed official full quota of a bucket:
   * 1. Current cycle completed 100% -> 0%: current actual
   * 2. Same-plan latest historical actual exists:
   *    - Normal: keep showing latest actual (stable across resets & early noise)
   *    - Drift override: if current cycle delta >= 15% and live cost est deviates > 25%
   *      (or current usedUsd already exceeds last actual by > 15%), switch to live est
   * 3. Never completed 100% -> 0%:
   *    - Current cycle delta >= window threshold (5h: 10%, weekly: 5%): live est
   *    - Else latest same-plan historical est meeting window threshold
   *    - Else none
   */
  function resolveBucketCapacity(acct, poolKey, win, currentPlanName = '', nowMs = Date.now()) {
    const rate = getExchangeRate();
    const minDeltaFrac = minEstDeltaForWindow(win);
    const effPlan = String(currentPlanName || acct?.planName || '').trim();
    const cycleKey = `${poolKey}::${win}`;
    const rawCur = acct?.activeCycles?.[cycleKey] || null;
    const cur = rawCur && (!rawCur.resetTs || rawCur.resetTs > nowMs - 60_000) ? rawCur : null;

    const curDelta = cur ? Math.max(0, (Number(cur.startFrac) || 0) - (Number(cur.minFrac) || 0)) : 0;
    const curUsedUsd = cur ? Number(cur.usedUsd) || 0 : 0;
    const curUsedTokens = cur ? Number(cur.usedTokens) || 0 : 0;
    const curInput = cur ? Number(cur.inputTokens) || 0 : 0;
    const curCached = cur ? Number(cur.cachedInputTokens) || 0 : 0;
    const curCacheHitRate = curInput > 0 ? curCached / curInput : 0;

    const currentUsed = cur
      ? {
          usd: curUsedUsd,
          cny: curUsedUsd * rate,
          tokens: curUsedTokens,
          deltaFrac: curDelta,
          startFrac: Number(cur.startFrac) || 0,
          minFrac: Number(cur.minFrac) || 0,
          cacheHitRate: curCacheHitRate,
          incomplete: Boolean(cur.incomplete),
          turns: Number(cur.turns) || 0,
          calls: Number(cur.calls) || 0,
        }
      : null;

    const curLiveEst =
      cur && !cur.incomplete && curDelta >= minDeltaFrac && curUsedTokens > 0 && curUsedUsd > 0
        ? {
            usd: curUsedUsd / curDelta,
            cny: (curUsedUsd / curDelta) * rate,
            tokens: Math.round(curUsedTokens / curDelta),
            deltaFrac: curDelta,
            cacheHitRate: curCacheHitRate,
          }
        : null;

    // Tier 1: Current cycle completed full 100% -> 0%
    if (cur && cur.completedFull && cur.startedFromFull && !cur.incomplete && curUsedTokens > 0 && curUsedUsd > 0) {
      return {
        status: 'actual',
        source: 'current-actual',
        fullUsd: curUsedUsd,
        fullCny: curUsedUsd * rate,
        fullTokens: curUsedTokens,
        measuredAt: cur.completedAt || cur.lastSeenAt || nowMs,
        cacheHitRate: curCacheHitRate,
        deltaFrac: curDelta,
        planName: cur.planName || effPlan,
        currentUsed,
        currentLiveEst: null,
        driftFromActual: null,
      };
    }

    const histList = Array.isArray(acct?.history) ? acct.history : [];
    const planMatches = (h) => !effPlan || !h.planName || h.planName === effPlan;
    const latestActual =
      histList.find(
        (h) =>
          h.poolKey === poolKey &&
          h.window === win &&
          h.mode === 'actual' &&
          !h.incomplete &&
          h.fullUsd > 0 &&
          h.fullTokens > 0 &&
          planMatches(h)
      ) || null;

    // Tier 2: Latest same-plan historical actual exists
    if (latestActual) {
      const actualCacheHit =
        Number(latestActual.inputTokens) > 0
          ? Number(latestActual.cachedInputTokens || 0) / Number(latestActual.inputTokens)
          : 0;

      const exceededActual = Boolean(
        cur && !cur.incomplete && latestActual.fullUsd > 0 && curUsedUsd > latestActual.fullUsd * 1.15 && cur.lastFrac > 0.05
      );
      const costDiverged = Boolean(
        curLiveEst &&
          curDelta >= DRIFT_MIN_DELTA_FRAC &&
          latestActual.fullUsd > 0 &&
          Math.abs(curLiveEst.usd - latestActual.fullUsd) / latestActual.fullUsd > DRIFT_COST_RATIO_THRESHOLD
      );

      if ((exceededActual || costDiverged) && curLiveEst) {
        const pctChange =
          latestActual.fullUsd > 0 ? (curLiveEst.usd - latestActual.fullUsd) / latestActual.fullUsd : 0;
        return {
          status: 'est',
          source: 'drift-est',
          fullUsd: curLiveEst.usd,
          fullCny: curLiveEst.cny,
          fullTokens: curLiveEst.tokens,
          measuredAt: cur.lastSeenAt || nowMs,
          cacheHitRate: curCacheHitRate,
          deltaFrac: curDelta,
          planName: effPlan,
          currentUsed,
          currentLiveEst: curLiveEst,
          driftFromActual: {
            prevUsd: latestActual.fullUsd,
            prevCny: latestActual.fullUsd * rate,
            prevTokens: latestActual.fullTokens,
            prevMeasuredAt: latestActual.endTs,
            pctChange,
          },
        };
      }

      return {
        status: 'actual',
        source: 'last-actual',
        fullUsd: latestActual.fullUsd,
        fullCny: latestActual.fullUsd * rate,
        fullTokens: latestActual.fullTokens,
        measuredAt: latestActual.endTs,
        cacheHitRate: actualCacheHit,
        deltaFrac: latestActual.deltaFrac,
        planName: latestActual.planName || effPlan,
        currentUsed,
        currentLiveEst: curLiveEst,
        driftFromActual: null,
      };
    }

    // Tier 3a: Live estimate in current cycle
    if (curLiveEst) {
      return {
        status: 'est',
        source: 'current-est',
        fullUsd: curLiveEst.usd,
        fullCny: curLiveEst.cny,
        fullTokens: curLiveEst.tokens,
        measuredAt: cur.lastSeenAt || nowMs,
        cacheHitRate: curCacheHitRate,
        deltaFrac: curDelta,
        planName: effPlan,
        currentUsed,
        currentLiveEst: curLiveEst,
        driftFromActual: null,
      };
    }

    // Tier 3b: Latest high-confidence historical estimate
    const latestHistEst =
      histList.find(
        (h) =>
          h.poolKey === poolKey &&
          h.window === win &&
          h.mode === 'est' &&
          !h.incomplete &&
          Number(h.deltaFrac) >= minDeltaFrac &&
          h.fullUsd > 0 &&
          h.fullTokens > 0 &&
          planMatches(h)
      ) || null;

    if (latestHistEst) {
      const histCacheHit =
        Number(latestHistEst.inputTokens) > 0
          ? Number(latestHistEst.cachedInputTokens || 0) / Number(latestHistEst.inputTokens)
          : 0;
      return {
        status: 'est',
        source: 'last-est',
        fullUsd: latestHistEst.fullUsd,
        fullCny: latestHistEst.fullUsd * rate,
        fullTokens: latestHistEst.fullTokens,
        measuredAt: latestHistEst.endTs,
        cacheHitRate: histCacheHit,
        deltaFrac: latestHistEst.deltaFrac,
        planName: latestHistEst.planName || effPlan,
        currentUsed,
        currentLiveEst: null,
        driftFromActual: null,
      };
    }

    return {
      status: 'none',
      source: 'none',
      fullUsd: 0,
      fullCny: 0,
      fullTokens: 0,
      measuredAt: 0,
      cacheHitRate: 0,
      deltaFrac: curDelta,
      planName: effPlan,
      currentUsed,
      currentLiveEst: null,
      driftFromActual: null,
    };
  }

  function getQuotaSummaryPayload(nowMs = Date.now()) {
    const rate = getExchangeRate();
    const byAccount = {};
    for (const [normEmail, acct] of Object.entries(historyStore.accounts)) {
      if (!acct || typeof acct !== 'object') continue;
      const poolKeys = new Set(Array.isArray(acct.knownPools) ? acct.knownPools : []);
      for (const c of Object.values(acct.activeCycles || {})) {
        if (c?.poolKey) poolKeys.add(c.poolKey);
      }
      for (const h of acct.history || []) {
        if (h?.poolKey) poolKeys.add(h.poolKey);
      }
      const pools = {};
      for (const poolKey of poolKeys) {
        const c5h = resolveBucketCapacity(acct, poolKey, '5h', acct.planName, nowMs);
        const cWk = resolveBucketCapacity(acct, poolKey, 'weekly', acct.planName, nowMs);
        pools[poolKey] = {
          poolKey,
          groupName:
            acct.activeCycles?.[`${poolKey}::5h`]?.groupName ||
            acct.activeCycles?.[`${poolKey}::weekly`]?.groupName ||
            shortPoolDisplayName(poolKey),
          '5h': c5h,
          weekly: cWk,
        };
      }
      byAccount[normEmail] = {
        email: acct.email || normEmail,
        planName: acct.planName || '',
        pools,
      };
    }
    return {
      updatedAt: nowMs,
      exchangeRate: {
        rate,
        date: pricingManager?.exchangeRate?.date || '',
        fallback: Boolean(pricingManager?.exchangeRate?.fallback),
      },
      byAccount,
    };
  }

  function getQuotaHistoryPayload({ email = '', window = 'all', nowMs = Date.now() } = {}) {
    const rate = getExchangeRate();
    const filterEmail = normalizeEmail(email);
    const filterWin = window === '5h' || window === 'weekly' ? window : 'all';

    const accounts = [];
    const summaries = [];
    const records = [];

    for (const [normEmail, acct] of Object.entries(historyStore.accounts)) {
      if (!acct || typeof acct !== 'object') continue;
      accounts.push({
        email: acct.email || normEmail,
        normEmail,
        planName: acct.planName || '',
      });

      const poolKeys = new Set(Array.isArray(acct.knownPools) ? acct.knownPools : []);
      for (const c of Object.values(acct.activeCycles || {})) {
        if (c?.poolKey) poolKeys.add(c.poolKey);
      }
      for (const h of acct.history || []) {
        if (h?.poolKey) poolKeys.add(h.poolKey);
      }

      for (const poolKey of poolKeys) {
        for (const win of ['5h', 'weekly']) {
          const cap = resolveBucketCapacity(acct, poolKey, win, acct.planName, nowMs);
          if (cap.status === 'none' && !cap.currentUsed?.tokens) continue;
          summaries.push({
            email: acct.email || normEmail,
            normEmail,
            planName: acct.planName || '',
            poolKey,
            groupName:
              acct.activeCycles?.[`${poolKey}::${win}`]?.groupName || shortPoolDisplayName(poolKey),
            window: win,
            ...cap,
          });
        }
      }

      if (filterEmail && normEmail !== filterEmail) continue;

      // Include active in-progress cycles (not yet archived) at top of records once delta reaches window threshold
      const archivedIds = new Set((acct.history || []).map((h) => h.id));
      for (const cycle of Object.values(acct.activeCycles || {})) {
        if (!cycle || archivedIds.has(cycle.id)) continue;
        if (filterWin !== 'all' && cycle.window !== filterWin) continue;
        if (cycle.resetTs > 0 && cycle.resetTs < nowMs - 60_000) continue;
        const deltaFrac = Math.max(0, (Number(cycle.startFrac) || 0) - (Number(cycle.minFrac) || 0));
        const usedTokens = Number(cycle.usedTokens) || 0;
        const usedUsd = Number(cycle.usedUsd) || 0;
        const isActual = Boolean(
          cycle.completedFull && cycle.startedFromFull && !cycle.incomplete && usedTokens > 0 && usedUsd > 0
        );
        if (
          !isActual &&
          (cycle.incomplete || deltaFrac < minEstDeltaForWindow(cycle.window) || usedTokens <= 0 || usedUsd <= 0)
        ) {
          continue;
        }
        const fullUsd = isActual ? usedUsd : usedUsd / deltaFrac;
        const fullTokens = isActual ? usedTokens : Math.round(usedTokens / deltaFrac);
        if (!Number.isFinite(fullUsd) || fullUsd <= 0 || !Number.isFinite(fullTokens) || fullTokens <= 0) continue;
        records.push({
          id: cycle.id,
          isActive: true,
          email: acct.email || normEmail,
          normEmail,
          poolKey: cycle.poolKey,
          groupName: cycle.groupName || shortPoolDisplayName(cycle.poolKey),
          window: cycle.window,
          planName: cycle.planName || acct.planName || '',
          startTs: cycle.firstSeenAt || nowMs,
          endTs: cycle.lastSeenAt || nowMs,
          startFrac: Number(cycle.startFrac) || 0,
          endFrac: Number(cycle.minFrac) || 0,
          deltaFrac,
          mode: isActual ? 'actual' : 'est',
          incomplete: Boolean(cycle.incomplete),
          usedUsd,
          usedCny: usedUsd * rate,
          fullUsd,
          fullCny: fullUsd * rate,
          usedTokens,
          fullTokens,
          cacheHitRate:
            Number(cycle.inputTokens) > 0
              ? Number(cycle.cachedInputTokens || 0) / Number(cycle.inputTokens)
              : 0,
          turns: Number(cycle.turns) || 0,
          calls: Number(cycle.calls) || 0,
        });
      }

      for (const h of acct.history || []) {
        if (filterWin !== 'all' && h.window !== filterWin) continue;
        const isActual = h.mode === 'actual' && !h.incomplete;
        if (!isActual && (h.incomplete || Number(h.deltaFrac) < minEstDeltaForWindow(h.window))) continue;
        records.push({
          ...h,
          isActive: false,
          normEmail,
          usedCny: (Number(h.usedUsd) || 0) * rate,
          fullCny: (Number(h.fullUsd) || 0) * rate,
          cacheHitRate:
            Number(h.inputTokens) > 0 ? Number(h.cachedInputTokens || 0) / Number(h.inputTokens) : 0,
        });
      }
    }

    records.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return (Number(b.endTs) || 0) - (Number(a.endTs) || 0);
    });

    return {
      updatedAt: nowMs,
      exchangeRate: {
        rate,
        date: pricingManager?.exchangeRate?.date || '',
        fallback: Boolean(pricingManager?.exchangeRate?.fallback),
      },
      accounts,
      summaries,
      records,
    };
  }

  function deleteHistoryItem({ email, id } = {}) {
    const norm = normalizeEmail(email);
    const acct = historyStore.accounts[norm];
    if (!acct || !id) return false;
    const before = acct.history.length;
    acct.history = acct.history.filter((h) => h.id !== id);
    if (acct.history.length !== before) {
      scheduleHistorySave();
      return true;
    }
    return false;
  }

  async function refreshUsageCache({ force = false } = {}) {
    if (activeScanPromise) return activeScanPromise;
    activeScanPromise = (async () => {
      if (!conversationsDir || !fs.existsSync(conversationsDir)) {
        return { scanned: 0, totalFiles: 0 };
      }
      let entries;
      try {
        entries = await fsp.readdir(conversationsDir);
      } catch {
        return { scanned: 0, totalFiles: 0 };
      }

      const dbFiles = entries.filter((name) => UUID_DB_RE.test(name));
      const liveSet = new Set(dbFiles);
      let dirty = false;

      for (const cachedName of [...fileCache.keys()]) {
        if (!liveSet.has(cachedName)) {
          fileCache.delete(cachedName);
          dirty = true;
        }
      }

      let scanned = 0;
      let batchCount = 0;
      for (let i = 0; i < dbFiles.length; i++) {
        const name = dbFiles[i];
        const fullPath = path.join(conversationsDir, name);
        const sig = getDbSignature(fullPath);
        if (!sig) continue;
        const prev = fileCache.get(name);
        if (!force && prev && prev.sig === sig) continue;

        const parsed = parseConversationUsageRecords(fullPath);
        if (parsed.ok) {
          fileCache.set(name, { sig, records: parsed.records });
          scanned += 1;
          dirty = true;
        }
        batchCount += 1;
        if (batchCount % 10 === 0) {
          await new Promise((r) => setImmediate(r));
        }
      }

      if (dirty || cacheDirty) {
        cacheDirty = false;
        const filesObj = {};
        for (const [k, v] of fileCache.entries()) filesObj[k] = v;
        await writeJsonAtomic(cachePath, { version: 1, updatedAt: Date.now(), files: filesObj }).catch((err) => {
          log(`[usage-stats] cache write failed: ${err?.message || err}`);
        });
      }
      return { scanned, totalFiles: dbFiles.length };
    })().finally(() => {
      activeScanPromise = null;
    });
    return activeScanPromise;
  }

  async function queryTimeRangeStats({
    preset = '7d',
    startMs: reqStartMs = 0,
    endMs: reqEndMs = 0,
    forceRefresh = false,
  } = {}) {
    await refreshUsageCache({ force: Boolean(forceRefresh) });

    const now = Date.now();
    const rate = getExchangeRate();
    let startMs = 0;
    let endMs = now;

    if (preset === '5h') {
      startMs = now - 5 * 3600 * 1000;
    } else if (preset === 'today') {
      startMs = startOfLocalDay(now);
    } else if (preset === '7d') {
      startMs = startOfLocalDay(now - 6 * 24 * 3600 * 1000);
    } else if (preset === '30d') {
      startMs = startOfLocalDay(now - 29 * 24 * 3600 * 1000);
    } else if (preset === 'custom') {
      startMs = Number(reqStartMs) > 0 ? Number(reqStartMs) : startOfLocalDay(now - 6 * 24 * 3600 * 1000);
      endMs = Number(reqEndMs) > 0 ? Number(reqEndMs) : now;
      if (endMs < startMs) {
        const tmp = startMs;
        startMs = endMs;
        endMs = tmp;
      }
    } else {
      // 'all'
      startMs = 0;
      endMs = now;
    }

    // First pass for 'all' to find earliest timestamp
    let earliestTs = Infinity;
    const matched = [];
    const activeConvs = new Set();
    const activeTurns = new Set();

    for (const [fileName, entry] of fileCache.entries()) {
      const recs = entry?.records || [];
      for (let i = 0; i < recs.length; i++) {
        const rec = recs[i];
        const ts = Number(rec.tsMs) || 0;
        if (ts <= 0) continue;
        if (startMs > 0 && ts < startMs) continue;
        if (endMs > 0 && ts > endMs) continue;
        if (ts < earliestTs) earliestTs = ts;
        matched.push({ fileName, rec });
        activeConvs.add(fileName);
        if (rec.turnIdx >= 0) activeTurns.add(`${fileName}#${rec.turnIdx}`);
      }
    }

    const effectiveStart =
      preset === 'all'
        ? Number.isFinite(earliestTs)
          ? earliestTs
          : startOfLocalDay(now - 6 * 24 * 3600 * 1000)
        : startMs;
    const buckets = buildTimeBuckets(effectiveStart, endMs, preset);

    let totalUsd = 0;
    let totalTokens = 0;
    let inputTokens = 0;
    let uncachedInputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let totalCalls = 0;
    let pricedTokens = 0;

    const modelMap = new Map();

    for (let i = 0; i < matched.length; i++) {
      const { rec } = matched[i];
      const uncached = Number(rec.uncachedIn) || 0;
      const cached = Number(rec.cachedIn) || 0;
      const out = Number(rec.out) || 0;
      const think = Number(rec.think) || 0;
      const inp = uncached + cached;
      const tok = inp + out;
      const calls = Number(rec.calls) || 0;

      const cost = computeRecordCostUsd(rec);
      totalUsd += cost.usd;
      totalTokens += tok;
      inputTokens += inp;
      uncachedInputTokens += uncached;
      cachedInputTokens += cached;
      outputTokens += out;
      thinkingTokens += think;
      totalCalls += calls;
      if (cost.available) pricedTokens += tok;

      const mKey = cost.normalizedModel || rec.model || rec.modelLabel || 'unknown';
      let mEntry = modelMap.get(mKey);
      if (!mEntry) {
        mEntry = {
          model: mKey,
          label: formatModelDisplayName(cost.normalizedModel, rec.model, rec.modelLabel),
          provider: cost.provider || '',
          usd: 0,
          cny: 0,
          totalTokens: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          calls: 0,
          priced: cost.available,
        };
        modelMap.set(mKey, mEntry);
      }
      mEntry.usd += cost.usd;
      mEntry.totalTokens += tok;
      mEntry.inputTokens += inp;
      mEntry.cachedInputTokens += cached;
      mEntry.outputTokens += out;
      mEntry.thinkingTokens += think;
      mEntry.calls += calls;

      // Binary search bucket
      const ts = Number(rec.tsMs) || 0;
      let lo = 0;
      let hi = buckets.length - 1;
      let bIdx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (ts < buckets[mid].startMs) {
          hi = mid - 1;
        } else if (ts >= buckets[mid].endMs) {
          lo = mid + 1;
        } else {
          bIdx = mid;
          break;
        }
      }
      if (bIdx < 0 && buckets.length > 0 && ts >= buckets[buckets.length - 1].startMs) {
        bIdx = buckets.length - 1;
      }
      if (bIdx >= 0) {
        const b = buckets[bIdx];
        b.usd += cost.usd;
        b.totalTokens += tok;
        b.calls += calls;
      }
    }

    for (let i = 0; i < buckets.length; i++) {
      buckets[i].cny = buckets[i].usd * rate;
    }

    const byModel = [...modelMap.values()]
      .map((m) => ({
        ...m,
        cny: m.usd * rate,
        cacheHitRate: m.inputTokens > 0 ? m.cachedInputTokens / m.inputTokens : 0,
        shareUsd: totalUsd > 0 ? m.usd / totalUsd : 0,
        shareTokens: totalTokens > 0 ? m.totalTokens / totalTokens : 0,
      }))
      .sort((a, b) => b.usd - a.usd || b.totalTokens - a.totalTokens);

    return {
      preset,
      startMs: effectiveStart,
      endMs,
      updatedAt: now,
      totalDbFiles: fileCache.size,
      exchangeRate: {
        rate,
        date: pricingManager?.exchangeRate?.date || '',
        fallback: Boolean(pricingManager?.exchangeRate?.fallback),
      },
      summary: {
        totalUsd,
        totalCny: totalUsd * rate,
        totalTokens,
        inputTokens,
        uncachedInputTokens,
        cachedInputTokens,
        outputTokens,
        thinkingTokens,
        cacheHitRate: inputTokens > 0 ? cachedInputTokens / inputTokens : 0,
        turns: activeTurns.size,
        calls: totalCalls,
        conversations: activeConvs.size,
        pricedRatio: totalTokens > 0 ? pricedTokens / totalTokens : 1,
      },
      series: buckets,
      byModel,
    };
  }

  return {
    recordQuotaSnapshot,
    onConversationUpdated,
    getQuotaSummaryPayload,
    getQuotaHistoryPayload,
    deleteHistoryItem,
    queryTimeRangeStats,
    refreshUsageCache,
    flushSync,
  };
}
