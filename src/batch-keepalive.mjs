import crypto from 'node:crypto';
import {
  classifyQuotaGroupKeepAlive,
  evaluateQuotaPoolKeepAlive,
  isThirdPartyQuotaPoolKey,
} from './formatting.mjs';

export function hasPaidSubscription(account) {
  const plan = String(account?.planName || '').trim();
  if (!plan) return false;
  return !/^(?:free|standard|none)$/i.test(plan);
}

export function hasEnabledKeepAliveSwitch(keepAliveState, { includeClaude = true } = {}) {
  const pools = keepAliveState?.pools && typeof keepAliveState.pools === 'object' ? keepAliveState.pools : {};
  return Object.entries(pools).some(([poolKey, cfg]) => {
    if (!cfg?.enabled) return false;
    if (!includeClaude && isThirdPartyQuotaPoolKey(poolKey)) return false;
    return true;
  });
}

function originNeedsLiveWakeup({ liveQuota, kaState, includeClaude = true, nowMs = Date.now() } = {}) {
  const groups = Array.isArray(liveQuota?.groups) ? liveQuota.groups : null;
  if (!groups || groups.length === 0) return true;
  const pools = kaState?.pools && typeof kaState.pools === 'object' ? kaState.pools : {};
  let checkedEnabledPool = false;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const plan = classifyQuotaGroupKeepAlive(g);
    if (!plan) continue;
    if (!includeClaude && isThirdPartyQuotaPoolKey(plan.poolKey)) continue;
    const poolCfg = pools[plan.poolKey];
    if (!poolCfg?.enabled) continue;
    checkedEnabledPool = true;
    const evalRes = evaluateQuotaPoolKeepAlive({
      group: g,
      enabled: true,
      poolState: { ...poolCfg, lastTriggeredAt: 0, backoffUntil: 0, inFlight: false },
      nowMs,
    });
    if (evalRes.eligible) return true;
  }
  return !checkedEnabledPool;
}

/**
 * Plan a batch switch-and-wake queue covering subscribed accounts that have at least one
 * keep-alive switch enabled. Skips the active origin account when its live quota is already
 * counting down, randomizes non-origin accounts, and places a needing-wakeup origin last so
 * returning to origin and waking it happen in one step.
 */
export function planBatchKeepAliveRun({
  accounts = [],
  activeEmail = '',
  liveProfile = null,
  liveQuota = null,
  getKeepAliveState,
  includeClaude = true,
  nowMs = Date.now(),
} = {}) {
  const list = Array.isArray(accounts) ? accounts : [];
  const normActive = String(activeEmail || '').trim().toLowerCase();
  const originAccount =
    list.find((a) => Boolean(a?.active)) ||
    (normActive ? list.find((a) => String(a?.email || '').trim().toLowerCase() === normActive) : null) ||
    null;

  if (!originAccount) {
    return {
      ok: false,
      error: '请先等待当前账号完成快照保存再执行一键唤醒',
      originAccount: null,
      targets: [],
    };
  }

  const originTargets = [];
  const otherTargets = [];
  let paidCount = 0;
  let originSkippedAlreadyActive = false;

  for (let i = 0; i < list.length; i++) {
    const acct = list[i];
    if (!acct?.id || !acct?.email) continue;
    const isOrigin = acct.id === originAccount.id;
    const effectivePlanName =
      isOrigin && liveProfile?.planName ? liveProfile.planName : acct.planName;
    if (!hasPaidSubscription({ ...acct, planName: effectivePlanName })) {
      continue;
    }
    paidCount += 1;
    const kaState = typeof getKeepAliveState === 'function' ? getKeepAliveState(acct.email) : null;
    if (!hasEnabledKeepAliveSwitch(kaState, { includeClaude })) {
      continue;
    }
    if (
      isOrigin &&
      !originNeedsLiveWakeup({
        liveQuota: liveQuota || acct.quotaSnapshot,
        kaState,
        includeClaude,
        nowMs,
      })
    ) {
      originSkippedAlreadyActive = true;
      continue;
    }
    const target = {
      accountId: acct.id,
      email: acct.email,
      planName: effectivePlanName,
      isOrigin,
    };
    if (isOrigin) {
      originTargets.push(target);
    } else {
      otherTargets.push(target);
    }
  }

  // Randomize non-origin target order per run so cross-account batch runs don't follow a fixed sequence.
  for (let i = otherTargets.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [otherTargets[i], otherTargets[j]] = [otherTargets[j], otherTargets[i]];
  }
  // Place origin last when other targets exist so switching back to origin wakes it in one step.
  const targets = [...otherTargets, ...originTargets];
  if (targets.length === 0) {
    const error = originSkippedAlreadyActive
      ? '当前账号已在计时中，无需唤醒'
      : paidCount === 0
        ? '暂无有订阅的账号可执行唤醒（Free/无订阅账号已自动跳过）'
        : '没有已开启唤醒开关的账号，请先在对应账号中开启唤醒开关';
    return { ok: false, error, originAccount, targets: [] };
  }

  return { ok: true, error: '', originAccount, targets };
}

