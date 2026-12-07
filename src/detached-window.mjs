import { execFile } from 'node:child_process';
import { encodePowerShellCommand } from './platform.mjs';

const UUID_RE = /^[0-9a-f-]{36}$/i;
const DEFAULT_PENDING_TTL_MS = 20_000;
const DEFAULT_DEDUPE_MS = 1_500;
const DEFAULT_MAX_QUEUE = 8;

export function formatShortcutHint(platform = process.platform) {
  return platform === 'darwin' ? '⌘⇧N' : 'Ctrl+Shift+N';
}

export function createDetachedWindowCoordinator({
  nowFn = () => Date.now(),
  ttlMs = DEFAULT_PENDING_TTL_MS,
  dedupeMs = DEFAULT_DEDUPE_MS,
  maxQueue = DEFAULT_MAX_QUEUE,
} = {}) {
  let seq = 0;
  const queue = [];
  const detachedTargets = new Set();
  const effectiveTtlMs = Math.max(3_000, Number(ttlMs) || DEFAULT_PENDING_TTL_MS);
  const effectiveDedupeMs = Math.max(0, Number(dedupeMs) || 0);
  const effectiveMaxQueue = Math.max(1, Number(maxQueue) || DEFAULT_MAX_QUEUE);

  const pruneExpired = () => {
    const now = nowFn();
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (now >= queue[i].expiresAt) {
        queue.splice(i, 1);
      }
    }
  };

  return {
    arm({ cascadeId, sourceTargetId = '', title = '', bounds = null, applyPosition = true } = {}) {
      const cid = String(cascadeId || '').trim();
      if (!UUID_RE.test(cid)) return null;
      pruneExpired();
      const now = nowFn();
      const cidLower = cid.toLowerCase();
      const srcId = String(sourceTargetId || '').trim();

      if (effectiveDedupeMs > 0) {
        const dup = queue.find(
          (item) =>
            item.cascadeId.toLowerCase() === cidLower &&
            item.sourceTargetId === srcId &&
            now - item.createdAt < effectiveDedupeMs
        );
        if (dup) {
          return { duplicate: true, entry: { ...dup } };
        }
      }

      seq += 1;
      const entry = {
        requestId: `detach-${now}-${seq}`,
        cascadeId: cid,
        sourceTargetId: srcId,
        title: String(title || '').trim(),
        bounds: bounds ? { ...bounds } : null,
        applyPosition: applyPosition !== false,
        createdAt: now,
        expiresAt: now + effectiveTtlMs,
      };
      while (queue.length >= effectiveMaxQueue) {
        queue.shift();
      }
      queue.push(entry);
      return { duplicate: false, entry: { ...entry } };
    },

    hasRequest(requestId) {
      pruneExpired();
      const id = String(requestId || '').trim();
      if (!id) return false;
      return queue.some((item) => item.requestId === id);
    },

    hasActivePending() {
      pruneExpired();
      return queue.length > 0;
    },

    clearPending(requestId = '') {
      pruneExpired();
      if (queue.length === 0) return false;
      const id = String(requestId || '').trim();
      if (!id) {
        queue.length = 0;
        return true;
      }
      const idx = queue.findIndex((item) => item.requestId === id);
      if (idx < 0) return false;
      queue.splice(idx, 1);
      return true;
    },

    consumeForNewTarget(targetId) {
      pruneExpired();
      const tid = String(targetId || '').trim();
      if (!tid || queue.length === 0) return null;
      const idx = queue.findIndex((item) => !item.sourceTargetId || item.sourceTargetId !== tid);
      if (idx < 0) return null;
      const [claimed] = queue.splice(idx, 1);
      detachedTargets.add(tid);
      return { ...claimed };
    },

    isDetachedTarget(targetId) {
      const tid = String(targetId || '').trim();
      return Boolean(tid && detachedTargets.has(tid));
    },

    setDetachedTarget(targetId, enabled) {
      const tid = String(targetId || '').trim();
      if (!tid) return;
      if (enabled) {
        detachedTargets.add(tid);
      } else {
        detachedTargets.delete(tid);
      }
    },

    forgetTarget(targetId) {
      const tid = String(targetId || '').trim();
      if (!tid) return;
      detachedTargets.delete(tid);
      for (let i = 0; i < queue.length; i += 1) {
        if (queue[i].sourceTargetId === tid) {
          queue[i].sourceTargetId = '';
        }
      }
    },
  };
}

