import {
  state,
} from './runtime.js';

// 提及菜单（@）：复用官方 showItemsInline + getInstantItems 内联机制，
// 仅负责将「对话」分类设为内联、维护共享 TTL 缓存并把对话置顶到 Browse 之前
const MAX_INLINE_EMPTY_CONVS = 15;
const MAX_INLINE_SEARCH_CONVS = 10;
const MENTION_CONV_CACHE_TTL_MS = 60_000;

function isInlineConvOption(opt) {
  return Boolean(opt && !opt.isCategoryOption && opt.item?.scopeItem?.case === 'conversation');
}

function getCachedMentionConvs() {
  if (!Array.isArray(state.mentionConvCache) || state.mentionConvCache.length === 0) return [];
  if (state.hiddenKeepAliveCids.size === 0) return state.mentionConvCache;
  return state.mentionConvCache.filter((item) => {
    const cid = String(item?.item?.scopeItem?.value?.id || '').trim().toLowerCase();
    return !cid || !state.hiddenKeepAliveCids.has(cid);
  });
}

function refreshSharedMentionConvCache(convCat, { force = false } = {}) {
  if (!convCat || typeof convCat.fetchOptions !== 'function') {
    return Promise.resolve(state.mentionConvCache);
  }
  if (
    !force &&
    state.mentionConvCache.length > 0 &&
    Date.now() - state.mentionConvCacheAt < MENTION_CONV_CACHE_TTL_MS
  ) {
    return Promise.resolve(state.mentionConvCache);
  }
  if (state.mentionConvCachePromise) return state.mentionConvCachePromise;
  state.mentionConvCachePromise = Promise.resolve(convCat.fetchOptions())
    .then((opts) => {
      if (Array.isArray(opts)) {
        state.mentionConvCache = opts;
        state.mentionConvCacheAt = Date.now();
      }
      return state.mentionConvCache;
    })
    .catch(() => state.mentionConvCache)
    .finally(() => {
      state.mentionConvCachePromise = null;
    });
  return state.mentionConvCachePromise;
}

function ensureInlineConvCategory(origGetInstantState) {
  try {
    const cats = origGetInstantState('')?.visibleCategories;
    if (Array.isArray(cats)) {
      for (let i = 0; i < cats.length; i++) {
        const cat = cats[i];
        if (cat && (cat.trigger === 'conversation' || cat.item?.scopeItem?.case === 'conversation')) {
          cat.showItemsInline = true;
          cat.getInstantItems = getCachedMentionConvs;
          state.mentionConvCat = cat;
          return cat;
        }
      }
    }
  } catch {}
  return state.mentionConvCat;
}

function splitInlineConvs(list, query) {
  const limit = String(query || '').length === 0 ? MAX_INLINE_EMPTY_CONVS : MAX_INLINE_SEARCH_CONVS;
  const convs = [];
  const rest = [];
  if (!Array.isArray(list)) return { convs, rest };
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item) continue;
    if (isInlineConvOption(item)) {
      if (convs.length < limit) {
        item.isInlineOption = true;
        item.sectionHeader = convs.length === 0 ? 'Conversations' : undefined;
        convs.push(item);
      }
    } else {
      rest.push(item);
    }
  }
  return { convs, rest };
}

function promoteInlineConvs(list, query) {
  const { convs, rest } = splitInlineConvs(list, query);
  if (convs.length === 0) return list;
  if (rest.length > 0 && rest[0].isCategoryOption && !rest[0].sectionHeader) {
    rest[0].sectionHeader = 'Browse';
  }
  return [...convs, ...rest];
}

