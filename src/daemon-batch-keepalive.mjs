import crypto from 'node:crypto';

import {
  listAccounts,
  snapshotCurrentAccount,
  switchAccountWithRestart,
  updateAccountQuotaSnapshot,
} from './accounts.mjs';
import { planBatchKeepAliveRun } from './batch-keepalive.mjs';
import { sendSystemNotification } from './daemon-config.mjs';
import { getMacFrontmostBundleId, isAntigravityBundleId } from './platform.mjs';
import { readUiPrefsStore } from './ui-prefs.mjs';

/**
 * 一键批量保活编排控制器：
 * 负责多账号轮流切号、等待前端执行单池唤醒、超时推进及完成后自动切回起始账号并恢复窗口布局。
 */
export function createDaemonBatchKeepAliveManager({
  batchStore,
  attached,
  targetAttachTracker,
  accountSupport,
  keepAliveManager,
  paths,
  channel,
  ipc,
  log = console.log,
  isStopping,
  isSwitchInFlight,
  setSwitchInFlight,
  clearLatestLiveQuota,
  resolveSessionEmail,
  snapshotWindowsBeforeRestart,
  persistWindowLayoutSnapshot,
  schedulePostRestartRestore,
  pushAccountsToSession,
  pushAccountsToAllSessions,
  usageStatsManager,
  pushQuotaSummaryToAllSessions,
  triggerTick,
  armPostSwitchAuthGuard = () => {},
  clearPostSwitchAuthGuard = () => {},
  hasPostSwitchAuthGuard = () => false,
  recordHealthyAccountEmail = () => {},
  clearBatchHealthyEmails = () => {},
  recoverFromFailedReturn = async () => ({ recovered: false }),
}) {
  let batchDriverInFlight = false;
  let batchSavedDetachedItems = [];
  let batchSavedMainItems = [];
  let batchSavedFocusTarget = null;
  let batchSavedExpectedMainCount = 0;

  const clearSavedBatchWindows = () => {
    batchSavedDetachedItems = [];
    batchSavedMainItems = [];
    batchSavedFocusTarget = null;
    batchSavedExpectedMainCount = 0;
  };

  const pushBatchKeepAliveToSession = (session) =>
    ipc.push(session, 'batchKeepAlive', batchStore.getPublicState(session.targetId));

  const pushBatchKeepAliveToAllSessions = async () => {
    await Promise.allSettled([...attached.values()].map((s) => pushBatchKeepAliveToSession(s)));
  };

  const finishBatchReturnVerification = async ({
    failedReturnError = '',
    fallbackEmail = '',
    originFailedReason = '',
    skippedReturn = false,
  } = {}) => {
    const raw = batchStore.getRaw();
    if (!raw.active) return null;
    clearSavedBatchWindows();
    const finished = batchStore.markFinished({
      failedReturnError,
      skippedReturn,
      fallbackEmail,
      originFailedReason,
    });
    log(`[batch-keepalive] finished (${finished.phase}): ${finished.statusText} | ${finished.summaryText}`);
    sendSystemNotification({
      title:
        finished.phase === 'failed'
          ? 'Antigravity 一键唤醒结束（切回失败）'
          : finished.allSucceeded
            ? 'Antigravity 一键唤醒已完成'
            : 'Antigravity 一键唤醒结束',
      message: `${finished.summaryText}，${finished.statusText}`,
    });
    const isFailed = finished.phase === 'failed';
    await pushBatchKeepAliveToAllSessions();
    await pushAccountsToAllSessions({
      ...(fallbackEmail ? { activeEmail: fallbackEmail } : {}),
      busy: false,
      error: isFailed ? failedReturnError || finished.statusText : '',
      status: isFailed ? '' : finished.statusText,
    });
    return finished;
  };

  const consumeAndRestoreBatchWindows = ({ prevTargetIds, inBackground = false } = {}) => {
    const savedDetached = batchSavedDetachedItems;
    const savedMains = batchSavedMainItems;
    const savedFocusTarget = inBackground ? null : batchSavedFocusTarget;
    const savedMainCount = batchSavedExpectedMainCount;
    clearSavedBatchWindows();
    if (savedDetached.length > 0 || savedMains.length > 0 || savedFocusTarget) {
      schedulePostRestartRestore({
        items: savedDetached,
        mainItems: savedMains,
        focusTarget: savedFocusTarget,
        expectedMainCount: savedMainCount,
        prevTargetIds,
      });
    }
  };

  const finishBatchOrReturnToOrigin = async () => {
    if (batchDriverInFlight) return;
    const raw = batchStore.getRaw();
    if (!raw.active) return;
    batchDriverInFlight = true;
    try {
      if (raw.cancelRequested) {
        clearPostSwitchAuthGuard();
        clearSavedBatchWindows();
        batchStore.markCancelled();
        await pushBatchKeepAliveToAllSessions();
        await pushAccountsToAllSessions({ busy: false, status: '已中途停止一键唤醒' });
        return;
      }

      const activeSessions = [...attached.values()];
      const lastItem = raw.items.length > 0 ? raw.items[raw.items.length - 1] : null;
      const lastOriginFailed = Boolean(lastItem?.isOrigin && lastItem.status === 'failed');
      const alreadyOnOrigin =
        !raw.switchedAwayOnce ||
        (Boolean(lastItem?.isOrigin) &&
          !lastOriginFailed &&
          Boolean(raw.originEmail) &&
          activeSessions.some(
            (s) => String(s?.activeEmail || '').trim().toLowerCase() === raw.originEmail.toLowerCase()
          ));

      if (alreadyOnOrigin) {
        clearPostSwitchAuthGuard();
        await finishBatchReturnVerification({ skippedReturn: true });
        return;
      }

      if (lastOriginFailed) {
        raw.phase = 'returning';
        raw.assignedSessionId = '';
        raw.assignedStepToken = '';
        raw.activePoolLabel = '';
        raw.stepPhaseStartedAt = Date.now();
        const prevIdsBeforeFallback = new Set(attached.keys());
        const frontBeforeFallback = process.platform === 'darwin' ? getMacFrontmostBundleId() : '';
        const fallbackInBackground = Boolean(frontBeforeFallback && !isAntigravityBundleId(frontBeforeFallback));
        consumeAndRestoreBatchWindows({
          prevTargetIds: prevIdsBeforeFallback,
          inBackground: fallbackInBackground,
        });
        const failedIds = raw.items
          .filter((it) => it.status === 'failed')
          .flatMap((it) => [it.accountId, it.email])
          .filter(Boolean);
        const failReason = String(lastItem?.detail || '登录态校验未通过');
        const recovery = await recoverFromFailedReturn({
          failedAccountId: raw.originAccountId,
          failedEmail: raw.originEmail,
          excludedIds: [raw.originAccountId, raw.originEmail, ...failedIds],
          reason: failReason,
          background: fallbackInBackground,
          fromBatchReturn: true,
        });
        if (!recovery?.recovered) {
          await finishBatchReturnVerification({
            failedReturnError: recovery?.error || `起始账号校验未通过：${failReason}`,
          });
          void triggerTick();
          return;
        }
        raw.stepPhaseStartedAt = Date.now();
        raw.statusText = `起始账号 ${raw.originEmail} 校验未通过，正验证自动切入的正常账号 ${recovery.fallbackEmail}…`;
        await pushBatchKeepAliveToAllSessions();
        await pushAccountsToAllSessions({
          activeEmail: recovery.fallbackEmail,
          busy: true,
          status: raw.statusText,
        });
        void triggerTick();
        return;
      }

      raw.phase = 'returning';
      raw.assignedSessionId = '';
      raw.assignedStepToken = '';
      raw.activePoolLabel = '';
      raw.stepPhaseStartedAt = Date.now();
      raw.statusText = `全部唤醒完成，正在切回 ${raw.originEmail}…`;
      await pushBatchKeepAliveToAllSessions();
      await pushAccountsToAllSessions({ busy: true, status: raw.statusText });

      const prevIdsBeforeReturn = new Set(attached.keys());
      const frontBeforeReturn = process.platform === 'darwin' ? getMacFrontmostBundleId() : '';
      const returnInBackground = Boolean(frontBeforeReturn && !isAntigravityBundleId(frontBeforeReturn));
      clearPostSwitchAuthGuard();
      clearLatestLiveQuota();
      setSwitchInFlight(true);
      let failedReturnError = '';
      let returnedSwitch = null;
      try {
        log(`[batch-keepalive] returning to origin account ${raw.originEmail}...`);
        returnedSwitch = await switchAccountWithRestart({
          accountId: raw.originAccountId,
          accountsFile: paths.accountsFile,
          appSupportDir: paths.appSupportDir,
          channel,
          background: returnInBackground,
        });
      } catch (err) {
        failedReturnError = String(err?.message || '切回原账号失败');
        log(`[batch-keepalive] return switch failed: ${failedReturnError}`);
      } finally {
        setSwitchInFlight(false);
        targetAttachTracker.reset();
      }
      if (failedReturnError) {
        await finishBatchReturnVerification({ failedReturnError });
        void triggerTick();
        return;
      }

      consumeAndRestoreBatchWindows({
        prevTargetIds: prevIdsBeforeReturn,
        inBackground: returnInBackground,
      });
      armPostSwitchAuthGuard({
        mode: 'interactive',
        targetAccountId: raw.originAccountId,
        targetEmail: raw.originEmail,
        excludedIds: raw.items
          .filter((it) => it.status === 'failed')
          .flatMap((it) => [it.accountId, it.email])
          .filter(Boolean),
        prevLsAuthLines: returnedSwitch?.prevLsAuthLines || [],
        fromBatchReturn: true,
      });
      raw.stepPhaseStartedAt = Date.now();
      raw.statusText = `已切回 ${raw.originEmail}，正在确认工作台登录态…`;
      await pushBatchKeepAliveToAllSessions();
      await pushAccountsToAllSessions({ busy: true, status: raw.statusText });
      void triggerTick();
    } finally {
      batchDriverInFlight = false;
    }
  };

  const advanceToBatchTarget = async (nextIndex) => {
    if (batchDriverInFlight) return;
    const raw = batchStore.getRaw();
    if (!raw.active) return;
    if (raw.cancelRequested) {
      clearSavedBatchWindows();
      batchStore.markCancelled();
      await pushBatchKeepAliveToAllSessions();
      await pushAccountsToAllSessions({ busy: false, status: '已中途停止一键唤醒' });
      return;
    }
    if (nextIndex >= raw.items.length) {
      await finishBatchOrReturnToOrigin();
      return;
    }

    const item = raw.items[nextIndex];
    batchDriverInFlight = true;
    try {
      raw.currentIndex = nextIndex;
      raw.stepSeq += 1;
      raw.assignedSessionId = '';
      raw.assignedStepToken = '';
      raw.activePoolLabel = '';
      raw.phase = 'switching';
      raw.stepPhaseStartedAt = Date.now();
      item.status = 'switching';
      item.detail = '正在切号重启';
      raw.statusText = `正在切换至 ${item.email} (${nextIndex + 1}/${raw.items.length})…`;
      await pushBatchKeepAliveToAllSessions();
      await pushAccountsToAllSessions({ busy: true, status: raw.statusText });

      const isFinalOriginSwitch = Boolean(item.isOrigin && nextIndex === raw.items.length - 1);
      const prevIdsBeforeFinalOrigin = isFinalOriginSwitch ? new Set(attached.keys()) : null;
      const frontBeforeFinalOrigin =
        isFinalOriginSwitch && process.platform === 'darwin' ? getMacFrontmostBundleId() : '';
      const switchInBackground = isFinalOriginSwitch
        ? Boolean(frontBeforeFinalOrigin && !isAntigravityBundleId(frontBeforeFinalOrigin))
        : true;

      clearPostSwitchAuthGuard();
      clearLatestLiveQuota();
      setSwitchInFlight(true);
      let switchError = '';
      let switchedResult = null;
      try {
        log(`[batch-keepalive] switching to ${item.email} (${nextIndex + 1}/${raw.items.length})...`);
        switchedResult = await switchAccountWithRestart({
          accountId: item.accountId,
          accountsFile: paths.accountsFile,
          appSupportDir: paths.appSupportDir,
          channel,
          background: switchInBackground,
        });
        raw.switchedAwayOnce = true;
      } catch (err) {
        switchError = String(err?.message || '切号失败');
        log(`[batch-keepalive] switch to ${item.email} failed: ${switchError}`);
      } finally {
        setSwitchInFlight(false);
        targetAttachTracker.reset();
      }

      if (isFinalOriginSwitch && !switchError) {
        consumeAndRestoreBatchWindows({
          prevTargetIds: prevIdsBeforeFinalOrigin,
          inBackground: switchInBackground,
        });
      }

      if (raw.cancelRequested || isStopping()) {
        if (!switchError) {
          item.status = 'cancelled';
          item.detail = '已取消';
        }
        clearPostSwitchAuthGuard();
        clearSavedBatchWindows();
        batchStore.markCancelled();
        await pushBatchKeepAliveToAllSessions();
        await pushAccountsToAllSessions({ busy: false, status: '已中途停止一键唤醒' });
        void triggerTick();
        return;
      }

      if (switchError) {
        item.status = 'failed';
        item.detail = switchError;
        batchDriverInFlight = false;
        await advanceToBatchTarget(nextIndex + 1);
        return;
      }

      raw.phase = 'waiting_ready';
      raw.stepPhaseStartedAt = Date.now();
      item.status = 'waiting_ready';
      item.detail = '等待配额就绪';
      raw.statusText = `已切至 ${item.email}，等待页面与配额就绪…`;
      armPostSwitchAuthGuard({
        mode: 'batch-step',
        targetAccountId: item.accountId,
        targetEmail: item.email,
        prevLsAuthLines: switchedResult?.prevLsAuthLines || [],
      });
      await pushBatchKeepAliveToAllSessions();
      void triggerTick();
    } finally {
      batchDriverInFlight = false;
    }
  };

  const advanceBatchAfterCurrentItem = async () => {
    const raw = batchStore.getRaw();
    if (!raw.active) return;
    if (raw.cancelRequested) {
      clearSavedBatchWindows();
      batchStore.markCancelled();
      await pushBatchKeepAliveToAllSessions();
      await pushAccountsToAllSessions({ busy: false, status: '已中途停止一键唤醒' });
      return;
    }
    const nextIndex = raw.currentIndex + 1;
    if (nextIndex < raw.items.length) {
      await advanceToBatchTarget(nextIndex);
    } else {
      await finishBatchOrReturnToOrigin();
    }
  };

  const checkBatchKeepAliveTimeouts = async () => {
    const raw = batchStore.getRaw();
    if (!raw.active || batchDriverInFlight || isSwitchInFlight()) return;
    const item = raw.items[raw.currentIndex];
    if (!item) return;
    const elapsed = Date.now() - raw.stepPhaseStartedAt;
    if (raw.phase === 'waiting_ready' && elapsed > 35_000) {
      clearPostSwitchAuthGuard();
      item.status = 'failed';
      item.detail = '页面或登录状态就绪超时';
      await advanceBatchAfterCurrentItem();
    } else if (raw.phase === 'waking' && elapsed > 120_000) {
      item.status = 'failed';
      item.detail = '唤醒执行超时';
      await advanceBatchAfterCurrentItem();
    } else if (raw.phase === 'returning' && !hasPostSwitchAuthGuard() && elapsed > 35_000) {
      await finishBatchReturnVerification();
    }
  };

  const handleBatchKeepAliveAction = async (session, msg) => {
    const type = String(msg?.type || '');
    if (type === 'dismiss') {
      batchStore.dismiss();
      await pushBatchKeepAliveToAllSessions();
      return;
    }
    if (type === 'cancel') {
      const raw = batchStore.getRaw();
      if (!raw.active) return;
      raw.cancelRequested = true;
      if (isSwitchInFlight() || batchDriverInFlight) {
        clearPostSwitchAuthGuard();
        raw.statusText = '正在取消，等待当前重启步骤结束后停在当前账号…';
        await pushBatchKeepAliveToAllSessions();
        return;
      }
      clearPostSwitchAuthGuard();
      clearSavedBatchWindows();
      batchStore.markCancelled();
      await pushBatchKeepAliveToAllSessions();
      await pushAccountsToAllSessions({ busy: false, status: '已中途停止一键唤醒' });
      return;
    }
    if (!accountSupport.supported) return;

    if (type === 'start') {
      if (isSwitchInFlight() || batchDriverInFlight || batchStore.getRaw().active) return;
      const profile = msg?.profile && typeof msg.profile === 'object' ? msg.profile : null;
      if (profile?.email) {
        session.activeEmail = String(profile.email).trim();
        try {
          snapshotCurrentAccount({
            accountsFile: paths.accountsFile,
            appSupportDir: paths.appSupportDir,
            profile,
            quota: msg?.quota || null,
          });
        } catch {}
      }
      const activeEmail = resolveSessionEmail(session, profile?.email || '');
      const accounts = listAccounts(paths.accountsFile, activeEmail);
      const includeClaude = readUiPrefsStore(paths.uiPrefsFile).showClaudeQuota === true;
      const plan = planBatchKeepAliveRun({
        accounts,
        activeEmail,
        liveProfile: profile,
        liveQuota: msg?.quota || null,
        getKeepAliveState: (email) => keepAliveManager.getState(email),
        includeClaude,
      });
      if (!plan.ok) {
        await pushAccountsToSession(session, { activeEmail, error: plan.error });
        return;
      }

      clearBatchHealthyEmails();
      clearPostSwitchAuthGuard();
      const snap = await snapshotWindowsBeforeRestart(session);
      persistWindowLayoutSnapshot(snap);
      batchSavedDetachedItems = snap.detachedItems;
      batchSavedMainItems = snap.mainItems;
      batchSavedFocusTarget = snap.focusTarget;
      batchSavedExpectedMainCount = snap.expectedMainCount;
      batchStore.start({
        originAccount: plan.originAccount,
        targets: plan.targets,
      });
      const raw = batchStore.getRaw();
      await pushBatchKeepAliveToAllSessions();
      await pushAccountsToAllSessions({ busy: true });
      if (!raw.items[0]?.isOrigin) {
        await advanceToBatchTarget(0);
      }
      return;
    }

    const raw = batchStore.getRaw();
    if (!raw.active || raw.cancelRequested) return;
    const item = raw.items[raw.currentIndex];
    if (!item) return;

    if (type === 'step-ready') {
      if (raw.phase !== 'waiting_ready' || msg?.stepSeq !== raw.stepSeq || raw.assignedSessionId) return;
      const readyEmail = String(msg?.email || '').trim().toLowerCase();
      if (!readyEmail || readyEmail !== item.email.toLowerCase()) return;
      clearPostSwitchAuthGuard();
      recordHealthyAccountEmail(item.email, { fromBatch: true });
      session.activeEmail = String(msg?.email || '').trim();
      raw.assignedSessionId = session.targetId;
      raw.assignedStepToken = crypto.randomUUID();
      raw.phase = 'waking';
      raw.stepPhaseStartedAt = Date.now();
      item.status = 'waking';
      item.detail = '正在唤醒模型池…';
      raw.statusText = `正在唤醒 ${item.email} (${raw.currentIndex + 1}/${raw.items.length})…`;
      await pushBatchKeepAliveToAllSessions();
      return;
    }

    if (type === 'step-progress') {
      if (raw.phase !== 'waking' || msg?.runToken !== raw.assignedStepToken) return;
      const poolLabel = String(msg?.poolLabel || '').trim();
      raw.activePoolLabel = poolLabel;
      item.detail = poolLabel ? `唤醒 ${poolLabel}` : '唤醒中…';
      raw.statusText = poolLabel
        ? `正在唤醒 ${item.email} · ${poolLabel} (${raw.currentIndex + 1}/${raw.items.length})`
        : raw.statusText;
      await pushBatchKeepAliveToAllSessions();
      return;
    }

    if (type === 'step-complete') {
      if (raw.phase !== 'waking' || msg?.runToken !== raw.assignedStepToken) return;
      if (msg?.quota) {
        try {
          updateAccountQuotaSnapshot({
            accountsFile: paths.accountsFile,
            email: item.email,
            quota: msg.quota,
          });
        } catch {}
        try {
          const trackedChanged = usageStatsManager.recordQuotaSnapshot({
            email: item.email,
            planName: msg?.profile?.planName || '',
            quota: msg.quota,
          });
          usageStatsManager.flushSync();
          if (trackedChanged) {
            void pushQuotaSummaryToAllSessions();
          }
        } catch {}
      }
      const wokenCount = Number(msg?.wokenCount || 0);
      const errors = Array.isArray(msg?.errors) ? msg.errors.filter(Boolean) : [];
      if (wokenCount > 0) {
        item.status = 'done';
        item.detail = errors.length > 0 ? `已唤醒 ${wokenCount} 组（${errors.length} 组失败）` : `已唤醒 ${wokenCount} 组`;
      } else if (errors.length > 0) {
        item.status = 'failed';
        item.detail = String(errors[0]);
      } else {
        item.status = 'skipped';
        item.detail = String(msg?.skippedReason || '已在计时中');
      }
      await pushAccountsToAllSessions();
      await advanceBatchAfterCurrentItem();
    }
  };


  const failCurrentBatchStep = async (reason = '登录态校验未通过') => {
    const raw = batchStore.getRaw();
    if (!raw.active || batchDriverInFlight || isSwitchInFlight() || raw.phase !== 'waiting_ready') {
      return false;
    }
    const item = raw.items[raw.currentIndex];
    if (!item) return false;
    item.status = 'failed';
    item.detail = String(reason || '登录态校验未通过').trim();
    await pushBatchKeepAliveToAllSessions();
    await advanceBatchAfterCurrentItem();
    return true;
  };

  return {
    pushBatchKeepAliveToSession,
    pushBatchKeepAliveToAllSessions,
    checkBatchKeepAliveTimeouts,
    handleBatchKeepAliveAction,
    failCurrentBatchStep,
    finishBatchReturnVerification,
  };
}