export async function triggerNativeNewWindowViaCdp(client, { platform = process.platform } = {}) {
  if (!client || typeof client.send !== 'function' || (typeof client.isOpen === 'function' && !client.isOpen())) {
    return { ok: false, reason: 'cdp-closed' };
  }
  const isMac = platform === 'darwin';
  // CDP modifiers bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8
  const modifiers = isMac ? 4 | 8 : 2 | 8;
  const nativeVirtualKeyCode = isMac ? 45 : 78;
  try {
    const downRes = await client.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      modifiers,
      windowsVirtualKeyCode: 78,
      nativeVirtualKeyCode,
      key: 'N',
      code: 'KeyN',
    });
    if (!downRes || downRes.error) {
      return {
        ok: false,
        reason: String(downRes?.error?.message || 'cdp-key-failed'),
      };
    }
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers,
      windowsVirtualKeyCode: 78,
      nativeVirtualKeyCode,
      key: 'N',
      code: 'KeyN',
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String(err?.message || 'cdp-key-error') };
  }
}

export function buildEarlyDetachedBootstrapExpression({
  cascadeId = '',
  isMac = process.platform === 'darwin',
} = {}) {
  const cid = String(cascadeId || '').trim();
  const safeCid = UUID_RE.test(cid) ? cid : '';
  return `(() => {
    try {
      const root = document.documentElement;
      if (root) {
        root.setAttribute('data-aq-detached-chat', '1');
        if (${Boolean(isMac)}) {
          root.setAttribute('data-aq-platform', 'mac');
        }
      }
      try { sessionStorage.setItem('aq_detached_chat_v1', '1'); } catch {}
      if (!document.getElementById('aq-style') && !document.getElementById('aq-detach-boot-style')) {
        const st = document.createElement('style');
        st.id = 'aq-detach-boot-style';
        st.textContent = [
          'html[data-aq-detached-chat="1"] [data-testid="sidebar-split"] > :has(.bg-sidebar),',
          'html[data-aq-detached-chat="1"] [data-testid="sidebar-split"] > :has(.bg-sidebar) + div,',
          'html[data-aq-detached-chat="1"] .agy-inset-shell > div.absolute.left-0.top-0:has([data-testid="sidebar-search-button"]),',
          'html[data-aq-detached-chat="1"] .agy-inset-shell > div.absolute.left-0.top-0:has([data-testid="sidebar-toggle"]) { display: none !important; }',
          'html[data-aq-detached-chat="1"][data-aq-platform="mac"] [class*="@container/titlebar"]:not([data-aq-mac-no-inset="1"]) > :first-child { padding-left: 84px !important; transition: none !important; }',
        ].join('\\n');
        (document.head || document.documentElement).appendChild(st);
      }
      const cid = ${JSON.stringify(safeCid)};
      if (cid) {
        const cidLower = cid.toLowerCase();
        const tryEarlyNavigate = () => {
          if (typeof window.__aqDispatch === 'function' || typeof window.__aqApplyDetachedWindow === 'function') return true;
          const pathNow = String(window.location?.pathname || '').toLowerCase();
          if (pathNow === '/c/' + cidLower) return true;
          const rootEl = document.getElementById('root') || document.body?.firstElementChild;
          const fk = rootEl && Object.keys(rootEl).find((k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber'));
          if (!fk) return false;
          const stack = [{ node: rootEl[fk], depth: 0 }];
          let visited = 0;
          while (stack.length > 0 && visited < 80) {
            const cur = stack.pop();
            const node = cur?.node;
            if (!node) continue;
            visited += 1;
            const mp = node.memoizedProps;
            const cand = mp && typeof mp === 'object' ? (mp.router || mp.value) : null;
            if (cand && typeof cand.navigate === 'function' && cand.history && cand.routeTree) {
              void cand.navigate({ to: '/c/$cascadeId', params: { cascadeId: cid } });
              return true;
            }
            if (node.sibling) stack.push({ node: node.sibling, depth: cur.depth });
            if (node.child && cur.depth < 24) stack.push({ node: node.child, depth: cur.depth + 1 });
          }
          return false;
        };
        if (!tryEarlyNavigate()) {
          let tries = 0;
          const poll = () => {
            tries += 1;
            if (tryEarlyNavigate() || tries >= 35) return;
            setTimeout(poll, 30);
          };
          setTimeout(poll, 30);
        }
      }
    } catch {}
  })()`;
}

