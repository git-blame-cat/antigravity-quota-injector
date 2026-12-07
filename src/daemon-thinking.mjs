import crypto from 'node:crypto';

import {
  extractLatestTurnThinking,
  getDbSignature,
  resolveConversationDbPath,
} from './proto-metrics.mjs';
import { normalizeThinkingTranslateSource } from './thinking-translator.mjs';

const UUID_RE = /^[0-9a-f-]{36}$/i;

/**
 * 思维链实时翻译 RPC 处理器：合并页面实时 DOM 片段与 SQLite 对话库内容，带 DB 签名缓存与去重推送
 */
export function createDaemonThinkingHandler({ conversationsDir, thinkingTranslator, ipc }) {
  const thinkingDbCache = new Map();

  const readCachedTurnThinking = (dbPath) => {
    if (!dbPath) return { found: false, thinkingCount: 0 };
    const sig = getDbSignature(dbPath);
    if (!sig) return { found: false, thinkingCount: 0 };
    const hit = thinkingDbCache.get(dbPath);
    if (hit && hit.sig === sig) return hit.result;
    const result = extractLatestTurnThinking(dbPath);
    if (!result.transientError) {
      if (thinkingDbCache.size >= 16 && !thinkingDbCache.has(dbPath)) {
        const oldest = thinkingDbCache.keys().next().value;
        if (oldest) thinkingDbCache.delete(oldest);
      }
      thinkingDbCache.set(dbPath, { sig, result });
    }
    return result;
  };

  const pushThinkingResultToSession = (session, payload) =>
    ipc.push(session, 'thinkingTranslate', payload);

  return async function handleThinkingAction(session, msg) {
    if (!session) return;
    const type = String(msg?.type || '');
    if (type === 'close') {
      session.latestThinkingReqId = '';
      session.lastThinkingPushSig = '';
      session.lastOriginalPushSig = '';
      return;
    }

    if (type !== 'translate') return;
    const requestId = String(msg?.requestId || '').trim();
    const rawCid = String(msg?.cascadeId || session.activeCascadeId || '').trim();
    const cascadeId = UUID_RE.test(rawCid) ? rawCid : '';
    if (!requestId || !cascadeId) return;
    session.latestThinkingReqId = requestId;

    const clientInfo = msg?.clientThinking && typeof msg.clientThinking === 'object' ? msg.clientThinking : null;
    let clientText = '';
    let clientCacheMiss = false;
    let clientStepIdx = Number.isInteger(clientInfo?.stepIdx) ? clientInfo.stepIdx : -1;
    let clientCount =
      Number.isInteger(clientInfo?.thinkingCount) && clientInfo.thinkingCount > 0
        ? clientInfo.thinkingCount
        : 0;

    if (clientInfo?.sameSig) {
      if (
        session.lastClientThinking?.cascadeId === cascadeId &&
        session.lastClientThinking.sig === String(clientInfo.sameSig)
      ) {
        clientText = session.lastClientThinking.text;
        if (clientStepIdx < 0) clientStepIdx = session.lastClientThinking.stepIdx;
        if (clientCount <= 0) clientCount = session.lastClientThinking.thinkingCount;
      } else {
        clientCacheMiss = true;
      }
    } else if (typeof clientInfo?.text === 'string' && clientInfo.text.trim()) {
      clientText = clientInfo.text.trim();
      session.lastClientThinking = {
        cascadeId,
        sig: String(clientInfo.sig || ''),
        text: clientText,
        stepIdx: clientStepIdx,
        thinkingCount: clientCount,
      };
    }

    const dbPath = resolveConversationDbPath(cascadeId, conversationsDir);
    const dbThinking = readCachedTurnThinking(dbPath);
    const turnStartIdx = Number.isInteger(dbThinking.turnStartStepIdx) ? dbThinking.turnStartStepIdx : -1;
    const validClientText =
      turnStartIdx >= 0 && clientStepIdx >= 0 && clientStepIdx <= turnStartIdx ? '' : clientText;

    let rawSource = '';
    let stepIdx = -1;
    let thinkingCount = 0;

    if (dbThinking.found && validClientText) {
      if (
        clientStepIdx > dbThinking.stepIdx ||
        (clientStepIdx === dbThinking.stepIdx && validClientText.length >= dbThinking.text.length) ||
        (clientStepIdx < 0 && clientCount > dbThinking.thinkingCount)
      ) {
        rawSource = validClientText;
        stepIdx = clientStepIdx >= 0 ? clientStepIdx : dbThinking.stepIdx;
        thinkingCount = Math.max(clientCount, dbThinking.thinkingCount);
      } else {
        rawSource = dbThinking.text;
        stepIdx = dbThinking.stepIdx;
        thinkingCount = Math.max(dbThinking.thinkingCount, clientCount);
      }
    } else if (validClientText) {
      rawSource = validClientText;
      stepIdx = clientStepIdx;
      thinkingCount = clientCount || 1;
    } else if (dbThinking.found) {
      rawSource = dbThinking.text;
      stepIdx = dbThinking.stepIdx;
      thinkingCount = dbThinking.thinkingCount;
    }

    const extraClientFlags = clientCacheMiss ? { resetClientSig: true } : {};

    if (!rawSource) {
      session.lastThinkingPushSig = '';
      session.lastOriginalPushSig = '';
      await pushThinkingResultToSession(session, {
        requestId,
        cascadeId,
        ok: false,
        empty: true,
        error: '当前轮次暂未生成思考内容，正在等待实时刷新…',
        ...extraClientFlags,
      });
      return;
    }

    const sourcePref = normalizeThinkingTranslateSource(msg?.source);
    const onlyOriginal = Boolean(msg?.onlyOriginal);
    const prep = thinkingTranslator.getEffectiveKey(rawSource, { source: sourcePref });
    const origSig = `${cascadeId}|orig:${crypto.createHash('sha256').update(prep.text).digest('hex')}`;

    if (onlyOriginal) {
      if (!msg?.force && session.lastOriginalPushSig === origSig) {
        await pushThinkingResultToSession(session, {
          requestId,
          cascadeId,
          ok: true,
          onlyOriginal: true,
          unchanged: true,
          stepIdx,
          thinkingCount,
          ...extraClientFlags,
        });
        return;
      }
      session.lastOriginalPushSig = origSig;
      await pushThinkingResultToSession(session, {
        requestId,
        cascadeId,
        ok: true,
        onlyOriginal: true,
        stepIdx,
        thinkingCount,
        sourceText: prep.text,
        hasOriginal: true,
        ...extraClientFlags,
      });
      return;
    }

    const pushSig = `${cascadeId}|${prep.effectiveKey}`;
    if (!msg?.force && session.lastThinkingPushSig === pushSig) {
      await pushThinkingResultToSession(session, {
        requestId,
        cascadeId,
        ok: true,
        unchanged: true,
        stepIdx,
        thinkingCount,
        ...extraClientFlags,
      });
      return;
    }

    try {
      const res = await thinkingTranslator.translate(rawSource, { source: sourcePref });
      if (session.latestThinkingReqId !== requestId) return;
      session.lastThinkingPushSig = `${cascadeId}|${res.effectiveKey || prep.effectiveKey}`;
      session.lastOriginalPushSig =
        res.sourceText === prep.text
          ? origSig
          : `${cascadeId}|orig:${crypto.createHash('sha256').update(res.sourceText).digest('hex')}`;
      await pushThinkingResultToSession(session, {
        requestId,
        cascadeId,
        ok: true,
        stepIdx,
        thinkingCount,
        sourcePref,
        sourceText: res.sourceText,
        translatedText: res.translatedText,
        hasOriginal: res.sourceText !== res.translatedText,
        provider: res.provider,
        providerLabel: res.providerLabel,
        ...extraClientFlags,
      });
    } catch (err) {
      if (session.latestThinkingReqId !== requestId) return;
      await pushThinkingResultToSession(session, {
        requestId,
        cascadeId,
        ok: false,
        stepIdx,
        thinkingCount,
        sourceText: prep.text,
        hasOriginal: Boolean(prep.text),
        error: String(err?.message || '翻译请求失败'),
        ...extraClientFlags,
      });
    }
  };
}