export function computeBatchEligibleSummary({
  accounts = [],
  activeEmail = '',
  getKeepAliveState,
  includeClaude = true,
  nowMs = Date.now(),
} = {}) {
  const list = Array.isArray(accounts) ? accounts : [];
  const normActive = String(activeEmail || '').trim().toLowerCase();
  const originAccount =
    list.find((a) => Boolean(a?.active)) ||
    (normActive ? list.find((a) => String(a?.email || '').trim().toLowerCase() === normActive) : null) ||
    null;
  let eligibleCount = 0;
  let paidCount = 0;
  let skippedFreeCount = 0;
  let originSkippedAlreadyActive = false;

  for (let i = 0; i < list.length; i++) {
    const acct = list[i];
    if (!acct?.email) continue;
    if (!hasPaidSubscription(acct)) {
      skippedFreeCount += 1;
      continue;
    }
    paidCount += 1;
    const kaState = typeof getKeepAliveState === 'function' ? getKeepAliveState(acct.email) : null;
    if (!hasEnabledKeepAliveSwitch(kaState, { includeClaude })) {
      continue;
    }
    const isOrigin = Boolean(originAccount && acct.id === originAccount.id);
    if (
      isOrigin &&
      acct.quotaSnapshot &&
      !originNeedsLiveWakeup({
        liveQuota: acct.quotaSnapshot,
        kaState,
        includeClaude,
        nowMs,
      })
    ) {
      originSkippedAlreadyActive = true;
      continue;
    }
    eligibleCount += 1;
  }

  const originExists = Boolean(originAccount);

  const note =
    eligibleCount > 0
      ? `随机顺序依次切换 ${eligibleCount} 个待唤醒订阅账号，逐一实查并唤醒后回到当前账号`
      : originSkippedAlreadyActive
        ? '当前账号已在计时中，无需唤醒'
        : paidCount === 0
          ? `暂无有订阅的账号可执行一键唤醒${skippedFreeCount > 0 ? `（已跳过 ${skippedFreeCount} 个无订阅账号）` : ''}`
          : '请先在订阅账号的配额面板中开启至少一个「唤醒」开关';

  return { eligibleCount, paidCount, skippedFreeCount, originExists, note };
}