function parseWindowMatchInput(title, curBounds, minCurSize = 0) {
  const exactTitle = String(title || '').trim();
  const isGenericTitle = !exactTitle || /^Antigravity(?:\s*-\s*Insiders)?$/i.test(exactTitle);
  const shortTitle = isGenericTitle
    ? ''
    : exactTitle.replace(/\s*-\s*Antigravity(?:\s*-\s*Insiders)?$/i, '').trim();
  const cur =
    curBounds &&
    Number.isFinite(Number(curBounds.x)) &&
    Number.isFinite(Number(curBounds.y)) &&
    Number.isFinite(Number(curBounds.width)) &&
    Number.isFinite(Number(curBounds.height)) &&
    Number(curBounds.width) >= minCurSize &&
    Number(curBounds.height) >= minCurSize
      ? {
          x: Math.round(Number(curBounds.x)),
          y: Math.round(Number(curBounds.y)),
          w: Math.round(Number(curBounds.width)),
          h: Math.round(Number(curBounds.height)),
        }
      : null;
  return { exactTitle, isGenericTitle, shortTitle, cur };
}

// 统一的 macOS JXA 窗口控制脚本：共用进程与窗口定位评分，按 mode 分发前置聚焦或设置几何尺寸
const MAC_WINDOW_CONTROL_JXA = `
ObjC.import("ApplicationServices");
ObjC.import("AppKit");
ObjC.import("Foundation");
function run(argv) {
  const cfg = JSON.parse(String(argv[0] || "{}"));
  const mode = String(cfg.mode || "raise");
  const bundleId = String(cfg.bundleId || "");
  const procName = String(cfg.procName || "");
  const exactTitle = String(cfg.exactTitle || "");
  const shortTitle = String(cfg.shortTitle || "");
  const cur = cfg.cur || null;
  const preferNonMain = cfg.preferNonMain !== false;

  if (mode === "raise") {
    const opts = $.NSDictionary.dictionaryWithObjectForKey($(Boolean(cfg.wantPrompt)), $("AXTrustedCheckOptionPrompt"));
    if (!$.AXIsProcessTrustedWithOptions(opts)) return "untrusted";
  } else if (!$.AXIsProcessTrusted()) {
    return "untrusted";
  }

  const running = [];
  if (bundleId) {
    const byBundle = $.NSRunningApplication.runningApplicationsWithBundleIdentifier($(bundleId));
    for (let i = 0; i < byBundle.count; i++) running.push(byBundle.objectAtIndex(i));
  }
  if (running.length === 0) {
    const allApps = $.NSWorkspace.sharedWorkspace.runningApplications;
    for (let i = 0; i < allApps.count; i++) {
      const a = allApps.objectAtIndex(i);
      if (String(ObjC.unwrap(a.localizedName) || "") === procName) running.push(a);
    }
  }
  if (running.length === 0) return "no-process";

  const readAxAttr = (el, attr) => {
    const ref = Ref();
    return $.AXUIElementCopyAttributeValue(el, $(attr), ref) === 0 ? ObjC.castRefToObject(ref[0]) : null;
  };
  const getAxPoint = (win) => {
    const val = readAxAttr(win, "AXPosition");
    if (!val) return null;
    const outBuf = $.NSMutableData.dataWithLength(16);
    if (!$.AXValueGetValue(val, 1, outBuf.mutableBytes)) return null;
    const pt = $.NSValue.valueWithBytesObjCType(outBuf.bytes, "{CGPoint=dd}").pointValue;
    return { x: pt.x, y: pt.y };
  };
  const getAxSize = (win) => {
    const val = readAxAttr(win, "AXSize");
    if (!val) return null;
    const outBuf = $.NSMutableData.dataWithLength(16);
    if (!$.AXValueGetValue(val, 2, outBuf.mutableBytes)) return null;
    const sz = $.NSValue.valueWithBytesObjCType(outBuf.bytes, "{CGSize=dd}").sizeValue;
    return { w: sz.width, h: sz.height };
  };
  const setAxPoint = (win, x, y) => {
    const buf = $.NSMutableData.dataWithLength(16);
    $.NSValue.valueWithPoint($.NSMakePoint(x, y)).getValue(buf.mutableBytes);
    return $.AXUIElementSetAttributeValue(win, $("AXPosition"), ObjC.castRefToObject($.AXValueCreate(1, buf.bytes))) === 0;
  };
  const setAxSize = (win, w, h) => {
    const buf = $.NSMutableData.dataWithLength(16);
    $.NSValue.valueWithSize($.NSMakeSize(w, h)).getValue(buf.mutableBytes);
    return $.AXUIElementSetAttributeValue(win, $("AXSize"), ObjC.castRefToObject($.AXValueCreate(2, buf.bytes))) === 0;
  };

  const norm = (s) => String(s || "").trim().replace(/(?:\\.\\.\\.|…)+$/g, "").trim();
  const exactNorm = norm(exactTitle).toLowerCase();
  const shortNorm = norm(shortTitle).toLowerCase();
  const scoreTitle = (rawTitle) => {
    if (!shortNorm) return 0;
    const wNorm = norm(rawTitle).toLowerCase();
    if (!wNorm) return 0;
    if (exactNorm && wNorm === exactNorm) return 100;
    if (wNorm === shortNorm) return 90;
    if (wNorm.length >= 4 && exactNorm && exactNorm.startsWith(wNorm)) return 80;
    if (wNorm.length >= 4 && shortNorm.startsWith(wNorm)) return 75;
    if (wNorm.startsWith(shortNorm)) return 70;
    if (wNorm.includes(shortNorm)) return 60;
    return 0;
  };

  const raiseViaWindowMenu = () => {
    if (!shortNorm) return false;
    let bestItem = null;
    let bestApp = null;
    let bestScore = -1;
    for (let i = 0; i < running.length; i++) {
      const app = running[i];
      const mb = readAxAttr($.AXUIElementCreateApplication(app.processIdentifier), "AXMenuBar");
      const barItems = mb ? readAxAttr(mb, "AXChildren") : null;
      if (!barItems) continue;
      for (let k = 0; k < barItems.count; k++) {
        const mi = barItems.objectAtIndex(k);
        const mt = String(ObjC.unwrap(readAxAttr(mi, "AXTitle")) || "");
        if (!/^(Window|窗口|視窗)$/i.test(mt)) continue;
        const subs = readAxAttr(mi, "AXChildren");
        const mItems = subs && subs.count > 0 ? readAxAttr(subs.objectAtIndex(0), "AXChildren") : null;
        if (!mItems) continue;
        let startIdx = 0;
        for (let m = 0; m < mItems.count; m++) {
          const st = String(ObjC.unwrap(readAxAttr(mItems.objectAtIndex(m), "AXTitle")) || "").trim();
          if (!st) startIdx = m + 1;
        }
        const scanFrom = startIdx < mItems.count ? startIdx : 0;
        for (let m = scanFrom; m < mItems.count; m++) {
          const item = mItems.objectAtIndex(m);
          const matchScore = scoreTitle(String(ObjC.unwrap(readAxAttr(item, "AXTitle")) || ""));
          if (matchScore <= 0) continue;
          let isMarked = false;
          try {
            isMarked = Boolean(String(ObjC.unwrap(readAxAttr(item, "AXMenuItemMarkChar")) || "").trim());
          } catch {}
          const finalScore = matchScore + (preferNonMain ? (isMarked ? 0 : 10) : (isMarked ? 10 : 0));
          if (finalScore > bestScore) {
            bestScore = finalScore;
            bestItem = item;
            bestApp = app;
          }
        }
      }
    }
    if (!bestItem || !bestApp) return false;
    $.AXUIElementPerformAction(bestItem, $("AXPress"));
    try {
      $.AXUIElementSetAttributeValue($.AXUIElementCreateApplication(bestApp.processIdentifier), $("AXFrontmost"), $(true));
    } catch {}
    bestApp.activateWithOptions(3);
    return true;
  };

  if (mode === "raise" && cfg.preferMenu) {
    return raiseViaWindowMenu() ? "raised-menu" : "not-found";
  }

  const tol = mode === "bounds" ? 8 : 12;
  let bestWin = null;
  let bestApp = null;
  let bestScore = mode === "bounds" ? 0 : -1;
  let bestFullScreen = false;

  for (let i = 0; i < running.length; i++) {
    const app = running[i];
    const wins = readAxAttr($.AXUIElementCreateApplication(app.processIdentifier), "AXWindows");
    if (!wins) continue;
    for (let j = 0; j < wins.count; j++) {
      const w = wins.objectAtIndex(j);
      let matchScore = 0;
      if (cur) {
        const pos = getAxPoint(w);
        const sz = getAxSize(w);
        if (
          pos && sz &&
          Math.abs(pos.x - cur.x) <= tol &&
          Math.abs(pos.y - cur.y) <= tol &&
          Math.abs(sz.w - cur.w) <= tol &&
          Math.abs(sz.h - cur.h) <= tol
        ) {
          matchScore = 1000;
        }
      }
      if ((mode === "raise" || matchScore === 0) && shortNorm) {
        const tScore = scoreTitle(String(ObjC.unwrap(readAxAttr(w, "AXTitle")) || ""));
        if (tScore > 0) matchScore += tScore;
      }
      if (matchScore <= 0) continue;

      let isMain = false;
      let isFullScreen = false;
      try { isMain = Boolean(ObjC.unwrap(readAxAttr(w, "AXMain"))); } catch {}
      try { isFullScreen = Boolean(ObjC.unwrap(readAxAttr(w, "AXFullScreen"))); } catch {}
      const finalScore = matchScore + (preferNonMain ? (isMain ? 0 : 10) : (isMain ? 10 : 0));
      if (finalScore > bestScore) {
        bestScore = finalScore;
        bestWin = w;
        bestApp = app;
        bestFullScreen = isFullScreen;
      }
    }
  }

  if (mode === "raise") {
    if (!bestWin || !bestApp || bestFullScreen) {
      if (raiseViaWindowMenu()) return "raised-menu";
      if (!bestWin || !bestApp) return "not-found";
    }
    try {
      if (ObjC.unwrap(readAxAttr(bestWin, "AXMinimized"))) {
        $.AXUIElementSetAttributeValue(bestWin, $("AXMinimized"), $(false));
      }
    } catch {}
    $.AXUIElementPerformAction(bestWin, $("AXRaise"));
    $.AXUIElementSetAttributeValue(bestWin, $("AXMain"), $(true));
    try {
      $.AXUIElementSetAttributeValue(bestWin, $("AXFocused"), $(true));
      $.AXUIElementSetAttributeValue($.AXUIElementCreateApplication(bestApp.processIdentifier), $("AXFrontmost"), $(true));
    } catch {}
    bestApp.activateWithOptions(3);
    let focused = false;
    try {
      if (bestApp.active) {
        const fw = readAxAttr($.AXUIElementCreateApplication(bestApp.processIdentifier), "AXFocusedWindow");
        focused = Boolean(fw && $.CFEqual(fw, bestWin));
      }
    } catch {}
    if (!focused && raiseViaWindowMenu()) return "raised-menu";
    return "raised";
  }

  if (!bestWin) return "not-found";
  if (bestFullScreen) return "fullscreen-skip";

  const target = cfg.target || {};
  const screens = $.NSScreen.screens;
  const visibleRects = [];
  if (screens && screens.count > 0) {
    const primaryH = screens.objectAtIndex(0).frame.size.height;
    for (let i = 0; i < screens.count; i++) {
      const vf = screens.objectAtIndex(i).visibleFrame;
      visibleRects.push({
        left: vf.origin.x,
        top: primaryH - (vf.origin.y + vf.size.height),
        width: vf.size.width,
        height: vf.size.height,
      });
    }
  }

  let canMove = Boolean(target.applyPos);
  let chosenScreen = visibleRects[0] || null;
  if (canMove && visibleRects.length > 0) {
    let matchedScreen = null;
    for (let i = 0; i < visibleRects.length; i++) {
      const s = visibleRects[i];
      const ix = Math.max(0, Math.min(target.x + target.w, s.left + s.width) - Math.max(target.x, s.left));
      const iy = Math.max(0, Math.min(target.y + target.h, s.top + s.height) - Math.max(target.y, s.top));
      if (ix >= 80 && iy >= 60) {
        matchedScreen = s;
        break;
      }
    }
    if (matchedScreen) chosenScreen = matchedScreen;
    else canMove = false;
  }

  const finalW = chosenScreen ? Math.min(target.w, Math.round(chosenScreen.width)) : target.w;
  const finalH = chosenScreen ? Math.min(target.h, Math.round(chosenScreen.height)) : target.h;
  let ok = false;
  if (canMove) {
    const p1 = setAxPoint(bestWin, target.x, target.y);
    const s1 = setAxSize(bestWin, finalW, finalH);
    const afterPos = getAxPoint(bestWin);
    const needsP2 = !afterPos || Math.abs(afterPos.x - target.x) > 4 || Math.abs(afterPos.y - target.y) > 4;
    const p2 = needsP2 ? setAxPoint(bestWin, target.x, target.y) : true;
    ok = p1 || s1 || p2;
  } else {
    ok = setAxSize(bestWin, finalW, finalH);
  }
  return ok ? "applied" : "set-failed";
}
`;