function patchMentionProviderInstance(provider) {
  if (!provider || typeof provider.getInstantState !== 'function' || typeof provider.getOptions !== 'function') {
    return;
  }
  if (provider.__aqMentionPatched) {
    if (state.mentionConvCat) void refreshSharedMentionConvCache(state.mentionConvCat);
    return;
  }

  const origGetInstantState = provider.getInstantState.bind(provider);
  const origGetOptions = provider.getOptions.bind(provider);
  const emitter = provider.emitter;
  const origFire = emitter && typeof emitter.fire === 'function' ? emitter.fire.bind(emitter) : null;
  let lastQuery = '';

  const initialCat = ensureInlineConvCategory(origGetInstantState);
  if (initialCat) void refreshSharedMentionConvCache(initialCat);

  const isCategoryTriggered = (qStr) => {
    try {
      return (origGetInstantState(qStr)?.triggeredCategory ?? null) !== null;
    } catch {
      return false;
    }
  };

  provider.getInstantState = function (query) {
    const qStr = String(query ?? '');
    lastQuery = qStr;
    const convCat = ensureInlineConvCategory(origGetInstantState);
    if (convCat) void refreshSharedMentionConvCache(convCat);
    const base = origGetInstantState(qStr);
    if (!base || base.triggeredCategory !== null) return base;

    const { convs, rest: otherInline } = splitInlineConvs(base.inlineItems, qStr);
    const cats = Array.isArray(base.visibleCategories) ? base.visibleCategories : [];
    if (convs.length > 0 && cats.length > 0 && cats[0].isCategoryOption && !cats[0].sectionHeader) {
      cats[0].sectionHeader = 'Browse';
    }
    // inlineItems 保持为数组，保证原生 BIb 切换输入时干净替换上一轮 isInlineOption 对话项
    return {
      ...base,
      visibleCategories: convs.length > 0 ? [...convs, ...cats] : cats,
      inlineItems: otherInline,
    };
  };

  if (origFire) {
    emitter.fire = function (ev) {
      if (ev?.replace && Array.isArray(ev.additionalResults) && !isCategoryTriggered(lastQuery)) {
        ev = { ...ev, additionalResults: promoteInlineConvs(ev.additionalResults, lastQuery) };
      }
      return origFire(ev);
    };
  }

  provider.getOptions = async function (req) {
    const qStr = String(req?.query ?? '');
    lastQuery = qStr;
    const convCat = ensureInlineConvCategory(origGetInstantState);
    if (convCat) {
      if (qStr.length === 0 || state.mentionConvCache.length === 0) {
        await refreshSharedMentionConvCache(convCat, { force: qStr.length === 0 });
      } else {
        void refreshSharedMentionConvCache(convCat);
      }
    }
    const res = await origGetOptions(req);
    return isCategoryTriggered(qStr) ? res : promoteInlineConvs(res, qStr);
  };

  try {
    Object.defineProperties(provider, {
      __aqMentionPatched: { value: true, configurable: true },
      __aqMentionRestore: {
        value: () => {
          try {
            delete provider.getInstantState;
            delete provider.getOptions;
            if (emitter && origFire) emitter.fire = origFire;
            delete provider.__aqMentionPatched;
            delete provider.__aqMentionRestore;
          } catch {}
        },
        configurable: true,
      },
    });
  } catch {}
}

export function forEachLiveMentionProvider(fn) {
  const editors = document.querySelectorAll('[data-lexical-editor="true"]');
  for (let i = 0; i < editors.length; i++) {
    const editorEl = editors[i];
    const fKey = Object.keys(editorEl).find((k) => k.startsWith('__reactFiber'));
    let f = fKey ? editorEl[fKey] : null;
    for (let depth = 0; depth < 25 && f; depth++) {
      let sib = f.child;
      while (sib) {
        const prov = sib.memoizedProps?.provider;
        if (prov && typeof prov.getInstantState === 'function' && typeof prov.getOptions === 'function') {
          fn(prov);
        }
        sib = sib.sibling;
      }
      f = f.return;
    }
  }
}

export function ensureMentionProvidersPatched() {
  if (state.disposed) return;
  forEachLiveMentionProvider(patchMentionProviderInstance);
}