export function createBatchKeepAliveStore() {
  const reset = () => ({
    active: false,
    visible: false,
    runId: '',
    phase: 'idle',
    originAccountId: '',
    originEmail: '',
    currentIndex: -1,
    stepSeq: 0,
    stepPhaseStartedAt: 0,
    assignedSessionId: '',
    assignedStepToken: '',
    cancelRequested: false,
    switchedAwayOnce: false,
    finishedAt: 0,
    allSucceeded: false,
    activePoolLabel: '',
    statusText: '',
    summaryText: '',
    items: [],
  });

  let state = reset();

  const getPublicState = (sessionTargetId = '') => {
    const currentItem = state.currentIndex >= 0 ? state.items[state.currentIndex] || null : null;
    return {
      active: state.active,
      visible: state.visible,
      runId: state.runId,
      phase: state.phase,
      originAccountId: state.originAccountId,
      originEmail: state.originEmail,
      currentIndex: state.currentIndex,
      stepSeq: state.stepSeq,
      finishedAt: state.finishedAt,
      allSucceeded: state.allSucceeded,
      currentTargetEmail: currentItem?.email || '',
      assignedStepToken: state.assignedStepToken,
      isAssignedExecutor: Boolean(
        state.active &&
          sessionTargetId &&
          state.assignedSessionId &&
          sessionTargetId === state.assignedSessionId
      ),
      cancelRequested: state.cancelRequested,
      activePoolLabel: state.activePoolLabel,
      statusText: state.statusText,
      summaryText: state.summaryText,
      items: state.items.map((it) => ({ ...it })),
    };
  };

  const start = ({ originAccount, targets, nowMs = Date.now() }) => {
    const list = Array.isArray(targets) ? [...targets] : [];
    state = {
      active: true,
      visible: true,
      runId: crypto.randomUUID(),
      phase: list[0]?.isOrigin ? 'waiting_ready' : 'switching',
      originAccountId: originAccount.id,
      originEmail: originAccount.email,
      currentIndex: 0,
      stepSeq: 1,
      stepPhaseStartedAt: nowMs,
      assignedSessionId: '',
      assignedStepToken: '',
      cancelRequested: false,
      switchedAwayOnce: false,
      finishedAt: 0,
      allSucceeded: false,
      activePoolLabel: '',
      statusText: list[0]?.isOrigin
        ? `准备原地唤醒 ${list[0].email}…`
        : `正在切换至 ${list[0]?.email || ''}…`,
      summaryText: '',
      items: list.map((t, idx) => ({
        accountId: t.accountId,
        email: t.email,
        planName: t.planName || '',
        isOrigin: Boolean(t.isOrigin),
        status: idx === 0 ? (t.isOrigin ? 'waiting_ready' : 'switching') : 'pending',
        detail: idx === 0 ? (t.isOrigin ? '等待配额就绪' : '正在切号重启') : '等待中',
      })),
    };
    return getPublicState();
  };

  const markCancelled = () => {
    state.active = false;
    state.phase = 'cancelled';
    state.finishedAt = Date.now();
    state.allSucceeded = false;
    state.assignedSessionId = '';
    state.assignedStepToken = '';
    state.activePoolLabel = '';
    for (let i = 0; i < state.items.length; i++) {
      const it = state.items[i];
      if (it.status === 'pending' || it.status === 'switching' || it.status === 'waiting_ready' || it.status === 'waking') {
        it.status = 'cancelled';
        it.detail = '已取消';
      }
    }
    const doneCount = state.items.filter((it) => it.status === 'done').length;
    state.statusText = '已中途停止，停留在当前账号';
    state.summaryText = `已取消（已唤醒 ${doneCount}/${state.items.length}）`;
    return getPublicState();
  };

  const markFinished = ({ failedReturnError = '', skippedReturn = false } = {}) => {
    state.active = false;
    state.finishedAt = Date.now();
    state.assignedSessionId = '';
    state.assignedStepToken = '';
    state.activePoolLabel = '';
    const doneCount = state.items.filter((it) => it.status === 'done').length;
    const failCount = state.items.filter((it) => it.status === 'failed').length;
    const skipCount = state.items.filter((it) => it.status === 'skipped').length;
    state.allSucceeded = !failedReturnError && failCount === 0;
    if (failedReturnError) {
      state.phase = 'failed';
      state.statusText = `唤醒结束，但切回原账号失败：${failedReturnError}`;
    } else {
      state.phase = 'done';
      if (failCount > 0) {
        state.statusText = skippedReturn
          ? `已完成（${failCount} 个失败），当前处于原账号 ${state.originEmail}`
          : `已切回起始账号 ${state.originEmail}（${failCount} 个失败）`;
      } else {
        state.statusText = skippedReturn
          ? `已完成，当前处于原账号 ${state.originEmail}`
          : `已全部完成并切回起始账号 ${state.originEmail}`;
      }
    }
    const parts = [`已唤醒 ${doneCount} 个`];
    if (skipCount > 0) parts.push(`跳过 ${skipCount} 个`);
    if (failCount > 0) parts.push(`失败 ${failCount} 个`);
    state.summaryText = parts.join(' · ');
    return getPublicState();
  };

  return {
    getRaw: () => state,
    getPublicState,
    start,
    markCancelled,
    markFinished,
    dismiss: () => {
      if (state.active) return getPublicState();
      state = reset();
      return getPublicState();
    },
  };
}