// 统一的 Windows PowerShell/Win32 窗口控制脚本：共用枚举与标题/几何打分，按模式分发前置或设置边界
const WIN_WINDOW_CONTROL_PS = `
Add-Type @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class AqWinControl {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromRect(ref RECT lprc, uint dwFlags);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  private static string Norm(string s) {
    if (string.IsNullOrEmpty(s)) return "";
    string t = s.Trim();
    while (t.EndsWith("...", StringComparison.Ordinal) || t.EndsWith("\\u2026", StringComparison.Ordinal)) {
      t = t.EndsWith("...", StringComparison.Ordinal) ? t.Substring(0, t.Length - 3).TrimEnd() : t.Substring(0, t.Length - 1).TrimEnd();
    }
    return t.ToLowerInvariant();
  }
  private static int ScoreTitle(string rawTitle, string exactNorm, string shortNorm) {
    if (string.IsNullOrEmpty(shortNorm)) return 0;
    string wNorm = Norm(rawTitle);
    if (string.IsNullOrEmpty(wNorm)) return 0;
    if (!string.IsNullOrEmpty(exactNorm) && wNorm == exactNorm) return 100;
    if (wNorm == shortNorm) return 90;
    if (wNorm.Length >= 4 && !string.IsNullOrEmpty(exactNorm) && exactNorm.StartsWith(wNorm, StringComparison.Ordinal)) return 80;
    if (wNorm.Length >= 4 && shortNorm.StartsWith(wNorm, StringComparison.Ordinal)) return 75;
    if (wNorm.StartsWith(shortNorm, StringComparison.Ordinal)) return 70;
    if (wNorm.IndexOf(shortNorm, StringComparison.Ordinal) >= 0) return 60;
    return 0;
  }
  private static IntPtr FindBest(string exactTitle, string shortTitle, int hasCur, int curX, int curY, int curW, int curH, int preferNonMain, bool curExclusive, out IntPtr fg) {
    string exactNorm = Norm(exactTitle);
    string shortNorm = Norm(shortTitle);
    fg = GetForegroundWindow();
    if (hasCur == 0 && string.IsNullOrEmpty(exactNorm) && string.IsNullOrEmpty(shortNorm)) return IntPtr.Zero;
    IntPtr curFg = fg;
    IntPtr bestWin = IntPtr.Zero;
    int bestScore = 0;
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      try {
        var proc = Process.GetProcessById((int)pid);
        if (!proc.ProcessName.StartsWith("Antigravity", StringComparison.OrdinalIgnoreCase)) return true;
      } catch { return true; }
      int matchScore = 0;
      RECT r;
      if (hasCur != 0 && GetWindowRect(hWnd, out r)) {
        int rw = r.Right - r.Left;
        int rh = r.Bottom - r.Top;
        if (Math.Abs(r.Left - curX) <= 20 && Math.Abs(r.Top - curY) <= 20 && Math.Abs(rw - curW) <= 24 && Math.Abs(rh - curH) <= 24) {
          matchScore = 1000;
        }
      }
      if ((!curExclusive || matchScore == 0) && !string.IsNullOrEmpty(shortNorm)) {
        var sb = new StringBuilder(512);
        if (GetWindowText(hWnd, sb, sb.Capacity) > 0) {
          matchScore += ScoreTitle(sb.ToString(), exactNorm, shortNorm);
        }
      }
      if (matchScore <= 0) return true;
      int fgBonus = preferNonMain != 0 ? (hWnd == curFg ? 0 : 10) : (hWnd == curFg ? 10 : 0);
      int finalScore = matchScore + fgBonus;
      if (finalScore > bestScore) {
        bestScore = finalScore;
        bestWin = hWnd;
      }
      return true;
    }, IntPtr.Zero);
    return bestWin;
  }
  public static bool Raise(string exactTitle, string shortTitle, int hasCur, int curX, int curY, int curW, int curH, int preferNonMain) {
    IntPtr fg;
    IntPtr bestWin = FindBest(exactTitle, shortTitle, hasCur, curX, curY, curW, curH, preferNonMain, false, out fg);
    if (bestWin == IntPtr.Zero) return false;
    if (IsIconic(bestWin)) ShowWindow(bestWin, 9);
    uint fgPid, targetPid;
    uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint targetThread = GetWindowThreadProcessId(bestWin, out targetPid);
    uint curThread = GetCurrentThreadId();
    if (fgThread != 0 && fgThread != curThread) AttachThreadInput(fgThread, curThread, true);
    if (targetThread != 0 && targetThread != curThread) AttachThreadInput(targetThread, curThread, true);
    bool ok = SetForegroundWindow(bestWin);
    if (targetThread != 0 && targetThread != curThread) AttachThreadInput(targetThread, curThread, false);
    if (fgThread != 0 && fgThread != curThread) AttachThreadInput(fgThread, curThread, false);
    return ok;
  }
  public static bool SetBounds(string exactTitle, string shortTitle, int hasCur, int curX, int curY, int curW, int curH, int tx, int ty, int tw, int th, int applyPos) {
    IntPtr fg;
    IntPtr bestWin = FindBest(exactTitle, shortTitle, hasCur, curX, curY, curW, curH, 0, true, out fg);
    if (bestWin == IntPtr.Zero) return false;
    uint flags = 0x0004 | 0x0010;
    bool canMove = applyPos != 0;
    if (canMove) {
      RECT tr = new RECT { Left = tx, Top = ty, Right = tx + tw, Bottom = ty + th };
      if (MonitorFromRect(ref tr, 0) == IntPtr.Zero) canMove = false;
    }
    if (!canMove) flags |= 0x0002;
    return SetWindowPos(bestWin, IntPtr.Zero, tx, ty, tw, th, flags);
  }
}
"@
$cfg = $env:AQ_WIN_CFG | ConvertFrom-Json
$cur = $cfg.cur
$hasCur = if ($cur) { 1 } else { 0 }
$cx = if ($cur) { [int]$cur.x } else { 0 }
$cy = if ($cur) { [int]$cur.y } else { 0 }
$cw = if ($cur) { [int]$cur.w } else { 0 }
$ch = if ($cur) { [int]$cur.h } else { 0 }
if ($cfg.mode -eq "bounds") {
  $t = $cfg.target
  $ap = if ($t.applyPos) { 1 } else { 0 }
  if ([AqWinControl]::SetBounds($cfg.exactTitle, $cfg.shortTitle, $hasCur, $cx, $cy, $cw, $ch, [int]$t.x, [int]$t.y, [int]$t.w, [int]$t.h, $ap)) { Write-Output "applied" } else { Write-Output "not-found" }
} else {
  $pnm = if ($cfg.preferNonMain -eq $false) { 0 } else { 1 }
  if ([AqWinControl]::Raise($cfg.exactTitle, $cfg.shortTitle, $hasCur, $cx, $cy, $cw, $ch, $pnm)) { Write-Output "raised" } else { Write-Output "not-found" }
}
`;

