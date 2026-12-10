import { readLastLoginEmail } from './accounts.mjs';
import { fetchCdpTargets, readDebugPort } from './cdp-bridge.mjs';
import {
  formatShortcutHint,
  openMacAccessibilitySettings,
  raiseAntigravityWindowByTitle,
  setAntigravityWindowBounds,
  triggerNativeNewWindowViaCdp,
} from './detached-window.mjs';
import {
  readUiPrefsStore,
  resolveSavedDetachedBounds,
  sanitizeWindowBounds,
  updateDetachedWindowBoundsPref,
} from './ui-prefs.mjs';
import {
  buildWindowLayoutSignature,
  readPersistedWindowLayout,
  writePersistedWindowLayout,
} from './window-layout.mjs';

const UUID_RE = /^[0-9a-f-]{36}$/i;
const ALLOWED_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i;

/**
 * 守护进程窗口与布局管理器：
 * 负责独立聊天窗创建/聚焦/几何尺寸同步、稳态布局持久化以及冷启动/重启后的多窗布局恢复。
 */
export function createDaemonWindowManager({
  attached,
  attachingIds,
  attachingPromises,
  detachedWindows,
  ipc,
  paths,
  channel,
  once = false,
  restoreLayoutOnColdStart = false,
  isStopping,
  isSwitchInFlight,
  isExternalRestartInFlight,
  isBatchActive,
  attachTarget,
  wakeDaemonLoop,
  log = console.log,
}) {
  const focusInFlight = new Map();
  let pendingDetachedRestore = null;
  let pendingColdStartRestore = Boolean(restoreLayoutOnColdStart);
  let pendingWindowLayoutSig = '';
  let pendingWindowLayoutSince = 0;
  let absorbNextLiveLayoutSig = false;
  let lastPersistedWindowLayoutSig = (() => {
    const existing = readPersistedWindowLayout(paths.windowLayoutFile);
    return existing ? buildWindowLayoutSignature(existing) : '';
  })();
  let lastDetachedBroadcastSig = '';
  let lastAccessibilityPromptAt = 0;

  const pushDetachedWindowState = (session, payload) => ipc.push(session, 'detachedWindow', payload);
  const pushWindowActionStatus = (session, payload) => ipc.push(session, 'windowActionStatus', payload);

  const snapshotPageTargetIds = async () => {
    const port = readDebugPort(paths.portFile);
    if (!port) return new Set(attached.keys());
    const targets = await fetchCdpTargets(port);
    const ids = new Set(attached.keys());
    for (let i = 0; i < targets.length; i += 1) {
      const t = targets[i];
      if (t?.type === 'page' && ALLOWED_ORIGIN_RE.test(String(t.url || '')) && t.id) {
        ids.add(t.id);
      }
    }
    return ids;
  };

  const waitForDetachedClaim = async (requestId, baselineTargetIds) => {
    const initialDeadline = Date.now() + 1_200;
    let deadline = initialDeadline;
    let sawNewTarget = false;

    while (!isStopping() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, sawNewTarget ? 80 : 60));
      if (isStopping()) return { claimed: false, sawNewTarget };
      if (!detachedWindows.hasRequest(requestId)) {
        return { claimed: true, sawNewTarget };
      }
      const port = readDebugPort(paths.portFile);
      if (port) {
        const targets = await fetchCdpTargets(port);
        const newTargets = [];
        for (let i = 0; i < targets.length; i += 1) {
          const t = targets[i];
          if (
            t?.type === 'page' &&
            ALLOWED_ORIGIN_RE.test(String(t.url || '')) &&
            t.id &&
            !baselineTargetIds.has(t.id)
          ) {
            newTargets.push(t);
          }
        }
        if (newTargets.length > 0) {
          if (!sawNewTarget) {
            sawNewTarget = true;
            deadline = Math.max(deadline, Date.now() + 5_000);
          }
          const unattached = newTargets.filter((t) => !attached.has(t.id) && !attachingIds.has(t.id));
          if (unattached.length > 0) {
            await Promise.allSettled(
              unattached.map((t) => attachTarget(t, { bypassBackoff: true }))
            );
          }
        }
      }
      if (!detachedWindows.hasRequest(requestId)) {
        return { claimed: true, sawNewTarget };
      }
    }
    return {
      claimed: !detachedWindows.hasRequest(requestId),
      sawNewTarget,
    };
  };

  const collectActiveDetachedCascadeIds = () => {
    const seen = new Set();
    const list = [];
    for (const s of attached.values()) {
      if (!s?.client?.isOpen() || !s.hostConfirmed) continue;
      if (!detachedWindows.isDetachedTarget(s.targetId)) continue;
      const cid = String(s.pendingDetach?.cascadeId || s.activeCascadeId || '').trim();
      if (!UUID_RE.test(cid)) continue;
      const key = cid.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(key);
    }
    list.sort();
    return list;
  };

  const pushDetachedWindowsToSession = (session, cascadeIds = null) => {
    const list = Array.isArray(cascadeIds) ? cascadeIds : collectActiveDetachedCascadeIds();
    return ipc.push(session, 'detachedWindows', { cascadeIds: list });
  };

  const pushDetachedWindowsToAllSessions = async ({ force = false } = {}) => {
    const list = collectActiveDetachedCascadeIds();
    const sig = list.join(',');
    if (!force && sig === lastDetachedBroadcastSig) return;
    lastDetachedBroadcastSig = sig;
    await ipc.broadcast('detachedWindows', { cascadeIds: list });
  };

  const findExistingDetachedSessionByCid = (cid, { excludeTargetId = '' } = {}) => {
    const cidLower = String(cid || '').trim().toLowerCase();
    if (!cidLower) return null;
    for (const s of attached.values()) {
      if (!s?.client?.isOpen() || !s.hostConfirmed) continue;
      if (excludeTargetId && s.targetId === excludeTargetId) continue;
      if (!detachedWindows.isDetachedTarget(s.targetId)) continue;
      const sCid = String(s.pendingDetach?.cascadeId || s.activeCascadeId || '').trim().toLowerCase();
      if (sCid === cidLower) return s;
    }
    return null;
  };

  const persistSessionDetachedBounds = (session, rawBounds, cascadeId) => {
    if (!session || Date.now() < (session.boundsRestoreUntil || 0)) return;
    const clean = sanitizeWindowBounds(rawBounds);
    if (!clean) return;
    const cid = UUID_RE.test(String(cascadeId || '').trim()) ? String(cascadeId).trim() : '';
    const sig = `${cid.toLowerCase()}|${clean.x},${clean.y},${clean.width},${clean.height},${clean.maximized ? 1 : 0}`;
    if (sig === session.lastDetachedBoundsSig) return;
    session.lastDetachedBounds = clean;
    session.lastDetachedBoundsSig = sig;
    try {
      updateDetachedWindowBoundsPref(paths.uiPrefsFile, { cascadeId: cid, bounds: clean });
    } catch {}
  };

  const applyWindowBoundsToSession = async (
    session,
    rawBounds,
    { applyPosition = true, trackDetached = true } = {}
  ) => {
    const clean = sanitizeWindowBounds(rawBounds);
    if (!clean || !session?.client?.isOpen()) return;
    session.boundsRestoreUntil = Date.now() + 1_600;
    try {
      let curInfo = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (!session.client.isOpen()) return;
        const res = await session.client.send('Runtime.evaluate', {
          expression: `({
            title: String(document.title || ""),
            x: Math.round(window.screenX),
            y: Math.round(window.screenY),
            width: Math.round(window.outerWidth),
            height: Math.round(window.outerHeight),
          })`,
          returnByValue: true,
        });
        const v = res?.result?.result?.value;
        if (v && Number(v.width) >= 200 && Number(v.height) >= 200) {
          curInfo = v;
          break;
        }
        await new Promise((r) => setTimeout(r, 90));
      }
      if (!curInfo || !session.client.isOpen()) return;
      const sameSize =
        Math.abs(Math.round(curInfo.width) - clean.width) <= 4 &&
        Math.abs(Math.round(curInfo.height) - clean.height) <= 4;
      const samePos =
        !applyPosition ||
        (Math.abs(Math.round(curInfo.x) - clean.x) <= 4 &&
          Math.abs(Math.round(curInfo.y) - clean.y) <= 4);
      if (sameSize && samePos) {
        if (trackDetached) session.lastDetachedBounds = clean;
        return;
      }
      const boundsRes = await setAntigravityWindowBounds({
        title: curInfo.title,
        curBounds: {
          x: curInfo.x,
          y: curInfo.y,
          width: curInfo.width,
          height: curInfo.height,
        },
        bounds: clean,
        applyPosition,
        channel,
      });
      if (!boundsRes?.ok) {
        log(
          `[${trackDetached ? 'detached-window' : 'window-layout'}] restore bounds skipped (${boundsRes?.reason || 'unknown'})`
        );
      }
      if (process.platform === 'win32' && clean.maximized && session.client.isOpen()) {
        await session.client.send('Runtime.evaluate', {
          expression: 'try { window.electronNative?.maximize?.(); } catch {}',
          returnByValue: false,
        });
      }
      if (trackDetached) session.lastDetachedBounds = clean;
    } catch {}
  };

  const applyDetachedWindowBounds = (session, rawBounds, { applyPosition = true } = {}) =>
    applyWindowBoundsToSession(session, rawBounds, { applyPosition, trackDetached: true });

  const buildWindowLayoutSnapshotFromEntries = (
    entries,
    { initiatingSession = null, syncDetachedPrefs = false } = {}
  ) => {
    const seen = new Set();
    const detachedItems = [];
    const mainItems = [];
    let expectedMainCount = 0;
    let bestFocusSnap = null;
    const isBetterFocusCandidate = (cand, best) => {
      if (!best) return true;
      if (cand.hasFocus !== best.hasFocus) return cand.hasFocus;
      if (cand.lastFocusAt !== best.lastFocusAt) return cand.lastFocusAt > best.lastFocusAt;
      if (cand.isInitiator !== best.isInitiator) return cand.isInitiator;
      return false;
    };

    for (let i = 0; i < entries.length; i += 1) {
      const snap = entries[i];
      if (!snap) continue;
      const isInitiator = Boolean(initiatingSession && snap.session === initiatingSession);
      const focusCandidate = { ...snap, isInitiator };
      if (
        (focusCandidate.hasFocus || focusCandidate.lastFocusAt > 0 || focusCandidate.isInitiator) &&
        isBetterFocusCandidate(focusCandidate, bestFocusSnap)
      ) {
        bestFocusSnap = focusCandidate;
      }

      if (!snap.detached) {
        expectedMainCount += 1;
        mainItems.push({
          cascadeId: UUID_RE.test(snap.cid) ? snap.cid : '',
          fullTitle: snap.fullTitle || '',
          shortTitle: snap.title || '',
          bounds: snap.bounds || null,
        });
        continue;
      }
      const cid = snap.cid;
      if (!UUID_RE.test(cid)) continue;
      const key = cid.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (syncDetachedPrefs && snap.bounds) {
        try {
          updateDetachedWindowBoundsPref(paths.uiPrefsFile, { cascadeId: cid, bounds: snap.bounds });
        } catch {}
      }
      detachedItems.push({ cascadeId: cid, title: snap.title || '', bounds: snap.bounds || null });
      if (detachedItems.length >= 8) break;
    }

    const focusTarget = bestFocusSnap
      ? {
          detached: Boolean(bestFocusSnap.detached),
          cascadeId: UUID_RE.test(bestFocusSnap.cid) ? bestFocusSnap.cid : '',
          fullTitle: bestFocusSnap.fullTitle || '',
          shortTitle: bestFocusSnap.title || '',
          bounds: bestFocusSnap.bounds || null,
        }
      : null;

    if (focusTarget?.detached && focusTarget.cascadeId) {
      const targetLower = focusTarget.cascadeId.toLowerCase();
      const idx = detachedItems.findIndex((it) => it.cascadeId.toLowerCase() === targetLower);
      if (idx >= 0 && idx < detachedItems.length - 1) {
        const [focusedItem] = detachedItems.splice(idx, 1);
        detachedItems.push(focusedItem);
      }
    }

    const accountEmail = String(readLastLoginEmail(paths.appSupportDir) || '').trim().toLowerCase();
    return { detachedItems, mainItems, focusTarget, expectedMainCount, accountEmail };
  };

  const snapshotWindowsBeforeRestart = async (
    initiatingSession = null,
    { syncDetachedPrefs = true } = {}
  ) => {
    const sessions = [...attached.values()].filter((s) => s?.client?.isOpen() && s.hostConfirmed);
    if (sessions.length === 0) {
      return { detachedItems: [], mainItems: [], focusTarget: null, expectedMainCount: 0, accountEmail: '' };
    }
    const results = await Promise.allSettled(
      sessions.map(async (s) => {
        const evalRes = await s.client.send('Runtime.evaluate', {
          expression: `(async () => {
            const detached = document.documentElement?.getAttribute?.('data-aq-detached-chat') === '1';
            const watched = window.__aqGetWatchedCascadeId ? window.__aqGetWatchedCascadeId() : '';
            const urlMatch = String(window.location?.pathname || '').match(/\\/c\\/([0-9a-f-]{36})/i);
            const cid = watched || (urlMatch ? urlMatch[1] : '');
            const fullTitle = String(document.title || '').trim();
            const title = fullTitle.replace(/\\s*-\\s*Antigravity(?:\\s*-\\s*Insiders)?$/i, '').trim();
            const hasFocus = Boolean(document.hasFocus && document.hasFocus());
            const lastFocusAt = Number(window.__aqLastFocusAt || 0) || 0;
            let maximized = false;
            try {
              const m = await window.electronNative?.isMaximized?.();
              maximized = m === true;
            } catch {}
            const bounds = {
              x: Math.round(window.screenX),
              y: Math.round(window.screenY),
              width: Math.round(window.outerWidth),
              height: Math.round(window.outerHeight),
              maximized,
            };
            return { detached, cid, fullTitle, title, hasFocus, lastFocusAt, bounds };
          })()`,
          awaitPromise: true,
          returnByValue: true,
        });
        const val = evalRes?.result?.result?.value;
        const detached = typeof val?.detached === 'boolean' ? val.detached : detachedWindows.isDetachedTarget(s.targetId);
        const cid = String(val?.cid || s.pendingDetach?.cascadeId || s.activeCascadeId || '').trim();
        const fullTitle = String(val?.fullTitle || '').trim();
        const title = String(val?.title || '').trim();
        const hasFocus = val?.hasFocus === true;
        const lastFocusAt = Number(val?.lastFocusAt || 0) || 0;
        const bounds =
          sanitizeWindowBounds(val?.bounds) ||
          sanitizeWindowBounds(s.lastKnownBounds) ||
          sanitizeWindowBounds(s.lastDetachedBounds);
        return {
          session: s,
          detached,
          cid,
          fullTitle,
          title,
          hasFocus,
          lastFocusAt,
          bounds,
        };
      })
    );
    const entries = [];
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) entries.push(r.value);
    }
    return buildWindowLayoutSnapshotFromEntries(entries, { initiatingSession, syncDetachedPrefs });
  };

  const persistWindowLayoutSnapshot = (snap) => {
    if (!snap) return false;
    const sig = buildWindowLayoutSignature(snap);
    if (!sig || sig === lastPersistedWindowLayoutSig) return false;
    try {
      const written = writePersistedWindowLayout(paths.windowLayoutFile, snap);
      if (written) {
        lastPersistedWindowLayoutSig = sig;
        log(
          `[window-layout] persisted layout (${written.mainItems.length} main, ${written.detachedItems.length} detached)`
        );
        return true;
      }
    } catch (err) {
      log(`[window-layout] persist failed: ${err?.message || err}`);
    }
    return false;
  };

  // 单源稳态持久化：仅当全部活跃窗口连续稳定 >= 2.5s 无变化时才落盘，天然免疫 Cmd+Q 分批关窗误覆写
  const observeSteadyWindowLayout = (entries, activeHostCount, prunedAnySession) => {
    const steady =
      !once &&
      !isStopping() &&
      !isSwitchInFlight() &&
      !isExternalRestartInFlight() &&
      !isBatchActive() &&
      !pendingDetachedRestore &&
      !pendingColdStartRestore &&
      !detachedWindows.hasActivePending() &&
      attachingPromises.size === 0 &&
      !prunedAnySession &&
      activeHostCount > 0 &&
      entries.length === activeHostCount;
    if (!steady) {
      pendingWindowLayoutSig = '';
      return;
    }
    const snap = buildWindowLayoutSnapshotFromEntries(entries, { syncDetachedPrefs: false });
    const sig = buildWindowLayoutSignature(snap);
    if (!sig) {
      pendingWindowLayoutSig = '';
      return;
    }
    if (absorbNextLiveLayoutSig) {
      // 冷启动恢复未全部成功时，仅在内存吸收当前状态而不覆写磁盘原布局，直至用户后续真实变更
      lastPersistedWindowLayoutSig = sig;
      pendingWindowLayoutSig = '';
      absorbNextLiveLayoutSig = false;
      return;
    }
    if (sig === lastPersistedWindowLayoutSig) {
      pendingWindowLayoutSig = '';
      return;
    }
    const now = Date.now();
    if (sig !== pendingWindowLayoutSig) {
      pendingWindowLayoutSig = sig;
      pendingWindowLayoutSince = now;
      return;
    }
    if (now - pendingWindowLayoutSince >= 2_500) {
      persistWindowLayoutSnapshot(snap);
      pendingWindowLayoutSig = '';
    }
  };

  const scheduleColdStartLayoutRestore = () => {
    if (once || isStopping()) return;
    pendingWindowLayoutSig = '';
    pendingColdStartRestore = true;
    wakeDaemonLoop();
  };

  const schedulePostRestartRestore = ({
    items = [],
    mainItems = [],
    focusTarget = null,
    expectedMainCount = 0,
    prevTargetIds = null,
    reason = 'restart',
  } = {}) => {
    const list = Array.isArray(items)
      ? items.filter((it) => UUID_RE.test(String(it?.cascadeId || '').trim()))
      : [];
    const mains = Array.isArray(mainItems)
      ? mainItems.filter((it) => it && typeof it === 'object')
      : [];
    const cleanFocus =
      focusTarget && typeof focusTarget === 'object'
        ? {
            detached: Boolean(focusTarget.detached),
            cascadeId: UUID_RE.test(String(focusTarget.cascadeId || '').trim())
              ? String(focusTarget.cascadeId).trim()
              : '',
            fullTitle: String(focusTarget.fullTitle || '').trim(),
            shortTitle: String(focusTarget.shortTitle || '').trim(),
            bounds: sanitizeWindowBounds(focusTarget.bounds),
          }
        : null;
    const hasMainRestoreTarget = mains.some(
      (m) => UUID_RE.test(String(m?.cascadeId || '')) || Boolean(sanitizeWindowBounds(m?.bounds))
    );
    if (list.length === 0 && !cleanFocus && !hasMainRestoreTarget) {
      pendingDetachedRestore = null;
      return;
    }
    const cleanMainCount = Math.max(
      cleanFocus && !cleanFocus.detached ? 1 : 0,
      mains.length,
      Number(expectedMainCount) || 0
    );
    pendingDetachedRestore = {
      items: list,
      mainItems: mains,
      focusTarget: cleanFocus,
      expectedMainCount: cleanMainCount,
      prevTargetIds: new Set(prevTargetIds || []),
      reason,
      armedAt: Date.now(),
      firstReadyAt: 0,
      expiresAt: Date.now() + 35_000,
      running: false,
    };
    log(
      `[detached-window] scheduled ${reason} restore: ${list.length} detached, ${cleanMainCount} main expected, focusTarget=${cleanFocus ? `${cleanFocus.detached ? 'detached' : 'main'}:${cleanFocus.cascadeId || cleanFocus.shortTitle || 'unknown'}` : 'none'}`
    );
    wakeDaemonLoop();
  };

  const armColdStartLayoutRestoreIfNeeded = () => {
    if (
      !pendingColdStartRestore ||
      isStopping() ||
      isSwitchInFlight() ||
      isExternalRestartInFlight() ||
      isBatchActive() ||
      pendingDetachedRestore ||
      attachingPromises.size > 0
    ) {
      return;
    }
    const readySessions = [...attached.values()].filter(
      (s) => s?.client?.isOpen() && s.hostConfirmed && s.hydrated
    );
    if (readySessions.length === 0) return;

    pendingColdStartRestore = false;
    // 若已有独立窗口处于打开状态，避免重复拉起
    if (readySessions.some((s) => detachedWindows.isDetachedTarget(s.targetId))) {
      return;
    }
    const saved = readPersistedWindowLayout(paths.windowLayoutFile);
    if (!saved) return;
    const currentEmail = String(readLastLoginEmail(paths.appSupportDir) || '').trim().toLowerCase();
    if (saved.accountEmail && currentEmail && saved.accountEmail !== currentEmail) {
      log(`[window-layout] skip cold-start restore (account changed)`);
      return;
    }
    schedulePostRestartRestore({
      items: saved.detachedItems,
      mainItems: saved.mainItems,
      focusTarget: saved.focusTarget,
      expectedMainCount: saved.expectedMainCount,
      prevTargetIds: [],
      reason: 'cold-start',
    });
  };

  const focusWindowSession = async (
    targetSession,
    {
      promptIfUntrusted = true,
      preferNonMain = true,
      restoreComposerFocus = false,
      restoreCascadeId = '',
    } = {}
  ) => {
    if (!targetSession?.client?.isOpen() || !targetSession.hostConfirmed) {
      return { ok: false, reason: 'target-closed' };
    }
    const existingInFlight = focusInFlight.get(targetSession.targetId);
    if (existingInFlight) {
      return existingInFlight;
    }
    const runFocus = (async () => {
      const infoRes = await targetSession.client.send('Runtime.evaluate', {
        expression: `({
          title: String(document.title || ""),
          x: Math.round(window.screenX),
          y: Math.round(window.screenY),
          width: Math.round(window.outerWidth),
          height: Math.round(window.outerHeight),
        })`,
        returnByValue: true,
      });
      const infoVal = infoRes?.result?.result?.value;
      const title = String(infoVal?.title || '').trim();
      const curBounds =
        infoVal && Number(infoVal.width) >= 200 && Number(infoVal.height) >= 200
          ? {
              x: Math.round(Number(infoVal.x)),
              y: Math.round(Number(infoVal.y)),
              width: Math.round(Number(infoVal.width)),
              height: Math.round(Number(infoVal.height)),
            }
          : null;
      const canPromptNow =
        promptIfUntrusted &&
        process.platform === 'darwin' &&
        Date.now() - lastAccessibilityPromptAt >= 60_000;
      const [raiseRes] = await Promise.all([
        raiseAntigravityWindowByTitle({
          title,
          curBounds,
          preferNonMain,
          channel,
          promptIfUntrusted: canPromptNow,
        }),
        targetSession.client.send('Page.bringToFront', {}),
      ]);
      const ok = raiseRes?.ok === true;
      if (ok && restoreComposerFocus && targetSession.client.isOpen()) {
        try {
          const arg = JSON.stringify({ cascadeId: String(restoreCascadeId || '').trim() });
          await targetSession.client.send('Runtime.evaluate', {
            expression: `window.__aqRestoreInputFocus ? window.__aqRestoreInputFocus(${arg}) : false`,
            returnByValue: true,
          });
        } catch {}
      }
      if (ok) {
        return { ok: true, via: raiseRes.via };
      }
      const permissionDenied = Boolean(raiseRes?.permissionDenied);
      if (permissionDenied && canPromptNow) {
        lastAccessibilityPromptAt = Date.now();
        void openMacAccessibilitySettings();
      }
      return {
        ok: false,
        permissionDenied,
        reason: String(raiseRes?.reason || 'focus-not-verified'),
      };
    })().finally(() => {
      if (focusInFlight.get(targetSession.targetId) === runFocus) {
        focusInFlight.delete(targetSession.targetId);
      }
    });
    focusInFlight.set(targetSession.targetId, runFocus);
    return runFocus;
  };
  const focusDetachedSession = focusWindowSession;

  const detachConversationFromSession = async (
    session,
    { cascadeId, title = '', bounds = null, applyPosition = null, silent = false, allowManualFallback = true } = {}
  ) => {
    const cid = String(cascadeId || '').trim();
    const cleanTitle = String(title || '').trim();
    if (!UUID_RE.test(cid)) {
      if (!silent) {
        await pushWindowActionStatus(session, {
          status: 'error',
          message: '未识别到有效的会话 ID',
        });
      }
      return { ok: false, reason: 'invalid-cid' };
    }

    const existing = findExistingDetachedSessionByCid(cid, { excludeTargetId: session.targetId });
    if (existing) {
      const focusRes = await focusDetachedSession(existing);
      if (focusRes.ok) {
        if (!silent) {
          await pushWindowActionStatus(session, {
            status: 'opened',
            message: '已切换至该会话的独立聊天窗',
          });
        }
        return { ok: true, focusedExisting: true };
      }
      if (!silent) {
        await pushWindowActionStatus(session, {
          status: 'awaiting-shortcut',
          message:
            process.platform === 'darwin'
              ? '该会话已在独立窗打开（请按 ⌘` 切换，或授辅助功能权限以自动前置）'
              : '该会话已在独立窗口打开，请直接切换至对应窗口',
        });
      }
      return { ok: true, focusedExisting: false, alreadyDetached: true };
    }

    const explicitBounds = sanitizeWindowBounds(bounds);
    const resolvedSaved = !explicitBounds
      ? resolveSavedDetachedBounds(readUiPrefsStore(paths.uiPrefsFile), cid)
      : null;
    const effectiveBounds = explicitBounds || resolvedSaved?.bounds || null;
    const effectiveApplyPosition =
      typeof applyPosition === 'boolean'
        ? applyPosition
        : explicitBounds
          ? true
          : Boolean(resolvedSaved?.applyPosition);

    const armRes = detachedWindows.arm({
      cascadeId: cid,
      sourceTargetId: session.targetId,
      title: cleanTitle,
      bounds: effectiveBounds,
      applyPosition: effectiveApplyPosition,
    });
    if (!armRes) return { ok: false, reason: 'arm-failed' };
    if (armRes.duplicate) return { ok: true, duplicate: true };
    const armed = armRes.entry;

    if (!silent) {
      await pushWindowActionStatus(session, {
        status: 'opening',
        requestId: armed.requestId,
        message: '正在独立聊天窗中打开…',
      });
    }

    const baselineTargetIds = await snapshotPageTargetIds();

    // 1. Zero-permission native path: dispatch Cmd/Ctrl+Shift+N via CDP
    const cdpRes = await triggerNativeNewWindowViaCdp(session.client);
    if (cdpRes.ok) {
      const waitRes = await waitForDetachedClaim(armed.requestId, baselineTargetIds);
      if (waitRes.claimed) {
        return { ok: true };
      }
    }

    // 2. Fallback (manual shortcut handoff): keep armed queue entry and guide user
    if (detachedWindows.hasRequest(armed.requestId)) {
      if (!allowManualFallback) {
        detachedWindows.clearPending(armed.requestId);
        return { ok: false, reason: 'restore-timeout' };
      }
      const shortcut = formatShortcutHint();
      wakeDaemonLoop();
      if (!silent) {
        await pushWindowActionStatus(session, {
          status: 'awaiting-shortcut',
          requestId: armed.requestId,
          shortcut,
          expiresAt: armed.expiresAt,
          message: `请按 ${shortcut} 新建窗口，将自动打开该独立聊天窗`,
        });
      }
    }
    return { ok: false, reason: 'awaiting-shortcut' };
  };

  const resolveRestoredFocusSession = async (restore, fallbackHostSession) => {
    const target = restore?.focusTarget;
    if (!target) return null;
    if (target.detached && target.cascadeId) {
      const detachedMatch = findExistingDetachedSessionByCid(target.cascadeId);
      if (detachedMatch) {
        return { session: detachedMatch, exactMatch: true };
      }
      return null;
    }

    const candidates = [...attached.values()].filter(
      (s) =>
        s?.client?.isOpen() &&
        s.hostConfirmed &&
        !restore.prevTargetIds.has(s.targetId) &&
        !detachedWindows.isDetachedTarget(s.targetId)
    );
    if (candidates.length === 0) {
      return fallbackHostSession ? { session: fallbackHostSession, exactMatch: false } : null;
    }

    const targetCidLower = target.cascadeId ? target.cascadeId.toLowerCase() : '';
    if (targetCidLower) {
      const byCid = candidates.find(
        (s) => String(s.activeCascadeId || '').trim().toLowerCase() === targetCidLower
      );
      if (byCid) {
        return { session: byCid, exactMatch: true };
      }
    }

    const norm = (str) => String(str || '').trim().toLowerCase();
    const targetFullNorm = norm(target.fullTitle);
    const targetShortNorm = norm(target.shortTitle);
    const candMeta = [];
    for (const cand of candidates) {
      try {
        const metaRes = await cand.client.send('Runtime.evaluate', {
          expression: `({
            title: String(document.title || ""),
            x: Math.round(window.screenX),
            y: Math.round(window.screenY),
            width: Math.round(window.outerWidth),
            height: Math.round(window.outerHeight),
          })`,
          returnByValue: true,
        });
        const val = metaRes?.result?.result?.value;
        const rawTitle = String(val?.title || '');
        const liveFull = norm(rawTitle);
        const liveShort = norm(rawTitle.replace(/\s*-\s*Antigravity(?:\s*-\s*Insiders)?$/i, ''));
        if (
          (targetFullNorm && liveFull === targetFullNorm) ||
          (targetShortNorm && liveShort === targetShortNorm)
        ) {
          return { session: cand, exactMatch: true };
        }
        candMeta.push({ cand, val });
      } catch {}
    }

    if (target.bounds && candMeta.length > 0) {
      let bestBoundsCand = null;
      let bestBoundsDiff = 61;
      for (const { cand, val } of candMeta) {
        if (!val || Number(val.width) < 200 || Number(val.height) < 200) continue;
        const diff =
          Math.abs(Math.round(Number(val.x)) - target.bounds.x) +
          Math.abs(Math.round(Number(val.y)) - target.bounds.y) +
          Math.abs(Math.round(Number(val.width)) - target.bounds.width) +
          Math.abs(Math.round(Number(val.height)) - target.bounds.height);
        if (diff < bestBoundsDiff) {
          bestBoundsDiff = diff;
          bestBoundsCand = cand;
        }
      }
      if (bestBoundsCand) {
        return { session: bestBoundsCand, exactMatch: true };
      }
    }

    return fallbackHostSession ? { session: fallbackHostSession, exactMatch: false } : { session: candidates[0], exactMatch: false };
  };

  const maybeRunPendingDetachedRestore = () => {
    const restore = pendingDetachedRestore;
    if (!restore || restore.running || isStopping() || isSwitchInFlight() || isBatchActive()) {
      return;
    }
    if (Date.now() > restore.expiresAt) {
      pendingDetachedRestore = null;
      return;
    }
    if (attachingPromises.size > 0) return;

    const candidates = [...attached.values()].filter(
      (s) =>
        s?.client?.isOpen() &&
        s.hostConfirmed &&
        !restore.prevTargetIds.has(s.targetId) &&
        !detachedWindows.isDetachedTarget(s.targetId)
    );
    if (candidates.length === 0) return;

    restore.running = true;
    void (async () => {
      try {
        const readyMains = [];
        for (const s of candidates) {
          try {
            const checkRes = await s.client.send('Runtime.evaluate', {
              expression:
                'Boolean(window.__aqHydrated && document.querySelector("[data-testid=sidebar-split], .bg-sidebar"))',
              returnByValue: true,
            });
            if (checkRes?.result?.result?.value === true) {
              readyMains.push(s);
            }
          } catch {}
        }
        if (readyMains.length === 0) {
          if (pendingDetachedRestore === restore) restore.running = false;
          return;
        }
        if (!restore.firstReadyAt) {
          restore.firstReadyAt = Date.now();
        }
        // Wait for remaining expected workspace main windows without blocking single-window restores
        if (
          readyMains.length < restore.expectedMainCount &&
          Date.now() - restore.firstReadyAt < 3_000
        ) {
          if (pendingDetachedRestore === restore) restore.running = false;
          return;
        }

        const hostSession = readyMains[0];
        const savedMains = (Array.isArray(restore.mainItems) ? restore.mainItems : []).filter(
          (m) => UUID_RE.test(String(m?.cascadeId || '')) || Boolean(sanitizeWindowBounds(m?.bounds))
        );
        if (savedMains.length > 0) {
          const liveInfos = [];
          for (const ms of readyMains) {
            try {
              const info = await ms.client.send('Runtime.evaluate', {
                expression: `({
                  cid: window.__aqGetWatchedCascadeId ? window.__aqGetWatchedCascadeId() : '',
                  x: Math.round(window.screenX),
                  y: Math.round(window.screenY),
                  width: Math.round(window.outerWidth),
                  height: Math.round(window.outerHeight),
                })`,
                returnByValue: true,
              });
              liveInfos.push({ session: ms, val: info?.result?.result?.value || null });
            } catch {}
          }
          const usedSavedIdx = new Set();
          const matchedMainPairs = [];
          // 第一轮按会话 ID 精确配对，第二轮按窗口几何位置或单窗 1 对 1 配对
          for (const entry of liveInfos) {
            const curCid = String(entry.val?.cid || entry.session.activeCascadeId || '').trim();
            if (!UUID_RE.test(curCid)) continue;
            const hitIdx = savedMains.findIndex(
              (m, idx) =>
                !usedSavedIdx.has(idx) &&
                UUID_RE.test(String(m?.cascadeId || '')) &&
                m.cascadeId.toLowerCase() === curCid.toLowerCase()
            );
            if (hitIdx >= 0) {
              usedSavedIdx.add(hitIdx);
              matchedMainPairs.push({ ...entry, curCid, savedItem: savedMains[hitIdx] });
            }
          }
          const matchedSessions = new Set(matchedMainPairs.map((p) => p.session));
          for (const entry of liveInfos) {
            if (matchedSessions.has(entry.session)) continue;
            const curCid = String(entry.val?.cid || entry.session.activeCascadeId || '').trim();
            let matchIdx = -1;
            if (entry.val && Number(entry.val.width) >= 200 && Number(entry.val.height) >= 200) {
              let bestDiff = 61;
              for (let idx = 0; idx < savedMains.length; idx += 1) {
                if (usedSavedIdx.has(idx)) continue;
                const b = sanitizeWindowBounds(savedMains[idx].bounds);
                if (!b) continue;
                const diff =
                  Math.abs(Math.round(Number(entry.val.x)) - b.x) +
                  Math.abs(Math.round(Number(entry.val.y)) - b.y) +
                  Math.abs(Math.round(Number(entry.val.width)) - b.width) +
                  Math.abs(Math.round(Number(entry.val.height)) - b.height);
                if (diff < bestDiff) {
                  bestDiff = diff;
                  matchIdx = idx;
                }
              }
            }
            if (matchIdx < 0 && readyMains.length === 1 && savedMains.length === 1 && !usedSavedIdx.has(0)) {
              matchIdx = 0;
            }
            if (matchIdx >= 0) {
              usedSavedIdx.add(matchIdx);
              matchedMainPairs.push({ ...entry, curCid, savedItem: savedMains[matchIdx] });
            }
          }

          for (const { session: ms, curCid, savedItem } of matchedMainPairs) {
            const targetCid = UUID_RE.test(String(savedItem?.cascadeId || ''))
              ? String(savedItem.cascadeId).trim()
              : '';
            const shouldRestoreRoute =
              Boolean(targetCid) &&
              targetCid.toLowerCase() !== curCid.toLowerCase() &&
              (!UUID_RE.test(curCid) || restore.reason === 'cold-start');
            if (shouldRestoreRoute) {
              try {
                await ms.client.send('Runtime.evaluate', {
                  expression: `window.__aqFallbackOpenConversation ? window.__aqFallbackOpenConversation(${JSON.stringify({ cascadeId: targetCid, keepDetached: true })}) : null`,
                  returnByValue: false,
                });
                ms.activeCascadeId = targetCid;
                log(`[window-route] restored main conversation ${targetCid}`);
              } catch {}
            }
            const savedBounds = sanitizeWindowBounds(savedItem?.bounds);
            if (savedBounds) {
              await applyWindowBoundsToSession(ms, savedBounds, {
                applyPosition: true,
                trackDetached: false,
              });
            }
          }
        }

        const total = restore.items.length;
        let restoredCount = 0;
        if (total > 0) {
          await pushWindowActionStatus(hostSession, {
            status: 'opening',
            message: `正在自动恢复 ${total} 个独立聊天窗…`,
          });

          for (let i = 0; i < restore.items.length; i += 1) {
            if (
              isStopping() ||
              isSwitchInFlight() ||
              isBatchActive() ||
              !hostSession.client.isOpen()
            ) {
              break;
            }
            const item = restore.items[i];
            const res = await detachConversationFromSession(hostSession, {
              cascadeId: item.cascadeId,
              title: item.title,
              bounds: item.bounds || null,
              applyPosition: true,
              silent: true,
              allowManualFallback: false,
            });
            if (!res.ok) {
              log(`[detached-window] auto-restore stopped at ${i + 1}/${total}: ${res.reason || 'failed'}`);
              break;
            }
            restoredCount += 1;
            if (i + 1 < restore.items.length) {
              await new Promise((r) => setTimeout(r, 180));
            }
          }

          const pendingAttaches = [...attachingPromises.values()];
          if (pendingAttaches.length > 0) {
            await Promise.allSettled(pendingAttaches);
          }

          const pendingBounds = [...attached.values()]
            .map((s) => s?.boundsRestorePromise)
            .filter(Boolean);
          if (pendingBounds.length > 0) {
            await Promise.allSettled(pendingBounds);
          }
        }

        const focusTarget = restore.focusTarget;
        if (pendingDetachedRestore === restore) {
          pendingDetachedRestore = null;
        }

        if (restoredCount > 0 && hostSession.client.isOpen()) {
          await pushWindowActionStatus(hostSession, {
            status: 'opened',
            message: `已自动恢复 ${restoredCount} 个独立聊天窗`,
          });
          log(`[detached-window] auto-restored ${restoredCount}/${total} detached window(s)`);
        }

        if (
          focusTarget &&
          !isStopping() &&
          !isSwitchInFlight() &&
          !isBatchActive()
        ) {
          const resolved = await resolveRestoredFocusSession(restore, hostSession);
          const focusSession = resolved?.session || null;
          if (focusSession?.client?.isOpen()) {
            const focusRes = await focusWindowSession(focusSession, {
              promptIfUntrusted: false,
              preferNonMain: false,
              restoreComposerFocus: true,
              restoreCascadeId: !focusTarget.detached ? focusTarget.cascadeId || '' : '',
            });
            log(
              `[window-focus] restored focus to ${focusTarget.detached ? 'detached' : 'main'} window (${focusRes?.ok ? focusRes.via || 'ok' : focusRes?.reason || 'unverified'})`
            );
          }
        }
        if (total > 0 && restoredCount < total) {
          absorbNextLiveLayoutSig = true;
        }
      } catch (err) {
        log(`[detached-window] auto-restore error: ${err?.message || err}`);
        if (pendingDetachedRestore === restore) {
          pendingDetachedRestore = null;
        }
        if (restore.items.length > 0) {
          absorbNextLiveLayoutSig = true;
        }
      }
    })();
  };

  const handleWindowAction = async (session, msg) => {
    if (!session) return;
    const type = String(msg?.type || '');
    if (type === 'set-detached-mode') {
      const enabled = Boolean(msg?.enabled);
      detachedWindows.setDetachedTarget(session.targetId, enabled);
      await pushDetachedWindowState(session, { enabled, cascadeId: '' });
      void pushDetachedWindowsToAllSessions({ force: true });
      return;
    }
    if (type === 'focus-detached') {
      const cid = String(msg?.cascadeId || '').trim();
      if (!UUID_RE.test(cid)) return;
      const existing = findExistingDetachedSessionByCid(cid, { excludeTargetId: session.targetId });
      let keepDetached = false;
      if (existing) {
        const focusRes = await focusDetachedSession(existing, { promptIfUntrusted: true });
        if (focusRes.ok) {
          return;
        }
        keepDetached = true;
      } else {
        void pushDetachedWindowsToAllSessions({ force: true });
      }
      if (session?.client?.isOpen() && session.hostConfirmed) {
        try {
          await session.client.send('Runtime.evaluate', {
            expression: `window.__aqFallbackOpenConversation && window.__aqFallbackOpenConversation(${JSON.stringify({
              cascadeId: cid,
              keepDetached,
            })})`,
            returnByValue: false,
          });
        } catch {}
      }
      return;
    }
    if (type === 'cancel-detach') {
      detachedWindows.clearPending(String(msg?.requestId || ''));
      return;
    }
    if (type !== 'detach-conversation') return;

    await detachConversationFromSession(session, {
      cascadeId: msg?.cascadeId,
      title: msg?.title,
      silent: false,
      allowManualFallback: true,
    });
  };

  return {
    pushDetachedWindowState,
    pushWindowActionStatus,
    pushDetachedWindowsToSession,
    pushDetachedWindowsToAllSessions,
    persistSessionDetachedBounds,
    applyDetachedWindowBounds,
    snapshotWindowsBeforeRestart,
    persistWindowLayoutSnapshot,
    observeSteadyWindowLayout,
    scheduleColdStartLayoutRestore,
    schedulePostRestartRestore,
    armColdStartLayoutRestoreIfNeeded,
    maybeRunPendingDetachedRestore,
    handleWindowAction,
    clearPendingRestore: () => {
      pendingDetachedRestore = null;
    },
    extendPendingRestoreForRelaunch: ({ prevTargetIds = null, extraMs = 35_000 } = {}) => {
      if (!pendingDetachedRestore || pendingDetachedRestore.running) return false;
      if (prevTargetIds) {
        for (const id of prevTargetIds) {
          if (id) pendingDetachedRestore.prevTargetIds.add(id);
        }
      }
      pendingDetachedRestore.firstReadyAt = 0;
      pendingDetachedRestore.expiresAt = Math.max(pendingDetachedRestore.expiresAt, Date.now() + extraMs);
      return true;
    },
    resetPendingLayoutSig: () => {
      pendingWindowLayoutSig = '';
    },
    markColdStartPending: () => {
      pendingColdStartRestore = true;
    },
    hasPendingRestore: () => Boolean(pendingDetachedRestore),
  };
}