function runPlatformWindowControl({
  mode,
  channel = 'stable',
  platform = process.platform,
  execFileFn = execFile,
  payload,
}) {
  if (platform === 'darwin') {
    const procName = channel === 'insiders' ? 'Antigravity - Insiders' : 'Antigravity';
    const bundleId = channel === 'insiders' ? 'com.google.antigravity.insiders' : 'com.google.antigravity';
    const argJson = JSON.stringify({ mode, bundleId, procName, ...payload });
    return new Promise((resolve) => {
      try {
        execFileFn(
          'osascript',
          ['-l', 'JavaScript', '-e', MAC_WINDOW_CONTROL_JXA, argJson],
          { timeout: 2500 },
          (err, stdout, stderr) => {
            if (err) {
              const detail = String(stderr || err?.message || '').trim();
              const permissionDenied =
                mode === 'raise' &&
                /not allowed assistive access|not authorized|1002|-1743|-25204/i.test(detail);
              resolve({ ok: false, ...(mode === 'raise' ? { permissionDenied } : {}), reason: detail || 'jxa-error' });
              return;
            }
            const out = String(stdout || '').trim();
            if (mode === 'raise') {
              if (out === 'raised' || out === 'raised-menu') {
                resolve({ ok: true, via: out });
              } else {
                resolve({ ok: false, permissionDenied: out === 'untrusted', reason: out || 'not-raised' });
              }
            } else {
              resolve(out === 'applied' ? { ok: true } : { ok: false, reason: out || 'not-applied' });
            }
          }
        );
      } catch (err) {
        resolve({ ok: false, reason: String(err?.message || 'jxa-throw') });
      }
    });
  }

  if (platform === 'win32') {
    const cfgJson = JSON.stringify({ mode, ...payload });
    return new Promise((resolve) => {
      try {
        execFileFn(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-ExecutionPolicy',
            'Bypass',
            '-EncodedCommand',
            encodePowerShellCommand(WIN_WINDOW_CONTROL_PS),
          ],
          {
            timeout: 5000,
            windowsHide: true,
            env: { ...process.env, AQ_WIN_CFG: cfgJson },
          },
          (err, stdout) => {
            if (err) {
              resolve({ ok: false, reason: String(err?.message || 'ps-error') });
              return;
            }
            const out = String(stdout || '').trim();
            const okOut = mode === 'raise' ? 'raised' : 'applied';
            resolve(out === okOut ? { ok: true } : { ok: false, reason: out || `not-${okOut}` });
          }
        );
      } catch (err) {
        resolve({ ok: false, reason: String(err?.message || 'ps-throw') });
      }
    });
  }

  return Promise.resolve({ ok: false, reason: 'unsupported-platform' });
}

export function raiseAntigravityWindowByTitle({
  title = '',
  curBounds = null,
  preferNonMain = true,
  channel = 'stable',
  platform = process.platform,
  promptIfUntrusted = false,
  preferWindowMenu = false,
  execFileFn = execFile,
} = {}) {
  const { exactTitle, isGenericTitle, shortTitle, cur } = parseWindowMatchInput(title, curBounds, 200);
  if (!exactTitle && !cur) return Promise.resolve({ ok: false, reason: 'empty-title' });
  if (isGenericTitle && !cur) return Promise.resolve({ ok: false, reason: 'generic-title' });
  if (process.env.NODE_TEST_CONTEXT) return Promise.resolve({ ok: false, reason: 'test-context' });

  return runPlatformWindowControl({
    mode: 'raise',
    channel,
    platform,
    execFileFn,
    payload: {
      exactTitle,
      shortTitle,
      cur,
      preferNonMain,
      wantPrompt: Boolean(promptIfUntrusted),
      preferMenu: Boolean(preferWindowMenu),
    },
  });
}

export function setAntigravityWindowBounds({
  title = '',
  curBounds = null,
  bounds = null,
  applyPosition = true,
  channel = 'stable',
  platform = process.platform,
  execFileFn = execFile,
} = {}) {
  if (!bounds || typeof bounds !== 'object') return Promise.resolve({ ok: false, reason: 'missing-bounds' });
  const targetX = Math.round(Number(bounds.x));
  const targetY = Math.round(Number(bounds.y));
  const targetW = Math.round(Number(bounds.width));
  const targetH = Math.round(Number(bounds.height));
  if (!Number.isFinite(targetW) || !Number.isFinite(targetH) || targetW < 360 || targetH < 280) {
    return Promise.resolve({ ok: false, reason: 'invalid-bounds' });
  }
  if (process.env.NODE_TEST_CONTEXT) return Promise.resolve({ ok: false, reason: 'test-context' });

  const { exactTitle, shortTitle, cur } = parseWindowMatchInput(title, curBounds, 0);
  return runPlatformWindowControl({
    mode: 'bounds',
    channel,
    platform,
    execFileFn,
    payload: {
      exactTitle,
      shortTitle,
      cur,
      preferNonMain: false,
      target: {
        x: Number.isFinite(targetX) ? targetX : 0,
        y: Number.isFinite(targetY) ? targetY : 0,
        w: targetW,
        h: targetH,
        applyPos: Boolean(applyPosition && Number.isFinite(targetX) && Number.isFinite(targetY)),
      },
    },
  });
}

export function openMacAccessibilitySettings({
  platform = process.platform,
  execFileFn = execFile,
} = {}) {
  if (platform !== 'darwin' || process.env.NODE_TEST_CONTEXT) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    try {
      execFileFn(
        'open',
        ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'],
        { timeout: 2500 },
        (err) => resolve(!err)
      );
    } catch {
      resolve(false);
    }
  });
}


