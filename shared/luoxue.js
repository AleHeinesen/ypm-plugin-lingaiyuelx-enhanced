// 洛雪音源（lx-music）运行时。
//
// 洛雪音源是一份依赖 globalThis.lx 的脚本：它注册 request 回调，收到
// { action: 'musicUrl', source, info } 时返回音频地址。QQ 音乐/网易云的
// 灰歌可以交给它去别的平台找。
//
// QuickJS 支持 eval / new Function / 异步函数（已实测），所以能在插件里跑。
// 但脚本是用户导入的，必须隔离：只暴露最小 lx 接口，不传 host。
import { fail } from '../providers/qq/client.js';
import { t } from '../shared/i18n.js';
import { scoped } from './storage.js';
import { findId } from './searchid.js';
import { cappedTimeoutMs, pushAmbientDeadline, popAmbientDeadline } from './deadline.js';
import { unmaskText, unwrapMaskedUrl } from './unmask.js';
import { createBackendManager, formatFailureTraceSummary } from './lx-backends.js';
import { cleanErrorText } from './error-text.js';
import { sourceHitQualityText } from './quality-labels.js';
import {
  computeNativePhaseDeadline, hasCrossFallbackBudget, isCrossPlatformSupported,
  platformLabel as crossPlatformLabel, resolveCrossSourceFallback, scriptPlatformsFor,
  CROSS_FALLBACK_RESERVE_MS, crossPlatformNoticePrefix,
} from './lx-cross-source.js';
import {
  currentNoticeMode, noticeSeen, clearPendingNotice, deferNotice, showLiveNotice, sameNoticeTrack,
} from './notice.js';
import {
  audioTotalBytes, detectTrialUrl, parseAudioDuration, evaluatePlaybackClip,
  evaluateAudioQuality, qualityRank, qualityLabel, QUALITY_ORDER, PROCESSED_QUALITIES, formatAudioSpec,
  normalizeCoreQuality, normalizeQualityMode, qualityModeFloor, CORE_QUALITIES,
} from './audio-probe.js';

import { getAsyncLocalStorage, setAsyncLocalStorageForTest } from './async-context.js';
import { getVmModule, ensureNodeVm, getNodeCrypto, ensureNodeCrypto, setNodeCryptoForTest } from './realm-context.js';
import { getHost, captureHostForIsolation } from './host-context.js';
import { downloadRemoteText, MAX_REMOTE_SCRIPT_BYTES } from './url-safety.js';

// Node 环境动态取得独立 realm（node:vm）；QuickJS 等无 node:vm 宿主保持 null，走 fail-closed 隔离。
await ensureNodeVm();
// Node 环境注入安全随机源（node:crypto）；缺失时 sandbox crypto 显式失败，不降级 Math.random。
await ensureNodeCrypto();
/** 仅用于测试注入/模拟安全随机源。 */
export { setNodeCryptoForTest };

// 异步调用上下文：用于同步调用栈内识别当前 handler job；无 ALS 的异步续体不依赖全局
// “单拍 held”猜测旧 job，而是由每代脚本独立的 lx 宿主隔离（旧 job 被放弃时整代宿主退役，
// 其捕获的 lx.request 永久返回 REQUEST_ABANDONED；后续新 job 使用重新执行脚本得到的新代宿主）。
const fallbackInvocationStack = [];
function runWithJobInvocation(job, fn) {
  const storage = getAsyncLocalStorage();
  if (storage) return storage.run(job, fn);
  if (!job) return fn();
  fallbackInvocationStack.push(job);
  try { return fn(); } finally { fallbackInvocationStack.pop(); }
}
function currentJobInvocation() {
  const storage = getAsyncLocalStorage();
  if (storage) {
    try { return storage.getStore() || null; } catch (_) { return null; }
  }
  return fallbackInvocationStack.length ? fallbackInvocationStack[fallbackInvocationStack.length - 1] : null;
}
function captureJobInvocation() {
  const storage = getAsyncLocalStorage();
  if (storage) {
    try { return storage.getStore() || (fallbackInvocationStack.length ? fallbackInvocationStack[fallbackInvocationStack.length - 1] : null); } catch (_) { return null; }
  }
  return fallbackInvocationStack.length ? fallbackInvocationStack[fallbackInvocationStack.length - 1] : null;
}
/** 仅用于测试模拟无 ALS 环境（Node 18/QuickJS 回退路径）。 */
export function setJobInvocationStorageForTest(storage) {
  setAsyncLocalStorageForTest(storage);
}

/** 同时运行的音源上限，避免用户导入太多把内存吃满 */
const MAX_SCRIPTS = 50;
/** 单次取址超时（毫秒）；慢但会成功的源实测需 ~8s，放宽到 9s（仍受总 deadline 限制），避免 5s 截断慢成功 */
const TIMEOUT = 9000;
const PLAYER_SOURCE_TIMEOUT = 3000;
const PLAYER_MULTIBACKEND_TIMEOUT = 5500;
/** 播放器运行时滑动并发池上限：空出槽位立即补位，不再被慢源卡批次 */
const PLAYER_POOL_CONCURRENCY = 4;
/** 运行期动态路由学习表（永久持久化在统一缓存目录 route-learning.json，不按时间过期，仅随用户清理缓存清空） */
const ROUTE_LEARNING_FILE = 'route-learning.json';
const LEGACY_ROUTE_LEARNING_FILE = 'luoxue/route-learning.json';
const LEGACY_RUNTIME_STATS_KEY = 'runtimeRouteStats';
const TRACK_WINNER_LIMIT = 20000;
const RUNTIME_COOLDOWN_MS = 3 * 60 * 1000;
const RUNTIME_MAX_COOLDOWN_MS = 10 * 60 * 1000;
const RUNTIME_DEMOTE_MS = 5 * 60 * 1000;
const runtimeRouteStats = new Map();
const trackRouteWinners = new Map();
let runtimeStatsLoaded = false;

function runtimeRouteKey(scriptName, source, tier) {
  return `${String(scriptName || '')}\u0000${String(source || '')}\u0000${String(tier || '')}`;
}

function trackRouteKey(source, trackId, tier) {
  const id = String(trackId || '').trim();
  if (!id) return '';
  return `${String(source || '')}\u0000${id}\u0000${String(tier || '')}`;
}

function cacheStoreApi() {
  const host = getHost();
  if (typeof host !== 'undefined' && host && host.cache &&
    typeof host.cache.readText === 'function' && typeof host.cache.write === 'function') {
    return host.cache;
  }
  return null;
}

function readCachedText(cacheName, legacyFileName) {
  const cache = cacheStoreApi();
  if (cache) {
    try {
      const raw = cache.readText(cacheName);
      if (raw && raw.trim()) return { raw, migratedFromLegacyFile: false };
    } catch (_) { /* 忽略 */ }
    if (legacyFileName) {
      const files = filesApi();
      if (files) {
        try {
          const legacyRaw = files.readText(legacyFileName);
          if (legacyRaw && legacyRaw.trim()) return { raw: legacyRaw, migratedFromLegacyFile: true };
        } catch (_) { /* 忽略 */ }
      }
    }
    return { raw: '', migratedFromLegacyFile: false };
  }
  const files = filesApi();
  if (!files) return { raw: '', migratedFromLegacyFile: false };
  try {
    return { raw: files.readText(legacyFileName || cacheName) || '', migratedFromLegacyFile: false };
  } catch (_) {
    return { raw: '', migratedFromLegacyFile: false };
  }
}

function writeCachedText(cacheName, legacyFileName, text) {
  const cache = cacheStoreApi();
  if (cache) {
    cache.write(cacheName, text);
    return;
  }
  const files = filesApi();
  if (files) files.write(legacyFileName || cacheName, text);
}

function removeCachedText(cacheName, legacyFileName) {
  const cache = cacheStoreApi();
  if (cache && typeof cache.remove === 'function') {
    try { cache.remove(cacheName); } catch (_) { /* 忽略 */ }
  }
  const files = filesApi();
  if (files && legacyFileName) {
    try {
      if (typeof files.remove === 'function') files.remove(legacyFileName);
      else if (!cache) files.write(legacyFileName, '');
    } catch (_) { /* 忽略 */ }
  }
}

function hydrateRuntimeRouteStats(now = Date.now()) {
  if (runtimeStatsLoaded) return;
  runtimeStatsLoaded = true;
  let parsed = null;
  let migratedLegacy = false;
  let migratedLegacyFile = false;
  try {
    const { raw, migratedFromLegacyFile } = readCachedText(ROUTE_LEARNING_FILE, LEGACY_ROUTE_LEARNING_FILE);
    if (raw && raw.trim()) {
      parsed = JSON.parse(raw);
      migratedLegacyFile = migratedFromLegacyFile;
    }
  } catch (_) { /* 缓存损坏时按空表处理 */ }
  if (!parsed || typeof parsed !== 'object') {
    try {
      const legacy = store.get(LEGACY_RUNTIME_STATS_KEY);
      if (legacy && typeof legacy === 'object') {
        parsed = { version: 1, sources: legacy, tracks: {} };
        migratedLegacy = true;
      }
    } catch (_) { /* 忽略旧缓存异常 */ }
  }
  if (!parsed || typeof parsed !== 'object') return;
  const savedSources = parsed.sources && typeof parsed.sources === 'object' ? parsed.sources : {};
  for (const [key, value] of Object.entries(savedSources)) {
    if (!value || typeof value !== 'object') continue;
    const lastHitAt = Number(value.lastHitAt) || 0;
    const hitCount = Math.max(lastHitAt > 0 ? 1 : 0, Number(value.hitCount) || 0);
    const cooldownUntil = Math.min(Number(value.cooldownUntil) || 0, now + RUNTIME_MAX_COOLDOWN_MS);
    const demoteUntil = Math.min(Number(value.demoteUntil) || 0, now + RUNTIME_DEMOTE_MS);
    const lastElapsedMs = Math.max(1, Number(value.lastElapsedMs) || 1);
    const avgElapsedMs = Math.max(1, Number(value.avgElapsedMs) || lastElapsedMs);
    // Learned winners (hitCount > 0) are retained permanently without time expiry.
    if (hitCount <= 0 && cooldownUntil <= now && demoteUntil <= now) continue;
    runtimeRouteStats.set(key, {
      lastHitAt,
      hitCount,
      lastElapsedMs,
      avgElapsedMs,
      failStreak: cooldownUntil > now ? Math.max(0, Number(value.failStreak) || 0) : 0,
      belowStreak: demoteUntil > now ? Math.max(0, Number(value.belowStreak) || 0) : 0,
      cooldownUntil: cooldownUntil > now ? cooldownUntil : 0,
      demoteUntil: demoteUntil > now ? demoteUntil : 0,
    });
  }
  const savedTracks = parsed.tracks && typeof parsed.tracks === 'object' ? parsed.tracks : {};
  for (const [key, value] of Object.entries(savedTracks)) {
    if (!value || typeof value !== 'object' || !value.from) continue;
    trackRouteWinners.set(key, {
      from: String(value.from),
      at: Number(value.at) || 0,
      elapsedMs: Math.max(1, Number(value.elapsedMs) || 1),
    });
  }
  if (migratedLegacy || migratedLegacyFile) {
    persistRuntimeRouteStats(now);
    if (migratedLegacy) {
      try { store.remove(LEGACY_RUNTIME_STATS_KEY); } catch (_) { /* 忽略 */ }
    }
    if (migratedLegacyFile) {
      try {
        const files = filesApi();
        if (files && typeof files.remove === 'function') files.remove(LEGACY_ROUTE_LEARNING_FILE);
      } catch (_) { /* 忽略 */ }
    }
  }
}

function persistRuntimeRouteStats(now = Date.now()) {
  try {
    const sourcesOut = {};
    for (const [key, stat] of runtimeRouteStats.entries()) {
      const hasWins = (Number(stat.hitCount) || 0) > 0 || (Number(stat.lastHitAt) || 0) > 0;
      const cooled = stat.cooldownUntil > now;
      const demoted = stat.demoteUntil > now;
      if (!hasWins && !cooled && !demoted) {
        runtimeRouteStats.delete(key);
        continue;
      }
      sourcesOut[key] = stat;
    }
    while (trackRouteWinners.size > TRACK_WINNER_LIMIT) {
      const oldest = trackRouteWinners.keys().next().value;
      trackRouteWinners.delete(oldest);
    }
    const tracksOut = {};
    for (const [key, value] of trackRouteWinners.entries()) tracksOut[key] = value;
    const payload = JSON.stringify({ version: 1, sources: sourcesOut, tracks: tracksOut });
    if (cacheStoreApi() || filesApi()) {
      writeCachedText(ROUTE_LEARNING_FILE, LEGACY_ROUTE_LEARNING_FILE, payload);
    } else {
      store.set(LEGACY_RUNTIME_STATS_KEY, sourcesOut);
    }
  } catch (_) { /* 忽略持久化写入失败 */ }
}

export function clearRuntimeRouteCache() {
  runtimeRouteStats.clear();
  trackRouteWinners.clear();
  runtimeStatsLoaded = true;
  removeCachedText(ROUTE_LEARNING_FILE, LEGACY_ROUTE_LEARNING_FILE);
  try { store.remove(LEGACY_RUNTIME_STATS_KEY); } catch (_) { /* 忽略 */ }
}

export function resetRuntimeRouteStats() {
  clearRuntimeRouteCache();
}

export function reloadRuntimeRouteStatsForTest() {
  runtimeRouteStats.clear();
  trackRouteWinners.clear();
  runtimeStatsLoaded = false;
}

/**
 * Hard transport/infrastructure failures (timeout, TLS/x509 cert errors, DNS lookup failure,
 * connection refused/reset/EOF, HTTP 5xx, upstream outage) should cool down on the first hit.
 * Per-song misses (track not found / 404 / 25s preview) still require consecutive failures.
 */
export function isHardRuntimeError(message) {
  const text = String(message || '');
  if (!text) return false;
  return /超时|timed?\s*out|aborted|x509|certificate|tls:|ssl|no such host|enotfound|eai_again|dns|connection refused|econnrefused|econnreset|ehostunreach|enetunreach|broken pipe|socket hang up|\beof\b|fetch failed|http\s*50[0234]|状态\s*50[0234]|上游服务异常|网络请求失败/i.test(text);
}

function recordRuntimeHit(scriptName, source, tier, elapsedMs, trackId = '') {
  const now = Date.now();
  hydrateRuntimeRouteStats(now);
  const key = runtimeRouteKey(scriptName, source, tier);
  const prev = runtimeRouteStats.get(key) || {};
  const elapsed = Math.max(1, Number(elapsedMs) || 1);
  const prevAvg = Number(prev.avgElapsedMs) || 0;
  const avgElapsedMs = prevAvg > 0 ? Math.round(prevAvg * 0.6 + elapsed * 0.4) : elapsed;
  runtimeRouteStats.set(key, {
    ...prev,
    lastHitAt: now,
    hitCount: (Number(prev.hitCount) || 0) + 1,
    lastElapsedMs: elapsed,
    avgElapsedMs,
    failStreak: 0,
    belowStreak: 0,
    cooldownUntil: 0,
    demoteUntil: 0,
  });
  const tKey = trackRouteKey(source, trackId, tier);
  if (tKey) {
    trackRouteWinners.delete(tKey);
    trackRouteWinners.set(tKey, { from: String(scriptName || ''), at: now, elapsedMs: elapsed });
  }
  persistRuntimeRouteStats(now);
}

function recordRuntimeFailure(scriptName, source, tier, { isHard = false, isBelow = false } = {}) {
  const now = Date.now();
  hydrateRuntimeRouteStats(now);
  const key = runtimeRouteKey(scriptName, source, tier);
  const prev = runtimeRouteStats.get(key) || {};
  if (isBelow) {
    const belowStreak = (prev.belowStreak || 0) + 1;
    runtimeRouteStats.set(key, {
      ...prev,
      belowStreak,
      demoteUntil: belowStreak >= 2 ? now + RUNTIME_DEMOTE_MS : (prev.demoteUntil || 0),
    });
    if (belowStreak >= 2) persistRuntimeRouteStats(now);
    return;
  }
  const failStreak = (prev.failStreak || 0) + 1;
  const shouldCool = isHard || failStreak >= 2;
  const backoff = Math.min(RUNTIME_MAX_COOLDOWN_MS, RUNTIME_COOLDOWN_MS * Math.pow(2, Math.max(0, failStreak - 1)));
  runtimeRouteStats.set(key, {
    ...prev,
    failStreak,
    cooldownUntil: shouldCool ? now + backoff : (prev.cooldownUntil || 0),
  });
  if (shouldCool) persistRuntimeRouteStats(now);
}

/**
 * Prioritize candidates using permanently persisted route learning (no time expiry on winners):
 * 0) Exact per-track winner for (source, trackId, tier) pinned #1 unless currently cooled.
 * 1) Permanently learned winning sources for (source, tier), fastest EWMA latency first.
 * 2) Unproven sources in their original routing-table order.
 * 3) Demoted sources (repeatedly returned lower bitrate than requested).
 * 4) Cooled sources (hard errors or consecutive failures) skipped unless all sources are cooled.
 */
export function prioritizeRuntimeEntries(entries, source, tier, { playerRuntime = true, trackId = '', now = Date.now() } = {}) {
  if (!playerRuntime || !Array.isArray(entries) || entries.length <= 1) {
    return { active: Array.isArray(entries) ? entries : [], cooled: [], hasRecentWinner: false };
  }
  hydrateRuntimeRouteStats(now);
  const tKey = trackRouteKey(source, trackId, tier);
  const trackHint = tKey ? trackRouteWinners.get(tKey) : null;
  const pinnedName = trackHint?.from || '';
  let pinnedEntry = null;
  const learnedWinners = [];
  const normal = [];
  const demoted = [];
  const cooled = [];
  for (const entry of entries) {
    const name = entry?.script?.name || '';
    const stat = runtimeRouteStats.get(runtimeRouteKey(name, source, tier));
    if (stat && stat.cooldownUntil > now) {
      cooled.push({ entry, until: stat.cooldownUntil });
      continue;
    }
    if (pinnedName && name === pinnedName && !pinnedEntry) {
      pinnedEntry = entry;
      continue;
    }
    if (stat && stat.demoteUntil > now) {
      demoted.push(entry);
      continue;
    }
    if (stat && ((Number(stat.hitCount) || 0) > 0 || (Number(stat.lastHitAt) || 0) > 0)) {
      learnedWinners.push({
        entry,
        elapsed: Number(stat.avgElapsedMs) || Number(stat.lastElapsedMs) || 99999,
        hitAt: Number(stat.lastHitAt) || 0,
      });
      continue;
    }
    normal.push(entry);
  }
  learnedWinners.sort((a, b) => (a.elapsed - b.elapsed) || (b.hitAt - a.hitAt));
  const active = [
    ...(pinnedEntry ? [pinnedEntry] : []),
    ...learnedWinners.map((x) => x.entry),
    ...normal,
    ...demoted,
  ];
  if (!active.length && cooled.length) {
    // Fail-safe: if every source is cooled, retry oldest-cooled first rather than returning empty.
    cooled.sort((a, b) => a.until - b.until);
    return { active: cooled.map((x) => x.entry), cooled: [], hasRecentWinner: false };
  }
  return {
    active,
    cooled: cooled.map((x) => x.entry),
    hasRecentWinner: Boolean(pinnedEntry) || learnedWinners.length > 0,
  };
}
let scriptAttemptTimeoutMs = TIMEOUT;
/** 内部/测试可配置单次脚本尝试超时；不传/非法值恢复默认 TIMEOUT */
export function setScriptTimeoutForTest(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) scriptAttemptTimeoutMs = TIMEOUT;
  else scriptAttemptTimeoutMs = Math.max(10, Math.round(value));
  return scriptAttemptTimeoutMs;
}
/** 同源串行 handler 看门狗默认窗口：宿主超时 + 2s 余量，兜底脚本 handler 永不 settle */
const DEFAULT_HANDLER_WATCHDOG_MS = TIMEOUT + 2000;
let handlerWatchdogMs = DEFAULT_HANDLER_WATCHDOG_MS;
/** 内部/测试可配置看门狗窗口；不传/非法值恢复默认 TIMEOUT+2000ms */
export function setHandlerWatchdogMsForTest(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) handlerWatchdogMs = DEFAULT_HANDLER_WATCHDOG_MS;
  else handlerWatchdogMs = Math.max(10, Math.round(value));
  return handlerWatchdogMs;
}
/** 等脚本异步上报 inited 的上限（毫秒）。同步上报的脚本不受影响 */
const INITED_WAIT = 2000;
/** 动态探测等异步 inited 的上限（毫秒）：与正式导入的 INITED_WAIT 一致，避免慢初始化源被误拒 */
const PROBE_WAIT = INITED_WAIT;
/** 音源脚本长度与体积门槛（与控制台订阅拉取一致，统一 4 MB 上限） */
const MIN_SCRIPT_LENGTH = 80;
const MAX_SCRIPT_SIZE = 4 * 1024 * 1024;
/** 播放前对返回地址做 Range 试播校验的超时（毫秒） */
const PREFLIGHT_TIMEOUT = 2500;
/** 单次回落取址 + 试播的总预算（毫秒）；QQ 可用源较少，封顶 10 秒避免连续等待慢源 */
const RESOLVE_BUDGET = 10000;
/** 播放器运行时无全局截止时的回落预算（毫秒）：与控制台共用 10 秒；防禁用靠懒加载逐项让出
 *  事件循环（同步片上限 5 秒），不是靠墙钟总时长。控制台评测/检查不走此限 */
const PLAYER_RESOLVE_BUDGET = 10000;
/** live 调用方在自身 deadline 到点后，仍愿意继续等待正在进行的共享 flight 的最大时长（自 flight 开始计） */
const LIVE_SHARED_WAIT_MAX_MS = 35000;
/** 宿主单次 stream 上限 60s；给共享 flight 的安全上限留 5s 余量 */
const HOST_STREAM_SAFE_MAX_MS = 55000;
let liveSharedWaitMaxMs = LIVE_SHARED_WAIT_MAX_MS;
/** 内部/测试可配置 live 晚到等待上限；不传/非法值恢复默认 35s */
export function setLiveSharedWaitForTest(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) liveSharedWaitMaxMs = LIVE_SHARED_WAIT_MAX_MS;
  else liveSharedWaitMaxMs = Math.max(10, Math.min(HOST_STREAM_SAFE_MAX_MS, Math.round(value)));
  return liveSharedWaitMaxMs;
}
const PROBE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36';
/** 宿主 toast 的文本上限 */
const NOTICE_LIMIT = 120;
const PLATFORM_LABEL = {
  wy: '网易云音乐',
  tx: 'QQ音乐',
  kw: '酷我音乐',
  kg: '酷狗音乐',
  mg: '咪咕音乐',
  qs: '汽水音乐',
};

/** 已加载的音源：key 是用户起的名字。脚本原文存 host.files，跨进程每次按磁盘同步 */
const loaded = new Map();
const store = scoped('luoxue');
const backendManager = createBackendManager({ files: filesApi, store });
const STORE_FILE = 'luoxue/scripts.json';
const HEALTH_FILE = 'health.json';
const LEGACY_HEALTH_FILE = 'luoxue/health.json';
const AUTO_STATE_FILE = 'auto-maintenance.json';
const LEGACY_AUTO_STATE_FILE = 'luoxue/auto-maintenance.json';
const AUTO_SYNC_TTL_MS = 6 * 60 * 60 * 1000;
const AUTO_CHECK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const AUTO_SLICE_MS = 6000;
const AUTO_GAP_MS = 150;
const AUTO_SAMPLES = {
  wy: {
    title: '我对缘分小心翼翼',
    info: {
      id: '3353437817', musicId: '3353437817', songmid: '3353437817', rid: '3353437817',
      songId: '3353437817', songMid: '3353437817', mid: '3353437817',
      name: '我对缘分小心翼翼', title: '我对缘分小心翼翼', artist: '林俊杰', singer: '林俊杰',
      album: '我对缘分小心翼翼', albumName: '我对缘分小心翼翼', duration: 282, interval: 282, source: 'wy',
      hash: '3353437817', FileHash: '3353437817', HQFileHash: '', SQFileHash: '', copyrightId: '3353437817',
    },
  },
  tx: {
    title: '我对缘分小心翼翼',
    info: {
      id: '001xu6nK47SZjH', musicId: '001xu6nK47SZjH', songmid: '001xu6nK47SZjH', rid: '001xu6nK47SZjH',
      songId: '001xu6nK47SZjH', songMid: '001xu6nK47SZjH', mid: '001xu6nK47SZjH',
      strMediaMid: '001xu6nK47SZjH', mediaMid: '001xu6nK47SZjH',
      name: '我对缘分小心翼翼', title: '我对缘分小心翼翼', artist: '林俊杰', singer: '林俊杰',
      album: '我对缘分小心翼翼（影视剧《逐玉》主题曲）', albumName: '我对缘分小心翼翼（影视剧《逐玉》主题曲）',
      duration: 282, interval: 282, source: 'tx',
      hash: '001xu6nK47SZjH', FileHash: '001xu6nK47SZjH', HQFileHash: '', SQFileHash: '', copyrightId: '001xu6nK47SZjH',
    },
  },
};
let autoRunning = false;
let maintenanceGeneration = 0;

// Invalidate work already in flight and any scheduled continuation. A later
// normal use can start maintenance again with an empty cache.
export function cancelAutoMaintenance() {
  maintenanceGeneration++;
  autoLoadFailed.clear();
}
let resolveActiveUntil = 0;
const autoLoadFailed = new Set();
let currentOrder = [];
let lastStateText = null;
let lastDisabledSignature = '';
let disabledKeys = new Set();
let disabledInfoNames = new Set();
let savedHashes = new Map();
let preservedScripts = new Map();
let restoreTasks = [];
/** 播放器自动模式懒加载队列：只登记未执行，取址时按截止时间逐个加载，剩余留到下次调用 */
let lazyItems = [];
let lazyPending = [];

function filesApi() {
  const host = getHost();
  return host && host.files &&
    typeof host.files.readText === 'function' && typeof host.files.write === 'function'
    ? host.files : null;
}

function normalizeScriptName(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function isConsoleRuntime() {
  const host = getHost();
  return Boolean(host) && host.__console === true;
}

function firstPositiveDuration(...values) {
  for (const value of values) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return 0;
}

const BUILTIN_SOURCE_REPOS = [
  { id: 'hebijunge/musicfree-plugins', label: '六源合一' },
  { id: 'dialen2/lx-music-source', label: 'Dialen音源' },
  { id: 'Miao-moe/Lumen-Music-Source', label: '拾光音源' },
  { id: 'liuyunss/LX-source', label: 'liuyunss/LX-source' },
  { id: 'pdone/lx-music-source', label: 'pdone/lx-music-source' },
];
const BUILTIN_REPO_LOOKUP = new Map();
for (const repo of BUILTIN_SOURCE_REPOS) {
  BUILTIN_REPO_LOOKUP.set(repo.id.toLowerCase(), repo);
  BUILTIN_REPO_LOOKUP.set(repo.label.toLowerCase(), repo);
}

export function listBuiltinSourceRepos() {
  return BUILTIN_SOURCE_REPOS.map((repo) => ({ ...repo }));
}

function builtinRepoKey(value) {
  const key = String(value ?? '').trim().toLowerCase();
  if (!key) return '';
  const repo = BUILTIN_REPO_LOOKUP.get(key);
  return repo ? repo.id : '';
}

function builtinSourceLabel(repoId) {
  const canonical = builtinRepoKey(repoId);
  if (!canonical) return '';
  return BUILTIN_SOURCE_REPOS.find((repo) => repo.id === canonical)?.label || canonical;
}

function builtinRepoIdFromOrigin(origin) {
  const text = String(origin || '').trim();
  if (!text) return '';
  const patterns = [
    /(?:^|[\/.])(?:www\.)?github\.com\/([^\/?#\s]+)\/([^\/?#@\s]+)/i,
    /(?:^|[\/.])(?:raw\.)?githubusercontent\.com\/([^\/?#\s]+)\/([^\/?#@\s]+)/i,
    /(?:^|[\/.])(?:[a-z0-9-]+\.)*jsdelivr\.net\/gh\/([^\/?#\s]+)\/([^\/?#@\s]+)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const owner = String(match[1] || '').trim();
    const repo = String(match[2] || '').trim().replace(/\.git$/i, '');
    const canonical = builtinRepoKey(owner + '/' + repo);
    if (canonical) return canonical;
  }
  return '';
}

function builtinSubscriptionRepoId(value) {
  if (value == null) return '';
  if (typeof value === 'string') {
    return builtinRepoKey(value) || builtinRepoIdFromOrigin(value);
  }
  if (typeof value === 'object') {
    for (const key of ['id', 'repoId', 'repo_id', 'slug', 'repo', 'subscription', 'url', 'origin']) {
      const raw = value[key];
      if (raw == null || raw === '') continue;
      const matched = builtinRepoKey(raw) || builtinRepoIdFromOrigin(raw);
      if (matched) return matched;
    }
  }
  return '';
}

/** 取脚本所属的内置订阅仓库 ID；自定义导入副本（无内置 subscription/origin）返回空串。 */
export function builtinRepoIdOfScript(script) {
  if (!script || typeof script !== 'object') return '';
  // 显式标记的手动 URL 导入（含新写入的 originKind:'custom'）绝不归入内置仓库，
  // 即使其 origin 指向内置仓库同源地址；旧 scripts.json 无标记条目仍保留 origin 回退兼容。
  if (script.originKind === 'custom' || script.subscription === null) return '';
  const subscription = script.subscription;
  if (typeof subscription === 'string') {
    if (subscription.trim()) return builtinSubscriptionRepoId(subscription);
  } else if (subscription && typeof subscription === 'object' && Object.keys(subscription).length) {
    const matched = builtinSubscriptionRepoId(subscription);
    if (matched) return matched;
    // 已知订阅标识字段但明确不是内置仓库（如 custom/user-repo）仍排除；
    // 未知形状的 subscription 对象则回退 origin/url 识别内置仓库，避免误丢内置脚本。
    const knownKeys = ['id', 'repoId', 'repo_id', 'slug', 'repo', 'subscription'];
    const hasKnown = knownKeys.some((key) => subscription[key] != null && String(subscription[key]).trim());
    if (hasKnown) return '';
  }
  const direct = builtinRepoKey(script.builtinRepoId || script.repoId || script.subscriptionRepoId || '');
  if (direct) return direct;
  return builtinRepoIdFromOrigin(script.origin || script.url || script.sourceUrl || '');
}

function isBuiltinRepoScript(script, repoId) {
  const wanted = builtinRepoKey(repoId);
  if (!wanted) return false;
  return builtinRepoIdOfScript(script) === wanted;
}

export function cleanSourceMode(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return 'auto';
  const key = raw.toLowerCase();
  // 未设置/未知值回退自动；兼容旧标签与旧 manual 配置
  if (key === 'auto' || key === '自动') return 'auto';
  if (key === 'manual' || key === '手动' || key === '指定' || key === '控制台指定平台') return 'manual';
  const prefixed = raw.match(/^(?:builtin|内置)\s*[:：]\s*(.+)$/i);
  if (prefixed) {
    const repoId = builtinRepoKey(prefixed[1]);
    return repoId ? 'builtin:' + repoId : 'auto';
  }
  const bare = builtinRepoKey(raw);
  return bare ? 'builtin:' + bare : 'auto';
}

/**
 * 音源来源：auto 加载全部并走可用音源排序；manual 只加载控制台选中的单个 sourceName；
 * builtin:<repo-id> 只加载并尝试指定内置订阅仓库下的内置脚本。
 */
export function readSourceSelection() {
  let mode = '';
  let name = '';
  const host = getHost();
  if (host && typeof host.setting === 'function') {
    try { mode = host.setting('sourceMode'); } catch (_) { mode = ''; }
    try { name = String(host.setting('sourceName') || '').trim(); } catch (_) { name = ''; }
  }
  const cleaned = cleanSourceMode(mode);
  const builtinRepoId = cleaned.startsWith('builtin:') ? cleaned.slice('builtin:'.length) : '';
  return { mode: cleaned, name, builtinRepoId };
}

function scriptNameOf(item) {
  return String(item && item.name || '').trim();
}

function pickSelectedScript(saved, requestedName) {
  const list = Array.isArray(saved && saved.scripts)
    ? saved.scripts.filter((item) => item && scriptNameOf(item) && typeof item.source === 'string')
    : [];
  if (!list.length) return null;
  const wanted = String(requestedName || '').trim();
  if (wanted) {
    const exact = list.find((item) => scriptNameOf(item) === wanted);
    if (exact) return exact;
  }
  const order = Array.isArray(saved && saved.order) ? saved.order.map(String) : [];
  let best = list[0];
  let bestRank = Infinity;
  for (const item of list) {
    const name = scriptNameOf(item);
    const at = order.indexOf(name);
    const rank = at >= 0 ? at : order.length + (Number(item.importedAt) || 0);
    if (rank < bestRank) {
      bestRank = rank;
      best = item;
    }
  }
  return best;
}

function detectEmbeddedSourceNames(text) {
  const names = [];
  if (!String(text || '').includes('子源')) return names;
  const re = /(?:^|\n)\s*\/\/\s*[=\-]{3,}\s*子源\s*[:：]\s*([^\r\n]+?)\s*\(/g;
  let match;
  while ((match = re.exec(String(text || '')))) {
    const name = match[1].trim();
    if (!name) continue;
    const normalized = normalizeScriptName(name);
    if (!names.some((item) => normalizeScriptName(item) === normalized)) names.push(name);
  }
  return names;
}

function splitWrapperSource(source) {
  const text = String(source || '');
  const markerRe = /(^|\n)([ \t]*\/\/[ \t]*[=\-]{3,}[ \t]*子源[ \t]*[:：][^\r\n]*)/g;
  const markers = [];
  let match;
  while ((match = markerRe.exec(text))) {
    markers.push({ lineStart: match.index + (match[1] ? match[1].length : 0), header: match[2] });
  }
  if (markers.length < 2) return null;
  const dispatchRe = /(^|\n)([ \t]*\/\/[ \t]*[=\-]{3,}[ \t]*(?:聚合调度|调度器|聚合调度器)[^\r\n]*)/;
  const lastStart = markers[markers.length - 1].lineStart;
  const dispatch = dispatchRe.exec(text.slice(lastStart));
  if (!dispatch) return null;
  const suffixAt = lastStart + dispatch.index + (dispatch[1] ? dispatch[1].length : 0);
  const prefix = text.slice(0, markers[0].lineStart);
  const suffix = text.slice(suffixAt);
  const blocks = markers.map((marker, index) => {
    const start = marker.lineStart;
    const end = index + 1 < markers.length ? markers[index + 1].lineStart : suffixAt;
    const nameMatch = /子源\s*[:：]\s*([^\r\n]+?)\s*\(/.exec(marker.header);
    return {
      name: nameMatch ? nameMatch[1].trim() : ('子源' + (index + 1)),
      start,
      end,
      body: text.slice(start, end),
    };
  });
  return { prefix, suffix, blocks };
}

function buildWrapperPlans(scripts, disabledKeys) {
  const entries = [];
  for (const item of scripts) {
    if (!item || !item.name || typeof item.source !== 'string') continue;
    const key = String(item.name);
    const text = item.source;
    const meta = parseScriptInfo(text, key);
    // 无子源标记的脚本直接跳过正则扫描：同步阶段只做原生 includes 预检，避免全量线性扫描占满执行片
    const wrapper = text.includes('子源') ? splitWrapperSource(text) : null;
    entries.push({
      key,
      text,
      infoName: meta.name || key,
      normName: normalizeScriptName(meta.name || key),
      wrapper,
    });
  }
  const standalone = new Map();
  for (const entry of entries) {
    if (entry.wrapper) continue;
    if (!standalone.has(entry.normName)) standalone.set(entry.normName, []);
    standalone.get(entry.normName).push(entry);
  }
  const plans = new Map();
  const claimedBy = new Map();
  for (const entry of entries) {
    if (!entry.wrapper) continue;
    const wrapper = entry.wrapper;
    const activeChildren = [];
    const activeBlocks = [];
    const managedChildren = [];
    const disabledChildren = [];
    for (const block of wrapper.blocks) {
      const norm = normalizeScriptName(block.name);
      const twins = standalone.get(norm) || [];
      if (twins.length > 0) {
        const item = { name: block.name, by: twins.map((twin) => twin.key).join('、') };
        if (twins.some((twin) => disabledKeys.has(twin.key))) disabledChildren.push(item);
        else managedChildren.push(item);
        continue;
      }
      if (claimedBy.has(norm)) {
        managedChildren.push({ name: block.name, by: claimedBy.get(norm) });
        continue;
      }
      claimedBy.set(norm, entry.key);
      activeChildren.push(block.name);
      activeBlocks.push(block);
    }
    const fullyManaged = activeBlocks.length === 0;
    let executionSource = entry.text;
    if (!fullyManaged && activeBlocks.length < wrapper.blocks.length) {
      executionSource = wrapper.prefix + activeBlocks.map((block) => block.body).join('') + wrapper.suffix;
    }
    plans.set(entry.key, {
      kind: 'wrapper',
      allChildren: wrapper.blocks.map((block) => block.name),
      activeChildren,
      managedChildren,
      disabledChildren,
      fullyManaged,
      pruned: activeBlocks.length < wrapper.blocks.length,
      executionSource: fullyManaged ? '' : executionSource,
    });
  }
  return plans;
}

function createScriptConsole(muted, sink = null) {
  const base = typeof console !== 'undefined' && console ? console : {};
  const make = (kind) => (...args) => {
    if (sink) {
      try {
        const text = args.map((arg) => {
          if (typeof arg === 'string') return arg;
          if (arg && typeof arg === 'object' && 'message' in arg) return String(arg.message);
          try { return JSON.stringify(arg); } catch (_) { return String(arg); }
        }).join(' ');
        sink.push(unmaskText(String(text || '')).slice(0, 600));
        if (sink.length > 200) sink.splice(0, sink.length - 200);
      } catch (_) { /* 日志捕获失败不影响脚本 */ }
    }
    if (muted) return;
    const fn = typeof base[kind] === 'function' ? base[kind] : (typeof base.log === 'function' ? base.log : null);
    if (!fn) return;
    try { fn.apply(base, args.map((arg) => (typeof arg === 'string' ? unmaskText(arg) : arg))); } catch (_) { /* 忽略脚本日志异常 */ }
  };
  return {
    log: make('log'), info: make('info'), warn: make('warn'), error: make('error'), debug: make('debug'),
    trace: make('trace'), dir: make('dir'), table: make('table'), group: make('group'),
    groupCollapsed: make('groupCollapsed'), groupEnd: make('groupEnd'), time: make('time'),
    timeEnd: make('timeEnd'), assert: make('assert'), count: make('count'),
  };
}

function clearTimerRuntime(runtime) {
  if (!runtime) return;
  runtime.loading = false;
  for (const id of runtime.timers || []) {
    try { runtime.clearTimeout(id); } catch (_) { /* 已清除 */ }
  }
  if (runtime.timers) runtime.timers.clear();
}

function createScriptTimerRuntime(sandbox) {
  const nativeSetTimeout = typeof setTimeout === 'function' ? setTimeout : null;
  const nativeClearTimeout = typeof clearTimeout === 'function' ? clearTimeout : null;
  const runtime = {
    loading: true,
    activeRequests: 0,
    timers: new Set(),
    blocked: 0,
    retired: false,
    callbackThis: null,
  };
  runtime.setTimeout = (fn, delay = 0, ...args) => {
    if (!nativeSetTimeout || typeof fn !== 'function') return 0;
    const boundInvocation = captureJobInvocation();
    const ms = Math.max(0, Number(delay) || 0);
    const initPending = runtime.loading && !(sandbox && sandbox.inited);
    // 退役代只允许已在队列中的既有 timer 触发以便旧 handler 走到 REQUEST_ABANDONED；
    // 不再放行任何新调度（retired 时直接阻止自循环/泄漏）。
    const allowed = !runtime.retired && (runtime.activeRequests > 0 || (initPending && ms <= INITED_WAIT));
    if (!allowed) {
      runtime.blocked++;
      return 0;
    }
    const id = nativeSetTimeout(() => {
      runtime.timers.delete(id);
      const fire = () => {
        try {
          const result = runtime.callbackThis ? fn.apply(runtime.callbackThis, args) : fn(...args);
          if (result && typeof result.catch === 'function') {
            result.catch((e) => console.warn('[luoxue] 音源定时回调异常: ' + (e && e.message ? e.message : e)));
          }
        } catch (e) {
          console.warn('[luoxue] 音源定时回调异常: ' + (e && e.message ? e.message : e));
        }
      };
      if (boundInvocation) runWithJobInvocation(boundInvocation, fire);
      else fire();
    }, ms);
    runtime.timers.add(id);
    return id;
  };
  runtime.setInterval = () => {
    runtime.blocked++;
    return 0;
  };
  runtime.clearTimeout = (id) => {
    runtime.timers.delete(id);
    if (!nativeClearTimeout) return;
    try { nativeClearTimeout(id); } catch (_) { /* 已清除 */ }
  };
  runtime.clearInterval = runtime.clearTimeout;
  return runtime;
}

function dropLoaded(key) {
  const entry = loaded.get(key);
  if (entry) {
    clearTimerRuntime(entry.timerRuntime);
    if (typeof entry.dispose === 'function') {
      try { entry.dispose(); } catch (_) { /* 清理处理器队列失败不影响卸载 */ }
    }
  }
  const deleted = loaded.delete(key);
  if (entry) {
    // 卸载/重载窗口立即落盘最后一段后端统计，避免 debounce 定时器被 unref 后丢失。
    try { backendManager.flushStats(); } catch (_) { /* 统计失败不影响卸载 */ }
  }
  return deleted;
}

function parseSaved(text) {
  try {
    const value = JSON.parse(text);
    if (typeof value === 'string') {
      const doc = JSON.parse(value);
      return {
        scripts: Array.isArray(doc?.scripts) ? doc.scripts : [],
        order: Array.isArray(doc?.order) ? doc.order.map(String) : [],
      };
    }
    if (Array.isArray(value)) return { scripts: value, order: [] };
    return {
      scripts: Array.isArray(value?.scripts) ? value.scripts : [],
      order: Array.isArray(value?.order) ? value.order.map(String) : [],
    };
  } catch (e) {
    console.warn('[luoxue] scripts.json 解析失败: ' + (e && e.message ? e.message : e));
    return null;
  }
}

function readSavedState() {
  const files = filesApi();
  let text = '';
  let raw = null;
  if (files) {
    try { raw = files.readText(STORE_FILE); }
    catch (e) { console.warn('[luoxue] 读取 scripts.json 失败: ' + (e && e.message ? e.message : e)); }
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = parseSaved(raw);
      if (parsed) return { text: raw, ...parsed };
    }
  }

  // 兼容 0.3.9 及更早版本：旧脚本曾存在 storage 的 p:luoxue:scripts。
  const legacy = store.get('scripts');
  const legacyOrder = store.get('order');
  const scripts = Array.isArray(legacy) ? legacy.filter((x) => x && x.name && typeof x.source === 'string') : [];
  const order = Array.isArray(legacyOrder) ? legacyOrder.map(String) : [];
  if (scripts.length && files) {
    text = JSON.stringify({ version: 1, scripts, order });
    try {
      files.write(STORE_FILE, text);
      console.warn('[luoxue] 已将旧存储中的 ' + scripts.length + ' 个音源迁移到 host.files');
    } catch (e) {
      console.warn('[luoxue] 迁移旧音源失败: ' + (e && e.message ? e.message : e));
    }
  }
  return { text, scripts, order };
}

/** 执行单个脚本的加载（立即模式与懒加载共用）；失败时按原样回退保留原文 */
function processScriptItem(item, plan, { manualRuntime, consoleMode }, pending, preserved) {
  let key = '';
  try {
    key = scriptNameOf(item);
    if (plan && plan.fullyManaged && !manualRuntime) {
      dropLoaded(key);
      if (consoleMode) registerManagedPlaceholder(item, plan, savedHashes.get(key));
      return;
    }
    const executionSource = plan ? plan.executionSource : item.source;
    const waiting = loadInto(key, executionSource, item.importedAt, {
      origin: item.origin,
      subscription: item.subscription,
      originKind: item.originKind || '',
      disabledKeys: manualRuntime ? new Set() : disabledKeys,
      disabledInfoNames: manualRuntime ? new Set() : disabledInfoNames,
      skipDisabled: !consoleMode && !manualRuntime,
      wrapperPlan: plan,
      originalSource: item.source,
    });
    if (waiting === null) {
      dropLoaded(key);
      if (!consoleMode) preserved.set(key, item);
      return;
    }
    if (waiting && typeof waiting.then === 'function') {
      pending.push(waiting.catch((e) => {
        dropLoaded(key);
        if (!consoleMode) preserved.set(key, item);
        console.warn('[luoxue] 恢复「' + item.name + '」失败: ' + (e && e.message ? e.message : e));
      }));
    }
  } catch (e) {
    if (key) dropLoaded(key);
    if (key && !consoleMode) preserved.set(key, item);
    console.warn('[luoxue] 恢复「' + item.name + '」失败: ' + (e && e.message ? e.message : e));
  }
}

/** 把磁盘版本与当前内存对齐；返回异步初始化音源的 Promise 列表 */
function syncFromDisk(force = false) {
  const saved = readSavedState();
  if (saved.text !== lastStateText) {
    // 指纹改为按需计算（hashOf）：不同步全量逐字哈希，文本变化只清缓存
    savedHashes = new Map();
  }
  const health = readHealth();
  const nextDisabledKeys = new Set();
  const nextDisabledInfo = new Set();
  const signatureParts = [];
  for (const item of saved.scripts) {
    if (!item || !item.name || typeof item.source !== 'string') continue;
    const key = String(item.name);
    const record = health?.sources?.[key];
    // 只有被禁用的记录才需要比对指纹；其余脚本不进入逐字哈希
    if (record && record.enabled === false) {
      const hash = hashOf(key, item.source);
      if (!record.hash || record.hash === hash) {
        nextDisabledKeys.add(key);
        signatureParts.push(key + '@' + hash);
        const infoName = parseScriptInfo(item.source, key).name || key;
        nextDisabledInfo.add(normalizeScriptName(infoName));
      }
    }
  }
  const disabledSignature = signatureParts.sort().join('\u0001');
  const consoleMode = isConsoleRuntime();
  const selection = readSourceSelection();
  const manualRuntime = !consoleMode && selection.mode === 'manual';
  const builtinRuntime = !consoleMode && Boolean(selection.builtinRepoId);
  const sourceSignature = manualRuntime
    ? ('m:' + selection.name)
    : (builtinRuntime ? ('b:' + selection.builtinRepoId) : 'a');
  const runtimeSignature = (consoleMode ? 'c' : 'p') + '|' + disabledSignature + '|' + sourceSignature;
  if (!force && saved.text === lastStateText && runtimeSignature === lastDisabledSignature) return restoreTasks;
  lastStateText = saved.text;
  lastDisabledSignature = runtimeSignature;
  disabledKeys = nextDisabledKeys;
  disabledInfoNames = nextDisabledInfo;
  currentOrder = saved.order.slice();
  const validScripts = saved.scripts.filter((item) => item && scriptNameOf(item) && typeof item.source === 'string');
  const selectedItem = manualRuntime ? pickSelectedScript(saved, selection.name) : null;
  let scriptItems = manualRuntime ? (selectedItem ? [selectedItem] : []) : validScripts;
  if (builtinRuntime) {
    scriptItems = validScripts.filter((item) => isBuiltinRepoScript(item, selection.builtinRepoId));
    if (!scriptItems.length && validScripts.length) {
      console.warn('[luoxue] 内置音源「' + builtinSourceLabel(selection.builtinRepoId) + '」没有可加载的内置脚本');
    }
  }
  // 播放器自动/内置模式只加载路由表收录的音源（内置模式限定在所选仓库组内）：首次播放若同步执行全部脚本容易撞宿主 5 秒上限；
  // 没有可用路由表（从未检查）时仍按组全量加载，配合取址侧的无路由顺序回落。
  if (!consoleMode && !manualRuntime && !builtinRuntime) {
    const routeNames = routeTableScriptNames(health);
    if (routeNames && routeNames.size) {
      const routed = scriptItems.filter((item) => routeNames.has(scriptNameOf(item)));
      if (routed.length) scriptItems = routed;
    }
  }
  if (manualRuntime && !selectedItem && validScripts.length) {
    console.warn('[luoxue] 接入方式「指定」没有可加载的音源');
  }
  const activeKeys = new Set(scriptItems.map(scriptNameOf));
  for (const key of [...loaded.keys()]) {
    if (!activeKeys.has(key)) dropLoaded(key);
  }
  const nextPreserved = new Map();
  if (!consoleMode) {
    for (const item of validScripts) {
      const key = scriptNameOf(item);
      if (!activeKeys.has(key)) nextPreserved.set(key, item);
    }
  }
  const wrapperPlans = buildWrapperPlans(scriptItems, manualRuntime ? new Set() : disabledKeys);
  const pending = [];
  if (!consoleMode && !manualRuntime) {
    // 播放器自动模式懒加载：这里只登记队列不执行脚本，取址时由 readyScripts 按截止时间逐个加载，
    // 本次没加载完的留到下次调用继续，避免首次播放同步执行全部脚本撞宿主上限
    lazyItems = [];
    lazyPending = [];
    for (const item of scriptItems) {
      const key = scriptNameOf(item);
      dropLoaded(key);
      lazyItems.push({ item, plan: wrapperPlans.get(key) || null });
    }
    preservedScripts = nextPreserved;
    restoreTasks = [];
    return restoreTasks;
  }
  lazyItems = [];
  for (const item of scriptItems) {
    processScriptItem(item, wrapperPlans.get(scriptNameOf(item)) || null, { manualRuntime, consoleMode }, pending, nextPreserved);
  }
  preservedScripts = nextPreserved;
  restoreTasks = pending;
  return pending;
}

/** 把已导入的脚本原文存起来，插件重载后能恢复 */
function persist() {
  const list = [...loaded.values()].map((x) => ({
    name: x.name,
    source: x.source,
    sources: x.sources,
    importedAt: x.importedAt,
    ...(x.origin ? { origin: x.origin } : {}),
    ...(x.subscription ? { subscription: x.subscription } : {}),
    ...(x.originKind ? { originKind: x.originKind } : {}),
    ...(x.multiBackend ? {
      multiBackend: true,
      backendCount: x.backendCount,
      backendGroups: x.backendGroups,
    } : {}),
  }));
  const names = new Set(list.map((x) => x.name));
  for (const [name, item] of preservedScripts) {
    if (names.has(name) || !item || typeof item.source !== 'string') continue;
    list.push(item);
    names.add(name);
  }
  currentOrder = currentOrder.filter((name) => names.has(name));
  const text = JSON.stringify({ version: 1, scripts: list, order: currentOrder });
  const files = filesApi();
  if (files) {
    files.write(STORE_FILE, text);
  } else {
    store.set('scripts', list);
    store.set('order', currentOrder);
  }
  lastStateText = text;
  restoreTasks = [];
}

function utf8Encode(text) {
  const out = [];
  const str = String(text ?? '');
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return new Uint8Array(out);
}

function utf8Decode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const a = bytes[i++];
    let code;
    if (a < 0x80) code = a;
    else if (a < 0xe0) code = ((a & 31) << 6) | (bytes[i++] & 63);
    else if (a < 0xf0) code = ((a & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    else code = ((a & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    if (code > 0xffff) {
      code -= 0x10000;
      out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 1023));
    } else {
      out += String.fromCharCode(code);
    }
  }
  return out;
}

function hexToBytes(hex) {
  const text = String(hex || '');
  const out = new Uint8Array(Math.floor(text.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function base64ToBytes(value) {
  const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const text = String(value || '').replace(/[^A-Za-z0-9+/=]/g, '');
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '=') break;
    const val = table.indexOf(ch);
    if (val < 0) continue;
    buffer = ((buffer << 6) | val) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function bytesToHex(bytes) {
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += hex[bytes[i] >> 4] + hex[bytes[i] & 15];
  return out;
}

function bytesToBase64(bytes) {
  const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += table[a >> 2] + table[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? table[((b & 15) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? table[c & 63] : '=';
  }
  return out;
}

function toBytes(data, encoding) {
  if (typeof data === 'string') {
    const enc = String(encoding || 'utf-8').toLowerCase();
    if (enc === 'base64') return base64ToBytes(data);
    if (enc === 'hex') return hexToBytes(data);
    if (enc === 'latin1' || enc === 'binary') {
      const out = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i++) out[i] = data.charCodeAt(i) & 0xff;
      return out;
    }
    return utf8Encode(data);
  }
  if (data instanceof Uint8Array) return data;
  if (typeof ArrayBuffer !== 'undefined') {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) return new Uint8Array(data);
  return utf8Encode(String(data ?? ''));
}

function bufToString(buf, encoding = 'utf-8') {
  const enc = String(encoding || 'utf-8').toLowerCase();
  const bytes = toBytes(buf);
  if (enc === 'hex') return bytesToHex(bytes);
  if (enc === 'base64') return bytesToBase64(bytes);
  return utf8Decode(bytes);
}

/**
 * lx 宿主垫片。只提供脚本真正用到的能力：
 * - EVENT_NAMES / on / send：注册回调与上报初始化
 * - request：发 HTTP（走插件的 fetch，受 permissions.network 限制）
 * - env / version / currentScriptInfo / utils：不少仓库脚本会读
 */
function parseScriptInfo(sourceText, fallbackName) {
  const rawScript = String(sourceText ?? '');
  const info = {
    name: String(fallbackName || ''),
    description: '',
    version: '0',
    author: '',
    homepage: '',
    rawScript,
  };
  const head = rawScript.slice(0, 8192);
  const block = head.match(/^\s*\/\*[\s\S]*?\*\//);
  const meta = block ? block[0] : head.slice(0, 4096);
  const seen = new Set();
  for (const line of meta.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:\/\*+|\*+|\/\/)?\s*@(name|description|version|author|homepage)\b[ \t]*(.*?)\s*$/);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    const value = match[2].replace(/\*\/\s*$/, '').trim();
    if (value) info[match[1]] = value;
  }
  if (!info.name) info.name = String(fallbackName || '');
  if (!info.version) info.version = '0';
  return info;
}

// 对齐 LX Music Mobile 1.9.4 的默认请求头（脚本自带 header 优先覆盖）；
// 其中 Accept: application/json 由 Mobile request 层默认注入，UA 仅在脚本未提供时兜底。
const LX_MOBILE_DEFAULT_HEADERS = Object.freeze({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36',
  Accept: 'application/json',
});

function createHost(name, sandbox, sourceText, options = {}) {
  const trackBackends = Boolean(options && options.trackBackends === true);
  let generationRetired = false;
  let generationDraining = false;
  let requestAuthorizer = null;
  const rejectRetiredRequest = (callback) => {
    const abandonedErr = new Error('音源请求已放弃');
    abandonedErr.code = 'REQUEST_ABANDONED';
    const fireAbandoned = () => {
      if (typeof callback !== 'function') return;
      try { callback(abandonedErr, null, null); }
      catch (e) { console.warn('[luoxue] 脚本 request 回调异常: ' + (e && e.message ? e.message : String(e))); }
    };
    if (typeof setTimeout === 'function') setTimeout(fireAbandoned, 0);
    else Promise.resolve().then(fireAbandoned);
  };
  const invocationState = { active: null };
  const handlers = {};
  const currentHost = getHost();
  const hostCrypto = currentHost && currentHost.crypto ? currentHost.crypto : null;
  const scriptInfo = parseScriptInfo(sourceText, name);
  return {
    EVENT_NAMES: {
      request: 'request',
      inited: 'inited',
      updateAlert: 'updateAlert',
    },
    on(event, fn) { handlers[event] = fn; },
    send(event, payload) {
      if (event === 'inited') {
        sandbox.inited = payload;
        // 异步初始化的脚本会晚一步上报，叫醒正在等它的导入流程
        if (typeof sandbox.onInited === 'function') sandbox.onInited(payload);
      }
      if (event === 'updateAlert') sandbox.updateAlert = payload;
    },
    request(url, options, callback, hostControl) {
      // 洛雪脚本用的是回调风格：request(url, opts, (err, resp, body) => {})
      // 旧代宿主一旦退役，其脚本闭包（含被放弃 handler 的 await/timer/原生 async helper 续体）
      // 捕获的 lx.request 永远拒绝；新 job 使用新代宿主，不再依赖全局上下文猜测。
      if (generationRetired || generationDraining) {
        rejectRetiredRequest(callback);
        return;
      }
      let invocation = currentJobInvocation();
      // 无 ALS 且无同步栈上下文时，必须通过当前代令牌 + 当前 job 授权器；
      // 不能盲回退 invocationState.active 放行无法归属的请求（旧 handler 的迟到请求安全拒绝）。
      if (!invocation && !getAsyncLocalStorage()) {
        const authorized = requestAuthorizer ? requestAuthorizer() : null;
        if (!authorized) {
          rejectRetiredRequest(callback);
          return;
        }
        invocation = authorized;
      }
      const requestJob = invocation || null;
      if (invocation && invocation.source === name && invocation.abandoned === true) {
        if (typeof callback !== 'function') return;
        const abandonedErr = new Error('音源请求已放弃');
        abandonedErr.code = 'REQUEST_ABANDONED';
        const fireAbandoned = () => {
          runWithJobInvocation(requestJob, () => {
            try { callback(abandonedErr, null, null); }
            catch (e) { console.warn('[luoxue] 脚本 request 回调异常: ' + (e && e.message ? e.message : String(e))); }
          });
        };
        if (typeof setTimeout === 'function') setTimeout(fireAbandoned, 0);
        else Promise.resolve().then(fireAbandoned);
        return;
      }
      const opts = options || {};
      const method = String(opts.method || 'GET');
      const requestUrl = typeof url === 'string' ? url : String(url == null ? '' : url);
      let activeTrace = null;
      let requestSettled = false;
      const signalCleanups = [];
      const cleanupRequestSignals = () => {
        while (signalCleanups.length) {
          const fn = signalCleanups.pop();
          try { fn(); } catch (_) { /* ignore */ }
        }
      };
      const done = (err, resp, body) => {
        if (requestSettled) return;
        requestSettled = true;
        cleanupRequestSignals();
        if (typeof callback !== 'function') return;
        const invoke = () => {
          try { callback(err, resp, body); }
          catch (e) { console.warn('[luoxue] 脚本 request 回调异常: ' + (e && e.message ? e.message : String(e))); }
        };
        const runInvoke = () => runWithJobInvocation(requestJob, invoke);
        if (activeTrace) backendManager.withTrace(activeTrace, runInvoke);
        else runInvoke();
      };
      const makeRequestAbortError = (reason) => {
        let message = 'The operation was aborted';
        let name = 'AbortError';
        let code = 'ABORT_ERR';
        if (reason !== undefined && reason !== null) {
          if (typeof reason === 'string') {
            if (reason) message = reason;
          } else if (typeof reason === 'object') {
            if (reason.message !== undefined && reason.message !== null && String(reason.message) !== '') message = String(reason.message);
            else {
              try { const text = String(reason); if (text && text !== '[object Object]') message = text; } catch (_) { /* ignore */ }
            }
            if (reason.name && String(reason.name) !== 'Error') name = String(reason.name);
            if (reason.code) code = String(reason.code);
          } else message = String(reason);
        }
        const err = new Error(message);
        err.name = name;
        err.code = code;
        return err;
      };
      const scheduleAsync = (fn) => {
        if (typeof queueMicrotask === 'function') queueMicrotask(fn);
        else Promise.resolve().then(fn);
      };
      const externalSignal = hostControl && hostControl.signal ? hostControl.signal : null;
      let plan = null;
      let planFinished = false;
      const finishPlan = (info) => {
        if (!plan || planFinished) return;
        planFinished = true;
        backendManager.finishHttp(plan, info);
      };
      if (externalSignal && externalSignal.aborted) {
        const abortErr = makeRequestAbortError(externalSignal.reason);
        scheduleAsync(() => done(abortErr, null, null));
        return;
      }
      if (trackBackends) {
        activeTrace = backendManager.traceForRequest(name);
        plan = backendManager.beginRequest({ source: name, method, url: requestUrl, trace: activeTrace });
        if (plan.trace) activeTrace = plan.trace;
        if (plan.action === 'block') {
          // 与 LX 官方异步回调语义对齐：禁用/冷却快速失败不在 lx.request 同步栈内触发回调
          const blockedError = plan.error;
          const blockedResp = plan.resp;
          const fireBlocked = () => done(blockedError, blockedResp, blockedResp.body);
          if (typeof setTimeout === 'function') setTimeout(fireBlocked, 0);
          else Promise.resolve().then(fireBlocked);
          return;
        }
      }
      const scriptTimeout = Number(opts.timeout);
      let requestTimeout = Number.isFinite(scriptTimeout) && scriptTimeout > 0
        ? Math.min(scriptTimeout, TIMEOUT)
        : TIMEOUT;
      if (plan && plan.policy && plan.policy.timeoutMs > 0) {
        requestTimeout = Math.min(requestTimeout, plan.policy.timeoutMs);
      }
      const providedHeaders = Object.entries(opts.headers || {}).map(([key, value]) => [String(key), typeof value === 'string' ? unmaskText(value) : value]);
      const hasHeader = (headerName) => providedHeaders.some(([key]) => key.toLowerCase() === headerName);
      const headers = {};
      for (const [key, value] of Object.entries(LX_MOBILE_DEFAULT_HEADERS)) {
        if (!hasHeader(key.toLowerCase())) headers[key] = value;
      }
      for (const [key, value] of providedHeaders) headers[key] = value;
      const methodUpper = method.toUpperCase();
      let hasContentType = hasHeader('content-type');
      let bodyValue;
      if (methodUpper === 'POST' && opts.form && typeof opts.form === 'object' && !Array.isArray(opts.form)) {
        const parts = [];
        for (const [key, value] of Object.entries(opts.form)) {
          if (value === undefined || value === null) continue;
          parts.push(encodeURIComponent(String(key)) + '=' + encodeURIComponent(typeof value === 'string' ? unmaskText(value) : String(value)));
        }
        bodyValue = parts.join('&');
        if (!hasContentType) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded';
          hasContentType = true;
        }
      } else if (opts.body !== undefined) {
        bodyValue = typeof opts.body === 'string' ? unmaskText(opts.body) : JSON.stringify(opts.body);
        if (methodUpper === 'POST' && !hasContentType) {
          headers['Content-Type'] = 'application/json';
          hasContentType = true;
        }
      }
      let externalAbortScheduled = false;
      let mergedController = null;
      const onExternalAbort = () => {
        if (externalAbortScheduled || requestSettled) return;
        externalAbortScheduled = true;
        const abortErr = makeRequestAbortError(externalSignal ? externalSignal.reason : undefined);
        scheduleAsync(() => {
          if (requestSettled) return;
          if (mergedController) {
            try { mergedController.abort(abortErr); } catch (_) { /* ignore */ }
          }
          let canceledBeforeStart = false;
          if (plan && plan.action === 'run' && !plan.started) {
            canceledBeforeStart = true;
            if (typeof backendManager.cancelQueuedRequest === 'function') {
              try { backendManager.cancelQueuedRequest(plan); } catch (_) { /* ignore */ }
            }
          }
          if (!canceledBeforeStart) finishPlan({ status: 0, error: abortErr });
          done(abortErr, null, null);
        });
      };
      if (externalSignal && typeof externalSignal.addEventListener === 'function') {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        signalCleanups.push(() => {
          try { externalSignal.removeEventListener('abort', onExternalAbort); } catch (_) { /* ignore */ }
        });
      }
      const startFetch = () => {
        if (requestSettled || externalAbortScheduled) return;
        if (externalSignal && externalSignal.aborted) {
          onExternalAbort();
          return;
        }
        // 超时从真正开始 fetch 起算：maxConcurrent / minIntervalMs 排队时间不计入请求超时
        const timeoutSignal = AbortSignal.timeout(cappedTimeoutMs(requestTimeout));
        let requestSignal = timeoutSignal;
        if (externalSignal) {
          if (typeof AbortController === 'function') {
            const merged = new AbortController();
            mergedController = merged;
            const onTimeoutAbort = () => {
              try { merged.abort(timeoutSignal.reason); } catch (_) {
                try { merged.abort(); } catch (__) { /* ignore */ }
              }
            };
            timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true });
            signalCleanups.push(() => {
              try { timeoutSignal.removeEventListener('abort', onTimeoutAbort); } catch (_) { /* ignore */ }
            });
            requestSignal = merged.signal;
          } else {
            requestSignal = externalSignal;
          }
        }
        const init = {
          method,
          headers,
          signal: requestSignal,
        };
        if (bodyValue !== undefined) init.body = bodyValue;
        try {
          fetch(unwrapMaskedUrl(requestUrl), init)
            .then(async (res) => {
              const text = await res.text();
              const headers = {};
              try { res.headers.forEach((v, k) => { headers[k] = v; }); } catch (_) { /* 有些实现不支持遍历 */ }
              const contentType = headers['content-type'] || headers['Content-Type'] || '';
              finishPlan({ status: res.status, body: text, contentType });
              done(null, { statusCode: res.status, headers, body: text }, text);
            })
            .catch((err) => {
              finishPlan({ status: 0, error: err });
              done(err, null, null);
            });
        } catch (err) {
          finishPlan({ status: 0, error: err });
          done(err, null, null);
        }
      };
      if (plan) backendManager.scheduleRequest(plan, startFetch);
      else startFetch();
    },
    env: 'desktop',
    version: '2.0.0',
    currentScriptInfo: scriptInfo,
    utils: {
      crypto: {
        md5(text) {
          if (!hostCrypto || typeof hostCrypto.md5 !== 'function') throw new Error('md5 不可用');
          return hostCrypto.md5(String(text));
        },
        aesEncrypt(data, mode, key) {
          const m = String(mode || '').toLowerCase();
          if (m.includes('ecb') && hostCrypto && typeof hostCrypto.aesEcbEncrypt === 'function') {
            return hexToBytes(hostCrypto.aesEcbEncrypt(String(key), String(data)));
          }
          throw new Error('当前运行时不支持加密模式: ' + mode);
        },
      },
      buffer: { from: toBytes, bufToString },
    },
    __handlers: handlers,
    __jobInvocationState: invocationState,
    __beginDrain() { generationDraining = true; },
    __endDrain() { generationDraining = false; },
    __isGenerationDraining() { return generationDraining; },
    __setRequestAuthorizer(fn) { requestAuthorizer = typeof fn === 'function' ? fn : null; },
    __retireGeneration() { generationRetired = true; },
    __isGenerationRetired() { return generationRetired; },
    __name: name,
  };
}

/**
 * 导入一份洛雪音源脚本。
 * @param {string} name 用户起的名字，用于在设置里选择
 * @param {string} source 脚本全文
 * @returns {{ name: string, sources: string[], actions: string[] }}
 */
// ── 独立 realm（Node node:vm）与无 realm fail-closed 脚本执行 ─────────────────────────────
const VM_BRIDGE_KEY = '__lxHostBridgeR8';
let OBSERVATION_GEN_SEQ = 0;
const OBSERVATION_OWNERS = new Map();

function safeJsonStringify(value, fallback = '{}') {
  try { return JSON.stringify(value); } catch (_) { return fallback; }
}

function isPlainBridgeData(value, seen = new Set(), depth = 0) {
  if (value === null) return true;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean' || type === 'undefined') return true;
  if (type !== 'object') return false;
  if (depth > 4 || seen.has(value)) return false;
  if (Array.isArray(value)) {
    seen.add(value);
    for (const item of value) {
      if (!isPlainBridgeData(item, seen, depth + 1)) { seen.delete(value); return false; }
    }
    seen.delete(value);
    return true;
  }
  let proto;
  try { proto = Object.getPrototypeOf(value); } catch (_) { return false; }
  if (proto !== Object.prototype && proto !== null) return false;
  seen.add(value);
  let keys = [];
  try { keys = Object.keys(value); } catch (_) { seen.delete(value); return false; }
  for (const key of keys) {
    let item;
    try { item = value[key]; } catch (_) { seen.delete(value); return false; }
    if (!isPlainBridgeData(item, seen, depth + 1)) { seen.delete(value); return false; }
  }
  seen.delete(value);
  return true;
}

function hostObservationSeedJson() {
  const data = {};
  let keys = [];
  try { keys = Object.keys(globalThis); } catch (_) { keys = []; }
  for (const key of keys) {
    if (!key.startsWith('__')) continue;
    let value;
    try { value = globalThis[key]; } catch (_) { continue; }
    if (isPlainBridgeData(value)) data[key] = value;
  }
  return safeJsonStringify(data, '{}');
}

function handlerOptionsForVm(options) {
  const safe = {};
  if (!options || typeof options !== 'object') return safe;
  for (const key of ['live', 'prefetch', 'retryBypass', 'crossPlatformFallback']) {
    if (typeof options[key] === 'boolean') safe[key] = options[key];
  }
  if (Number.isFinite(Number(options.deadline))) safe.deadline = Number(options.deadline);
  return safe;
}

const VM_BOOTSTRAP_SOURCE = `(function () {
  var B = globalThis.${VM_BRIDGE_KEY};
  try { delete globalThis.${VM_BRIDGE_KEY}; } catch (_) { globalThis.${VM_BRIDGE_KEY} = undefined; }
  globalThis.window = globalThis;
  globalThis.self = globalThis;
  globalThis.global = globalThis;
  globalThis.top = globalThis;
  globalThis.parent = globalThis;
  var meta = {};
  try { meta = JSON.parse(B.meta()); } catch (_) { meta = {}; }
  function makeConsole(kind) {
    return function () {
      var args = [];
      for (var i = 0; i < arguments.length; i++) {
        var a = arguments[i];
        if (typeof a === 'string') args.push(a);
        else if (a && typeof a === 'object' && 'message' in a) args.push(String(a.message));
        else { try { args.push(JSON.stringify(a)); } catch (_) { args.push(String(a)); } }
      }
      try { B.console(kind, args); } catch (_) {}
    };
  }
  globalThis.console = {
    log: makeConsole('log'), info: makeConsole('info'), warn: makeConsole('warn'), error: makeConsole('error'),
    debug: makeConsole('debug'), trace: makeConsole('trace'), dir: makeConsole('dir'), table: makeConsole('table'),
    group: makeConsole('group'), groupCollapsed: makeConsole('groupCollapsed'), groupEnd: makeConsole('groupEnd'),
    time: makeConsole('time'), timeEnd: makeConsole('timeEnd'), assert: makeConsole('assert'), count: makeConsole('count'),
  };
  var timerSeq = 0;
  var timerEntries = Object.create(null);
  globalThis.setTimeout = function (fn, delay) {
    if (typeof fn !== 'function') return 0;
    var id = ++timerSeq;
    var args = Array.prototype.slice.call(arguments, 2);
    timerEntries[id] = { fn: fn, args: args, handle: 0 };
    var handle = B.timerSet(id, Number(delay) || 0);
    if (!handle) { delete timerEntries[id]; return 0; }
    timerEntries[id].handle = handle;
    return id;
  };
  globalThis.setInterval = function () { return 0; };
  globalThis.clearTimeout = function (id) {
    var e = timerEntries[id];
    if (!e) return;
    delete timerEntries[id];
    try { B.timerClear(e.handle); } catch (_) {}
  };
  globalThis.clearInterval = globalThis.clearTimeout;
  globalThis.queueMicrotask = function (fn) {
    if (typeof fn !== 'function') return;
    Promise.resolve().then(function () { fn(); });
  };
  function makeDomError(name, message) {
    var e = new Error(message || name);
    e.name = name;
    return e;
  }
  var B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  globalThis.btoa = function (input) {
    var str = String(input);
    var bytes = [];
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      if (code > 255) throw makeDomError('InvalidCharacterError', 'The string to be encoded contains characters outside of the Latin1 range.');
      bytes.push(code);
    }
    var out = '';
    for (var j = 0; j < bytes.length; j += 3) {
      var a = bytes[j];
      var b = j + 1 < bytes.length ? bytes[j + 1] : 0;
      var c = j + 2 < bytes.length ? bytes[j + 2] : 0;
      out += B64_CHARS[a >> 2];
      out += B64_CHARS[((a & 3) << 4) | (b >> 4)];
      out += j + 1 < bytes.length ? B64_CHARS[((b & 15) << 2) | (c >> 6)] : '=';
      out += j + 2 < bytes.length ? B64_CHARS[c & 63] : '=';
    }
    return out;
  };
  globalThis.atob = function (input) {
    var s = String(input).replace(new RegExp('[' + String.fromCharCode(9, 10, 12, 13, 32) + ']', 'g'), '');
    if (s.length % 4 === 1) throw makeDomError('InvalidCharacterError', 'The string to be decoded is not correctly encoded.');
    var pad = 0;
    if (s.endsWith('==')) pad = 2;
    else if (s.endsWith('=')) pad = 1;
    if (pad) s = s.slice(0, -pad);
    if (s.length % 4 === 1) throw makeDomError('InvalidCharacterError', 'The string to be decoded is not correctly encoded.');
    var bytes = [];
    var buffer = 0;
    var bits = 0;
    for (var i = 0; i < s.length; i++) {
      var idx = B64_CHARS.indexOf(s[i]);
      if (idx < 0) throw makeDomError('InvalidCharacterError', 'The string to be decoded is not correctly encoded.');
      buffer = (buffer << 6) | idx;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((buffer >> bits) & 255);
      }
    }
    var out = '';
    for (var j = 0; j < bytes.length; j++) out += String.fromCharCode(bytes[j]);
    return out;
  };
  function utf8EncodeString(str) {
    var out = [];
    for (var i = 0; i < String(str).length; i++) {
      var c = String(str).charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        if (i + 1 < String(str).length) {
          var c2 = String(str).charCodeAt(i + 1);
          if (c2 >= 0xdc00 && c2 <= 0xdfff) {
            var cp = ((c - 0xd800) << 10) + (c2 - 0xdc00) + 0x10000;
            i++;
            out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
            continue;
          }
        }
        c = 0xfffd;
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        c = 0xfffd;
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  }
  function utf8DecodeChunk(bytes, fatal, stream) {
    var out = '';
    var i = 0;
    var n = bytes.length;
    while (i < n) {
      var b0 = bytes[i];
      if (b0 < 0x80) { out += String.fromCharCode(b0); i++; continue; }
      var need = 0;
      var cp = 0;
      if (b0 >= 0xc2 && b0 <= 0xdf) { need = 1; cp = b0 & 31; }
      else if (b0 >= 0xe0 && b0 <= 0xef) { need = 2; cp = b0 & 15; }
      else if (b0 >= 0xf0 && b0 <= 0xf4) { need = 3; cp = b0 & 7; }
      else {
        if (fatal) throw new TypeError('The encoded data was not valid for encoding utf-8');
        out += String.fromCharCode(0xfffd);
        i++;
        continue;
      }
      var lo = 0x80, hi = 0xbf;
      if (need === 2) {
        if (b0 === 0xe0) lo = 0xa0;
        else if (b0 === 0xed) hi = 0x9f;
      } else if (need === 3) {
        if (b0 === 0xf0) lo = 0x90;
        else if (b0 === 0xf4) hi = 0x8f;
      }
      if (i + 1 >= n) {
        if (stream) return { text: out, pending: Array.prototype.slice.call(bytes, i) };
        if (fatal) throw new TypeError('The encoded data was not valid for encoding utf-8');
        out += String.fromCharCode(0xfffd);
        return { text: out, pending: [] };
      }
      var b1 = bytes[i + 1];
      if (b1 < lo || b1 > hi) {
        if (fatal) throw new TypeError('The encoded data was not valid for encoding utf-8');
        out += String.fromCharCode(0xfffd);
        i++;
        continue;
      }
      cp = (cp << 6) | (b1 & 63);
      if (need >= 2) {
        if (i + 2 >= n) {
          if (stream) return { text: out, pending: Array.prototype.slice.call(bytes, i) };
          if (fatal) throw new TypeError('The encoded data was not valid for encoding utf-8');
          out += String.fromCharCode(0xfffd);
          return { text: out, pending: [] };
        }
        var b2 = bytes[i + 2];
        if ((b2 & 0xc0) !== 0x80) {
          if (fatal) throw new TypeError('The encoded data was not valid for encoding utf-8');
          out += String.fromCharCode(0xfffd);
          i += 2;
          continue;
        }
        cp = (cp << 6) | (b2 & 63);
      }
      if (need === 3) {
        if (i + 3 >= n) {
          if (stream) return { text: out, pending: Array.prototype.slice.call(bytes, i) };
          if (fatal) throw new TypeError('The encoded data was not valid for encoding utf-8');
          out += String.fromCharCode(0xfffd);
          return { text: out, pending: [] };
        }
        var b3 = bytes[i + 3];
        if ((b3 & 0xc0) !== 0x80) {
          if (fatal) throw new TypeError('The encoded data was not valid for encoding utf-8');
          out += String.fromCharCode(0xfffd);
          i += 3;
          continue;
        }
        cp = (cp << 6) | (b3 & 63);
      }
      if (cp > 0xffff) {
        cp -= 0x10000;
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
      } else out += String.fromCharCode(cp);
      i += need + 1;
    }
    return { text: out, pending: [] };
  }
  function utf8DecodeWithState(bytes, fatal, ignoreBOM, stream, state) {
    var pending = state && state._pending && state._pending.length ? state._pending : [];
    var combined = pending.length ? pending.concat(Array.prototype.slice.call(bytes)) : Array.prototype.slice.call(bytes);
    if (state) state._pending = [];
    if (!ignoreBOM && state && !state._bomDone) {
      if (combined.length < 3) {
        var bom = [0xef, 0xbb, 0xbf];
        var prefixOk = true;
        for (var bi = 0; bi < combined.length; bi++) {
          if (combined[bi] !== bom[bi]) { prefixOk = false; break; }
        }
        if (prefixOk && stream) {
          state._pending = combined;
          return '';
        }
        state._bomDone = true;
      } else {
        if (combined[0] === 0xef && combined[1] === 0xbb && combined[2] === 0xbf) combined = combined.slice(3);
        state._bomDone = true;
      }
    } else if (state && ignoreBOM) {
      state._bomDone = true;
    }
    if (!combined.length) return '';
    var res = utf8DecodeChunk(new Uint8Array(combined), fatal, stream);
    if (state && res.pending.length) state._pending = res.pending;
    return res.text;
  }
  function utf8DecodeBytes(bytes, fatal, ignoreBOM) {
    return utf8DecodeWithState(new Uint8Array(bytes), fatal, Boolean(ignoreBOM), false, { _pending: [], _bomDone: Boolean(ignoreBOM) });
  }
  function TextEncoder() {}
  TextEncoder.prototype.encoding = 'utf-8';
  TextEncoder.prototype.encode = function (input) { return utf8EncodeString(input === undefined ? '' : String(input)); };
  TextEncoder.prototype.encodeInto = function (input, dest) {
    if (!(dest instanceof Uint8Array)) throw new TypeError("Failed to execute 'encodeInto' on 'TextEncoder': parameter 2 is not of type 'Uint8Array'");
    var str = input === undefined ? '' : String(input);
    var written = 0;
    var read = 0;
    var i = 0;
    while (i < str.length) {
      var c = str.charCodeAt(i);
      var width = 1;
      var cp = c;
      if (c >= 0xd800 && c <= 0xdbff) {
        if (i + 1 < str.length) {
          var c2 = str.charCodeAt(i + 1);
          if (c2 >= 0xdc00 && c2 <= 0xdfff) {
            cp = ((c - 0xd800) << 10) + (c2 - 0xdc00) + 0x10000;
            width = 2;
          } else cp = 0xfffd;
        } else cp = 0xfffd;
      } else if (c >= 0xdc00 && c <= 0xdfff) cp = 0xfffd;
      var need = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (written + need > dest.length) break;
      if (need === 1) dest[written++] = cp;
      else if (need === 2) {
        dest[written++] = 0xc0 | (cp >> 6);
        dest[written++] = 0x80 | (cp & 63);
      } else if (need === 3) {
        dest[written++] = 0xe0 | (cp >> 12);
        dest[written++] = 0x80 | ((cp >> 6) & 63);
        dest[written++] = 0x80 | (cp & 63);
      } else {
        dest[written++] = 0xf0 | (cp >> 18);
        dest[written++] = 0x80 | ((cp >> 12) & 63);
        dest[written++] = 0x80 | ((cp >> 6) & 63);
        dest[written++] = 0x80 | (cp & 63);
      }
      read += width;
      i += width;
    }
    return { read: read, written: written };
  };
  // 仅支持 UTF-8 标签（utf-8/utf8/unicode-1-1-utf-8）；其它 label 按标准抛 RangeError。
  function TextDecoder(label, options) {
    var enc = String(label === undefined ? 'utf-8' : label).trim().toLowerCase();
    if (enc === 'utf8' || enc === 'utf-8' || enc === 'unicode-1-1-utf-8') enc = 'utf-8';
    else throw new RangeError('The encoding label provided is invalid.');
    options = options || {};
    this.encoding = enc;
    this.fatal = Boolean(options.fatal);
    this.ignoreBOM = Boolean(options.ignoreBOM);
    this._pending = [];
    this._bomDone = false;
    this._streaming = false;
  }
  TextDecoder.prototype.decode = function (input, options) {
    var opts = options || {};
    var stream = Boolean(opts.stream);
    var fatal = opts.fatal === undefined ? this.fatal : Boolean(opts.fatal);
    var ignoreBOM = opts.ignoreBOM === undefined ? this.ignoreBOM : Boolean(opts.ignoreBOM);
    if ((input === undefined || input === null) && stream) return '';
    var bytes;
    if (input === undefined || input === null) bytes = new Uint8Array(0);
    else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
    else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    else throw new TypeError("Failed to execute 'decode' on 'TextDecoder': The provided value is not of type '(ArrayBuffer or ArrayBufferView)'");
    var wasStreaming = this._streaming === true;
    if (!stream) {
      if (!wasStreaming) {
        this._pending = [];
        this._bomDone = ignoreBOM;
      }
      this._streaming = false;
    } else if (!wasStreaming) {
      this._pending = [];
      this._bomDone = ignoreBOM;
      this._streaming = true;
    }
    try {
      return utf8DecodeWithState(bytes, fatal, ignoreBOM, stream, this);
    } catch (e) {
      this._pending = [];
      this._streaming = false;
      this._bomDone = false;
      throw e;
    } finally {
      if (!stream) {
        this._pending = [];
        this._streaming = false;
        this._bomDone = false;
      }
    }
  };
  globalThis.TextEncoder = TextEncoder;
  globalThis.TextDecoder = TextDecoder;
  function wellFormedString(value) {
    var s = value === undefined || value === null ? '' : String(value);
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        if (i + 1 < s.length) {
          var c2 = s.charCodeAt(i + 1);
          if (c2 >= 0xdc00 && c2 <= 0xdfff) {
            out += s.charAt(i) + s.charAt(i + 1);
            i++;
            continue;
          }
        }
        out += String.fromCharCode(0xfffd);
      } else if (c >= 0xdc00 && c <= 0xdfff) out += String.fromCharCode(0xfffd);
      else out += s.charAt(i);
    }
    return out;
  }
  function hexByteUpper(n) {
    var h = n.toString(16).toUpperCase();
    return h.length < 2 ? '0' + h : h;
  }
  function hexValueAt(str, index) {
    if (index < 0 || index >= str.length) return -1;
    var c = str.charCodeAt(index);
    if (c >= 0x30 && c <= 0x39) return c - 0x30;
    if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
    if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
    return -1;
  }
  function encodeFormComponent(s) {
    var bytes = utf8EncodeString(wellFormedString(s));
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i];
      if (b === 0x20) out += '+';
      else if (b === 0x2a || b === 0x2d || b === 0x2e || b === 0x5f || (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)) out += String.fromCharCode(b);
      else out += '%' + hexByteUpper(b);
    }
    return out;
  }
  function decodeFormComponent(s) {
    var raw = wellFormedString(s);
    var bytes = [];
    for (var i = 0; i < raw.length; i++) {
      var c = raw.charCodeAt(i);
      if (c === 0x2b) { bytes.push(0x20); continue; }
      if (c === 0x25 && i + 2 < raw.length) {
        var h1 = hexValueAt(raw, i + 1);
        var h2 = hexValueAt(raw, i + 2);
        if (h1 >= 0 && h2 >= 0) {
          bytes.push((h1 << 4) | h2);
          i += 2;
          continue;
        }
      }
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < raw.length) {
        var c2 = raw.charCodeAt(i + 1);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          var cp = ((c - 0xd800) << 10) + (c2 - 0xdc00) + 0x10000;
          bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
          i++;
          continue;
        }
      }
      if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
      if (c < 0x80) bytes.push(c);
      else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return utf8DecodeBytes(new Uint8Array(bytes), false, true);
  }
  function URLSearchParams(init, onChange) {
    this._list = [];
    this._onChange = typeof onChange === 'function' ? onChange : null;
    if (init === undefined || init === null) return;
    if (init instanceof URLSearchParams) {
      this._list = init._list.map(function (p) { return [p[0], p[1]]; });
    } else if (typeof init === 'string') {
      this._parseFromString(init);
    } else if (Array.isArray(init) || typeof init[Symbol.iterator] === 'function') {
      var that = this;
      for (var pair of init) {
        if (pair && pair.length >= 2) that._list.push([wellFormedString(pair[0]), wellFormedString(pair[1])]);
      }
    } else if (typeof init === 'object') {
      var keys = Object.keys(init);
      for (var i = 0; i < keys.length; i++) this._list.push([wellFormedString(keys[i]), wellFormedString(init[keys[i]])]);
    }
  }
  URLSearchParams.prototype._parseFromString = function (str) {
    var s = wellFormedString(str || '');
    if (s.charAt(0) === '?') s = s.slice(1);
    this._list = [];
    if (!s) return;
    var parts = s.split('&');
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      var idx = parts[i].indexOf('=');
      var name = idx >= 0 ? parts[i].slice(0, idx) : parts[i];
      var value = idx >= 0 ? parts[i].slice(idx + 1) : '';
      this._list.push([decodeFormComponent(name), decodeFormComponent(value)]);
    }
  };
  URLSearchParams.prototype._changed = function () {
    if (this._onChange) this._onChange(this.toString());
  };
  URLSearchParams.prototype.append = function (name, value) {
    this._list.push([wellFormedString(name), wellFormedString(value)]);
    this._changed();
  };
  URLSearchParams.prototype.delete = function (name) {
    var target = wellFormedString(name);
    this._list = this._list.filter(function (p) { return p[0] !== target; });
    this._changed();
  };
  URLSearchParams.prototype.get = function (name) {
    var target = wellFormedString(name);
    for (var i = 0; i < this._list.length; i++) if (this._list[i][0] === target) return this._list[i][1];
    return null;
  };
  URLSearchParams.prototype.getAll = function (name) {
    var target = wellFormedString(name);
    return this._list.filter(function (p) { return p[0] === target; }).map(function (p) { return p[1]; });
  };
  URLSearchParams.prototype.has = function (name) {
    var target = wellFormedString(name);
    return this._list.some(function (p) { return p[0] === target; });
  };
  URLSearchParams.prototype.set = function (name, value) {
    var target = wellFormedString(name);
    var val = wellFormedString(value);
    var found = false;
    var out = [];
    for (var i = 0; i < this._list.length; i++) {
      if (this._list[i][0] === target) {
        if (!found) { out.push([target, val]); found = true; }
      } else out.push(this._list[i]);
    }
    if (!found) out.push([target, val]);
    this._list = out;
    this._changed();
  };
  URLSearchParams.prototype.sort = function () {
    this._list.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
    this._changed();
  };
  URLSearchParams.prototype.toString = function () {
    var out = [];
    for (var i = 0; i < this._list.length; i++) {
      out.push(encodeFormComponent(this._list[i][0]) + '=' + encodeFormComponent(this._list[i][1]));
    }
    return out.join('&');
  };
  URLSearchParams.prototype.forEach = function (cb, thisArg) {
    for (var i = 0; i < this._list.length; i++) cb.call(thisArg, this._list[i][1], this._list[i][0], this);
  };
  URLSearchParams.prototype.entries = function* () {
    for (var i = 0; i < this._list.length; i++) yield [this._list[i][0], this._list[i][1]];
  };
  URLSearchParams.prototype.keys = function* () {
    for (var i = 0; i < this._list.length; i++) yield this._list[i][0];
  };
  URLSearchParams.prototype.values = function* () {
    for (var i = 0; i < this._list.length; i++) yield this._list[i][1];
  };
  URLSearchParams.prototype[Symbol.iterator] = URLSearchParams.prototype.entries;
  Object.defineProperty(URLSearchParams.prototype, 'size', { get: function () { return this._list.length; } });
  function urlDataFromJson(json) {
    var data = null;
    try { data = JSON.parse(json); } catch (_) { data = null; }
    return data && data.ok ? data : null;
  }
  function copyUrlParts(target, data) {
    target.href = data.href;
    target.origin = data.origin;
    target.protocol = data.protocol;
    target.username = data.username || '';
    target.password = data.password || '';
    target.host = data.host;
    target.hostname = data.hostname;
    target.port = data.port || '';
    target.pathname = data.pathname;
    target.search = data.search || '';
    target.hash = data.hash || '';
  }
  function urlToStringValue(value) {
    if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    return String(value);
  }
  function URL(input, base) {
    var inputText = urlToStringValue(input);
    var baseText = base === undefined || base === null ? undefined : urlToStringValue(base);
    var data = urlDataFromJson(B.urlParse(inputText, baseText));
    if (!data) throw new TypeError('Invalid URL');
    this._p = {};
    this._searchParams = null;
    copyUrlParts(this._p, data);
    this._bindSearchParams();
  }
  URL.prototype._bindSearchParams = function () {
    if (this._searchParams) {
      this._searchParams._parseFromString(this._p.search);
      return;
    }
    var that = this;
    this._searchParams = new URLSearchParams(this._p.search, function (text) {
      that._applyUrlSet('search', text ? '?' + text : '', false);
    });
  };
  URL.prototype._syncSearchParams = function () {
    if (this._searchParams) this._searchParams._parseFromString(this._p.search);
  };
  URL.prototype._applyUrlSet = function (prop, value, syncSearchParams) {
    var text = urlToStringValue(value);
    var data;
    try { data = urlDataFromJson(B.urlSet(this._p.href, prop, text)); } catch (_) { return false; }
    if (!data) return false;
    copyUrlParts(this._p, data);
    if (syncSearchParams) this._syncSearchParams();
    return true;
  };
  URL.prototype.toString = function () { return this._p.href; };
  URL.prototype.toJSON = function () { return this._p.href; };
  Object.defineProperties(URL.prototype, {
    href: {
      get: function () { return this._p.href; },
      set: function (v) {
        var u = new URL(urlToStringValue(v));
        copyUrlParts(this._p, u._p);
        this._syncSearchParams();
      }
    },
    origin: { get: function () { return this._p.origin; } },
    protocol: { get: function () { return this._p.protocol; }, set: function (v) { this._applyUrlSet('protocol', v, false); } },
    username: { get: function () { return this._p.username; }, set: function (v) { this._applyUrlSet('username', v, false); } },
    password: { get: function () { return this._p.password; }, set: function (v) { this._applyUrlSet('password', v, false); } },
    host: { get: function () { return this._p.host; }, set: function (v) { this._applyUrlSet('host', v, false); } },
    hostname: { get: function () { return this._p.hostname; }, set: function (v) { this._applyUrlSet('hostname', v, false); } },
    port: { get: function () { return this._p.port; }, set: function (v) { this._applyUrlSet('port', v, false); } },
    pathname: { get: function () { return this._p.pathname; }, set: function (v) { this._applyUrlSet('pathname', v, false); } },
    search: { get: function () { return this._p.search; }, set: function (v) { this._applyUrlSet('search', v, true); } },
    hash: { get: function () { return this._p.hash; }, set: function (v) { this._applyUrlSet('hash', v, false); } },
    searchParams: { get: function () { return this._searchParams; } },
  });
  URL.canParse = function (input, base) { try { new URL(input, base); return true; } catch (_) { return false; } };
  globalThis.URL = URL;
  globalThis.URLSearchParams = URLSearchParams;
  function AbortSignalClass() {
    this.aborted = false;
    this.reason = undefined;
    this.onabort = null;
    this._listeners = [];
  }
  AbortSignalClass.prototype.addEventListener = function (type, fn, opts) {
    if (type !== 'abort' || typeof fn !== 'function' || this.aborted) return;
    this._listeners.push({ fn: fn, once: Boolean(opts && opts.once) });
  };
  AbortSignalClass.prototype.removeEventListener = function (type, fn) {
    if (type !== 'abort') return;
    this._listeners = this._listeners.filter(function (e) { return e.fn !== fn; });
  };
  AbortSignalClass.prototype.throwIfAborted = function () {
    if (this.aborted) throw this.reason !== undefined ? this.reason : makeDomError('AbortError', 'The operation was aborted');
  };
  AbortSignalClass.prototype._dispatchAbort = function (reason) {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason === undefined ? makeDomError('AbortError', 'This operation was aborted') : reason;
    var ev = { type: 'abort', target: this };
    var list = this._listeners.slice();
    this._listeners = [];
    for (var i = 0; i < list.length; i++) {
      try { list[i].fn.call(this, ev); } catch (e) { try { globalThis.console.error(e); } catch (_) {} }
    }
    if (typeof this.onabort === 'function') {
      try { this.onabort.call(this, ev); } catch (e) { try { globalThis.console.error(e); } catch (_) {} }
    }
  };
  AbortSignalClass.prototype._addAbortAlgorithm = function (fn) {
    if (typeof fn !== 'function') return;
    if (this.aborted) { try { fn(); } catch (_) {} return; }
    this._listeners.push({ fn: fn, once: true });
  };
  AbortSignalClass.abort = function (reason) { var c = new AbortController(); c.abort(reason); return c.signal; };
  AbortSignalClass.timeout = function (ms) {
    var c = new AbortController();
    globalThis.setTimeout(function () { c.abort(makeDomError('TimeoutError', 'The operation timed out.')); }, Number(ms) || 0);
    return c.signal;
  };
  AbortSignalClass.any = function (signals) {
    var c = new AbortController();
    var arr = Array.prototype.slice.call(signals || []);
    for (var i = 0; i < arr.length; i++) {
      (function (sig) {
        if (sig.aborted) { c.abort(sig.reason); return; }
        if (typeof sig.addEventListener === 'function') sig.addEventListener('abort', function () { c.abort(sig.reason); }, { once: true });
      })(arr[i]);
    }
    return c.signal;
  };
  function AbortController() { this.signal = new AbortSignalClass(); }
  AbortController.prototype.abort = function (reason) {
    this.signal._dispatchAbort(reason === undefined ? makeDomError('AbortError', 'This operation was aborted') : reason);
  };
  function abortReasonErrorJson(reason) {
    var name = 'AbortError';
    var message = 'The operation was aborted';
    var code = 'ABORT_ERR';
    if (reason !== undefined && reason !== null) {
      if (typeof reason === 'object') {
        if (reason.message !== undefined && reason.message !== null && String(reason.message) !== '') message = String(reason.message);
        else {
          try { var str = String(reason); if (str && str !== '[object Object]') message = str; } catch (_) {}
        }
        if (reason.name && String(reason.name) !== 'Error') name = String(reason.name);
        if (reason.code) code = String(reason.code);
      } else {
        message = String(reason) || message;
      }
    }
    return JSON.stringify({ name: name, message: message, code: code });
  }
  globalThis.AbortController = AbortController;
  globalThis.AbortSignal = AbortSignalClass;
  function structuredCloneImpl(value, seen) {
    if (value === null || value === undefined) return value;
    var type = typeof value;
    if (type === 'boolean' || type === 'number' || type === 'string' || type === 'bigint') return value;
    if (type === 'function' || type === 'symbol') throw makeDomError('DataCloneError', 'Could not clone value');
    if (type !== 'object') throw makeDomError('DataCloneError', 'Could not clone value');
    if (seen.has(value)) return seen.get(value);
    var tag = Object.prototype.toString.call(value);
    if (tag === '[object Promise]' || tag === '[object WeakMap]' || tag === '[object WeakSet]' || tag === '[object Symbol]') {
      throw makeDomError('DataCloneError', 'Could not clone value');
    }
    if (value instanceof Date) { var d = new Date(value.getTime()); seen.set(value, d); return d; }
    if (value instanceof RegExp) {
      var r = new RegExp(value.source, value.flags);
      r.lastIndex = value.lastIndex;
      seen.set(value, r);
      return r;
    }
    if (value instanceof Error) {
      var err = new Error(value.message === undefined ? '' : String(value.message));
      err.name = value.name === undefined ? 'Error' : String(value.name);
      if (value.stack !== undefined) {
        try { err.stack = value.stack; } catch (_) {}
      }
      seen.set(value, err);
      var errorKeys = Object.keys(value);
      for (var ei = 0; ei < errorKeys.length; ei++) {
        var ek = errorKeys[ei];
        if (ek === 'name' || ek === 'message' || ek === 'stack') continue;
        try {
          Object.defineProperty(err, ek, { value: structuredCloneImpl(value[ek], seen), writable: true, enumerable: true, configurable: true });
        } catch (_) {}
      }
      if (value.cause !== undefined) {
        try { Object.defineProperty(err, 'cause', { value: structuredCloneImpl(value.cause, seen), writable: true, enumerable: false, configurable: true }); } catch (_) {}
      }
      return err;
    }
    if (value instanceof ArrayBuffer) {
      var ab = value.slice(0);
      seen.set(value, ab);
      return ab;
    }
    if (ArrayBuffer.isView(value)) {
      var clonedBuffer = structuredCloneImpl(value.buffer, seen);
      if (value instanceof DataView) {
        var dv = new DataView(clonedBuffer, value.byteOffset, value.byteLength);
        seen.set(value, dv);
        return dv;
      }
      var view = new value.constructor(clonedBuffer, value.byteOffset, value.length);
      seen.set(value, view);
      return view;
    }
    if (value instanceof Map) {
      var map = new Map();
      seen.set(value, map);
      value.forEach(function (v, k) { map.set(structuredCloneImpl(k, seen), structuredCloneImpl(v, seen)); });
      return map;
    }
    if (value instanceof Set) {
      var set = new Set();
      seen.set(value, set);
      value.forEach(function (v) { set.add(structuredCloneImpl(v, seen)); });
      return set;
    }
    if (Array.isArray(value)) {
      var arr = new Array(value.length);
      seen.set(value, arr);
      for (var i = 0; i < value.length; i++) {
        if (Object.prototype.hasOwnProperty.call(value, i)) arr[i] = structuredCloneImpl(value[i], seen);
      }
      return arr;
    }
    var obj = {};
    seen.set(value, obj);
    var keys = Object.keys(value);
    for (var j = 0; j < keys.length; j++) {
      var key = keys[j];
      Object.defineProperty(obj, key, {
        value: structuredCloneImpl(value[key], seen),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return obj;
  }
  globalThis.structuredClone = function (value) { return structuredCloneImpl(value, new Map()); };
  globalThis.performance = {
    now: function () { return B.performanceNow(); },
    timeOrigin: 0,
    mark: function () {}, measure: function () {}, clearMarks: function () {}, clearMeasures: function () {},
    getEntries: function () { return []; }, getEntriesByName: function () { return []; }, getEntriesByType: function () { return []; },
  };
  function fillRandomBytes(bytes) {
    var hex;
    try { hex = B.randomHex(bytes.length); } catch (_) { throw makeDomError('NotSupportedError', 'A secure random source is unavailable'); }
    if (typeof hex !== 'string' || hex.length < bytes.length * 2) throw makeDomError('NotSupportedError', 'A secure random source is unavailable');
    for (var i = 0; i < bytes.length; i++) {
      var pair = hex.substr(i * 2, 2);
      if (pair.length !== 2 || !/^[0-9a-fA-F]{2}$/.test(pair)) throw makeDomError('NotSupportedError', 'A secure random source is unavailable');
      bytes[i] = parseInt(pair, 16);
    }
  }
  function validateRandomArray(arr, method) {
    if (!arr || typeof arr !== 'object' || !ArrayBuffer.isView(arr) || arr instanceof DataView) {
      throw new TypeError("Failed to execute '" + method + "' on 'Crypto': parameter 1 is not of type 'ArrayBufferView'");
    }
    var tag = Object.prototype.toString.call(arr);
    if (tag === '[object Float16Array]' || tag === '[object Float32Array]' || tag === '[object Float64Array]' || tag === '[object DataView]') {
      throw new TypeError("Failed to execute '" + method + "' on 'Crypto': The provided ArrayBufferView is not an integer array");
    }
    if (arr.byteLength > 65536) throw makeDomError('QuotaExceededError', "Failed to execute 'getRandomValues' on 'Crypto': The ArrayBufferView's byte length exceeds 65536 bytes.");
    return arr;
  }
  globalThis.crypto = {
    getRandomValues: function (arr) {
      validateRandomArray(arr, 'getRandomValues');
      fillRandomBytes(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
      return arr;
    },
    randomUUID: function () {
      var id;
      try { id = B.randomUUID(); } catch (_) { throw makeDomError('NotSupportedError', 'A secure random source is unavailable'); }
      if (typeof id !== 'string') throw makeDomError('NotSupportedError', 'A secure random source is unavailable');
      return id;
    },
  };
  function encodingName(enc) { return String(enc || 'utf8').trim().toLowerCase().replace(/_/g, '-'); }
  function bytesFromString(str, encoding) {
    var e = encodingName(encoding);
    if (e === 'utf8' || e === 'utf-8') return utf8EncodeString(str);
    if (e === 'base64') {
      var bin = atob(str);
      var arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return arr;
    }
    if (e === 'hex') {
      var clean = String(str);
      if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) throw new TypeError('Invalid hex string');
      var h = new Uint8Array(clean.length / 2);
      for (var j = 0; j < h.length; j++) h[j] = parseInt(clean.substr(j * 2, 2), 16);
      return h;
    }
    if (e === 'binary' || e === 'latin1') {
      var b = new Uint8Array(String(str).length);
      for (var k = 0; k < b.length; k++) b[k] = String(str).charCodeAt(k) & 255;
      return b;
    }
    throw new TypeError('Unknown encoding: ' + encoding);
  }
  function binaryStringFromBytes(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }
  function bufferRangeError(message) {
    var e = new RangeError(message || 'The value is out of range');
    e.code = 'ERR_OUT_OF_RANGE';
    return e;
  }
  function bufferArgTypeError(message) {
    var e = new TypeError(message || 'Invalid argument type');
    e.code = 'ERR_INVALID_ARG_TYPE';
    return e;
  }
  function bufferStartOffset(value) {
    if (value === undefined) return 0;
    var n = Number(value);
    if (Number.isNaN(n)) return 0;
    n = n < 0 ? Math.ceil(n) : Math.floor(n);
    if (n < 0) return 0;
    return n;
  }
  function bufferEndOffset(value, len) {
    if (value === undefined) return len;
    var n = Number(value);
    if (Number.isNaN(n)) return 0;
    n = n < 0 ? Math.ceil(n) : Math.floor(n);
    if (n < 0) return 0;
    if (n > len) return len;
    return n;
  }
  class Buffer extends Uint8Array {
    constructor(value, byteOffset, length) {
      if (typeof value === 'number') super(value);
      else if (value instanceof ArrayBuffer) {
        if (byteOffset === undefined) super(value, 0, value.byteLength);
        else if (length === undefined) super(value, byteOffset, Math.max(0, value.byteLength - byteOffset));
        else super(value, byteOffset, length);
      } else if (ArrayBuffer.isView(value)) super(value.buffer, value.byteOffset, value.byteLength);
      else if (value && typeof value.length === 'number') super(value);
      else super(0);
    }
    toString(encoding, start, end) {
      var len = this.length;
      var s = bufferStartOffset(start);
      if (s > len) s = len;
      var e = bufferEndOffset(end, len);
      if (e <= s) return '';
      var bytes = new Uint8Array(this.buffer, this.byteOffset + s, e - s);
      var enc = encodingName(encoding);
      if (enc === 'utf8' || enc === 'utf-8') return utf8DecodeBytes(bytes, false, false);
      if (enc === 'base64') return btoa(binaryStringFromBytes(bytes));
      if (enc === 'hex') {
        var out = '';
        for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
        return out;
      }
      if (enc === 'binary' || enc === 'latin1') return binaryStringFromBytes(bytes);
      throw new TypeError('Unknown encoding: ' + encoding);
    }
    slice(start, end) { return this.subarray(start, end); }
    equals(other) {
      if (!other || other.length !== this.length) return false;
      for (var i = 0; i < this.length; i++) if (this[i] !== other[i]) return false;
      return true;
    }
    copy(target, targetStart, sourceStart, sourceEnd) {
      var targetLen = target && typeof target.length === 'number' ? target.length : 0;
      var tsRaw = targetStart === undefined ? 0 : Number(targetStart);
      var ssRaw = sourceStart === undefined ? 0 : Number(sourceStart);
      var seRaw = sourceEnd === undefined ? this.length : Number(sourceEnd);
      if (tsRaw < 0) throw bufferRangeError('The value of "targetStart" is out of range. It must be >= 0.');
      if (ssRaw < 0) throw bufferRangeError('The value of "sourceStart" is out of range. It must be >= 0 && <= ' + this.length + '.');
      if (seRaw < 0) throw bufferRangeError('The value of "sourceEnd" is out of range. It must be >= 0.');
      var ts = tsRaw >>> 0;
      var ss = ssRaw >>> 0;
      var se = seRaw >>> 0;
      if (ss > this.length) throw bufferRangeError('The value of "sourceStart" is out of range. It must be >= 0 && <= ' + this.length + '.');
      var end = Math.min(se, this.length);
      var count = Math.min(end - ss, targetLen - ts);
      if (count <= 0) return 0;
      for (var i = 0; i < count; i++) target[ts + i] = this[ss + i];
      return count;
    }
    fill(value, offset, end, encoding) {
      if (encoding === undefined && typeof value === 'string') {
        if (typeof end === 'string') {
          encoding = end;
          end = undefined;
        }
        if (typeof offset === 'string') {
          encoding = offset;
          offset = 0;
          end = undefined;
        }
      }
      var start;
      if (offset === undefined) {
        start = 0;
        end = undefined;
      } else {
        if (typeof offset !== 'number') throw bufferArgTypeError('The "offset" argument must be of type number');
        if (!isFinite(offset) || offset < 0 || Math.floor(offset) !== offset) throw bufferRangeError('The value of "offset" is out of range.');
        start = offset;
      }
      var finish;
      if (end === undefined) finish = this.length;
      else {
        if (typeof end !== 'number') throw bufferArgTypeError('The "end" argument must be of type number');
        if (!isFinite(end) || end < 0 || Math.floor(end) !== end || end > this.length) throw bufferRangeError('The value of "end" is out of range.');
        finish = end;
      }
      if (start >= finish || start >= this.length) return this;
      if (typeof value === 'number') {
        for (var i = start; i < finish; i++) this[i] = value & 255;
        return this;
      }
      var bytes = bytesFromString(String(value), encoding);
      if (!bytes.length) return this;
      for (var j = start; j < finish; j++) this[j] = bytes[(j - start) % bytes.length] || 0;
      return this;
    }
  }
  Buffer.from = function (value, encodingOrOffset, length) {
    if (typeof value === 'string') {
      var bytes = bytesFromString(value, encodingOrOffset);
      var b = new Buffer(bytes.length);
      b.set(bytes);
      return b;
    }
    if (value instanceof ArrayBuffer) return new Buffer(value, encodingOrOffset, length);
    if (ArrayBuffer.isView(value)) {
      var src = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      var copy = new Buffer(src.length);
      copy.set(src);
      return copy;
    }
    if (Array.isArray(value) || (value && typeof value.length === 'number')) {
      var arr = new Buffer(value.length);
      for (var i = 0; i < value.length; i++) arr[i] = Number(value[i]) & 255;
      return arr;
    }
    throw new TypeError('The first argument must be of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object.');
  };
  Buffer.alloc = function (size, fillValue, encoding) {
    var b = new Buffer(Number(size) || 0);
    if (fillValue !== undefined) b.fill(fillValue, 0, b.length, encoding);
    return b;
  };
  Buffer.allocUnsafe = function (size) { return new Buffer(Number(size) || 0); };
  Buffer.concat = function (list, totalLength) {
    if (!Array.isArray(list)) throw new TypeError('The "list" argument must be an instance of Array.');
    var total = totalLength === undefined ? list.reduce(function (sum, item) { return sum + item.length; }, 0) : Number(totalLength);
    var out = new Buffer(total);
    var offset = 0;
    for (var i = 0; i < list.length; i++) {
      var chunk = list[i];
      var take = Math.min(chunk.length, total - offset);
      for (var j = 0; j < take; j++) out[offset + j] = chunk[j];
      offset += take;
    }
    return out;
  };
  Buffer.isBuffer = function (value) { return value instanceof Buffer; };
  globalThis.Buffer = Buffer;

  var reqSeq = 0;
  var reqEntries = Object.create(null);
  var handlers = Object.create(null);
  var requestHandler = null;
  function dispatchRequest(payloadJson, optionsJson) {
    if (typeof requestHandler !== 'function') throw new Error('request handler not registered');
    var payload = JSON.parse(payloadJson || '{}');
    var options = JSON.parse(optionsJson || '{}');
    return requestHandler(payload, options);
  }
  function dispatchCallback(id, errJson, respJson, body) {
    var entry = reqEntries[id];
    if (!entry) return;
    delete reqEntries[id];
    if (entry.signal && entry.onAbort && typeof entry.signal.removeEventListener === 'function') {
      try { entry.signal.removeEventListener('abort', entry.onAbort); } catch (_) {}
    }
    var cb = entry.cb;
    if (typeof cb !== 'function') return;
    var err = null;
    if (errJson) {
      try {
        var eo = JSON.parse(errJson);
        err = new Error(eo.message || 'request failed');
        if (eo.name) err.name = eo.name;
        if (eo.code) err.code = eo.code;
      } catch (_) { err = new Error('request failed'); }
    }
    var resp = null;
    if (respJson) { try { resp = JSON.parse(respJson); } catch (_) { resp = null; } }
    var text = typeof body === 'string' ? body : (body === undefined || body === null ? '' : String(body));
    try { cb(err, resp, text); } catch (e) { try { B.console('error', [String(e && e.stack || e)]); } catch (_) {} }
  }
  function timerFire(id) {
    var e = timerEntries[id];
    if (!e) return;
    delete timerEntries[id];
    e.fn.apply(undefined, e.args);
  }
  function seedGlobals(json) {
    if (!json) return;
    var data;
    try { data = JSON.parse(json); } catch (_) { return; }
    if (!data || typeof data !== 'object') return;
    var keys = Object.keys(data);
    for (var i = 0; i < keys.length; i++) globalThis[keys[i]] = data[keys[i]];
  }
  function snapshotGlobals() {
    function isPlain(v, seen, depth) {
      if (v === null) return true;
      var t = typeof v;
      if (t === 'string' || t === 'number' || t === 'boolean' || t === 'undefined') return true;
      if (t !== 'object') return false;
      if (depth > 4 || seen.indexOf(v) >= 0) return false;
      if (Object.prototype.toString.call(v) === '[object Array]') {
        seen.push(v);
        for (var i = 0; i < v.length; i++) {
          if (!isPlain(v[i], seen, depth + 1)) { seen.pop(); return false; }
        }
        seen.pop();
        return true;
      }
      var proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return false;
      seen.push(v);
      var ks = Object.keys(v);
      for (var j = 0; j < ks.length; j++) {
        if (!isPlain(v[ks[j]], seen, depth + 1)) { seen.pop(); return false; }
      }
      seen.pop();
      return true;
    }
    var out = {};
    var keys = Object.keys(globalThis);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k.indexOf('__') !== 0) continue;
      var v;
      try { v = globalThis[k]; } catch (_) { continue; }
      if (isPlain(v, [], 0)) out[k] = v;
    }
    try { return JSON.stringify(out); } catch (_) { return '{}'; }
  }
  globalThis.lx = {
    EVENT_NAMES: meta.EVENT_NAMES || { request: 'request', inited: 'inited', updateAlert: 'updateAlert' },
    on: function (event, fn) {
      handlers[event] = fn;
      if (event === 'request') {
        requestHandler = fn;
        B.setRequestHandler(dispatchRequest);
      }
    },
    send: function (event, payload) {
      var json = 'null';
      try { json = JSON.stringify(payload === undefined ? null : payload); } catch (_) { json = 'null'; }
      B.send(String(event), json);
    },
    request: function (url, options, callback) {
      if (typeof options === 'function') { callback = options; options = {}; }
      var id = ++reqSeq;
      var signal = options && options.signal;
      var entry = { cb: typeof callback === 'function' ? callback : null, signal: signal || null, onAbort: null };
      if (signal && typeof signal.addEventListener === 'function') {
        entry.onAbort = function () {
          try { B.abortRequest(id, abortReasonErrorJson(signal.reason)); } catch (_) {}
        };
        if (!signal.aborted) signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      reqEntries[id] = entry;
      if (signal && signal.aborted) {
        var preAbortJson = abortReasonErrorJson(signal.reason);
        Promise.resolve().then(function () {
          dispatchCallback(id, preAbortJson, '', '');
        });
        return;
      }
      var optsJson = '{}';
      if (options) {
        var copy = {};
        for (var k in options) {
          if (Object.prototype.hasOwnProperty.call(options, k) && k !== 'signal') copy[k] = options[k];
        }
        try { optsJson = JSON.stringify(copy); } catch (_) { optsJson = '{}'; }
      }
      var urlStr = typeof url === 'string' ? url : String(url == null ? '' : url);
      B.request(id, urlStr, optsJson);
    },
    env: meta.env || 'desktop',
    version: meta.version || '2.0.0',
    currentScriptInfo: meta.currentScriptInfo || {},
    utils: {
      crypto: {
        md5: function (text) { return B.utilsMd5(String(text)); },
        aesEncrypt: function (data, mode, key) {
          var kind = (typeof data === 'string') ? 'string' : (data && data.byteLength !== undefined) ? 'bytes' : 'json';
          var value = kind === 'string' ? data : kind === 'bytes' ? Array.prototype.slice.call(new Uint8Array(data.buffer ? data.buffer : data)) : data;
          var res = B.utilsAesEncrypt(JSON.stringify({ kind: kind, value: value }), String(mode || ''), String(key || ''));
          var arr = JSON.parse(res);
          return new Uint8Array(arr);
        }
      },
      buffer: {
        from: function (data, encoding) {
          var kind = (typeof data === 'string') ? 'string' : (data && data.byteLength !== undefined) ? 'bytes' : 'json';
          var value = kind === 'string' ? data : kind === 'bytes' ? Array.prototype.slice.call(new Uint8Array(data.buffer ? data.buffer : data)) : data;
          var res = B.utilsBufferFrom(JSON.stringify({ kind: kind, value: value }), String(encoding || 'utf-8'));
          return new Uint8Array(JSON.parse(res));
        },
        bufToString: function (buf, encoding) {
          var arr;
          if (buf && buf.byteLength !== undefined) arr = Array.prototype.slice.call(new Uint8Array(buf.buffer ? buf.buffer : buf));
          else if (Array.isArray(buf)) arr = buf.slice();
          else arr = [];
          return B.utilsBufferToString(JSON.stringify(arr), String(encoding || 'utf-8'));
        }
      }
    }
  };
  B.register({
    request: dispatchRequest,
    callback: dispatchCallback,
    timerFire: timerFire,
    seed: seedGlobals,
    snapshot: snapshotGlobals,
  });
})();`;

function vmCryptoRandomBytes(length) {
  const provider = getNodeCrypto();
  if (!provider) throw new Error('secure random source unavailable');
  const out = new Uint8Array(length);
  if (typeof provider.randomBytes === 'function') {
    const bytes = provider.randomBytes(length);
    if (!bytes || typeof bytes.length !== 'number' || bytes.length < length) throw new Error('secure random source returned insufficient bytes');
    for (let i = 0; i < length; i++) out[i] = bytes[i] & 255;
    return out;
  }
  if (typeof provider.getRandomValues === 'function') {
    let filled = 0;
    while (filled < out.length) {
      const chunk = out.subarray(filled, Math.min(out.length, filled + 65536));
      provider.getRandomValues(chunk);
      filled += chunk.length;
    }
    return out;
  }
  throw new Error('secure random source unavailable');
}

function vmRandomHex(byteLength) {
  const raw = Math.floor(Number(byteLength) || 0);
  const length = Math.max(0, Math.min(raw, 65536));
  const bytes = vmCryptoRandomBytes(length);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return hex;
}

function vmRandomUUID() {
  const provider = getNodeCrypto();
  if (!provider) throw new Error('secure random source unavailable');
  if (typeof provider.randomUUID === 'function') {
    const id = provider.randomUUID();
    if (typeof id !== 'string' || !id) throw new Error('secure random source returned invalid uuid');
    return id;
  }
  const bytes = vmCryptoRandomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

function executeScriptGenerationVm(vm, key, executionText, fullText, scriptState, options = {}) {
  const probe = Boolean(options && options.probe === true);
  const sandboxHost = { inited: null, updateAlert: null };
  const lx = createHost(key, sandboxHost, fullText, { trackBackends: !probe });
  const timerRuntime = createScriptTimerRuntime(sandboxHost);
  const vmRequestAborters = new Map();
  if (typeof lx.__setRequestAuthorizer === 'function') {
    lx.__setRequestAuthorizer(() => ({ source: key, abandoned: false, initializing: true }));
  }
  const hostConsole = createScriptConsole(Boolean(scriptState.muted), scriptState.consoleLogs);
  const observationId = ++OBSERVATION_GEN_SEQ;
  const seedKeys = new Set();
  try {
    for (const k of Object.keys(globalThis)) {
      if (!k.startsWith('__')) continue;
      let v;
      try { v = globalThis[k]; } catch (_) { continue; }
      if (v !== undefined) seedKeys.add(k);
    }
  } catch (_) { /* ignore */ }
  let vmLifecycle = null;
  let vmRequestDispatch = null;
  const hostTimers = new Map();
  let hostTimerSeq = 0;
  const syncVmObservations = () => {
    // 动态探测只验证脚本能否初始化/注册，不得把脚本写入的宿主观察全局落回真实 global。
    if (probe || !vmLifecycle || typeof vmLifecycle.snapshot !== 'function') return;
    let data;
    try {
      const raw = vmLifecycle.snapshot();
      if (typeof raw !== 'string' || raw === '{}') return;
      data = JSON.parse(raw);
    } catch (_) { return; }
    if (!data || typeof data !== 'object') return;
    const retired = typeof lx.__isGenerationRetired === 'function' && lx.__isGenerationRetired();
    for (const [obsKey, obsValue] of Object.entries(data)) {
      if (!obsKey.startsWith('__')) continue;
      if (obsValue === null || obsValue === undefined) continue;
      if (retired) {
        const allowRetired = seedKeys.has(obsKey) || (typeof obsValue === 'object');
        if (!allowRetired) continue;
      }
      const owner = OBSERVATION_OWNERS.get(obsKey) || 0;
      if (obsValue !== null && typeof obsValue === 'object' && !Array.isArray(obsValue)) {
        // 纯对象观察容器按字段合并，保留新/旧代各自写入的字段（如 old/new 结果盒）
        let target = globalThis[obsKey];
        if (!target || typeof target !== 'object' || Array.isArray(target)) target = {};
        for (const [field, value] of Object.entries(obsValue)) {
          if (value === null || value === undefined) continue;
          const fieldKey = obsKey + '.' + field;
          const fieldOwner = OBSERVATION_OWNERS.get(fieldKey) || 0;
          if (retired && fieldOwner > observationId) continue;
          OBSERVATION_OWNERS.set(fieldKey, Math.max(fieldOwner, observationId));
          try { target[field] = value; } catch (_) { /* ignore */ }
        }
        if (retired && owner > observationId) {
          try { globalThis[obsKey] = target; } catch (_) { /* ignore */ }
          continue;
        }
        OBSERVATION_OWNERS.set(obsKey, Math.max(owner, observationId));
        try { globalThis[obsKey] = target; } catch (_) { /* ignore */ }
        continue;
      }
      if (retired && owner > observationId) continue;
      OBSERVATION_OWNERS.set(obsKey, Math.max(owner, observationId));
      try { globalThis[obsKey] = obsValue; } catch (_) { /* ignore */ }
    }
  };
  const seedVmFromHost = () => {
    if (probe || !vmLifecycle || typeof vmLifecycle.seed !== 'function') return;
    if (typeof lx.__isGenerationRetired === 'function' && lx.__isGenerationRetired()) return;
    const json = hostObservationSeedJson();
    if (json && json !== '{}') {
      try { vmLifecycle.seed(json); } catch (_) { /* ignore */ }
    }
  };
  const meta = safeJsonStringify({
    EVENT_NAMES: lx.EVENT_NAMES,
    env: lx.env,
    version: lx.version,
    currentScriptInfo: {
      name: lx.currentScriptInfo && lx.currentScriptInfo.name || key,
      description: lx.currentScriptInfo && lx.currentScriptInfo.description || '',
      version: lx.currentScriptInfo && lx.currentScriptInfo.version || '0',
      author: lx.currentScriptInfo && lx.currentScriptInfo.author || '',
      homepage: lx.currentScriptInfo && lx.currentScriptInfo.homepage || '',
    },
  }, '{}');
  const hostBridge = {
    meta() { return meta; },
    register(lifecycle) {
      vmLifecycle = lifecycle;
      return undefined;
    },
    setRequestHandler(dispatch) {
      vmRequestDispatch = dispatch;
      lx.on('request', (payload, options) => {
        if (!vmRequestDispatch) throw new Error('request handler not registered');
        seedVmFromHost();
        const payloadJson = safeJsonStringify(payload, '{}');
        const optionsJson = safeJsonStringify(handlerOptionsForVm(options), '{}');
        let result;
        try {
          result = vmRequestDispatch(payloadJson, optionsJson);
        } catch (err) {
          syncVmObservations();
          throw err;
        }
        syncVmObservations();
        if (result && typeof result.then === 'function') {
          return Promise.resolve(result).then(
            (value) => { syncVmObservations(); return value; },
            (err) => { syncVmObservations(); throw err; },
          );
        }
        return result;
      });
      return undefined;
    },
    console(kind, args) {
      try {
        const fn = typeof hostConsole[kind] === 'function' ? hostConsole[kind] : hostConsole.log;
        if (typeof fn === 'function') fn.apply(hostConsole, Array.from(args || []));
      } catch (_) { /* ignore */ }
      return undefined;
    },
    send(event, payloadJson) {
      let payload = null;
      try { payload = JSON.parse(payloadJson || 'null'); } catch (_) { payload = null; }
      lx.send(String(event), payload);
      return undefined;
    },
    urlParse(input, base) {
      try {
        const HostURL = typeof globalThis !== 'undefined' ? globalThis.URL : null;
        if (typeof HostURL !== 'function') return '{"ok":false}';
        const parsed = base === undefined || base === null ? new HostURL(String(input)) : new HostURL(String(input), String(base));
        return safeJsonStringify({
          ok: true, href: parsed.href, origin: parsed.origin, protocol: parsed.protocol,
          username: parsed.username, password: parsed.password, host: parsed.host,
          hostname: parsed.hostname, port: parsed.port, pathname: parsed.pathname,
          search: parsed.search, hash: parsed.hash,
        }, '{"ok":false}');
      } catch (_) {
        return '{"ok":false}';
      }
    },
    urlSet(href, prop, value) {
      try {
        const HostURL = typeof globalThis !== 'undefined' ? globalThis.URL : null;
        if (typeof HostURL !== 'function') return '{"ok":false}';
        const parsed = new HostURL(String(href));
        const name = String(prop);
        if (name !== 'protocol' && name !== 'username' && name !== 'password' && name !== 'host'
          && name !== 'hostname' && name !== 'port' && name !== 'pathname' && name !== 'search' && name !== 'hash') {
          return '{"ok":false}';
        }
        parsed[name] = String(value);
        return safeJsonStringify({
          ok: true, href: parsed.href, origin: parsed.origin, protocol: parsed.protocol,
          username: parsed.username, password: parsed.password, host: parsed.host,
          hostname: parsed.hostname, port: parsed.port, pathname: parsed.pathname,
          search: parsed.search, hash: parsed.hash,
        }, '{"ok":false}');
      } catch (_) {
        return '{"ok":false}';
      }
    },
    performanceNow() {
      try {
        const perf = typeof globalThis !== 'undefined' ? globalThis.performance : null;
        if (perf && typeof perf.now === 'function') return Number(perf.now());
      } catch (_) { /* ignore */ }
      return Date.now();
    },
    randomHex(byteLength) {
      return vmRandomHex(byteLength);
    },
    randomUUID() {
      return vmRandomUUID();
    },
    abortRequest(id, reason) {
      const controller = vmRequestAborters.get(String(id));
      if (!controller) return undefined;
      let info = null;
      if (typeof reason === 'string' && reason.charAt(0) === '{') {
        try { info = JSON.parse(reason); } catch (_) { info = null; }
      }
      const message = info && info.message !== undefined && info.message !== null && String(info.message) !== ''
        ? String(info.message)
        : (typeof reason === 'string' && reason && !info ? reason : 'The operation was aborted');
      const err = new Error(message);
      err.name = info && info.name && String(info.name) !== 'Error' ? String(info.name) : 'AbortError';
      err.code = info && info.code ? String(info.code) : 'ABORT_ERR';
      try { controller.abort(err); } catch (_) {
        try { controller.abort(); } catch (__) { /* ignore */ }
      }
      return undefined;
    },
    request(id, url, optionsJson) {
      let options = {};
      try { options = JSON.parse(optionsJson || '{}') || {}; } catch (_) { options = {}; }
      const idKey = String(id);
      let controller = null;
      try {
        if (typeof AbortController === 'function') controller = new AbortController();
      } catch (_) { controller = null; }
      if (controller) vmRequestAborters.set(idKey, controller);
      const hostControl = controller ? { signal: controller.signal } : null;
      lx.request(url, options, (err, resp, body) => {
        vmRequestAborters.delete(idKey);
        const errJson = err ? safeJsonStringify({
          name: err.name || 'Error',
          message: err.message || String(err),
          code: err.code || '',
        }, '{}') : '';
        let respJson = '';
        if (resp) {
          respJson = safeJsonStringify({
            statusCode: resp.statusCode,
            headers: resp.headers || {},
            body: typeof resp.body === 'string' ? resp.body : '',
          }, '{}');
        }
        const bodyText = typeof body === 'string' ? body : (body === undefined || body === null ? '' : String(body));
        try {
          if (vmLifecycle && typeof vmLifecycle.callback === 'function') {
            vmLifecycle.callback(id, errJson, respJson, bodyText);
          }
        } catch (e) {
          console.warn('[luoxue] 脚本 request 回调异常: ' + (e && e.message ? e.message : String(e)));
        } finally {
          syncVmObservations();
        }
      }, hostControl);
      return undefined;
    },
    timerSet(vmId, ms) {
      const hostTimer = timerRuntime.setTimeout(() => {
        try {
          if (vmLifecycle && typeof vmLifecycle.timerFire === 'function') vmLifecycle.timerFire(vmId);
        } catch (e) {
          console.warn('[luoxue] 音源定时回调异常: ' + (e && e.message ? e.message : String(e)));
        } finally {
          syncVmObservations();
        }
      }, ms);
      if (!hostTimer) return 0;
      const handle = ++hostTimerSeq;
      hostTimers.set(handle, hostTimer);
      return handle;
    },
    timerClear(handle) {
      const hostTimer = hostTimers.get(handle);
      if (hostTimer !== undefined) {
        hostTimers.delete(handle);
        try { timerRuntime.clearTimeout(hostTimer); } catch (_) { /* ignore */ }
      }
      return undefined;
    },
    utilsMd5(text) {
      try { return lx.utils.crypto.md5(String(text)); } catch (_) { return ''; }
    },
    utilsAesEncrypt(payloadJson, mode, key) {
      try {
        const parsed = JSON.parse(payloadJson);
        let data = parsed && parsed.value;
        if (parsed && parsed.kind === 'bytes') data = new Uint8Array(Array.isArray(data) ? data : []);
        const bytes = lx.utils.crypto.aesEncrypt(data, String(mode || ''), String(key || ''));
        return safeJsonStringify(Array.from(bytes || []), '[]');
      } catch (_) { return '[]'; }
    },
    utilsBufferFrom(payloadJson, encoding) {
      try {
        const parsed = JSON.parse(payloadJson);
        let data = parsed && parsed.value;
        if (parsed && parsed.kind === 'bytes') data = new Uint8Array(Array.isArray(data) ? data : []);
        const bytes = lx.utils.buffer.from(data, String(encoding || 'utf-8'));
        return safeJsonStringify(Array.from(bytes || []), '[]');
      } catch (_) { return '[]'; }
    },
    utilsBufferToString(arrJson, encoding) {
      try {
        const arr = JSON.parse(arrJson);
        return lx.utils.buffer.bufToString(Array.isArray(arr) ? arr : [], String(encoding || 'utf-8'));
      } catch (_) { return ''; }
    },
  };
  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox);
  sandbox[VM_BRIDGE_KEY] = hostBridge;
  try {
    const bootstrap = new vm.Script(VM_BOOTSTRAP_SOURCE, { filename: 'lx-bootstrap-' + key + '.js' });
    bootstrap.runInContext(context);
    delete sandbox[VM_BRIDGE_KEY];
    const script = new vm.Script(executionText, { filename: 'lx-source-' + key + '.js' });
    // 初始化前把宿主观察值（测试 __ 前缀纯数据）注入，初始化后同步观察值。
    if (!probe && vmLifecycle && typeof vmLifecycle.seed === 'function') {
      const seedJson = hostObservationSeedJson();
      if (seedJson && seedJson !== '{}') {
        try { vmLifecycle.seed(seedJson); } catch (_) { /* ignore */ }
      }
    }
    script.runInContext(context);
    syncVmObservations();
    if (!probe && typeof setTimeout === 'function') {
      try { setTimeout(() => syncVmObservations(), 0); } catch (_) { /* ignore */ }
    }
  } catch (e) {
    clearTimerRuntime(timerRuntime);
    if (typeof lx.__retireGeneration === 'function') {
      try { lx.__retireGeneration(); } catch (_) { /* ignore */ }
    }
    fail('failed', t('音源脚本执行失败：{msg}', { msg: e && e.message ? e.message : String(e) }));
  } finally {
    try { delete sandbox[VM_BRIDGE_KEY]; } catch (_) { /* ignore */ }
  }
  scriptState.timerRuntime = timerRuntime;
  return { sandbox: sandboxHost, lx, timerRuntime, realmKind: 'vm' };
}

// 无 vm 时脚本与插件同 realm：先让插件模块锁定已捕获的 host，再移除脚本可经
// 真实 global（构造器链/Function('return this')()）读到的宿主能力。
const FAIL_CLOSED_STRIPPED_GLOBALS = [
  'host', 'process', 'require', 'module', 'exports', '__dirname', '__filename',
  'global', 'Buffer', 'setImmediate', 'clearImmediate',
];

function isolateHostGlobalsForFailClosed() {
  captureHostForIsolation();
  const stillReadable = [];
  for (const name of FAIL_CLOSED_STRIPPED_GLOBALS) {
    if (!(name in globalThis)) continue;
    let removed = false;
    try { removed = delete globalThis[name]; } catch (_) { removed = false; }
    if (!removed) {
      try { globalThis[name] = undefined; } catch (_) { /* ignore */ }
    }
    let value;
    try { value = globalThis[name]; } catch (_) { value = undefined; }
    if (value !== undefined && value !== null) stillReadable.push(name);
  }
  if (stillReadable.length) {
    throw new Error('宿主能力无法从全局隔离：' + stillReadable.join(', '));
  }
}

/** 无独立 realm（QuickJS / node:vm 不可用）fail-closed：仅原生同 realm 加载初始代，
 *  执行前从 globalThis 移除宿主能力（插件改走捕获引用），不因放弃而重建；
 *  放弃时排空旧 handler 后才允许新 job。 */
function executeScriptGenerationFailClosed(key, executionText, fullText, scriptState, options = {}) {
  const probe = Boolean(options && options.probe === true);
  try {
    isolateHostGlobalsForFailClosed();
  } catch (e) {
    fail('failed', t('音源脚本执行失败：{msg}', { msg: e && e.message ? e.message : String(e) }));
  }
  const sandboxHost = { inited: null, updateAlert: null };
  const lx = createHost(key, sandboxHost, fullText, { trackBackends: !probe });
  const timerRuntime = createScriptTimerRuntime(sandboxHost);
  if (typeof lx.__setRequestAuthorizer === 'function') {
    lx.__setRequestAuthorizer(() => ({ source: key, abandoned: false, initializing: true }));
  }
  const previous = globalThis.lx;
  try {
    globalThis.lx = lx;
    new Function('lx', 'console', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', executionText)(
      lx,
      createScriptConsole(Boolean(scriptState.muted), scriptState.consoleLogs),
      timerRuntime.setTimeout,
      timerRuntime.setInterval,
      timerRuntime.clearTimeout,
      timerRuntime.clearInterval,
    );
  } catch (e) {
    clearTimerRuntime(timerRuntime);
    fail('failed', t('音源脚本执行失败：{msg}', { msg: e && e.message ? e.message : String(e) }));
  } finally {
    if (previous === undefined) delete globalThis.lx; else globalThis.lx = previous;
  }
  scriptState.timerRuntime = timerRuntime;
  return { sandbox: sandboxHost, lx, timerRuntime, realmKind: 'fail-closed' };
}

function executeScriptGeneration(key, executionText, fullText, scriptState, generationShared) {
  const vm = typeof getVmModule === 'function' ? getVmModule() : null;
  if (vm && typeof vm.createContext === 'function' && typeof vm.Script === 'function') {
    return executeScriptGenerationVm(vm, key, executionText, fullText, scriptState);
  }
  return executeScriptGenerationFailClosed(key, executionText, fullText, scriptState);
}

/** 重新执行脚本构建新一代隔离宿主；仅 Node/vm 环境在上代 handler 被放弃/超时而退役后调用。 */
function createGenerationRuntime(key, executionText, fullText, scriptState, generationShared, hooks = {}) {
  const setup = executeScriptGeneration(key, executionText, fullText, scriptState, generationShared);
  if (typeof hooks.onSetup === 'function') hooks.onSetup(setup);
  const isCancelled = () => typeof hooks.isCancelled === 'function' && hooks.isCancelled();
  const makeUnloaded = () => {
    const err = new Error('source unloaded');
    err.code = 'SOURCE_UNLOADED';
    return err;
  };
  const cleanupFailed = () => {
    try { if (setup.sandbox && typeof setup.sandbox.onInited === 'function') setup.sandbox.onInited(null); } catch (_) { /* ignore */ }
    try { clearTimerRuntime(setup.timerRuntime); } catch (_) { /* ignore */ }
    try { if (setup.lx && typeof setup.lx.__retireGeneration === 'function') setup.lx.__retireGeneration(); } catch (_) { /* ignore */ }
  };
  const finish = (inited) => {
    try {
      if (isCancelled()) throw makeUnloaded();
      validateRegistration(setup.lx, inited, setup.timerRuntime);
      if (isCancelled()) throw makeUnloaded();
      if (setup.timerRuntime) setup.timerRuntime.loading = false;
      return {
        lx: setup.lx,
        timerRuntime: setup.timerRuntime,
        rawHandler: setup.lx.__handlers.request,
        inited,
        realmKind: setup.realmKind || 'vm',
      };
    } catch (e) {
      cleanupFailed();
      throw e;
    } finally {
      if (typeof hooks.onDone === 'function') hooks.onDone(setup);
    }
  };
  if (setup.sandbox.inited) return finish(setup.sandbox.inited);
  return waitInited(setup.sandbox, INITED_WAIT).then(
    (inited) => finish(inited),
    (err) => {
      cleanupFailed();
      try { if (typeof hooks.onDone === 'function') hooks.onDone(setup); } catch (_) { /* ignore */ }
      throw err;
    },
  );
}

function loadInto(name, source, importedAt, extra = {}) {
  const key = String(name || '').trim();
  const executionText = String(source || '');
  const fullText = typeof extra.originalSource === 'string' ? extra.originalSource : executionText;
  if (!key) fail('setup', '请给音源起一个名字');
  if (loaded.size >= MAX_SCRIPTS && !loaded.has(key)) fail('setup', t('最多导入 {n} 个音源', { n: MAX_SCRIPTS }));
  if (!fullText.trim()) fail('setup', '脚本内容为空');
  if (fullText.length > MAX_SCRIPT_SIZE) fail('setup', '脚本过大（上限 4 MB）');

  const scriptInfo = parseScriptInfo(fullText, key);
  const infoName = scriptInfo.name || key;
  const wrapperPlan = extra.wrapperPlan || null;
  const embeddedNames = wrapperPlan && Array.isArray(wrapperPlan.allChildren)
    ? wrapperPlan.allChildren
    : detectEmbeddedSourceNames(fullText);
  const disabledKeys = extra.disabledKeys instanceof Set ? extra.disabledKeys : new Set();
  const disabledInfoNames = extra.disabledInfoNames instanceof Set ? extra.disabledInfoNames : new Set();
  const selfDisabled = disabledKeys.has(key) || disabledInfoNames.has(normalizeScriptName(infoName));
  const blockedBy = wrapperPlan
    ? []
    : embeddedNames.filter((item) => disabledInfoNames.has(normalizeScriptName(item)));
  if (extra.skipDisabled && (selfDisabled || blockedBy.length > 0)) return null;
  const consoleLogs = [];
  const scriptState = {
    ...extra,
    infoName,
    embeddedNames,
    blockedBy,
    wrapperPlan,
    muted: selfDisabled || blockedBy.length > 0,
    consoleLogs,
  };

  // 初始代：脚本里 const {EVENT_NAMES...} = globalThis.lx；通过注入的 per-generation globalThis
  // 代理隔离脚本全局写入，同时在执行期间临时设置真实 globalThis.lx 兼容宿主内部检测。
  const generationShared = null;
  const createGeneration = (hooks) => createGenerationRuntime(key, executionText, fullText, scriptState, generationShared, hooks);
  const setup = executeScriptGeneration(key, executionText, fullText, scriptState, generationShared);
  const lx = setup.lx;
  const timerRuntime = setup.timerRuntime;
  const finishRegister = (value) => {
    try {
      return register(key, fullText, lx, value, importedAt, { ...scriptState, timerRuntime, createGeneration, realmKind: setup.realmKind || 'fail-closed' });
    } catch (e) {
      clearTimerRuntime(timerRuntime);
      throw e;
    }
  };
  const inited = setup.sandbox.inited;
  if (inited) return finishRegister(inited);
  // 有的脚本是异步初始化的（先 await 拉配置，或 setTimeout 里才 send(inited)），
  // 脚本执行完这一刻还没上报——等一会儿再看，别再把它当成「没初始化」。
  return waitInited(setup.sandbox, INITED_WAIT).then(finishRegister);
}

/**
 * 等脚本异步上报 inited：send 时立刻兑现，不轮询。
 * 运行时不支持定时器时直接按当前值结算，避免卡死。
 * @returns {Promise<object|null>}
 */
function waitInited(sandbox, ms) {
  return new Promise((resolve) => {
    let done = false;
    let timerId = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      sandbox.onInited = null;
      if (timerId !== null) {
        try { clearTimeout(timerId); } catch (_) { /* 已清除 */ }
      }
      resolve(value);
    };
    sandbox.onInited = finish;
    try {
      timerId = setTimeout(() => finish(sandbox.inited), ms);
    } catch (_) {
      finish(sandbox.inited);
    }
  });
}

/** 判断下载内容是否为 HTML 页面（错误页 / 登录页 / 网关提示），而非 JS 脚本 */
function looksLikeHtml(text) {
  const head = String(text || '').replace(/^\uFEFF/, '').trimStart().slice(0, 4096);
  return /^(?:<!doctype\s+html\b|<html[\s>]|<head[\s>]|<body[\s>]|<\?xml\b[\s\S]*?<html[\s>])/i.test(head);
}

/**
 * 下载后的快速安全检查：空 / 过短 / 过大 / HTML / 语法错误。
 * 不做明文字符串匹配，混淆脚本照样放行；真正的洛雪校验交给后续动态执行。
 * @returns {string|null} 失败原因，通过返回 null
 */
function checkScriptText(text) {
  const source = String(text || '');
  if (!source.trim()) return '脚本内容为空';
  if (source.trim().length < MIN_SCRIPT_LENGTH) return '内容过短';
  if (source.length > MAX_SCRIPT_SIZE) return '内容过大';
  if (looksLikeHtml(source)) return '返回了网页，不是洛雪音源脚本';
  try {
    // 只编译不执行：提前拦下语法错误的脚本，避免把坏内容交给导入流程
    new Function(source);
  } catch (e) {
    return '脚本语法错误：' + (e && e.message ? e.message : String(e));
  }
  return null;
}

/** register 与动态探测共用的初始化/处理器校验，标准完全一致 */
function validateRegistration(lx, inited, timerRuntime = null) {
  if (!inited) {
    clearTimerRuntime(timerRuntime);
    fail('failed', t('音源脚本没有完成初始化（send inited 未调用或 status 不为 true）'));
  }
  // 洛雪桌面端不要求带 status：pdone/lx-music-source 里非常刀、全豆要、幻音、溯音、
  // helloworld 都只发 { openDevTools, sources }，按 status !== true 判会把这些正常源全部误杀。
  if (inited.status === false) {
    clearTimerRuntime(timerRuntime);
    fail('failed', t('音源脚本自报初始化失败：{msg}', { msg: String(inited.message || '').trim() || '（脚本没有给原因）' }));
  }
  if (typeof lx.__handlers.request !== 'function') {
    clearTimerRuntime(timerRuntime);
    fail('failed', t('音源脚本没有注册 request 回调（未注册任何音源）'));
  }
  return Object.keys(inited.sources || {});
}

/**
 * 动态探测一份脚本能否在隔离沙箱里正常初始化并注册音源。
 * 与正式执行复用同一隔离路径：有 node:vm 时走 vm.createContext 沙箱；
 * 无 vm（QuickJS）时走已移除 host/process 等宿主全局的 fail-closed 执行；绝不退回宿主 realm new Function。
 * 不持久化、不污染 loaded / currentOrder / 缓存 / 基线；结束后恢复 globalThis.lx 并清理所有脚本定时器。
 * @returns {Promise<{ok: true, sources: string[], inited: object}|{ok: false, reason: string}>}
 */
export async function probeScript(name, source, { timeoutMs = PROBE_WAIT } = {}) {
  const fastError = checkScriptText(source);
  if (fastError) return { ok: false, reason: fastError };
  const text = String(source);
  const key = String(name || '').trim() || 'probe';
  const vm = typeof getVmModule === 'function' ? getVmModule() : null;
  const useVm = vm && typeof vm.createContext === 'function' && typeof vm.Script === 'function';
  const scriptState = { muted: true, consoleLogs: [], infoName: key };
  let setup = null;
  try {
    setup = useVm
      ? executeScriptGenerationVm(vm, key, text, text, scriptState, { probe: true })
      : executeScriptGenerationFailClosed(key, text, text, scriptState, { probe: true });
    const inited = setup.sandbox.inited || await waitInited(setup.sandbox, timeoutMs);
    const sources = validateRegistration(setup.lx, inited, setup.timerRuntime);
    return { ok: true, sources, inited };
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    return {
      ok: false,
      reason: /^音源脚本执行失败：|^脚本语法错误：|^音源脚本没有完成初始化|^音源脚本自报初始化失败|^音源脚本没有注册 request 回调/.test(msg)
        ? msg
        : t('音源脚本执行失败：{msg}', { msg }),
    };
  } finally {
    if (setup) {
      try { clearTimerRuntime(setup.timerRuntime); } catch (_) { /* ignore */ }
      try { if (setup.lx && typeof setup.lx.__retireGeneration === 'function') setup.lx.__retireGeneration(); } catch (_) { /* ignore */ }
    }
  }
}

/** 校验 inited 并把音源登记进 loaded；同步与异步两条路径共用 */
function fingerprint(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** 按需指纹：先查缓存，缺失才逐字计算；文本变化时由 syncFromDisk 清缓存 */
function hashOf(name, text) {
  const key = String(name || '');
  const cached = savedHashes.get(key);
  if (cached) return cached;
  const hash = fingerprint(text);
  savedHashes.set(key, hash);
  return hash;
}

const REGEX_PREFIX_WORDS = [
  'return', 'case', 'throw', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'yield', 'await', 'else', 'do',
];

function canStartRegex(token) {
  if (!token) return true;
  if ('([{:;,=!?&|+-*%^~<>'.includes(token)) return true;
  return REGEX_PREFIX_WORDS.includes(token);
}

function skipScriptComment(src, start, limit) {
  const next = src[start + 1];
  if (next === '/') {
    let i = start + 2;
    while (i < limit && src[i] !== '\n' && src[i] !== '\r') i++;
    return i;
  }
  let i = start + 2;
  while (i < limit && !(src[i] === '*' && src[i + 1] === '/')) i++;
  return Math.min(limit, i + 2);
}

function skipScriptString(src, start, limit) {
  const quote = src[start];
  let i = start + 1;
  while (i < limit) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === quote) return i + 1;
    i++;
  }
  return limit;
}

function skipScriptRegex(src, start, limit) {
  let i = start + 1;
  let inClass = false;
  while (i < limit) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '\n' || c === '\r') return i;
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    i++;
    if (c === '/' && !inClass) return i;
  }
  return limit;
}

function maskScriptCode(src) {
  const out = [];
  let token = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && (n === '/' || n === '*')) {
      const end = skipScriptComment(src, i, src.length);
      for (let k = i; k < end; k++) out.push(src[k] === '\n' || src[k] === '\r' ? src[k] : ' ');
      i = end;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const end = skipScriptString(src, i, src.length);
      const closed = end > i + 1 && src[end - 1] === c;
      for (let k = i; k < end; k++) {
        out.push(k === i || (closed && k === end - 1) ? src[k] : (src[k] === '\n' || src[k] === '\r' ? src[k] : ' '));
      }
      i = end;
      token = 'str';
      continue;
    }
    if (c === '/' && canStartRegex(token)) {
      const end = skipScriptRegex(src, i, src.length);
      const closed = end > i + 1 && src[end - 1] === '/';
      for (let k = i; k < end; k++) {
        out.push(k === i || (closed && k === end - 1) ? src[k] : (src[k] === '\n' || src[k] === '\r' ? src[k] : ' '));
      }
      i = end;
      token = '/';
      continue;
    }
    out.push(c);
    if (/[A-Za-z_$]/.test(c)) token = /^[A-Za-z_$][\w$]*$/.test(token) ? token + c : c;
    else if (/[0-9]/.test(c)) token = /^[0-9]+$/.test(token) ? token + c : '0';
    else if (!/\s/.test(c)) token = c;
    i++;
  }
  return out.join('');
}

function findMatchingBracket(src, start, open, close) {
  let depth = 0;
  let token = '';
  let i = start;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && (n === '/' || n === '*')) { i = skipScriptComment(src, i, src.length); continue; }
    if (c === "'" || c === '"' || c === '`') { i = skipScriptString(src, i, src.length); token = 'str'; continue; }
    if (c === '/' && canStartRegex(token)) { i = skipScriptRegex(src, i, src.length); token = '/'; continue; }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
    if (/[A-Za-z_$]/.test(c)) token = /^[A-Za-z_$][\w$]*$/.test(token) ? token + c : c;
    else if (/[0-9]/.test(c)) token = /^[0-9]+$/.test(token) ? token + c : '0';
    else if (!/\s/.test(c)) token = c;
    i++;
  }
  return -1;
}

function splitTopLevelEntries(src, start, end) {
  const entries = [];
  let last = start + 1;
  let depth = 0;
  let token = '';
  let i = start + 1;
  while (i < end) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && (n === '/' || n === '*')) { i = skipScriptComment(src, i, end); continue; }
    if (c === "'" || c === '"' || c === '`') { i = skipScriptString(src, i, end); token = 'str'; continue; }
    if (c === '/' && canStartRegex(token)) { i = skipScriptRegex(src, i, end); token = '/'; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      entries.push(src.slice(last, i).trim());
      last = i + 1;
    }
    if (/[A-Za-z_$]/.test(c)) token = /^[A-Za-z_$][\w$]*$/.test(token) ? token + c : c;
    else if (/[0-9]/.test(c)) token = /^[0-9]+$/.test(token) ? token + c : '0';
    else if (!/\s/.test(c)) token = c;
    i++;
  }
  const tail = src.slice(last, end).trim();
  if (tail) entries.push(tail);
  return entries;
}

function detectBackendProfile(source) {
  const text = String(source || '');
  if (!text) return { multiBackend: false, backendCount: 0, backendGroups: 0 };
  const masked = maskScriptCode(text);
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[/g;
  let backendCount = 0;
  let backendGroups = 0;
  let match;
  while ((match = re.exec(masked))) {
    if (!/backend|provider|adapter|channel|route|mirror/i.test(match[1])) continue;
    const open = re.lastIndex - 1;
    const close = findMatchingBracket(text, open, '[', ']');
    if (close < 0) continue;
    let count = 0;
    for (const entry of splitTopLevelEntries(text, open, close)) {
      if (!entry) continue;
      const code = maskScriptCode(entry).trim();
      const objectBackend = /^\{/.test(code) &&
        /(?:^|[,{]\s*)(?:name|['"]name['"])\s*:/.test(entry) &&
        /(?:^|[,{]\s*)(?:async\s+)?(?:fetch|request|run|get|resolve|handler|call|execute)\s*(?::|\()/.test(entry);
      const factoryBackend = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(/.test(code);
      if (objectBackend || factoryBackend) count++;
    }
    if (count > 0) {
      backendGroups++;
      backendCount += count;
    }
  }
  if (backendCount < 2) {
    // 包装型聚合脚本：在一个脚本里反复拦截/恢复 globalThis.lx，把多份子源脚本原样内嵌。
    const adapters = (masked.match(/\bglobalThis\.lx\s*=\s*Object\.assign\s*\(/g) || []).length;
    const markers = (text.match(/(?:^|\n)\s*\/\/[^\n]*子源\s*[:：]/g) || []).length;
    const embedded = Math.max(adapters >= 3 ? adapters - 1 : 0, markers);
    if (embedded >= 2) {
      backendGroups += embedded;
      backendCount += embedded;
    }
  }
  return {
    multiBackend: backendCount >= 2,
    backendCount,
    backendGroups,
  };
}

function register(key, text, lx, inited, importedAt, extra = {}) {
  const timerRuntime = extra.timerRuntime || null;
  const sources = validateRegistration(lx, inited, timerRuntime);
  const sourceInfo = inited.sources || {};
  const qualities = {};
  for (const source of sources) {
    const values = sourceInfo[source]?.qualitys;
    qualities[source] = Array.isArray(values) ? values.map(String) : [];
  }
  const rawHandler = lx.__handlers.request;
  const traceResultUrl = (value) => {
    if (typeof value !== 'string') return '';
    try { return unwrapMaskedUrl(value).trim(); } catch (_) { return value.trim(); }
  };
  const thenable = (value) => Boolean(value && typeof value.then === 'function');
  const generationFactory = typeof extra.createGeneration === 'function' ? extra.createGeneration : null;
  const realmKind = extra.realmKind || 'fail-closed';
  const failClosedMode = realmKind === 'fail-closed';
  const retiredGenerations = [];
  const MAX_RETIRED_GENERATIONS = 8;
  const pendingGenerationSetups = new Set();
  let selfEntry = null;
  let generationSeq = 0;
  let currentGeneration = {
    id: ++generationSeq,
    token: {},
    realmKind,
    lx,
    timerRuntime,
    rawHandler,
    invocationState: lx && lx.__jobInvocationState,
    retired: false,
    inited,
  };
  let refreshGenerationPromise = null;
  let disposed = false;
  const makeUnloadedError = () => {
    const err = new Error('source unloaded');
    err.code = 'SOURCE_UNLOADED';
    return err;
  };
  const entryUnavailable = () => disposed || !selfEntry || loaded.get(key) !== selfEntry;
  const configureGenerationAuthorizer = (gen) => {
    if (!gen || !gen.lx || typeof gen.lx.__setRequestAuthorizer !== 'function') return;
    gen.lx.__setRequestAuthorizer(() => {
      if (entryUnavailable() || !currentGeneration || currentGeneration.retired) return null;
      if (!gen.token || gen.token !== currentGeneration.token) return null;
      const state = gen.invocationState || (gen.lx && gen.lx.__jobInvocationState);
      const active = state && state.active;
      if (active && active.abandoned !== true && active.finished !== true) return active;
      return null;
    });
  };
  configureGenerationAuthorizer(currentGeneration);
  const cancelPendingSetup = (setup) => {
    if (!setup) return;
    try { if (setup.sandbox && typeof setup.sandbox.onInited === 'function') setup.sandbox.onInited(null); } catch (_) { /* ignore */ }
    try { clearTimerRuntime(setup.timerRuntime); } catch (_) { /* ignore */ }
    try { if (setup.lx && typeof setup.lx.__retireGeneration === 'function') setup.lx.__retireGeneration(); } catch (_) { /* ignore */ }
  };
  const retireGeneration = (gen) => {
    if (!gen || gen.retired) return;
    gen.retired = true;
    try {
      if (gen.timerRuntime) gen.timerRuntime.retired = true;
      if (gen.lx && typeof gen.lx.__retireGeneration === 'function') gen.lx.__retireGeneration();
    } catch (_) { /* ignore */ }
    if (!gen.retiredTracked) {
      gen.retiredTracked = true;
      retiredGenerations.push(gen);
      while (retiredGenerations.length > MAX_RETIRED_GENERATIONS) {
        const evicted = retiredGenerations.shift();
        try { clearTimerRuntime(evicted && evicted.timerRuntime); } catch (_) { /* ignore */ }
      }
    }
  };
  const finalizeGeneration = (fresh) => {
    if (entryUnavailable()) {
      try { clearTimerRuntime(fresh && fresh.timerRuntime); } catch (_) { /* ignore */ }
      try { if (fresh && fresh.lx && typeof fresh.lx.__retireGeneration === 'function') fresh.lx.__retireGeneration(); } catch (_) { /* ignore */ }
      throw makeUnloadedError();
    }
    const raw = fresh && (fresh.rawHandler || (fresh.lx && fresh.lx.__handlers && fresh.lx.__handlers.request));
    if (typeof raw !== 'function' || !fresh.lx) {
      throw new Error('音源脚本重新初始化后没有注册 request 回调');
    }
    const gen = {
      id: ++generationSeq,
      token: {},
      realmKind: fresh.realmKind || realmKind,
      lx: fresh.lx,
      timerRuntime: fresh.timerRuntime || null,
      rawHandler: raw,
      invocationState: fresh.lx.__jobInvocationState || null,
      retired: false,
      inited: fresh.inited || inited,
    };
    if (entryUnavailable()) {
      try { clearTimerRuntime(gen.timerRuntime); } catch (_) { /* ignore */ }
      try { if (typeof gen.lx.__retireGeneration === 'function') gen.lx.__retireGeneration(); } catch (_) { /* ignore */ }
      throw makeUnloadedError();
    }
    const previous = currentGeneration;
    currentGeneration = gen;
    configureGenerationAuthorizer(gen);
    if (previous && previous !== gen) retireGeneration(previous);
    const loadedEntry = loaded.get(key);
    if (loadedEntry === selfEntry) loadedEntry.timerRuntime = gen.timerRuntime;
    return gen;
  };
  const ensureCurrentGeneration = () => {
    if (entryUnavailable()) throw makeUnloadedError();
    if (currentGeneration && !currentGeneration.retired) return currentGeneration;
    if (failClosedMode) {
      const err = new Error('音源没有独立 realm，旧 handler 未释放时禁止重建脚本');
      err.code = 'SOURCE_ISOLATION_UNAVAILABLE';
      throw err;
    }
    if (!generationFactory) throw new Error('音源已放弃，无法重新初始化');
    if (refreshGenerationPromise) return refreshGenerationPromise;
    let built;
    try {
      built = generationFactory({
        onSetup: (setup) => {
          pendingGenerationSetups.add(setup);
          if (entryUnavailable()) cancelPendingSetup(setup);
        },
        onDone: (setup) => { pendingGenerationSetups.delete(setup); },
        isCancelled: () => entryUnavailable(),
      });
    } catch (e) {
      throw e;
    }
    if (thenable(built)) {
      const promise = Promise.resolve(built).then(finalizeGeneration);
      refreshGenerationPromise = promise;
      promise.then(
        () => { if (refreshGenerationPromise === promise) refreshGenerationPromise = null; },
        () => { if (refreshGenerationPromise === promise) refreshGenerationPromise = null; },
      );
      return promise;
    }
    return finalizeGeneration(built);
  };
  const runJob = (payload, options = {}, generation = currentGeneration) => {
    const gen = generation || currentGeneration;
    const genLx = gen && gen.lx ? gen.lx : lx;
    const genTimerRuntime = gen && gen.timerRuntime ? gen.timerRuntime : null;
    const genRawHandler = gen && gen.rawHandler ? gen.rawHandler : rawHandler;
    const entrySignal = options && options.signal;
    if (entrySignal && entrySignal.aborted) {
      let reason = entrySignal.reason;
      if (!(reason instanceof Error)) reason = new Error(typeof reason === 'string' && reason ? reason : 'request aborted');
      if (!reason.code) reason.code = 'REQUEST_ABORTED';
      throw reason;
    }
    if (genTimerRuntime) genTimerRuntime.activeRequests++;
    const trace = backendManager.beginTrace({
      source: key,
      platform: payload && payload.source ? payload.source : '',
      quality: payload && payload.info && payload.info.type ? payload.info.type : '',
      probe: Boolean(options && (options.backendProbe === true || options.probe === true)),
      live: options && options.live === false ? false : true,
      prefetch: Boolean(options && (options.prefetch === true || options.live === false)),
      retryBypass: Boolean(options && options.retryBypass === true),
    });
    const invocationState = genLx && genLx.__jobInvocationState;
    const job = {
      trace,
      source: key,
      generation: gen,
      realmKind: gen && gen.realmKind ? gen.realmKind : realmKind,
      rawSettled: false,
      rawSettledPromise: null,
      finished: false,
      abandoned: false,
      abandonRequestsOnAbort: Boolean(options && options.abandonRequestsOnAbort === true),
      invocationState,
      timer: null,
      promise: null,
      resolve: null,
      reject: null,
      signal: null,
      signalListener: null,
      emitTrace: null,
    };
    const markJobAbandoned = () => {
      if (job.abandoned) return;
      job.abandoned = true;
      if (gen && gen.realmKind === 'fail-closed') {
        // 无独立 realm：不重建同 realm 脚本；进入排空隔离，旧 lx 请求一律拒绝，
        // 队列槽位保留到旧 raw handler 真正 settle 后复用原 host。
        gen.quarantined = true;
        try {
          if (gen.lx && typeof gen.lx.__beginDrain === 'function') gen.lx.__beginDrain();
          if (gen.timerRuntime) gen.timerRuntime.retired = true;
        } catch (_) { /* ignore */ }
      } else {
        // Node/vm 独立 realm：旧 handler 仍可能在其续体中运行，整代宿主退役，
        // 其闭包捕获的 lx.request 永久拒绝；后续新 job 惰性重建全新 vm 代。
        retireGeneration(gen);
      }
    };
    job.markJobAbandoned = markJobAbandoned;
    let traceEmitted = false;
    const emitTrace = () => {
      if (traceEmitted) return;
      traceEmitted = true;
      const cb = options && typeof options.onTrace === 'function' ? options.onTrace : null;
      if (!cb) return;
      try { cb(backendManager.summarizeTrace(trace)); } catch (_) { /* 采集回调不得影响脚本 */ }
    };
    job.emitTrace = emitTrace;
    const abandonTrace = (reason) => {
      if (job.abandonRequestsOnAbort === true) markJobAbandoned();
      if (trace.finalized) return false;
      let err = reason;
      if (!(err instanceof Error)) err = new Error(typeof reason === 'string' && reason ? reason : 'request abandoned');
      if (!err.code) err.code = 'REQUEST_ABANDONED';
      backendManager.finishTrace(trace, { ok: false, error: err, abandoned: true });
      emitTrace();
      return true;
    };
    job.abandonTrace = abandonTrace;
    const signal = options && options.signal;
    if (signal && typeof signal.addEventListener === 'function') {
      job.signal = signal;
      job.signalListener = () => {
        const reason = signal.reason instanceof Error ? signal.reason : new Error(signal.reason || 'request abandoned');
        abandonTrace(reason);
        if (options && options.abortReleasesSlot === true && !job.finished) {
          // 仅两阶段取址的原平台阶段显式允许：放弃后立即释放同源串行槽位，避免挂起的原平台调用阻塞跨平台兜底。
          job.finished = true;
          if (job.timer) {
            clearTimeout(job.timer);
            job.timer = null;
          }
          if (job.signal && job.signalListener && typeof job.signal.removeEventListener === 'function') {
            try { job.signal.removeEventListener('abort', job.signalListener); } catch (_) { /* ignore */ }
          }
          if (genTimerRuntime) genTimerRuntime.activeRequests = Math.max(0, genTimerRuntime.activeRequests - 1);
          if (!reason.code) reason.code = 'REQUEST_ABORTED';
          job.reject(reason);
        }
      };
      if (signal.aborted) {
        job.signalListener();
      } else {
        signal.addEventListener('abort', job.signalListener, { once: true });
      }
    }
    let result;
    if (invocationState) invocationState.active = job;
    try {
      result = backendManager.withTrace(trace, () => runWithJobInvocation(job, () => genRawHandler(payload)));
    } catch (e) {
      job.finished = true;
      if (invocationState && invocationState.active === job) invocationState.active = null;
      if (signal && job.signalListener && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', job.signalListener);
      }
      backendManager.finishTrace(trace, { ok: false, error: e });
      emitTrace();
      if (genTimerRuntime) genTimerRuntime.activeRequests = Math.max(0, genTimerRuntime.activeRequests - 1);
      throw e;
    }
    if (!thenable(result)) {
      job.finished = true;
      if (invocationState && invocationState.active === job) invocationState.active = null;
      if (signal && job.signalListener && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', job.signalListener);
      }
      const url = traceResultUrl(result);
      backendManager.finishTrace(trace, { ok: Boolean(url), url });
      emitTrace();
      if (genTimerRuntime) genTimerRuntime.activeRequests = Math.max(0, genTimerRuntime.activeRequests - 1);
      job.rawSettled = true;
      return { sync: true, value: result };
    }
    const promise = new Promise((resolve, reject) => {
      job.resolve = resolve;
      job.reject = reject;
    });
    job.promise = promise;
    let markRawSettled;
    const rawSettledPromise = new Promise((resolve) => { markRawSettled = resolve; });
    job.rawSettledPromise = rawSettledPromise;
    const finishRaw = () => {
      if (job.rawSettled) return;
      job.rawSettled = true;
      if (gen && gen.realmKind === 'fail-closed' && gen.quarantined) {
        gen.quarantined = false;
        try { if (gen.lx && typeof gen.lx.__endDrain === 'function') gen.lx.__endDrain(); } catch (_) { /* ignore */ }
        try {
          if (gen.timerRuntime) {
            clearTimerRuntime(gen.timerRuntime);
            gen.timerRuntime.retired = false;
          }
        } catch (_) { /* ignore */ }
      }
      markRawSettled();
    };
    const settle = (ok, valueOrErr) => {
      if (job.finished) return false;
      job.finished = true;
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
      if (job.signal && job.signalListener && typeof job.signal.removeEventListener === 'function') {
        job.signal.removeEventListener('abort', job.signalListener);
      }
      if (genTimerRuntime) genTimerRuntime.activeRequests = Math.max(0, genTimerRuntime.activeRequests - 1);
      if (trace.finalized) {
        // trace 已因超时/放弃提前收尾：迟到 settle 只正常结束当前调用（不重复归因成功/失败）
        emitTrace();
        if (ok) job.resolve(valueOrErr);
        else job.reject(valueOrErr);
        return true;
      }
      if (ok) {
        const url = traceResultUrl(valueOrErr);
        backendManager.finishTrace(trace, { ok: Boolean(url), url });
        emitTrace();
        job.resolve(valueOrErr);
      } else {
        backendManager.finishTrace(trace, { ok: false, error: valueOrErr });
        emitTrace();
        job.reject(valueOrErr);
      }
      return true;
    };
    job.timer = setTimeout(() => {
      if (job.finished) return;
      const timeoutErr = new Error('script handler timeout');
      timeoutErr.code = 'HANDLER_TIMEOUT';
      markJobAbandoned();
      settle(false, timeoutErr);
    }, handlerWatchdogMs);
    const cleanupJobInvocation = () => {
      if (!invocationState) return;
      if (invocationState.active === job) invocationState.active = null;
    };
    Promise.resolve(result).then(
      (value) => {
        finishRaw();
        settle(true, value);
        cleanupJobInvocation();
      },
      (err) => {
        finishRaw();
        settle(false, err);
        cleanupJobInvocation();
      },
    );
    return { sync: false, promise, job };
  };
  // 同源 musicUrl 调用串行执行：异步脚本（await 后才发 lx.request）并发时不会把 A 的请求归到 B 的 trace。
  // 看门狗兜底 handler 永不 settle：超时结束该 trace、拒绝当前调用并释放槽位 drain 下一个等待者。
  let handlerActive = false;
  let activeJob = null;
  const handlerWaiters = [];
  const releaseSlot = (job) => {
    if (activeJob !== job) return;
    activeJob = null;
    handlerActive = false;
  };
  const releaseSlotAfterRaw = (job, release) => {
    if (failClosedMode && job && job.realmKind === 'fail-closed' && job.rawSettled !== true) {
      const rawP = job.rawSettledPromise;
      if (rawP && typeof rawP.then === 'function') rawP.then(release, release);
      else release();
      return;
    }
    release();
  };
  const addHandlerWaiter = (payload, options, resolve, reject) => {
    const waiter = { payload, options, resolve, reject, started: false, cancelled: false, cleanup: null };
    if (failClosedMode) {
      const signal = options && options.signal;
      if (signal && signal.aborted) {
        let reason = signal.reason;
        if (!(reason instanceof Error)) reason = new Error(typeof reason === 'string' && reason ? reason : 'request aborted');
        if (!reason.code) reason.code = 'REQUEST_ABORTED';
        reject(reason);
        return;
      }
      let timer = null;
      let onAbort = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort && typeof signal.removeEventListener === 'function') {
          try { signal.removeEventListener('abort', onAbort); } catch (_) { /* ignore */ }
        }
      };
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => {
          if (waiter.started || waiter.cancelled) return;
          waiter.cancelled = true;
          cleanup();
          const idx = handlerWaiters.indexOf(waiter);
          if (idx >= 0) handlerWaiters.splice(idx, 1);
          let reason = signal.reason;
          if (!(reason instanceof Error)) reason = new Error(typeof reason === 'string' && reason ? reason : 'request aborted');
          if (!reason.code) reason.code = 'REQUEST_ABORTED';
          reject(reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const deadline = Number(options && options.deadline) > 0 ? Number(options.deadline) : Date.now() + handlerWatchdogMs + 1000;
      const waitMs = Math.max(1, deadline - Date.now());
      timer = setTimeout(() => {
        if (waiter.started || waiter.cancelled) return;
        waiter.cancelled = true;
        cleanup();
        const idx = handlerWaiters.indexOf(waiter);
        if (idx >= 0) handlerWaiters.splice(idx, 1);
        const err = new Error('音源旧代 handler 尚未结束，隔离等待超时');
        err.code = 'SOURCE_ISOLATION_TIMEOUT';
        reject(err);
      }, waitMs);
      waiter.cleanup = cleanup;
    }
    handlerWaiters.push(waiter);
  };
  const launchWithGeneration = (gen, payload, options, deliver) => {
    let started;
    try {
      started = runJob(payload, options, gen);
    } catch (e) {
      deliver.reject(e);
      drainHandlers();
      return;
    }
    if (started.sync) {
      deliver.resolve(started.value);
      drainHandlers();
      return;
    }
    handlerActive = true;
    activeJob = started.job;
    started.promise.then(
      (value) => {
        deliver.resolve(value);
        releaseSlotAfterRaw(started.job, () => {
          releaseSlot(started.job);
          drainHandlers();
        });
      },
      (err) => {
        deliver.reject(err);
        releaseSlotAfterRaw(started.job, () => {
          releaseSlot(started.job);
          drainHandlers();
        });
      },
    );
  };
  const startNextWithGeneration = (payload, options, deliver) => {
    let prepared;
    try {
      prepared = ensureCurrentGeneration();
    } catch (e) {
      deliver.reject(e);
      drainHandlers();
      return;
    }
    if (thenable(prepared)) {
      handlerActive = true;
      activeJob = null;
      Promise.resolve(prepared).then(
        (gen) => {
          if (disposed) {
            handlerActive = false;
            activeJob = null;
            deliver.reject(makeUnloadedError());
            drainHandlers();
            return;
          }
          handlerActive = false;
          launchWithGeneration(gen, payload, options, deliver);
        },
        (err) => {
          handlerActive = false;
          activeJob = null;
          deliver.reject(err);
          drainHandlers();
        },
      );
      return;
    }
    launchWithGeneration(prepared, payload, options, deliver);
  };
  const drainHandlers = () => {
    if (disposed || handlerActive) return;
    while (handlerWaiters.length) {
      const waiting = handlerWaiters.shift();
      waiting.started = true;
      if (waiting.cleanup) waiting.cleanup();
      if (waiting.cancelled) continue;
      const waiterSignal = waiting.options && waiting.options.signal;
      if (waiterSignal && waiterSignal.aborted) {
        let reason = waiterSignal.reason;
        if (!(reason instanceof Error)) reason = new Error(typeof reason === 'string' && reason ? reason : 'request aborted');
        if (!reason.code) reason.code = 'REQUEST_ABORTED';
        waiting.reject(reason);
        continue;
      }
      startNextWithGeneration(waiting.payload, waiting.options || {}, { resolve: waiting.resolve, reject: waiting.reject });
      return;
    }
  };
  const handler = (payload, options = {}) => {
    if (entryUnavailable()) return Promise.reject(makeUnloadedError());
    if (!handlerActive && handlerWaiters.length === 0) {
      let prepared;
      try {
        prepared = ensureCurrentGeneration();
      } catch (e) {
        throw e;
      }
      if (!thenable(prepared)) {
        const started = runJob(payload, options, prepared);
        if (started.sync) return started.value;
        handlerActive = true;
        activeJob = started.job;
        started.promise.then(
          () => {
            releaseSlotAfterRaw(started.job, () => {
              releaseSlot(started.job);
              drainHandlers();
            });
          },
          () => {
            releaseSlotAfterRaw(started.job, () => {
              releaseSlot(started.job);
              drainHandlers();
            });
          },
        );
        return started.promise;
      }
      return new Promise((resolve, reject) => {
        addHandlerWaiter(payload, options, resolve, reject);
        drainHandlers();
      });
    }
    return new Promise((resolve, reject) => {
      addHandlerWaiter(payload, options, resolve, reject);
      drainHandlers();
    });
  };
  const disposeHandlerQueue = () => {
    disposed = true;
    const job = activeJob;
    activeJob = null;
    handlerActive = false;
    if (job) {
      if (typeof job.markJobAbandoned === 'function') job.markJobAbandoned();
      else job.abandoned = true;
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
      if (job.signal && job.signalListener && typeof job.signal.removeEventListener === 'function') {
        job.signal.removeEventListener('abort', job.signalListener);
      }
      if (!job.finished) {
        job.finished = true;
        const jobTimerRuntime = job.generation && job.generation.timerRuntime;
        if (jobTimerRuntime) jobTimerRuntime.activeRequests = Math.max(0, jobTimerRuntime.activeRequests - 1);
        const err = makeUnloadedError();
        backendManager.finishTrace(job.trace, { ok: false, error: err });
        if (typeof job.emitTrace === 'function') job.emitTrace();
        if (typeof job.reject === 'function') job.reject(err);
      }
    }
    for (const setup of [...pendingGenerationSetups]) cancelPendingSetup(setup);
    pendingGenerationSetups.clear();
    const allGenerations = [currentGeneration, ...retiredGenerations];
    for (const gen of allGenerations) {
      if (!gen) continue;
      retireGeneration(gen);
      try { clearTimerRuntime(gen.timerRuntime); } catch (_) { /* ignore */ }
    }
    retiredGenerations.length = 0;
    while (handlerWaiters.length) {
      const waiting = handlerWaiters.shift();
      waiting.reject(makeUnloadedError());
    }
  };
  const wrapperPlan = extra.wrapperPlan || null;
  const backendProfile = wrapperPlan
    ? {
        multiBackend: wrapperPlan.allChildren.length >= 2,
        backendCount: wrapperPlan.allChildren.length,
        backendGroups: wrapperPlan.allChildren.length,
      }
    : detectBackendProfile(text);

  if (timerRuntime) timerRuntime.loading = false;
  const entryRecord = {
    name: key,
    infoName: extra.infoName || parseScriptInfo(text, key).name || key,
    embeddedNames: Array.isArray(extra.embeddedNames) ? extra.embeddedNames : [],
    activeChildren: wrapperPlan ? [...wrapperPlan.activeChildren] : [],
    managedChildren: wrapperPlan ? wrapperPlan.managedChildren.map((item) => ({ ...item })) : [],
    disabledChildren: wrapperPlan ? wrapperPlan.disabledChildren.map((item) => ({ ...item })) : [],
    managed: false,
    fullyManaged: false,
    blockedBy: Array.isArray(extra.blockedBy) ? extra.blockedBy : [],
    muted: Boolean(extra.muted),
    handler,
    sources,
    qualities,
    inited,
    source: text,
    hash: fingerprint(text),
    multiBackend: backendProfile.multiBackend,
    backendCount: backendProfile.backendCount,
    backendGroups: backendProfile.backendGroups,
    origin: extra.origin || '',
    subscription: extra.subscription || '',
    originKind: extra.originKind || '',
    importedAt: importedAt || Date.now(),
    consoleLogs: Array.isArray(extra.consoleLogs) ? extra.consoleLogs : [],
    timerRuntime,
    dispose: disposeHandlerQueue,
  };
  selfEntry = entryRecord;
  dropLoaded(key);
  loaded.set(key, entryRecord);
  return { name: key, sources, actions: ['musicUrl'] };
}

function registerManagedPlaceholder(item, plan, hash) {
  const key = String(item.name);
  const fullText = String(item.source || '');
  const scriptInfo = parseScriptInfo(fullText, key);
  dropLoaded(key);
  loaded.set(key, {
    name: key,
    infoName: scriptInfo.name || key,
    embeddedNames: [...plan.allChildren],
    activeChildren: [],
    managedChildren: plan.managedChildren.map((child) => ({ ...child })),
    disabledChildren: plan.disabledChildren.map((child) => ({ ...child })),
    managed: true,
    fullyManaged: true,
    blockedBy: [],
    muted: true,
    handler: null,
    sources: [],
    qualities: {},
    inited: null,
    source: fullText,
    hash: hash || fingerprint(fullText),
    multiBackend: true,
    backendCount: plan.allChildren.length,
    backendGroups: plan.allChildren.length,
    origin: item.origin || '',
    subscription: item.subscription || '',
    originKind: item.originKind || '',
    importedAt: item.importedAt || Date.now(),
    consoleLogs: [],
  });
}

function collectManagedSources(entry) {
  const sources = new Set();
  const qualities = {};
  for (const child of entry.managedChildren || []) {
    for (const twinKey of String(child.by || '').split('、')) {
      const twin = loaded.get(twinKey);
      if (!twin || twin.managed) continue;
      for (const source of twin.sources || []) {
        sources.add(source);
        const values = twin.qualities?.[source] || [];
        qualities[source] = Array.from(new Set([...(qualities[source] || []), ...values]));
      }
    }
  }
  return { sources: Array.from(sources), qualities };
}

/**
 * 导入一份洛雪音源脚本。
 * @param {string} name 用户起的名字，用于在设置里选择
 * @param {string} source 脚本全文
 */
export async function importScript(name, source, meta = {}) {
  await readyScripts();
  const key = String(name || '').trim();
  const fullText = String(source || '');
  const planList = [...loaded.values()].map((entry) => ({ name: entry.name, source: entry.source }));
  const at = planList.findIndex((entry) => entry.name === key);
  if (at >= 0) planList[at] = { name: key, source: fullText };
  else planList.push({ name: key, source: fullText });
  const plan = buildWrapperPlans(planList, disabledKeys).get(key) || null;
  let info;
  if (plan && plan.fullyManaged) {
    registerManagedPlaceholder({ name: key, source: fullText, importedAt: meta.importedAt, origin: meta.origin, subscription: meta.subscription, originKind: meta.originKind }, plan, fingerprint(fullText));
    info = { name: key, sources: [], actions: ['musicUrl'] };
  } else {
    // loadInto 对同步上报的脚本直接返回结果，对异步上报的返回 Promise，await 两种都吃得下
    info = await loadInto(key, plan ? plan.executionSource : fullText, meta.importedAt, {
      ...meta,
      disabledKeys,
      disabledInfoNames,
      skipDisabled: false,
      wrapperPlan: plan,
      originalSource: fullText,
    });
  }
  if (!currentOrder.includes(info.name)) currentOrder.push(info.name);
  persist();
  console.warn('[luoxue] 已导入音源「' + info.name + '」，支持: ' + info.sources.join(', '));
  kickAutoMaintenance();
  return info;
}


/**
 * 从网络地址导入音源脚本。
 * 只接受 https 地址；下载后与本地导入走同一条路径（同样校验、同样持久化）。
 */
export async function importFromUrl(name, url, meta = {}) {
  const key = String(name || '').trim();
  if (!key) fail('setup', '请给音源起一个名字');
  const target = String(url || '').trim();

  let downloaded;
  try {
    downloaded = await downloadRemoteText(target, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36' },
      timeoutMs: 20000,
      maxBytes: MAX_REMOTE_SCRIPT_BYTES,
    });
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (e && e.code === 'UNSAFE_URL') fail('setup', msg);
    if (e && e.status) fail('failed', t('下载音源失败（HTTP {status}）', { status: e.status }));
    if (/重定向|地址过长|内容过大/.test(msg)) fail('failed', msg);
    fail('failed', t('无法下载音源脚本：{msg}', { msg }));
  }

  const text = downloaded.text;
  if (!text || !text.trim()) fail('failed', '下载到的脚本是空的');
  // 先快速拦下 HTML 错误页 / 语法错误 / 体积异常，再交给 importScript 真实执行校验（支持混淆脚本）
  const fastError = checkScriptText(text);
  if (fastError) fail('failed', '这个地址返回的内容不像洛雪音源脚本：' + fastError);

  const info = await importScript(key, text, {
    ...meta,
    origin: target,
    originKind: 'custom',
    subscription: '',
  });
  console.warn('[luoxue] 从网络导入「' + key + '」: ' + cleanErrorText(target));
  return { ...info, from: target };
}

export function setOrder(names) {
  syncFromDisk();
  const list = Array.isArray(names) ? names.map((x) => String(x).trim()).filter(Boolean) : [];
  currentOrder = list.filter((n) => loaded.has(n) || preservedScripts.has(n));
  persist();
  return listScripts();
}

function sortedLoaded() {
  const all = [...loaded.values()];
  const rank = (x) => {
    const at = currentOrder.indexOf(x.name);
    return at >= 0 ? at : currentOrder.length + x.importedAt;
  };
  return all.sort((a, b) => rank(a) - rank(b));
}

/** 按用户顺序排好的脚本数组，取址时按这个顺序尝试 */
function orderScripts() {
  syncFromDisk();
  return sortedLoaded();
}

async function readyScripts(deadline) {
  const pending = syncFromDisk();
  // 播放器自动模式：按截止时间逐个加载懒队列，到点停下，本次用已加载的子集尝试，剩余下次继续
  while (lazyItems.length) {
    if (Number.isFinite(deadline) && Date.now() > deadline - 1000) break;
    const next = lazyItems.shift();
    processScriptItem(next.item, next.plan, { manualRuntime: false, consoleMode: false }, lazyPending, preservedScripts);
    // 每个脚本执行完让出事件循环：宿主禁用插件看的是连续同步执行片（5 秒），逐项让出避免触发
    if (lazyItems.length) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const waits = [...pending, ...lazyPending.splice(0)];
  if (waits.length) {
    if (Number.isFinite(deadline)) {
      await Promise.race([
        Promise.allSettled(waits),
        new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - 500 - Date.now()))),
      ]);
    } else {
      await Promise.allSettled(waits);
    }
    if (restoreTasks === pending) restoreTasks = [];
  }
  return sortedLoaded();
}

/**
 * 同一 core 档位的候选类型序列：用户/步骤请求的目标类型优先，其次同档位其它别名
 * （按 QUALITY_ORDER 从高到低），例如 flac 失败后可回退 flac24bit，反向亦然。
 * 无损档默认只返回无损类别名，不混入 320k/128k；调用方需要旧式跨档兜底时显式关闭 strictLossless。
 */
function pickQualityCandidates(supported, requested, options = {}) {
  const values = (Array.isArray(supported) ? supported.map(String) : [])
    .filter((q) => !PROCESSED_QUALITIES.has(q.toLowerCase()));
  if (!values.length) return [requested];
  const out = [];
  const add = (value) => {
    const text = String(value ?? '');
    if (text && !out.includes(text)) out.push(text);
  };
  if (values.includes(requested)) add(requested);
  const wantedCore = normalizeCoreQuality(requested);
  if (wantedCore) {
    const sameTier = values
      .filter((value) => normalizeCoreQuality(value) === wantedCore)
      .sort((a, b) => QUALITY_ORDER.indexOf(b) - QUALITY_ORDER.indexOf(a));
    for (const value of sameTier) add(value);
    if (wantedCore === 'flac' && options.strictLossless !== false) return out;
    if (out.length) return out;
  } else if (out.length) {
    return out;
  }
  // 旧式跨档兜底：仅用于非无损档或明确允许跨档的自动回落候选
  if (requested === 'flac24bit' && values.includes('hires')) return ['hires'];
  if (requested === 'hires' && values.includes('flac24bit')) return ['flac24bit'];
  const requestAt = QUALITY_ORDER.indexOf(requested);
  if (requestAt >= 0) {
    const lower = values
      .filter((q) => {
        const at = QUALITY_ORDER.indexOf(q);
        return at >= 0 && at <= requestAt;
      })
      .sort((a, b) => QUALITY_ORDER.indexOf(b) - QUALITY_ORDER.indexOf(a));
    if (lower.length) return [lower[0]];
    const higher = values
      .filter((q) => QUALITY_ORDER.indexOf(q) > requestAt)
      .sort((a, b) => QUALITY_ORDER.indexOf(a) - QUALITY_ORDER.indexOf(b));
    if (higher.length) return [higher[0]];
  }
  return [values[0]];
}

function pickQuality(supported, requested, options = {}) {
  return pickQualityCandidates(supported, requested, options)[0] || requested;
}

function effectiveSourceType(type, url) {
  const ext = (String(url || '').split('?')[0].match(/\.(flac|mp3|m4a|aac|ogg|wav)$/i) || [])[1];
  if (!ext) return type;
  const suffix = ext.toLowerCase();
  const rank = qualityRank(type);
  if (suffix === 'mp3' && (rank < 0 || rank >= qualityRank('flac'))) return '320k';
  if (suffix === 'flac' && rank >= 0 && rank < qualityRank('flac')) return 'flac';
  return type;
}

function clipText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text || max <= 0 || text.length <= max) return text;
  let cut = text.slice(0, Math.max(0, max - 1));
  const code = cut.charCodeAt(cut.length - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut = cut.slice(0, -1);
  return cut.trimEnd() + '…';
}

function clipToastText(value, max) {
  const lines = String(value ?? '').split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  const text = lines.join('\n');
  if (!text || max <= 0 || text.length <= max) return text;
  let out = '';
  for (const line of lines) {
    const next = out ? out + '\n' + line : line;
    if (next.length <= max) {
      out = next;
      continue;
    }
    const room = max - out.length - (out ? 1 : 0);
    if (room > 1) out += (out ? '\n' : '') + line.slice(0, room - 1).trimEnd() + '…';
    break;
  }
  return out;
}

function hostOfUrl(value) {
  try { return new URL(String(value)).host; } catch (_) { return ''; }
}

function probeLooksLikeMarkup(bytes) {
  for (let i = 0; i < Math.min(bytes.length, 32); i++) {
    const b = bytes[i];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0xef || b === 0xbb || b === 0xbf) continue;
    return b === 0x3c || b === 0x7b || b === 0x5b;
  }
  return false;
}

function probeIsAudioSignature(bytes) {
  if (!bytes || !bytes.length) return false;
  const ascii = (start, length) => {
    let out = '';
    for (let i = start; i < start + length && i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  };
  if (ascii(0, 3) === 'ID3') return true;
  if (['fLaC', 'OggS', 'RIFF', 'MThd', 'wvpk', 'MAC '].includes(ascii(0, 4))) return true;
  if (ascii(4, 4) === 'ftyp') return true;
  if (bytes[0] === 0xff && bytes.length > 1 && (bytes[1] & 0xe0) === 0xe0) return true;
  if (ascii(0, 5) === '#!AMR') return true;
  return false;
}

/**
 * 在真正播放前验证音源返回的地址能取到音频字节、不是试听或截断片段。
 * Range 取前 16 KB 用于解析音频头时长；服务器忽略 Range 返回整段 200 时
 * 只根据响应头与总长度判断并及时中止，避免下载整首歌。
 */
async function readAudioPrefix(res, limit = 32768) {
  if (!res.body || typeof res.body.getReader !== 'function') return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done || !value || !value.byteLength) break;
      const take = value.byteLength > limit - total ? value.subarray(0, limit - total) : value;
      chunks.push(take);
      total += take.byteLength;
      if (total >= limit) break;
    }
  } finally {
    try { await reader.cancel(); } catch (_) { /* 已关闭 */ }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function probePlaybackUrl(url, timeoutMs = PREFLIGHT_TIMEOUT, context = {}) {
  url = unwrapMaskedUrl(url);
  const expectedSec = Number(context && (context.durationSec || context.duration || context.interval)) || 0;
  const startTrial = detectTrialUrl(url);
  if (startTrial) {
    return {
      ok: false, status: 'trial_clip', trial: true, httpStatus: 0, contentType: '',
      host: hostOfUrl(url), error: '播放地址是试听片段（' + startTrial + '）',
    };
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const probeSignal = controller ? controller.signal : createManualAbortSignal();
  const abortProbe = () => {
    try {
      if (controller) controller.abort();
      else probeSignal._abort(new Error('播放地址请求超时'));
    } catch (_) { /* 已结束 */ }
  };
  const wait = cappedTimeoutMs(Math.max(1000, Math.min(PREFLIGHT_TIMEOUT, timeoutMs || PREFLIGHT_TIMEOUT)));
  const timer = setTimeout(abortProbe, wait);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { Range: 'bytes=0-32767', 'User-Agent': PROBE_UA, Accept: '*/*' },
      signal: probeSignal,
    });
    const finalUrl = res.url || url;
    const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const host = hostOfUrl(finalUrl);
    if (res.status !== 200 && res.status !== 206) {
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch (_) { /* 忽略 */ }
      return {
        ok: false, status: 'http_' + res.status, httpStatus: res.status, contentType, host, finalUrl,
        error: '播放地址返回 HTTP ' + res.status,
      };
    }
    if (/html|json|xml|javascript|text\/plain/.test(contentType)) {
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch (_) { /* 忽略 */ }
      return {
        ok: false, status: 'invalid_content', httpStatus: res.status, contentType, host, finalUrl,
        error: '播放地址返回的是 ' + (contentType || '文本') + '，不是音频',
      };
    }
    const finalTrial = detectTrialUrl(finalUrl);
    if (finalTrial) {
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch (_) { /* 忽略 */ }
      return {
        ok: false, status: 'trial_clip', trial: true, httpStatus: res.status, contentType, host, finalUrl,
        error: '播放地址跳转到了试听片段（' + finalTrial + '）',
      };
    }
    const audioType = /^audio\//.test(contentType) || /^video\//.test(contentType) ||
      contentType === 'application/octet-stream' || contentType === '';
    const lenHeader = res.headers.get('content-length');
    const length = lenHeader == null || lenHeader === '' ? NaN : Number(lenHeader);
    const totalSafe = audioTotalBytes(res);
    const totalBytes = totalSafe || NaN;
    const baseResult = {
      httpStatus: res.status,
      contentType: contentType || 'application/octet-stream',
      host,
      finalUrl,
      totalBytes: totalSafe,
    };
    let first = new Uint8Array(0);
    if (res.status === 206 || (Number.isFinite(length) && length <= 65536)) {
      const buffer = await res.arrayBuffer();
      first = new Uint8Array(buffer).slice(0, Math.min(buffer.byteLength, 65536));
    } else if (res.body && typeof res.body.getReader === 'function') {
      first = await readAudioPrefix(res, 32768);
    } else {
      try { abortProbe(); } catch (_) { /* 忽略 */ }
      if (!audioType) {
        return {
          ok: false, status: 'invalid_content', httpStatus: res.status, contentType: baseResult.contentType,
          host, finalUrl, totalBytes: totalSafe,
          error: '播放地址返回的内容不是音频' + (contentType ? '（' + contentType + '）' : ''),
        };
      }
      const clip = evaluatePlaybackClip({ audio: null, totalBytes, durationSec: expectedSec });
      if (clip) {
        return {
          ok: false, status: 'trial_clip', trial: true, httpStatus: res.status, contentType: baseResult.contentType,
          host, finalUrl, totalBytes: totalSafe, error: clip,
        };
      }
      return { ok: true, status: 'ok', ...baseResult, qualitySatisfied: true, actualType: '', actualLabel: '', qualityReason: '' };
    }
    if (!first.length) {
      return { ok: false, status: 'empty', httpStatus: res.status, contentType, host, finalUrl, error: '播放地址没有返回音频数据' };
    }
    if (probeLooksLikeMarkup(first)) {
      return {
        ok: false, status: 'invalid_content', httpStatus: res.status, contentType, host, finalUrl,
        error: '播放地址返回的是网页或错误信息，不是音频',
      };
    }
    if (!probeIsAudioSignature(first) && !audioType) {
      return {
        ok: false, status: 'invalid_content', httpStatus: res.status, contentType, host, finalUrl,
        error: '播放地址返回的内容不是音频' + (contentType ? '（' + contentType + '）' : ''),
      };
    }
    const audio = parseAudioDuration(first, totalBytes);
    const clip = evaluatePlaybackClip({ audio, totalBytes, durationSec: expectedSec });
    if (clip) {
      return {
        ok: false, status: 'trial_clip', trial: true, httpStatus: res.status, contentType: baseResult.contentType,
        host, finalUrl, totalBytes: totalSafe, audioSeconds: audio.seconds || 0, error: clip,
      };
    }
    const quality = evaluateAudioQuality({
      bytes: first, totalBytes, requestedQuality: context && context.quality ? context.quality : '',
    });
    const actual = quality.info || {};
    return {
      ok: true, status: 'ok', ...baseResult,
      audioSeconds: audio.seconds || 0,
      audioDurationExact: Boolean(audio.exact),
      actualType: quality.actualType,
      actualLabel: quality.actualLabel,
      qualitySatisfied: quality.satisfied,
      qualityReason: quality.reason,
      container: actual.container || '',
      bitsPerSample: actual.bitsPerSample || 0,
      sampleRate: actual.sampleRate || 0,
      channels: actual.channels || 0,
      avgKbps: actual.avgKbps || 0,
    };
  } catch (e) {
    const aborted = probeSignal.aborted;
    return {
      ok: false, status: aborted ? 'timeout' : 'unreachable', httpStatus: 0, contentType: '',
      host: hostOfUrl(url),
      error: aborted ? '播放地址请求超时' : '播放地址无法访问：' + cleanErrorText(e),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function probeAudioMeta(url, timeoutMs = 1200) {
  try {
    const probe = await probePlaybackUrl(url, timeoutMs, {});
    if (!probe?.ok || !probe.container) return null;
    return {
      container: probe.container || '',
      sampleRate: Number(probe.sampleRate) || 0,
      bitsPerSample: Number(probe.bitsPerSample) || 0,
      channels: Number(probe.channels) || 0,
      avgKbps: Number(probe.avgKbps) || 0,
      actualType: probe.actualType || '',
    };
  } catch (_) {
    return null;
  }
}

function noticeToastsEnabled() {
  return currentNoticeMode() !== 'off';
}

function platformLabel(source) {
  return PLATFORM_LABEL[source] ? t(PLATFORM_LABEL[source]) : String(source || '');
}

function notifyFallback(message) {
  try {
    if (!noticeToastsEnabled()) return;
    const host = getHost();
    if (!host || !host.ui || typeof host.ui.toast !== 'function') return;
    const text = clipToastText(message, NOTICE_LIMIT);
    if (!text) return;
    host.ui.toast(text);
  } catch (_) { /* 前台提示失败不影响播放 */ }
}

async function currentTrackId() {
  try {
    const host = getHost();
    if (!host || !host.player || typeof host.player.current !== 'function') return null;
    const state = await host.player.current();
    const id = state && state.track && state.track.id;
    return id == null ? null : String(id);
  } catch (_) {
    return null;
  }
}

async function noticeIsLive(notice) {
  const wanted = notice && notice.trackId != null ? String(notice.trackId) : '';
  if (!wanted) return true;
  const current = await currentTrackId();
  // 当前曲未知（如预取、宿主尚未回报）时按非 live 处理，避免预取失败误弹 toast；实时播放时当前曲 id 必定存在
  return Boolean(current) && sameNoticeTrack(current, wanted);
}

async function notifySourceHit(name, source, notice, qualityInfo = null) {
  if (!name) return;
  if (notice?.silent) {
    notice.announce = () => notifySourceHit(name, source, { trackId: notice.trackId }, qualityInfo);
    return;
  }
  try {
    const mode = currentNoticeMode();
    if (mode === 'off') return;
    const qualitySource = qualityInfo && (qualityInfo.via || qualityInfo.sourcePlatform)
      ? (qualityInfo.via || qualityInfo.sourcePlatform)
      : source;
    let qualityText = sourceHitQualityText(qualitySource, qualityInfo);
    if (qualityInfo && qualityInfo.crossSource) {
      qualityText = crossPlatformNoticePrefix(qualityInfo.via, qualityInfo.sourcePlatform) + qualityText;
    }
    let text = t('来自{name}:{quality}', {
      name: clipText(name, 24),
      quality: clipText(qualityText, 56),
    });
    text = clipToastText(text, NOTICE_LIMIT);
    if (!text) return;
    const wanted = notice && notice.trackId != null ? String(notice.trackId) : '';
    if (!wanted) {
      notifyFallback(text);
      return;
    }
    if (mode === 'unique' && noticeSeen(wanted)) {
      console.warn('[luoxue] 命中提示已跳过（首次播放）: ' + text + ' (trackId=' + wanted + ')');
      return;
    }
    const current = await currentTrackId();
    const live = !current || sameNoticeTrack(current, wanted);
    if (live) {
      const shown = showLiveNotice(wanted, 'luoxue', text);
      console.warn('[luoxue] 命中提示' + (shown ? '已显示' : '已跳过') + ': ' + text + ' (trackId=' + wanted + ', current=' + (current || '') + ')');
    } else {
      const deferred = deferNotice(wanted, 'luoxue', text);
      console.warn('[luoxue] 命中提示' + (deferred ? '已暂存' : '已跳过') + ': ' + text + ' (trackId=' + wanted + ', current=' + (current || '') + ')');
    }
  } catch (_) { /* 前台提示失败不影响播放 */ }
}

async function notifyResolutionFailure(notice, reason) {
  try {
    if (notice?.silent || notice?.deferFailure) return;
    if (!noticeToastsEnabled()) return;
    if (!(await noticeIsLive(notice))) return;
    const detail = clipToastText(cleanErrorText(reason) || t('未知错误'), 52) || t('未知错误');
    notifyFallback(t('无可用音源，请手动调试\n异常：{reason}', { reason: detail }));
  } catch (_) { /* 前台提示失败不影响播放 */ }
}

export async function notifyFinalFailure(notice, reason) {
  await notifyResolutionFailure(notice, reason);
}

function readHealth() {
  if (!cacheStoreApi() && !filesApi()) return null;
  try {
    const { raw, migratedFromLegacyFile } = readCachedText(HEALTH_FILE, LEGACY_HEALTH_FILE);
    if (!raw || !raw.trim()) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      if (migratedFromLegacyFile) {
        try {
          writeCachedText(HEALTH_FILE, LEGACY_HEALTH_FILE, raw);
          const files = filesApi();
          if (files && typeof files.remove === 'function') files.remove(LEGACY_HEALTH_FILE);
        } catch (_) { /* 忽略 */ }
      }
      return parsed;
    }
    return null;
  } catch (e) {
    console.warn('[luoxue] health.json 解析失败: ' + (e && e.message ? e.message : e));
    return null;
  }
}

function capabilityKey(quality) {
  return normalizeCoreQuality(quality) || String(quality || '').toLowerCase();
}

function buildRouteTableLocal(records) {
  const saved = readSavedState();
  const items = new Map();
  for (const item of saved.scripts) {
    const name = scriptNameOf(item);
    if (name && !items.has(name)) items.set(name, item);
  }
  const order = [];
  for (const name of saved.order || []) {
    if (items.has(name) && !order.includes(name)) order.push(name);
  }
  for (const name of items.keys()) if (!order.includes(name)) order.push(name);
  const table = {};
  for (const platform of ['wy', 'tx']) {
    table[platform] = {};
    for (const quality of CORE_QUALITIES) {
      const rows = [];
      order.forEach((name, idx) => {
        const record = records[name];
        if (!record || record.status === 'removed' || record.enabled === false) return;
        const item = items.get(name);
        const hash = hashOf(name, item.source);
        if (record.hash && record.hash !== hash) return;
        const cell = record.routes && record.routes[platform] && record.routes[platform].qualities
          ? record.routes[platform].qualities[quality]
          : null;
        if (!cell) return;
        const ok = cell.ok === true || String(cell.state || '') === 'ok';
        if (!ok && String(cell.state || '') !== 'near') return;
        const actualRank = Math.max(0, qualityRank(cell.actualType || quality));
        const elapsedMs = Math.max(0, Number(cell.elapsedMs) || 0);
        const speed = Math.max(0, Math.min(10, 10 - elapsedMs / 1000));
        const priority = Math.round(((ok ? 80 + Math.min(12, actualRank * 2) + speed : 60 + Math.min(6, actualRank) + speed)) * 10) / 10;
        const loadedEntry = loaded.get(name);
        rows.push({
          name,
          hash,
          state: ok ? 'ok' : 'near',
          priority,
          actualType: cell.actualType || '',
          actualLabel: cell.actualLabel || '',
          elapsedMs,
          checkedAt: Number(cell.checkedAt) || 0,
          testSong: String(cell.testSong || ((cell.attempts && cell.attempts[0] && cell.attempts[0].sample) || '')),
          testMode: cell.testMode || '',
          multiBackend: Boolean(loadedEntry && loadedEntry.multiBackend || item.multiBackend || backendManager.observedBackendCount(name) >= 2),
          order: idx,
        });
      });
      rows.sort((a, b) =>
        (Number(a.multiBackend) - Number(b.multiBackend)) ||
        (b.priority - a.priority) ||
        ((b.state === 'ok' ? 1 : 0) - (a.state === 'ok' ? 1 : 0)) ||
        (qualityRank(b.actualType) - qualityRank(a.actualType)) ||
        (a.elapsedMs - b.elapsedMs) ||
        (a.order - b.order));
      table[platform][quality] = rows.map((row, index) => {
        const { order: _order, ...rest } = row;
        return { rank: index + 1, ...rest };
      });
    }
  }
  return table;
}

function applyHealthCell(entry, platform, quality, cell) {
  const files = filesApi();
  if (!files || !entry || !entry.name) return;
  try {
    const health = readHealth() || {};
    const records = health.sources && typeof health.sources === 'object' && !Array.isArray(health.sources) ? health.sources : {};
    const prev = records[entry.name];
    const base = prev && prev.hash === entry.hash ? prev : {};
    const routes = JSON.parse(JSON.stringify(base.routes || {}));
    if (!routes[platform] || typeof routes[platform] !== 'object') routes[platform] = {};
    if (!routes[platform].qualities || typeof routes[platform].qualities !== 'object') routes[platform].qualities = {};
    routes[platform].qualities[quality] = cell;
    const relevant = (entry.sources || []).filter((name) => name === 'wy' || name === 'tx');
    const cells = [];
    let complete = relevant.length > 0;
    for (const p of relevant) {
      for (const q of CORE_QUALITIES) {
        const existed = routes[p] && routes[p].qualities ? routes[p].qualities[q] : null;
        if (existed) cells.push(existed);
        else complete = false;
      }
    }
    const okCells = cells.filter((item) => item.ok === true);
    const routableCells = cells.filter((item) => item.ok === true || item.state === 'ok' || item.state === 'near');
    const cooldownCells = cells.filter((item) => !item.ok && (item.state === 'cooldown' || item.cooldown === true));
    let status;
    let enabled;
    if (base.manualDisabled === true) {
      status = 'disabled';
      enabled = false;
    } else if (routableCells.length) {
      status = okCells.length === cells.length ? 'healthy' : 'degraded';
      enabled = true;
    } else if (cooldownCells.length) {
      status = 'cooldown';
      enabled = true;
    } else if (complete && cells.length) {
      status = 'unhealthy';
      enabled = false;
    } else {
      status = 'checking';
      enabled = true;
    }
    records[entry.name] = {
      ...base,
      hash: entry.hash,
      checkedAt: Date.now(),
      targetQuality: base.targetQuality || quality,
      routes,
      status,
      enabled,
      error: enabled ? '' : String(cell.reason || cell.error || '所有平台档位均不可用').slice(0, 300),
      okCount: okCells.length,
      usableCount: routableCells.length,
      cellCount: cells.length,
      cooldownCount: cooldownCells.length,
    };
    const next = {
      ...health,
      version: 3,
      updatedAt: Date.now(),
      checking: false,
      sources: records,
    };
    next.routeTable = buildRouteTableLocal(records);
    writeCachedText(HEALTH_FILE, LEGACY_HEALTH_FILE, JSON.stringify(next));
  } catch (e) {
    console.warn('[luoxue][auto] 写入健康记录失败: ' + cleanErrorText(e));
  }
}

function recordPlaybackSuccess(script, source, targetQuality, pickedType, probe, actualType, satisfies, elapsedMs, musicInfo, extra = {}) {
  if (isConsoleRuntime() || !probe || !probe.ok) return;
  const tier = satisfies
    ? normalizeCoreQuality(targetQuality)
    : normalizeCoreQuality(actualType);
  if (!tier) return;
  try {
    applyHealthCell(script, source, tier, {
      ok: true,
      usable: true,
      state: 'ok',
      status: 'playback_ok',
      requestedQuality: tier,
      pickedQuality: pickedType || '',
      actualType: actualType || '',
      actualLabel: probe.actualLabel || '',
      quality: actualType || '',
      reason: '',
      error: '',
      confirmed: qualityRank(actualType) >= 0,
      elapsedMs,
      checkedAt: Date.now(),
      httpStatus: probe.httpStatus || 0,
      contentType: probe.contentType || '',
      host: probe.host || '',
      ...(probe.audioSeconds > 0 ? { audioSeconds: probe.audioSeconds } : {}),
      testSong: String((musicInfo && (musicInfo.name || musicInfo.title)) || ''),
      testMode: 'playback',
      attempts: [],
      ...(extra && typeof extra === 'object' ? {
        ...(extra.via ? { via: String(extra.via) } : {}),
        ...(extra.crossSource === true ? { crossSource: true } : {}),
        ...(extra.nativeFailed === true ? { nativeFailed: true } : {}),
        ...(extra.sourcePlatform ? { sourcePlatform: String(extra.sourcePlatform) } : {}),
        ...(extra.matchedPlatformId ? { matchedPlatformId: String(extra.matchedPlatformId) } : {}),
        ...(extra.matched ? { matched: extra.matched } : {}),
        ...(extra.nativeError ? { nativeError: String(extra.nativeError).slice(0, 200) } : {}),
      } : {}),
    });
  } catch (_) { /* 播放学习失败不影响播放 */ }
}

/** 读取控制台实测的平台×音质能力；无矩阵的旧健康表按“未知、可尝试”处理，绝不因旧运行期失败锁跳过。 */
function routeCapability(health, script, source, requestedQuality) {
  const record = health && health.sources ? health.sources[script.name] : null;
  if (record && record.hash && record.hash !== script.hash) {
    return { state: 'unknown', usable: true, unknown: true, reason: '' };
  }
  if (record && record.status === 'removed') {
    return { state: 'removed', usable: false, unknown: false, reason: record.error || '音源已移除' };
  }
  if (record && record.enabled === false) {
    return { state: 'disabled', usable: false, unknown: false, reason: '控制台评估无可用平台档位，已禁用' };
  }
  const route = record && record.routes ? record.routes[source] : null;
  if (!route) return { state: 'unknown', usable: true, unknown: true, reason: '' };
  const cells = route.qualities && typeof route.qualities === 'object' ? route.qualities : null;
  if (!cells) return { state: 'unknown', usable: true, unknown: true, reason: '' };
  const key = capabilityKey(requestedQuality);
  const cell = cells[key] || cells[requestedQuality];
  if (!cell || typeof cell !== 'object') return { state: 'unknown', usable: true, unknown: true, reason: '' };
  const state = String(cell.state || (cell.ok ? 'ok' : (cell.usable ? 'near' : 'incapable')));
  const usable = cell.usable === true || state === 'ok' || state === 'near';
  return {
    state,
    usable,
    unknown: false,
    cell,
    reason: cell.reason || cell.error || '',
  };
}

/** 判断音源在当前平台是否属于「尚未检查/无 cell」的待检查状态（与已检查失败/超时区分）。 */
function pendingSourceInfo(health, script, source) {
  const record = health && health.sources ? health.sources[script.name] : null;
  if (!record) return { pending: true, state: 'pending', reason: '尚未检查（无平台档位记录）' };
  if (record.hash && script.hash && record.hash !== script.hash) {
    return { pending: true, state: 'pending', reason: '音源脚本已更新，等待重新检测' };
  }
  if (record.status === 'removed') return { pending: false, state: 'removed', reason: record.error || '音源已移除' };
  if (record.manualDisabled === true) return { pending: false, state: 'disabled', reason: '已在控制台手动禁用' };
  if (record.enabled === false) {
    return { pending: false, state: 'disabled', reason: record.error || '控制台评估无可用平台档位，已禁用' };
  }
  const route = record.routes && record.routes[source];
  const cells = route && route.qualities && typeof route.qualities === 'object' ? route.qualities : null;
  const hasCheckedCell = Boolean(cells && Object.values(cells).some((cell) => cell && typeof cell === 'object'));
  if (!hasCheckedCell) return { pending: true, state: 'pending', reason: '尚未检查（无平台档位记录）' };
  return { pending: false, state: '', reason: '' };
}

function pendingCandidateEntry(script, source, requestedQuality, info) {
  return {
    script,
    type: pickQuality(script.qualities?.[source], requestedQuality),
    cap: { state: 'pending', usable: true, unknown: true, reason: (info && info.reason) || '尚未检查' },
  };
}

function routeTableRows(health, source, requestedQuality) {
  const table = health && health.routeTable;
  if (!table || typeof table !== 'object') return null;
  const byQuality = table[source];
  if (!byQuality || typeof byQuality !== 'object') return null;
  const key = capabilityKey(requestedQuality);
  const rows = byQuality[key] ?? byQuality[requestedQuality];
  return Array.isArray(rows) ? rows : [];
}

/** 路由表收录过的全部音源名；无路由表返回 null，空表返回空 Set，两者都表示没有可用路由 */
function routeTableScriptNames(health) {
  const table = health && health.routeTable;
  if (!table || typeof table !== 'object') return null;
  const names = new Set();
  for (const byQuality of Object.values(table)) {
    if (!byQuality || typeof byQuality !== 'object') continue;
    for (const rows of Object.values(byQuality)) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        const name = String((row && row.name) || '').trim();
        if (name) names.add(name);
      }
    }
  }
  return names;
}

/**
 * 路由候选：优先按控制台实测路由表排序，表内只包含可用源；
 * 旧版无 routeTable 的健康表回退到用户顺序 + 能力过滤。
 */
function collectSequentialCandidates(scripts, health, source, requestedQuality, options = {}) {
  const primary = [];
  const aggregate = [];
  const skipped = [];
  const pending = [];
  const eligible = new Map();
  const makeEntry = (script, cap) => {
    const types = pickQualityCandidates(script.qualities?.[source], options.pickTarget || requestedQuality, options);
    if (!types.length) return null;
    return { script, type: types[0], types, cap };
  };
  for (const script of scripts) {
    if (!script || script.managed) continue;
    if (!Array.isArray(script.sources) || !script.sources.includes(source)) continue;
    eligible.set(script.name, script);
  }

  const tableRows = routeTableRows(health, source, requestedQuality);
  if (tableRows) {
    const used = new Set();
    for (const row of tableRows) {
      const name = String(row && row.name || '');
      if (!name || used.has(name)) continue;
      const script = eligible.get(name);
      if (!script) continue;
      used.add(name);
      if (script.blockedBy && script.blockedBy.length > 0) {
        skipped.push({ name, state: 'blocked', reason: '内嵌子源已禁用' });
        continue;
      }
      if (row.hash && script.hash && row.hash !== script.hash) {
        skipped.push({ name, state: 'stale', reason: '音源脚本已更新，等待重新检测' });
        continue;
      }
      const cap = {
        state: String(row.state || 'ok'),
        usable: true,
        unknown: false,
        reason: '',
        cell: row,
      };
      const entry = makeEntry(script, cap);
      if (!entry) {
        skipped.push({ name, state: 'incapable', reason: '脚本不支持该档位' });
        continue;
      }
      if (script.multiBackend) aggregate.push(entry);
      else primary.push(entry);
    }
    for (const [name, script] of eligible) {
      if (used.has(name)) continue;
      if (script.blockedBy && script.blockedBy.length > 0) {
        skipped.push({ name, state: 'blocked', reason: '内嵌子源已禁用' });
        continue;
      }
      const pendingInfo = pendingSourceInfo(health, script, source);
      if (pendingInfo.pending) {
        skipped.push({ name, state: 'pending', reason: pendingInfo.reason || '尚未检查（待自动检查完成）' });
        pending.push(pendingCandidateEntry(script, source, requestedQuality, pendingInfo));
        continue;
      }
      const cap = routeCapability(health, script, source, requestedQuality);
      skipped.push({
        name,
        state: cap.state || 'unavailable',
        reason: cap.reason || '路由表未收录（已检查 ' + (cap.state || 'unavailable') + '，当前平台×档位不可用或未证实）',
      });
    }
    return { runnable: [...primary, ...aggregate], skipped, pending };
  }

  for (const script of scripts) {
    if (!script || script.managed) continue;
    if (!Array.isArray(script.sources) || !script.sources.includes(source)) continue;
    if (script.blockedBy && script.blockedBy.length > 0) {
      skipped.push({ name: script.name, state: 'blocked', reason: '内嵌子源已禁用' });
      continue;
    }
    const cap = routeCapability(health, script, source, requestedQuality);
    if (!cap.usable) {
      skipped.push({ name: script.name, state: cap.state, reason: cap.reason || '路由表判定不可用' });
      continue;
    }
    const entry = makeEntry(script, cap);
    if (!entry) {
      skipped.push({ name: script.name, state: 'incapable', reason: '脚本不支持该档位' });
      continue;
    }
    if (script.multiBackend) aggregate.push(entry);
    else primary.push(entry);
    const pendingInfo = pendingSourceInfo(health, script, source);
    if (pendingInfo.pending) pending.push(entry);
  }
  return { runnable: [...primary, ...aggregate], skipped, pending };
}

function collectPassedTiers(scripts, health, source) {
  const result = {};
  for (const tier of ['128k', '320k', 'flac']) {
    const plan = collectSequentialCandidates(scripts, health, source, tier, { strictLossless: true });
    const entries = plan.runnable.filter((entry) => {
      const cap = entry && entry.cap;
      if (!cap) return false;
      const state = String(cap.state || (cap.cell && cap.cell.state) || '');
      return state === 'ok' || cap.cell?.ok === true;
    });
    result[tier] = { entries, skipped: plan.skipped };
  }
  return result;
}

function buildAutoFallbackGroups(scripts, health, source) {
  const byTier = collectPassedTiers(scripts, health, source);
  const names128 = new Set(byTier['128k'].entries.map((entry) => entry.script.name));
  const names320 = new Set(byTier['320k'].entries.map((entry) => entry.script.name));
  return [
    {
      key: 'triple',
      tier: 'flac',
      label: '三档全通组',
      entries: byTier.flac.entries.filter((entry) => names128.has(entry.script.name) && names320.has(entry.script.name)),
      skipped: byTier.flac.skipped,
    },
    {
      key: 'pair',
      tier: '320k',
      label: '两档全通组',
      entries: byTier['320k'].entries.filter((entry) => names128.has(entry.script.name)),
      skipped: byTier['320k'].skipped,
    },
    {
      key: 'base',
      tier: '128k',
      label: '128k 路由组',
      entries: byTier['128k'].entries,
      skipped: byTier['128k'].skipped,
    },
  ];
}

function dynamicBackendSummary(name, platform = '') {
  const platformName = String(platform || '');
  const observedCount = platformName
    ? backendManager.observedBackendCount(name, platformName)
    : backendManager.observedBackendCount(name);
  const listed = backendManager.listSource(name);
  return {
    observedCount,
    totalCount: listed.backends.length,
    backends: listed.backends,
    dynamicMultiBackend: observedCount >= 2,
  };
}

export function listScripts() {
  const loadedList = orderScripts();
  const loadedNames = new Set(loadedList.map((x) => x.name));
  const combined = [...loadedList];
  // 播放器自动模式未加载的脚本也占位列出（能力未知），保证计数与顺序感知正确
  for (const { item } of lazyItems) {
    const name = scriptNameOf(item);
    if (loadedNames.has(name)) continue;
    combined.push({
      name, infoName: name, embeddedNames: [], activeChildren: [], managedChildren: [], disabledChildren: [],
      managed: false, fullyManaged: false, blockedBy: [], sources: [], qualities: {}, hash: '',
      importedAt: item.importedAt || 0, origin: item.origin || '', subscription: item.subscription || '',
      multiBackend: false, backendCount: 0, backendGroups: 0, consoleLogs: [],
    });
  }
  const rankOf = (x) => {
    const at = currentOrder.indexOf(x.name);
    return at >= 0 ? at : currentOrder.length + (x.importedAt || 0);
  };
  combined.sort((a, b) => rankOf(a) - rankOf(b));
  return combined.map((x, i) => {
    const display = x.managed ? collectManagedSources(x) : null;
    const observedBackends = backendManager.observedBackendCount(x.name);
    const dynamicMulti = observedBackends >= 2;
    return {
      name: x.name,
      infoName: x.infoName || x.name,
      embeddedNames: [...(x.embeddedNames || [])],
      activeChildren: [...(x.activeChildren || [])],
      managedChildren: (x.managedChildren || []).map((child) => ({ ...child })),
      disabledChildren: (x.disabledChildren || []).map((child) => ({ ...child })),
      managed: Boolean(x.managed),
      fullyManaged: Boolean(x.fullyManaged),
      blockedBy: [...(x.blockedBy || [])],
      sources: display ? display.sources : x.sources,
      qualities: { ...(display ? display.qualities : (x.qualities || {})) },
      hash: x.hash,
      importedAt: x.importedAt,
      origin: x.origin || '',
      subscription: x.subscription || '',
      multiBackend: Boolean(x.multiBackend) || dynamicMulti,
      multiBackendStatic: Boolean(x.multiBackend),
      dynamicMultiBackend: dynamicMulti,
      dynamicBackendCount: observedBackends,
      backendCount: Math.max(Number(x.backendCount) || 0, observedBackends),
      backendGroups: Number(x.backendGroups) || 0,
      rank: i + 1,
    };
  });
}

/** 给控制台健康检查使用的内部运行器；不通过插件入口暴露 */
export async function getLoadedSources() {
  const scripts = await readyScripts();
  return scripts.map((entry) => {
    const display = entry.managed ? collectManagedSources(entry) : null;
    const backendInfo = dynamicBackendSummary(entry.name);
    const dynamicMulti = backendInfo.dynamicMultiBackend;
    return {
      name: entry.name,
      infoName: entry.infoName || entry.name,
      embeddedNames: [...(entry.embeddedNames || [])],
      activeChildren: [...(entry.activeChildren || [])],
      managedChildren: (entry.managedChildren || []).map((child) => ({ ...child })),
      disabledChildren: (entry.disabledChildren || []).map((child) => ({ ...child })),
      managed: Boolean(entry.managed),
      fullyManaged: Boolean(entry.fullyManaged),
      blockedBy: [...(entry.blockedBy || [])],
      sources: display ? display.sources : [...entry.sources],
      qualities: { ...(display ? display.qualities : entry.qualities) },
      hash: entry.hash,
      origin: entry.origin || '',
      subscription: entry.subscription || '',
      multiBackend: Boolean(entry.multiBackend) || dynamicMulti,
      multiBackendStatic: Boolean(entry.multiBackend),
      dynamicMultiBackend: dynamicMulti,
      dynamicBackendCount: backendInfo.observedCount,
      backendCount: Math.max(Number(entry.backendCount) || 0, backendInfo.observedCount),
      backendGroups: Number(entry.backendGroups) || 0,
      backends: backendInfo.backends,
      backendStatus(platform = '') {
        const platformName = String(platform || '');
        const live = dynamicBackendSummary(entry.name, platformName);
        return {
          observedCount: live.observedCount,
          totalCount: live.totalCount,
          dynamicMultiBackend: live.dynamicMultiBackend,
          abandonedFailures: platformName
            ? backendManager.abandonedFailureCount(entry.name, platformName)
            : backendManager.abandonedFailureCount(entry.name),
          backendCount: Math.max(Number(entry.backendCount) || 0, live.observedCount),
        };
      },
      setBackendAllowlist(keys, options) {
        backendManager.setSourceBackendAllowlist(entry.name, keys, options);
      },
      clearBackendAllowlist() {
        backendManager.setSourceBackendAllowlist(entry.name, null);
      },
      getBackendAllowlist() {
        return backendManager.getSourceBackendAllowlist(entry.name);
      },
      acquireBackendAllowlist(keys, options) {
        return backendManager.acquireSourceBackendAllowlist(entry.name, keys, options);
      },
      releaseBackendAllowlist(token) {
        return backendManager.releaseSourceBackendAllowlist(entry.name, token);
      },
      retireBackendAllowlist(token) {
        return backendManager.retireSourceBackendAllowlist(entry.name, token);
      },
      reenableBackendAfterProbe(backendKey, options) {
        return backendManager.reenableBackend(entry.name, String(backendKey || '').trim(), options || {});
      },
      logCount() {
        return Array.isArray(entry.consoleLogs) ? entry.consoleLogs.length : 0;
      },
      recentLogs(since = 0) {
        if (!Array.isArray(entry.consoleLogs)) return [];
        return entry.consoleLogs.slice(Math.max(0, Number(since) || 0));
      },
      request(source, requestedQuality, musicInfo, options = {}) {
        if (entry.managed) {
          return Promise.reject(new Error('内嵌子源已由独立音源托管，不会重复调用'));
        }
        if (entry.blockedBy && entry.blockedBy.length > 0) {
          return Promise.reject(new Error('内嵌子源「' + entry.blockedBy.join('、') + '」已禁用，已自动跳过'));
        }
        const baseOptions = { ...(options || {}) };
        const originalOnTrace = typeof baseOptions.onTrace === 'function' ? baseOptions.onTrace : null;
        delete baseOptions.onTrace;
        const crossRequested = baseOptions.crossPlatformFallback === true;
        delete baseOptions.crossPlatformFallback;
        const hasOverallDeadline = Number.isFinite(Number(baseOptions.overallDeadline)) && Number(baseOptions.overallDeadline) > 0;
        const hasNativeDeadline = Number.isFinite(Number(baseOptions.nativeDeadline)) && Number(baseOptions.nativeDeadline) > 0;
        const explicitDeadline = Number.isFinite(Number(baseOptions.deadline)) && Number(baseOptions.deadline) > 0
          ? Number(baseOptions.deadline)
          : 0;
        const overallDeadline = hasOverallDeadline ? Number(baseOptions.overallDeadline) : (explicitDeadline || Date.now() + 8000);
        const nativeDeadline = hasNativeDeadline ? Number(baseOptions.nativeDeadline) : (explicitDeadline || overallDeadline);
        delete baseOptions.overallDeadline;
        delete baseOptions.nativeDeadline;

        const runTypes = (src, info, reqOptions, emitTrace) => {
          const types = pickQualityCandidates(entry.qualities?.[src], requestedQuality);
          const candidates = types.length ? types : [requestedQuality];
          let latestTrace = null;
          const handlerOptions = { ...reqOptions };
          handlerOptions.onTrace = (attempts) => {
            latestTrace = Array.isArray(attempts) ? attempts : [];
            if (emitTrace) {
              try { emitTrace(latestTrace); } catch (_) { /* ignore */ }
            }
          };
          const tryType = (index) => {
            const type = candidates[index];
            latestTrace = null;
            return Promise.resolve()
              .then(() => entry.handler({
                action: 'musicUrl',
                source: src,
                info: { type, musicInfo: info },
              }, handlerOptions))
              .then((rawUrl) => {
                const url = unwrapMaskedUrl(rawUrl);
                const valid = typeof url === 'string' && /^https?:\/\//i.test(url);
                if (!valid && index + 1 < candidates.length) return tryType(index + 1);
                return {
                  url,
                  type: effectiveSourceType(type, url),
                  valid,
                  ...(latestTrace ? { backendTrace: latestTrace } : {}),
                };
              }, (err) => {
                if (index + 1 < candidates.length) return tryType(index + 1);
                throw err;
              });
          };
          return tryType(0);
        };
        const strip = (hit) => {
          if (!hit || typeof hit !== 'object') return hit;
          const { valid, ...rest } = hit;
          return rest;
        };
        return (async () => {
          const nativeTraces = [];
          let nativeHit = null;
          let nativeErr = null;
          const nativeSignal = baseOptions.signal || null;
          let nativeAbort = null;
          let nativeOuterAbort = null;
          const phaseDeadline = hasNativeDeadline ? nativeDeadline : (crossRequested ? overallDeadline : 0);
          const nativeOptions = phaseDeadline
            ? { ...baseOptions, deadline: phaseDeadline }
            : baseOptions;
          if (crossRequested && hasNativeDeadline && typeof AbortController === 'function') {
            nativeAbort = new AbortController();
            if (nativeSignal && typeof nativeSignal.addEventListener === 'function') {
              nativeOuterAbort = () => {
                try { nativeAbort.abort(nativeSignal.reason || new Error('request abandoned')); } catch (_) { /* ignore */ }
              };
              if (nativeSignal.aborted) {
                try { nativeAbort.abort(nativeSignal.reason || new Error('request abandoned')); } catch (_) { /* ignore */ }
              } else {
                nativeSignal.addEventListener('abort', nativeOuterAbort, { once: true });
              }
            }
            nativeOptions.signal = nativeAbort.signal;
            nativeOptions.abortReleasesSlot = true;
          }
          try {
            const nativeRun = Promise.resolve().then(() => runTypes(source, musicInfo, nativeOptions, (trace) => {
              nativeTraces.push(...(Array.isArray(trace) ? trace : []));
              if (originalOnTrace) {
                try { originalOnTrace(trace); } catch (_) { /* ignore */ }
              }
            }));
            if (crossRequested && hasNativeDeadline) {
              const remainingMs = Math.max(1, nativeDeadline - Date.now());
              let nativeTimer = null;
              const timeoutRun = new Promise((_, reject) => {
                nativeTimer = setTimeout(() => {
                  const err = new Error('原平台取址超时');
                  try { if (nativeAbort) nativeAbort.abort(err); } catch (_) { /* ignore */ }
                  reject(err);
                }, remainingMs);
              });
              try {
                nativeHit = await Promise.race([nativeRun, timeoutRun]);
              } finally {
                if (nativeTimer) clearTimeout(nativeTimer);
              }
            } else {
              nativeHit = await nativeRun;
            }
          } catch (err) {
            nativeErr = err;
          } finally {
            if (nativeSignal && nativeOuterAbort && typeof nativeSignal.removeEventListener === 'function') {
              try { nativeSignal.removeEventListener('abort', nativeOuterAbort); } catch (_) { /* ignore */ }
            }
          }
          if (nativeHit && nativeHit.valid !== false) return strip(nativeHit);
          if (!crossRequested) {
            if (nativeErr) throw nativeErr;
            return strip(nativeHit);
          }

          const nativeError = cleanErrorText(nativeErr) || '音源没有返回有效播放地址';
          const combinedTraces = [...nativeTraces];
          const meta = {
            title: musicInfo.title || musicInfo.name || '',
            artist: musicInfo.artist || musicInfo.singer || '',
            duration: firstPositiveDuration(musicInfo.duration, musicInfo.interval),
          };
          const fallbackDeadline = overallDeadline;
          const fallbackResult = await resolveCrossSourceFallback({
            meta, originalPlatform: source, scriptPlatforms: scriptPlatformsFor(entry),
            deadline: fallbackDeadline, signal: baseOptions.signal || null,
            scriptName: entry.name, reason: nativeError,
            tryPlatform: async (platform, platformInfo) => {
              try {
                const res = await runTypes(platform, platformInfo, {
                  ...baseOptions, deadline: fallbackDeadline, crossPlatformFallback: false,
                }, (trace) => {
                  for (const item of Array.isArray(trace) ? trace : []) {
                    combinedTraces.push({ ...item, phase: item.phase || 'cross-source', crossSource: true, via: platform, sourcePlatform: platform });
                  }
                });
                if (res && res.valid !== false && typeof res.url === 'string' && /^https?:\/\//i.test(res.url)) return { ok: true, hit: strip(res) };
                return { ok: false, reason: '音源没有返回有效播放地址' };
              } catch (err) {
                return { ok: false, reason: cleanErrorText(err) || String(err && err.message || err) };
              }
            },
          });
          if (originalOnTrace) {
            try { originalOnTrace(combinedTraces.slice()); } catch (_) { /* ignore */ }
          }
          if (fallbackResult && fallbackResult.ok && fallbackResult.hit) {
            const hit = fallbackResult.hit;
            const matched = fallbackResult.match || {};
            const candidate = matched.candidate || {};
            return {
              ...hit,
              backendTrace: combinedTraces,
              via: fallbackResult.via,
              sourcePlatform: fallbackResult.via,
              crossSource: true,
              nativeFailed: true,
              matchedPlatformId: String(candidate.id || ''),
              matched: {
                platform: fallbackResult.via,
                id: String(candidate.id || ''),
                title: candidate.title || '',
                artist: candidate.artist || '',
                duration: Number(candidate.duration) || 0,
                durationDiff: Number(matched.durationDiff) || 0,
                score: Number(matched.score) || 0,
              },
              nativeError,
            };
          }
          if (nativeErr) throw nativeErr;
          return strip(nativeHit);
        })();
      },
    };
  });
}

export function removeScript(name) {
  syncFromDisk();
  const key = String(name || '').trim();
  const hadLoaded = dropLoaded(key);
  const lazyBefore = lazyItems.length;
  lazyItems = lazyItems.filter((entry) => scriptNameOf(entry.item) !== key);
  const hadLazy = lazyItems.length !== lazyBefore;
  const hadPreserved = preservedScripts.delete(key);
  if (!hadLoaded && !hadLazy && !hadPreserved) fail('unavailable', t('找不到这个音源'));
  currentOrder = currentOrder.filter((item) => item !== key);
  backendManager.removeSource(key);
  persist();
}

export function clearScripts() {
  syncFromDisk();
  for (const key of [...loaded.keys()]) dropLoaded(key);
  lazyItems = [];
  lazyPending = [];
  preservedScripts = new Map();
  currentOrder = [];
  backendManager.clearAll();
  persist();
}

const BACKEND_POLICY_KEYS = [
  'enabled', 'priority', 'preferred', 'tier', 'failureThreshold', 'cooldownMs',
  'timeoutMs', 'maxConcurrent', 'minIntervalMs', 'autoSkip', 'autoSkipTtlMs',
];

function backendArgs(nameOrObj, backendKey, patch) {
  if (nameOrObj && typeof nameOrObj === 'object') {
    const name = nameOrObj.name ?? nameOrObj.source;
    const key = nameOrObj.backendKey ?? nameOrObj.backend ?? nameOrObj.key ?? backendKey;
    let p = nameOrObj.patch;
    if (!p || typeof p !== 'object') {
      p = {};
      for (const field of [...BACKEND_POLICY_KEYS, 'resetCooldown', 'reset', 'resetStats', 'remove', 'delete']) {
        if (nameOrObj[field] !== undefined) p[field] = nameOrObj[field];
      }
    }
    return { name, key, patch: p || {}, mode: nameOrObj.mode };
  }
  return { name: nameOrObj, key: backendKey, patch: patch || {}, mode: '' };
}

/** 列出已加载/存在策略的音源的黑盒后端统计与策略。不传 name 返回数组；传 name 返回单个源对象。 */
export function listSourceBackends(name) {
  syncFromDisk();
  const requested = name && typeof name === 'object' ? (name.name ?? name.source) : name;
  if (requested !== undefined && requested !== null && String(requested).trim()) {
    return backendManager.listSource(String(requested).trim());
  }
  const names = new Set();
  for (const key of loaded.keys()) names.add(key);
  for (const { item } of lazyItems) {
    const n = scriptNameOf(item);
    if (n) names.add(n);
  }
  for (const [key, item] of preservedScripts) {
    if (item && typeof item.source === 'string') names.add(key);
  }
  return backendManager.listAll([...names]);
}

/** 跨源归纳去重后的后端列表：按归一化 key 聚合所有音源的策略、统计与路由，并排序（硬成功优先）。 */
export function listSharedBackends() {
  syncFromDisk();
  const names = new Set();
  for (const key of loaded.keys()) names.add(key);
  for (const { item } of lazyItems) {
    const n = scriptNameOf(item);
    if (n) names.add(n);
  }
  for (const [key, item] of preservedScripts) {
    if (item && typeof item.source === 'string') names.add(key);
  }
  return backendManager.listSharedBackends([...names]);
}

/** 设置某个源某个后端的策略；变更写入 luoxue/backends.json 并立即对本进程下一次 lx.request 生效。 */
export function setSourceBackendPolicy(nameOrObj, backendKey, patch) {
  const args = backendArgs(nameOrObj, backendKey, patch);
  const name = String(args.name || '').trim();
  const key = String(args.key || '').trim();
  if (!name) fail('setup', '缺少音源名称');
  if (!key) fail('setup', '缺少后端 key');
  return backendManager.setPolicy(name, key, args.patch);
}

/** 复检探针成功后的自动重新启用：写 enabled=true 并清理失败/冷却/自动跳过状态，立即生效。 */
export function reenableSourceBackendAfterProbe(nameOrObj, backendKey, options = {}) {
  const args = backendArgs(nameOrObj, backendKey);
  const name = String(args.name || '').trim();
  const key = String(args.key || '').trim();
  if (!name) fail('setup', '缺少音源名称');
  if (!key) fail('setup', '缺少后端 key');
  const fromObj = nameOrObj && typeof nameOrObj === 'object' ? nameOrObj : {};
  const routeOptions = {
    platform: String(fromObj.platform || fromObj.sourcePlatform || (options && options.platform) || '').trim(),
    quality: String(fromObj.quality || (options && options.quality) || '').trim(),
  };
  return backendManager.reenableBackend(name, key, routeOptions);
}

/** 重置某个源（或指定后端）的运行统计；mode:'cooldown' 时只清冷却。 */
export function resetSourceBackendStats(nameOrObj, backendKey) {
  const args = backendArgs(nameOrObj, backendKey);
  const name = String(args.name || '').trim();
  if (!name) fail('setup', '缺少音源名称');
  const mode = String(args.mode || '').toLowerCase();
  if (mode === 'cooldown' || mode === 'reset-cooldown') {
    return backendManager.resetAllCooldowns(name, args.key ? String(args.key).trim() : undefined);
  }
  return backendManager.resetStats(name, args.key ? String(args.key).trim() : undefined);
}

/** 手动解除冷却（可只指定一个后端）。 */
export function resetSourceBackendCooldown(nameOrObj, backendKey) {
  const args = backendArgs(nameOrObj, backendKey);
  const name = String(args.name || '').trim();
  if (!name) fail('setup', '缺少音源名称');
  return backendManager.resetAllCooldowns(name, args.key ? String(args.key).trim() : undefined);
}

/** 临时设置某音源的请求 allowlist（仅内存，不写策略）；keys=null/undefined 清除，[] 表示一个也不放行。 */
export function setSourceBackendAllowlist(nameOrObj, keys, options) {
  let name;
  let list = keys;
  if (nameOrObj && typeof nameOrObj === 'object') {
    name = nameOrObj.name ?? nameOrObj.source;
    if (list === undefined) list = nameOrObj.backends ?? nameOrObj.keys ?? nameOrObj.allowlist ?? null;
  } else {
    name = nameOrObj;
  }
  const source = String(name || '').trim();
  if (!source) fail('setup', '缺少音源名称');
  return backendManager.setSourceBackendAllowlist(source, list, options);
}

export function clearSourceBackendAllowlist(nameOrObj) {
  return setSourceBackendAllowlist(nameOrObj, null);
}

export function getSourceBackendAllowlist(nameOrObj) {
  const name = nameOrObj && typeof nameOrObj === 'object' ? (nameOrObj.name ?? nameOrObj.source) : nameOrObj;
  const source = String(name || '').trim();
  if (!source) fail('setup', '缺少音源名称');
  return backendManager.getSourceBackendAllowlist(source);
}

/**
 * 按控制台实测可用音源取址。
 * 指定模式：只尝试指定音源，不切其他音源；自动音质接受实际可达档位，固定档位不降级。
 * 自动模式：自动档按三档全通组（无损）→ 两档全通组（320k）→ 128k 组逐级尝试；
 * 固定档只走对应档位的可用音源，不降级。运行期失败只写日志并继续，不改 health.json。
 */
async function resolveFromScripts({ scripts, source, quality, mode = 'auto_best', musicInfo, notice = null, officialError = '', startedAt = 0, deadline: globalDeadline, live = null, suppressFailureNotice = false, retryBypass = false, suppressHitNotice = false, onFailure = null, crossPlatformFallback = false, signal: externalSignal = null }) {
  const playerRuntime = !isConsoleRuntime();
  const liveContext = typeof live === 'boolean' ? live : (notice ? await noticeIsLive(notice) : true);
  const notifyFailure = async (reason) => {
    if (isCancelled()) return;
    const text = String(reason || lastErrorText || officialError || '');
    if (typeof onFailure === 'function') {
      try { onFailure(text); } catch (_) { /* 采集失败原因不得影响取址 */ }
    }
    if (suppressFailureNotice || !liveContext) return;
    await notifyFinalFailure(notice, reason);
  };
  const resolveStartedAt = startedAt || Date.now();
  const overallDeadline = Number.isFinite(globalDeadline) ? globalDeadline : resolveStartedAt + (playerRuntime ? PLAYER_RESOLVE_BUDGET : RESOLVE_BUDGET);
  const fallbackEnabled = crossPlatformFallback === true && isCrossPlatformSupported(source);
  const nativeDeadline = fallbackEnabled
    ? computeNativePhaseDeadline({ deadline: overallDeadline, startedAt: resolveStartedAt })
    : overallDeadline;
  let deadline = nativeDeadline;
  resolveActiveUntil = overallDeadline;
  let fallbackUsed = false;
  let lastTriedScript = null;
  const expectedSec = Number(musicInfo && (musicInfo.duration || musicInfo.interval)) || 0;
  const health = readHealth();
  const routeTier = normalizeCoreQuality(quality) || 'flac';
  const modeKey = normalizeQualityMode(mode) || 'auto_best';
  const autoMode = modeKey === 'auto_best';
  const requested = qualityModeFloor(modeKey) || routeTier;
  let lastErrorText = '';
  let attempted = 0;
  let skipped = 0;
  const tried = new Set();
  const tierOrder = ['flac', '320k', '128k'];
  const isCancelled = () => Boolean(externalSignal && externalSignal.aborted);

  const finishResolve = async (hit, note = '') => {
    const crossNote = hit && hit.crossSource ? crossPlatformLabel(hit.via || hit.sourcePlatform) : '';
    const notes = [note, crossNote].filter(Boolean).join(' · ');
    console.warn('[luoxue] 取址完成：使用「' + hit.from + '」(' + qualityLabel(hit.type) + ')' +
      (notes ? ' · ' + notes : '') + '，总耗时 ' + (Date.now() - resolveStartedAt) + 'ms');
    if (!suppressHitNotice) {
      await notifySourceHit(hit.from, hit.sourcePlatform || source, notice, {
        actual: hit.type,
        sampleRate: hit.sampleRate,
        bitsPerSample: hit.bitsPerSample,
        avgKbps: hit.avgKbps,
        ...(hit.crossSource ? { crossSource: true, via: hit.via || hit.sourcePlatform || '', sourcePlatform: hit.sourcePlatform || hit.via || '' } : {}),
      });
    }
    return hit;
  };

  const attemptOne = async (entry, targetQuality, phaseNote = '', options = {}, context = {}) => {
    const { script } = entry;
    const effectiveSource = context.source || source;
    const effectiveInfo = context.musicInfo || musicInfo;
    const crossMeta = context.crossMeta || null;
    const expectedSecAttempt = Number(effectiveInfo && (effectiveInfo.duration || effectiveInfo.interval)) || expectedSec;
    if (!context.crossSource) lastTriedScript = script;
    const pickedType = entry.type;
    const sig = script.name + '\u0000' + effectiveSource + '\u0000' + pickedType;
    if (tried.has(sig)) return { status: 'duplicate' };
    const parentSignal = context.signal || (options && options.signal) || externalSignal || null;
    if (parentSignal && parentSignal.aborted) return { status: 'cancelled' };
    const remaining = deadline - Date.now();
    if (remaining < 1000) return { status: 'budget' };
    tried.add(sig);
    attempted++;
    if (notice) notice.backupAttempted = true;
    const startedAt = Date.now();
    const elapsedMs = () => (Date.now() - startedAt) + 'ms';
    const reqLabel = qualityLabel(targetQuality);
    let latestTrace = null;
    const logFailureSummary = (phaseLabel) => {
      if (!Array.isArray(latestTrace) || !latestTrace.length) return;
      const summary = formatFailureTraceSummary(latestTrace, { maxAttempts: 8, maxChars: 600 });
      if (!summary) return;
      console.warn('[luoxue] 后端失败摘要（' + phaseLabel + '）: ' + summary);
    };
    const qNote = pickedType && pickedType !== targetQuality
      ? '请求 ' + reqLabel + ' → 取 ' + qualityLabel(pickedType)
      : reqLabel;
    const perSourceTimeout = playerRuntime
      ? (script.multiBackend ? PLAYER_MULTIBACKEND_TIMEOUT : PLAYER_SOURCE_TIMEOUT)
      : TIMEOUT;
    console.warn('[luoxue] ' + (options.concurrent ? '并发尝试「' : '顺序尝试「') + script.name + '」(' + effectiveSource + ' · ' + qNote +
      (phaseNote ? ' · ' + phaseNote : '') + ')');
    let url;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let unlinkAbort = null;
    if (controller && parentSignal && typeof parentSignal.addEventListener === 'function') {
      const onParentAbort = () => {
        try { controller.abort(parentSignal.reason || new Error('request aborted')); } catch (_) { /* ignore */ }
      };
      if (parentSignal.aborted) onParentAbort();
      else {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
        unlinkAbort = () => {
          try { parentSignal.removeEventListener('abort', onParentAbort); } catch (_) { /* ignore */ }
        };
      }
    }
    try {
      const handlerOptions = {
        live: liveContext,
        prefetch: !liveContext,
        ...(retryBypass || options.retryBypass ? { retryBypass: true } : {}),
        ...(crossMeta ? { crossPlatformFallback: false } : {}),
        ...(controller ? { signal: controller.signal } : (parentSignal ? { signal: parentSignal } : {})),
        ...((controller || parentSignal) ? { abandonRequestsOnAbort: true } : {}),
        onTrace: (attempts) => { latestTrace = Array.isArray(attempts) ? attempts : null; },
      };
      url = await withTimeout(
        Promise.resolve().then(() => script.handler({
          action: 'musicUrl',
          source: effectiveSource,
          info: { type: pickedType, musicInfo: effectiveInfo },
        }, handlerOptions)),
        Math.min(options.concurrent ? perSourceTimeout : TIMEOUT, scriptAttemptTimeoutMs, remaining),
        controller ? controller.signal : parentSignal,
      );
      if (unlinkAbort) { unlinkAbort(); unlinkAbort = null; }
    } catch (e) {
      if (unlinkAbort) { unlinkAbort(); unlinkAbort = null; }
      if (parentSignal && parentSignal.aborted) {
        if (controller) { try { controller.abort(parentSignal.reason || e); } catch (_) { /* ignore */ } }
        return { status: 'cancelled' };
      }
      const message = cleanErrorText(e);
      if (controller && /超时|timeout|timed out/i.test(message)) {
        try { controller.abort(e); } catch (_) { /* 已放弃 */ }
      }
      lastErrorText = message;
      const isHard = isHardRuntimeError(message);
      if (playerRuntime && !context.crossSource) recordRuntimeFailure(script.name, source, targetQuality, { isHard });
      console.warn('[luoxue] 「' + script.name + '」(' + effectiveSource + ' ' + reqLabel + ') 取址失败（耗时 ' + elapsedMs() + '）: ' + message);
      logFailureSummary(script.name + ' · ' + effectiveSource + ' ' + reqLabel);
      return { status: 'failed' };
    }
    if (parentSignal && parentSignal.aborted) return { status: 'cancelled' };
    if (typeof url === 'string') url = unwrapMaskedUrl(url);
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
      lastErrorText = '未返回播放地址';
      if (playerRuntime && !context.crossSource) recordRuntimeFailure(script.name, source, targetQuality);
      console.warn('[luoxue] 「' + script.name + '」(' + effectiveSource + ' ' + reqLabel + ') 未返回地址（耗时 ' + elapsedMs() + '）');
      logFailureSummary(script.name + ' · ' + effectiveSource + ' ' + reqLabel);
      return { status: 'failed' };
    }
    const left = deadline - Date.now();
    if (left < 800) {
      lastErrorText = '取址超时';
      console.warn('[luoxue] 「' + script.name + '」(' + effectiveSource + ' ' + reqLabel + ') 总预算不足，跳过试播（耗时 ' + elapsedMs() + '）');
      return { status: 'failed' };
    }
    const probe = await probePlaybackUrl(url, Math.min(PREFLIGHT_TIMEOUT, left), {
      durationSec: expectedSecAttempt,
      quality: targetQuality,
      claimedType: pickedType,
    });
    if (parentSignal && parentSignal.aborted) return { status: 'cancelled' };
    if (!probe.ok) {
      lastErrorText = probe.error;
      const isHard = isHardRuntimeError(probe.error);
      if (playerRuntime && !context.crossSource) recordRuntimeFailure(script.name, source, targetQuality, { isHard });
      console.warn('[luoxue] 「' + script.name + '」(' + effectiveSource + ' ' + reqLabel + ') 返回的播放地址不可用（耗时 ' + elapsedMs() + '）: ' +
        probe.error + '，尝试下一个音源');
      logFailureSummary(script.name + ' · ' + effectiveSource + ' ' + reqLabel);
      return { status: 'failed' };
    }
    const actualType = probe.actualType || effectiveSourceType(pickedType, url) || pickedType;
    const actualRank = qualityRank(actualType);
    const targetRank = qualityRank(targetQuality);
    const satisfies = probe.qualitySatisfied !== false &&
      (targetRank < 0 || (actualRank >= 0 && actualRank >= targetRank));
    const compactMatched = crossMeta ? {
      platform: effectiveSource,
      id: String(crossMeta.id || ''),
      title: String(crossMeta.title || ''),
      artist: String(crossMeta.artist || ''),
      duration: Number(crossMeta.duration) || 0,
      durationDiff: Number(crossMeta.durationDiff) || 0,
      score: Number(crossMeta.score) || 0,
    } : null;
    const crossExtra = crossMeta ? {
      via: effectiveSource,
      crossSource: true,
      nativeFailed: true,
      sourcePlatform: effectiveSource,
      matchedPlatformId: String(crossMeta.id || ''),
      matched: compactMatched,
      nativeError: String(crossMeta.nativeError || ''),
    } : {};
    const hit = {
      url, from: script.name, source, type: actualType,
      totalBytes: probe.totalBytes,
      sampleRate: Number(probe.sampleRate) || 0,
      bitsPerSample: Number(probe.bitsPerSample) || 0,
      avgKbps: Number(probe.avgKbps) || 0,
      ...(crossMeta ? crossExtra : {}),
    };
    const actualLabel = probe.actualLabel || qualityLabel(actualType);
    const totalElapsed = Date.now() - startedAt;
    if (satisfies || options.acceptBelow) {
      const trackId = String(musicInfo?.id || musicInfo?.songmid || musicInfo?.rid || '');
      if (playerRuntime && !context.crossSource && satisfies) recordRuntimeHit(script.name, source, targetQuality, totalElapsed, trackId);
      recordPlaybackSuccess(script, source, targetQuality, pickedType, probe, actualType, satisfies, totalElapsed, musicInfo, crossExtra);
      console.warn('[luoxue] 「' + script.name + '」命中 ' + effectiveSource + ': ' +
        (effectiveInfo.name || '') + ' (id=' + (effectiveInfo.id || '') + ')' +
        '（耗时 ' + elapsedMs() + '，实测 ' + actualLabel +
        (probe.audioSeconds > 0 ? '，音频 ' + Math.round(probe.audioSeconds) + 's' : '') +
        (satisfies ? '' : '，自动音质接受该实际档位') + '）');
      return { status: 'hit', hit };
    }
    const note = probe.qualityReason || actualLabel;
    lastErrorText = note || reqLabel;
    if (playerRuntime && !context.crossSource) recordRuntimeFailure(script.name, source, targetQuality, { isBelow: true });
    recordPlaybackSuccess(script, source, targetQuality, pickedType, probe, actualType, satisfies, totalElapsed, musicInfo);
    recordPlaybackSuccess(script, source, targetQuality, pickedType, probe, actualType, satisfies, totalElapsed, musicInfo, crossExtra);
    console.warn('[luoxue] 「' + script.name + '」(' + effectiveSource + ') 可播但未达 ' + reqLabel + '：' + note +
      '（耗时 ' + elapsedMs() + '），继续下一个音源');
    return { status: 'below' };
  };

  const attemptEntry = async (entry, targetQuality, phaseNote = '', options = {}) => {
    const types = Array.isArray(entry.types) && entry.types.length ? entry.types : [entry.type];
    let lastResult = { status: 'failed' };
    for (const type of types) {
      if (isCancelled()) return { status: 'cancelled' };
      if (deadline - Date.now() < 1000) return { status: 'budget' };
      if (tried.has(entry.script.name + '\u0000' + source + '\u0000' + type)) continue;
      const result = await attemptOne({ ...entry, type }, targetQuality, phaseNote, options);
      lastResult = result;
      if (result.status === 'hit' || result.status === 'budget' || result.status === 'cancelled') return result;
    }
    return lastResult;
  };

  const runCandidates = async (entries, targetQuality, phaseNote = '', options = {}) => {
    const trackId = String(musicInfo?.id || musicInfo?.songmid || musicInfo?.rid || '');
    const { active, cooled, hasRecentWinner } = prioritizeRuntimeEntries(entries, source, targetQuality, { playerRuntime, trackId });
    if (cooled.length) {
      console.warn('[luoxue] 运行期冷却跳过 ' + cooled.length + ' 个故障/超时源（' +
        cooled.map((e) => e.script.name).join('、') + '）');
    }
    const queue = active;
    if (!queue.length) return null;
    if (!playerRuntime || queue.length === 1) {
      for (const entry of queue) {
        if (isCancelled() || deadline - Date.now() < 1000) break;
        const result = await attemptEntry(entry, targetQuality, phaseNote, options);
        if (result.status === 'hit') return result.hit;
      }
      return null;
    }
    return new Promise((resolve) => {
      let nextIdx = 0;
      let inFlight = 0;
      let settled = false;
      // When a proven recent winner exists, start with a tighter 2-slot launch to avoid
      // unnecessary traffic; if any misses, expand immediately to full pool concurrency.
      let maxSlots = hasRecentWinner ? 2 : PLAYER_POOL_CONCURRENCY;

      const finish = (hit) => {
        if (settled) return;
        settled = true;
        resolve(hit);
      };

      const pump = () => {
        if (settled) return;
        while (inFlight < maxSlots && nextIdx < queue.length) {
          if (isCancelled() || deadline - Date.now() < 1000) {
            nextIdx = queue.length;
            break;
          }
          const entry = queue[nextIdx++];
          inFlight++;
          attemptEntry(entry, targetQuality, phaseNote, { ...options, concurrent: true })
            .then((result) => {
              inFlight--;
              if (settled) return;
              if (result && result.status === 'hit') {
                finish(result.hit);
                return;
              }
              maxSlots = PLAYER_POOL_CONCURRENCY;
              pump();
            })
            .catch(() => {
              inFlight--;
              if (settled) return;
              maxSlots = PLAYER_POOL_CONCURRENCY;
              pump();
            });
        }
        if (inFlight === 0 && (nextIdx >= queue.length || deadline - Date.now() < 1000)) {
          finish(null);
        }
      };

      pump();
    });
  };

  const runCrossFallback = async (script, nativeReason = '') => {
    if (!fallbackEnabled || fallbackUsed || !script || isCancelled()) return null;
    fallbackUsed = true;
    const nativeError = cleanErrorText(nativeReason) || String(nativeReason || '');
    deadline = overallDeadline;
    const scriptPlatforms = scriptPlatformsFor(script);
    const meta = {
      title: musicInfo.title || musicInfo.name || '',
      artist: musicInfo.artist || musicInfo.singer || '',
      duration: firstPositiveDuration(musicInfo.duration, musicInfo.interval),
    };
    const buildSteps = (platform) => {
      const supported = Array.isArray(script.qualities?.[platform]) ? script.qualities[platform] : [];
      if (autoMode) {
        let steps = tierOrder
          .filter((tier) => !supported.length || supported.some((value) => normalizeCoreQuality(value) === tier))
          .flatMap((tier) => {
            const types = pickQualityCandidates(supported, tier, { strictLossless: true });
            return (types.length ? types : [tier]).map((type) => ({ tier, type }));
          });
        if (!steps.length) steps = [{ tier: requested, type: requested }];
        return steps;
      }
      const types = pickQualityCandidates(supported, requested, { strictLossless: true });
      return (types.length ? types : [requested]).map((type) => ({ tier: requested, type }));
    };
    const result = await resolveCrossSourceFallback({
      meta, originalPlatform: source, scriptPlatforms, deadline: overallDeadline,
      signal: externalSignal || null,
      scriptName: script.name, reason: nativeError,
      tryPlatform: async (platform, platformInfo, opts) => {
        if (isCancelled() || (opts && opts.signal && opts.signal.aborted)) return { ok: false, reason: 'aborted' };
        const steps = buildSteps(platform);
        let lastFailure = '';
        const matched = opts && opts.match ? opts.match : {};
        const candidate = matched.candidate || {};
        for (const step of steps) {
          if (isCancelled() || (opts && opts.signal && opts.signal.aborted)) return { ok: false, reason: 'aborted' };
          if (deadline - Date.now() < 700) { lastFailure = '取址超时'; break; }
          const res = await attemptOne(
            { script, type: step.type }, step.tier,
            crossPlatformLabel(platform),
            { acceptBelow: autoMode },
            {
              source: platform, musicInfo: platformInfo, crossSource: true,
              signal: (opts && opts.signal) || externalSignal || null,
              crossMeta: {
                id: candidate.id || '', title: candidate.title || '', artist: candidate.artist || '',
                duration: Number(candidate.duration) || 0,
                durationDiff: Number(matched.durationDiff) || 0,
                score: Number(matched.score) || 0,
                nativeError: nativeError.slice(0, 200),
              },
            },
          );
          if (res.status === 'hit') return { ok: true, hit: res.hit };
          if (res.status === 'cancelled') return { ok: false, reason: 'aborted' };
          if (res.status === 'budget') { lastFailure = '取址超时'; break; }
          lastFailure = lastErrorText || lastFailure || '取址失败';
        }
        return { ok: false, reason: lastFailure || '取址失败' };
      },
    });
    if (isCancelled()) return null;
    if (result.ok && result.hit) {
      result.hit.via = result.hit.via || result.via;
      result.hit.sourcePlatform = result.hit.sourcePlatform || result.via;
      return finishResolve(result.hit, '');
    }
    lastErrorText = nativeError;
    return null;
  };

  const selection = readSourceSelection();
  if (selection.mode === 'manual') {
    const candidates = scripts.filter((script) => script && !script.managed);
    const script = (selection.name
      ? candidates.find((item) => String(item.name || '').trim() === selection.name)
      : null) || candidates[0] || null;
    if (!script) {
      lastErrorText = '指定音源未加载';
      console.warn('[luoxue] 接入方式「指定」：没有已加载的指定音源');
      await notifyFailure( lastErrorText || officialError);
      return null;
    }
    if (!Array.isArray(script.sources) || !script.sources.includes(source)) {
      lastErrorText = '指定音源「' + script.name + '」不支持平台 ' + platformLabel(source);
      console.warn('[luoxue] ' + lastErrorText);
      await notifyFailure( lastErrorText || officialError);
      return null;
    }
    const supported = Array.isArray(script.qualities?.[source]) ? script.qualities[source] : [];
    const attempts = autoMode
      ? tierOrder
          .filter((tier) => !supported.length || supported.some((value) => normalizeCoreQuality(value) === tier))
          .flatMap((tier) => {
            const types = pickQualityCandidates(supported, tier, { strictLossless: true });
            return (types.length ? types : [tier]).map((type) => ({ tier, type }));
          })
      : pickQualityCandidates(supported, requested, { strictLossless: true })
          .map((type) => ({ tier: requested, type }));
    if (autoMode && !attempts.length) {
      for (const tier of tierOrder) attempts.push({ tier, type: tier });
    }
    const planTiers = [...new Set(attempts.map((step) => step.tier))];
    if (autoMode && !playerRuntime) {
      const extended = Math.max(deadline, Date.now() + Math.max(1, planTiers.length) * TIMEOUT);
      deadline = fallbackEnabled ? Math.min(overallDeadline, extended) : extended;
    }
    const planLabel = autoMode
      ? '自动音质依次尝试 ' + planTiers.map((tier) => qualityLabel(tier)).join(' → ')
      : '固定档位 ' + qualityLabel(requested) + ' 不降级';
    console.warn('[luoxue] 接入方式「指定」：只尝试「' + script.name + '」(' + source + ' · ' + planLabel + ')');
    let lastAttempted = '';
    for (let index = 0; index < attempts.length; index++) {
      if (isCancelled()) return null;
      const step = attempts[index];
      const remaining = deadline - Date.now();
      if (remaining < 900) {
        console.warn('[luoxue] 指定音源「' + script.name + '」总预算不足，跳过 ' + qualityLabel(step.tier));
        break;
      }
      lastAttempted = qualityLabel(step.tier);
      const entry = { script, type: step.type, cap: { state: 'manual', usable: true, unknown: true } };
      const result = await attemptOne(entry, step.tier, '指定音源·' + qualityLabel(step.tier), {
        acceptBelow: autoMode,
      });
      if (result.status === 'hit') {
        return finishResolve(result.hit, '指定音源 · ' + qualityLabel(step.tier) +
          (step.tier !== result.hit.type ? ' → 实际 ' + qualityLabel(result.hit.type) : ''));
      }
      if (result.status === 'budget') {
        console.warn('[luoxue] 指定音源「' + script.name + '」总预算不足，跳过 ' + qualityLabel(step.tier));
        break;
      }
    }
    const crossHit = await runCrossFallback(script, lastErrorText);
    if (crossHit) return crossHit;
    console.warn('[luoxue] 指定音源取址失败：尝试 ' + attempted + ' 次' +
      (lastAttempted ? '，最后一档 ' + lastAttempted : '') + '，耗时 ' +
      (Date.now() - resolveStartedAt) + 'ms' + (lastErrorText ? '，原因：' + lastErrorText : ''));
    await notifyFailure( lastErrorText || officialError);
    return null;
  }

  if (selection.builtinRepoId) {
    const label = builtinSourceLabel(selection.builtinRepoId) || selection.builtinRepoId;
    const group = scripts.filter((script) => script && isBuiltinRepoScript(script, selection.builtinRepoId));
    scripts = group;
    const names = group.filter((script) => !script.managed).map((script) => script.name);
    console.warn('[luoxue] 接入方式「内置音源」：只尝试「' + label + '」内置订阅仓库下的 ' +
      names.length + ' 个内置脚本' + (names.length ? '（' + names.join(' → ') + '）' : ''));
    if (!group.length) {
      lastErrorText = '内置音源「' + label + '」未加载';
      console.warn('[luoxue] 接入方式「内置音源」：没有已加载的内置脚本');
      await notifyFailure( lastErrorText || officialError);
      return null;
    }
  }

  if (autoMode) {
    const groups = buildAutoFallbackGroups(scripts, health, source);
    const baseSkipped = groups[groups.length - 1].skipped || [];
    skipped = baseSkipped.length;
    for (const item of baseSkipped) {
      console.warn('[luoxue] 路由表跳过「' + item.name + '」(' + source + ' 128k): ' + item.reason);
    }
    const routedCount = groups.reduce((sum, group) => sum + group.entries.length, 0);
    const pendingPlan = collectSequentialCandidates(scripts, health, source, requested);
    const pendingEntries = (pendingPlan.pending || []).filter((entry) =>
      !tried.has(entry.script.name + '\u0000' + entry.type));
    if (routedCount) {
      for (let i = 0; i < groups.length; i++) {
        const group = groups[i];
        if (!group.entries.length) {
          console.warn('[luoxue] 自动回落：' + group.label + '为空，继续下一组');
          continue;
        }
        console.warn('[luoxue] 自动回落：' + group.label + '（' + source + ' · ' + qualityLabel(group.tier) +
          '，按' + qualityLabel(group.tier) + '评分次序）：可尝试 ' + group.entries.length + ' 个（' +
          group.entries.map((entry) => entry.script.name).join(' → ') + '）');
        {
          const hit = await runCandidates(group.entries, group.tier, group.label + '·' + qualityLabel(group.tier));
          if (hit) return finishResolve(hit, group.label + '·' + qualityLabel(group.tier));
        }
        if (isCancelled()) return null;
        if (deadline - Date.now() < 1000) break;
        console.warn('[luoxue] 自动回落：' + group.label + '未命中' + (i + 1 < groups.length ? '，继续下一组' : ''));
      }
      // 自动检查尚未跑完时，路由表只有已测 ok 的少数源；已测组全部未命中后，
      // 再按用户顺序对尚未检查（pending，无 cell）的源兜底一次，已检查失败的源不重试。
      if (pendingEntries.length) {
        console.warn('[luoxue] 自动回落：' + pendingEntries.length + ' 个源尚未检查完成，按顺序兜底尝试（' +
          pendingEntries.map((entry) => entry.script.name).join(' → ') + '）');
        for (const entry of pendingEntries) {
          if (isCancelled()) return null;
          if (deadline - Date.now() < 1000) break;
          if (tried.has(entry.script.name + '\u0000' + entry.type)) continue;
          const result = await attemptOne(entry, requested, '待检查源兜底', { acceptBelow: true });
          if (result.status === 'hit') return finishResolve(result.hit, '待检查源兜底 · ' + qualityLabel(result.hit.type));
          if (result.status === 'cancelled') return null;
        }
        if (!lastErrorText) lastErrorText = '自动模式待检查源兜底尝试仍未命中';
      }
    } else {
      // 没有任何 ok 路由（从未在控制台检查、或路由表未收录该平台）时不要空手返回：
      // 按用户顺序逐个尝试已加载音源，自动档接受实际可达档位。健康表传 null 表示不按路由过滤；
      // 存在 pending 源时只保留待检查源与仍可用的路由能力，已检查失败的源不重试。
      const fallbackTiers = tierOrder.map((tier) => ({
        tier,
        plan: collectSequentialCandidates(scripts, null, source, tier, { strictLossless: true }),
      }));
      const fallbackEntries = [];
      for (const { tier, plan: fallbackPlan } of fallbackTiers) {
        for (const entry of fallbackPlan.runnable) {
          if (pendingEntries.length) {
            const info = pendingSourceInfo(health, entry.script, source);
            if (!info.pending && !routeCapability(health, entry.script, source, requested).usable) continue;
          }
          fallbackEntries.push({ tier, entry });
        }
      }
      const fallbackCount = fallbackEntries.length;
      if (fallbackCount) {
        console.warn('[luoxue] 自动模式无可用路由（' + (health ? '路由表未收录该平台' : '尚未检查音源') +
          '），回落按用户顺序逐档尝试 ' + fallbackCount + ' 个音源（无损别名 → 320k → 128k）：' +
          fallbackEntries.map((item) => item.entry.script.name).join(' → '));
        if (pendingEntries.length) {
          console.warn('[luoxue] 自动回落：' + pendingEntries.length + ' 个源尚未检查完成，按顺序兜底尝试（' +
            pendingEntries.map((entry) => entry.script.name).join(' → ') + '）');
        }
        for (const tier of tierOrder) {
          if (isCancelled()) return null;
          if (deadline - Date.now() < 1000) break;
          const entries = fallbackEntries.filter((item) => item.tier === tier).map((item) => item.entry);
          const hit = await runCandidates(entries, tier, '无路由顺序尝试', { acceptBelow: true });
          if (hit) return finishResolve(hit, '无路由顺序尝试 · ' + qualityLabel(hit.type));
        }
        if (!lastErrorText) lastErrorText = '自动模式无可用路由，已按顺序尝试全部音源仍未命中';
      } else {
        lastErrorText = '自动模式不可用：没有支持该平台的音源';
      }
    }
    const crossHit = await runCrossFallback(lastTriedScript, lastErrorText);
    if (crossHit) return crossHit;
    console.warn('[luoxue] 自动回落全部失败：尝试 ' + attempted + ' 个，三档全通组 ' + groups[0].entries.length +
      ' 个，两档全通组 ' + groups[1].entries.length + ' 个，128k 路由组 ' + groups[2].entries.length +
      ' 个，耗时 ' + (Date.now() - resolveStartedAt) + 'ms');
    await notifyFailure( lastErrorText || officialError);
    return null;
  }

  const plan = collectSequentialCandidates(scripts, health, source, routeTier, { strictLossless: true, pickTarget: requested });
  skipped = plan.skipped.length;
  for (const item of plan.skipped) {
    console.warn('[luoxue] 路由表跳过「' + item.name + '」(' + source + ' ' + qualityLabel(requested) + '): ' + item.reason);
  }
  console.warn('[luoxue] 固定档位取址开始：' + source + ' ' + qualityLabel(requested) + ' 不降级，按优先级可尝试 ' +
    plan.runnable.length + ' 个' + (plan.runnable.length ? '（' + plan.runnable.map((entry) => entry.script.name).join(' → ') + '）' : ''));
  const fixedHit = await runCandidates(plan.runnable, requested, '固定 ' + qualityLabel(requested) + ' 不降级');
  if (fixedHit) return finishResolve(fixedHit, '固定 ' + qualityLabel(requested) + ' 不降级');
  if (isCancelled()) return null;
  const runnableNames = new Set(plan.runnable.map((entry) => entry.script.name));
  const pendingFallback = (plan.pending || []).filter((entry) => !runnableNames.has(entry.script.name));
  const pendingToTry = pendingFallback.filter((entry) => !tried.has(entry.script.name + '\u0000' + entry.type));
  if (pendingToTry.length) {
    console.warn('[luoxue] 固定档位路由表未完成：' + pendingToTry.length +
      ' 个源尚未检查完成，按顺序兜底尝试（仍校验实际档位）：' +
      pendingToTry.map((entry) => entry.script.name).join(' → '));
    for (const entry of pendingToTry) {
      if (isCancelled()) return null;
      if (deadline - Date.now() < 1000) break;
      if (tried.has(entry.script.name + '\u0000' + entry.type)) continue;
      const result = await attemptOne(entry, requested, '待检查源兜底');
      if (result.status === 'hit') return finishResolve(result.hit, '待检查源兜底 · ' + qualityLabel(requested));
      if (result.status === 'cancelled') return null;
    }
    if (!lastErrorText) lastErrorText = '固定档位待检查源兜底仍未达标';
  } else if (!plan.runnable.length) {
    // 固定档同样不能因路由表为空直接空手：顺序尝试全部音源，但仍按实际档位校验，不降级语义不变
    const fallbackPlan = collectSequentialCandidates(scripts, null, source, routeTier, { strictLossless: true, pickTarget: requested });
    if (fallbackPlan.runnable.length) {
      console.warn('[luoxue] 固定档位路由表为空，回落按用户顺序尝试 ' + fallbackPlan.runnable.length +
        ' 个音源（仍校验实际档位）：' + fallbackPlan.runnable.map((entry) => entry.script.name).join(' → '));
      const fallbackHit = await runCandidates(fallbackPlan.runnable, requested, '无路由顺序尝试');
      if (fallbackHit) return finishResolve(fallbackHit, '无路由顺序尝试 · ' + qualityLabel(requested));
      if (!lastErrorText) lastErrorText = '固定档位无可用路由，已按顺序尝试全部音源仍未达标';
    }
  }
  const crossHit = await runCrossFallback(lastTriedScript, lastErrorText);
  if (crossHit) return crossHit;
  console.warn('[luoxue] 路由表取址全部失败：尝试 ' + attempted + ' 个，路由表跳过 ' + skipped + ' 个，耗时 ' +
    (Date.now() - resolveStartedAt) + 'ms（固定档位 ' + qualityLabel(requested) + '，不降级）');
  await notifyFailure( lastErrorText || officialError);
  return null;
}

/**
 * 直接用平台 ID 取地址（跳过 findId）。
 * 用于「当前平台有这首歌的 ID，但取不到播放地址」的场景，
 * 比如 QQ 里要会员，但第三方音源支持 wy/tx 平台，可以直接拿官方 ID 去要地址。
 * @returns {Promise<{url: string, from: string, source: string} | null>}
 */
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readAutoState() {
  const files = filesApi();
  if (!cacheStoreApi() && !files) return null;
  try {
    const { raw, migratedFromLegacyFile } = readCachedText(AUTO_STATE_FILE, LEGACY_AUTO_STATE_FILE);
    if (raw && raw.trim()) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (migratedFromLegacyFile) {
          try {
            writeCachedText(AUTO_STATE_FILE, LEGACY_AUTO_STATE_FILE, raw);
            if (files && typeof files.remove === 'function') files.remove(LEGACY_AUTO_STATE_FILE);
          } catch (_) { /* 忽略 */ }
        }
        return {
          version: 1,
          baselineAt: Number(parsed.baselineAt) || 0,
          syncAttemptAt: parsed.syncAttemptAt && typeof parsed.syncAttemptAt === 'object' ? parsed.syncAttemptAt : {},
          bootstrap: parsed.bootstrap && typeof parsed.bootstrap === 'object' ? parsed.bootstrap : null,
          bootstrapRetryAt: Number(parsed.bootstrapRetryAt) || 0,
        };
      }
    }
  } catch (_) { /* 状态损坏时按缺失处理 */ }
  let baselineAt = 0;
  try {
    const sub = files ? JSON.parse(files.readText('luoxue/subscription.json') || 'null') : null;
    baselineAt = Number(sub && sub.lastSyncAt) || 0;
  } catch (_) { /* 无订阅记录则首次全量拉取 */ }
  return { version: 1, baselineAt, syncAttemptAt: {}, bootstrap: null, bootstrapRetryAt: 0 };
}

function writeAutoState(state) {
  try {
    if (cacheStoreApi() || filesApi()) writeCachedText(AUTO_STATE_FILE, LEGACY_AUTO_STATE_FILE, JSON.stringify(state));
  } catch (_) { /* 状态写入失败不影响维护本身 */ }
}

function nextRefreshItem(state) {
  const saved = readSavedState();
  const now = Date.now();
  for (const item of saved.scripts) {
    if (!item || !item.name || typeof item.source !== 'string' || !item.origin) continue;
    const at = Number(state.syncAttemptAt[item.name]) || Number(state.baselineAt) || 0;
    if (now - at > AUTO_SYNC_TTL_MS) return item;
  }
  return null;
}

/** 导出供自动维护内部与回归测试直接调用 */
export async function refreshScriptOrigin(item, current = () => true) {
  const response = await fetch(unwrapMaskedUrl(item.origin), {
    headers: { 'User-Agent': PROBE_UA },
    signal: AbortSignal.timeout(cappedTimeoutMs(15000)),
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const text = await response.text();
  if (!text || !text.trim() || text.length > MAX_SCRIPT_SIZE) throw new Error('脚本内容异常');
  if (!current() || fingerprint(text) === fingerprint(item.source)) return false;
  // 内容有变时先动态校验新版确实能初始化并注册音源，再写回 STORE_FILE，避免把旧的好脚本覆盖成坏脚本
  const probe = await probeScript(item.name, text);
  if (!probe.ok) throw new Error('新版洛雪脚本校验失败：' + probe.reason);
  if (!current()) return false;
  const saved = readSavedState();
  const target = saved.scripts.find((entry) => scriptNameOf(entry) === scriptNameOf(item));
  if (!target) return false;
  target.source = text;
  filesApi().write(STORE_FILE, JSON.stringify({ version: 1, scripts: saved.scripts, order: saved.order }));
  autoLoadFailed.clear();
  syncFromDisk(true);
  console.warn('[luoxue][auto] 已拉取「' + item.name + '」最新版');
  return true;
}

async function ensureScriptEntry(name) {
  syncFromDisk();
  let entry = loaded.get(name);
  if (entry && !entry.managed && entry.handler) return entry;
  if (entry) return null;
  const saved = readSavedState();
  const item = saved.scripts.find((candidate) => scriptNameOf(candidate) === name);
  if (!item) return null;
  let plan = null;
  const lazyAt = lazyItems.findIndex((queued) => scriptNameOf(queued.item) === name);
  if (lazyAt >= 0) {
    plan = lazyItems[lazyAt].plan;
    lazyItems.splice(lazyAt, 1);
  } else {
    plan = buildWrapperPlans(saved.scripts, disabledKeys).get(name) || null;
  }
  const pending = [];
  processScriptItem(item, plan, { manualRuntime: false, consoleMode: false }, pending, preservedScripts);
  if (pending.length) await Promise.allSettled(pending);
  entry = loaded.get(name);
  return entry && !entry.managed && entry.handler ? entry : null;
}

function pickAutoCheckJob(entries) {
  const health = readHealth();
  const now = Date.now();
  for (const entry of entries) {
    if (!entry || entry.managed || !entry.handler) continue;
    if (entry.blockedBy && entry.blockedBy.length) continue;
    const record = health && health.sources ? health.sources[entry.name] : null;
    if (record && record.manualDisabled === true) continue;
    const hashMatch = !record || !record.hash || record.hash === entry.hash;
    for (const platform of (entry.sources || []).filter((name) => name === 'wy' || name === 'tx')) {
      for (const quality of CORE_QUALITIES) {
        const cell = hashMatch && record && record.routes && record.routes[platform] && record.routes[platform].qualities
          ? record.routes[platform].qualities[quality]
          : null;
        if (!cell || now - (Number(cell.checkedAt) || 0) > AUTO_CHECK_TTL_MS) {
          return { entry, platform, quality };
        }
      }
    }
  }
  return null;
}

function autoCheckableEntries() {
  return sortedLoaded().filter((entry) => entry && !entry.managed && entry.handler);
}

function countPendingAutoCheck(entries) {
  const health = readHealth();
  const now = Date.now();
  let count = 0;
  for (const entry of entries) {
    if (!entry || entry.managed || !entry.handler) continue;
    if (entry.blockedBy && entry.blockedBy.length) continue;
    const record = health && health.sources ? health.sources[entry.name] : null;
    if (record && record.manualDisabled === true) continue;
    const hashMatch = !record || !record.hash || record.hash === entry.hash;
    for (const platform of (entry.sources || []).filter((name) => name === 'wy' || name === 'tx')) {
      for (const quality of CORE_QUALITIES) {
        const cell = hashMatch && record && record.routes && record.routes[platform] && record.routes[platform].qualities
          ? record.routes[platform].qualities[quality]
          : null;
        if (!cell || now - (Number(cell.checkedAt) || 0) > AUTO_CHECK_TTL_MS) count++;
      }
    }
  }
  return count;
}

async function runAutoCheckJob({ entry, platform, quality }, current) {
  const startedAt = Date.now();
  const sample = AUTO_SAMPLES[platform];
  console.warn('[luoxue][auto] 开始检查「' + entry.name + '」(' + platform + ' ' + qualityLabel(quality) + ')');
  const candidates = pickQualityCandidates(entry.qualities && entry.qualities[platform], quality);
  const types = candidates.length ? candidates : [quality];
  const nativeDeadline = startedAt + TIMEOUT + PREFLIGHT_TIMEOUT;
  const overallDeadline = nativeDeadline + CROSS_FALLBACK_RESERVE_MS;
  const failCell = (pickedType, state, reason, extra = {}) => ({
    ok: false,
    usable: false,
    confirmed: false,
    state,
    status: state,
    requestedQuality: quality,
    pickedQuality: pickedType,
    actualType: '',
    actualLabel: '',
    quality: '',
    reason,
    error: reason,
    ...extra,
  });
  const cellScore = (item) => {
    if (!item) return -1;
    if (item.ok) return 4;
    if (item.state === 'incapable') return 3;
    if (item.state === 'timeout') return 2;
    if (item.confirmed) return 1;
    return 0;
  };
  const invokeHandler = async (sourcePlatform, info, pickedType, budgetDeadline, extraOptions = {}) => {
    const left = budgetDeadline - Date.now();
    if (left < 100) return { error: '检查超时', timedOut: true };
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    try {
      const rawUrl = await withTimeout(
        Promise.resolve().then(() => entry.handler({
          action: 'musicUrl',
          source: sourcePlatform,
          info: { type: pickedType, musicInfo: info },
        }, { ...(controller ? { signal: controller.signal } : {}), ...extraOptions })),
        Math.min(TIMEOUT, Math.max(100, left)),
      );
      const url = unwrapMaskedUrl(rawUrl);
      if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return { error: '未返回播放地址' };
      return { url };
    } catch (e) {
      const message = cleanErrorText(e);
      const timedOut = /超时|timeout|timed out/i.test(message);
      if (controller && timedOut) {
        try { controller.abort(e); } catch (_) { /* 已放弃 */ }
      }
      return { error: message, timedOut };
    }
  };
  const evaluateUrl = async (url, pickedType, budgetDeadline) => {
    const probeLeft = budgetDeadline - Date.now();
    const probe = await probePlaybackUrl(url, Math.min(PREFLIGHT_TIMEOUT, Math.max(100, probeLeft)), {
      durationSec: sample.info.duration,
      quality,
      claimedType: pickedType,
    });
    if (!probe.ok) {
      return failCell(pickedType, probe.trial ? 'incapable' : 'unverified', probe.error || '播放地址不可用', {
        httpStatus: probe.httpStatus || 0,
        contentType: probe.contentType || '',
        host: probe.host || '',
      });
    }
    const actualType = probe.actualType || effectiveSourceType(pickedType, url) || pickedType;
    const actualRank = qualityRank(actualType);
    const targetRank = qualityRank(quality);
    const satisfies = probe.qualitySatisfied !== false &&
      (targetRank < 0 || (actualRank >= 0 && actualRank >= targetRank));
    const common = {
      requestedQuality: quality,
      pickedQuality: pickedType,
      actualType,
      actualLabel: probe.actualLabel || '',
      quality: actualType,
      confirmed: actualRank >= 0,
      httpStatus: probe.httpStatus || 0,
      contentType: probe.contentType || '',
      host: probe.host || '',
      ...(probe.totalBytes > 0 ? { totalBytes: probe.totalBytes } : {}),
      ...(probe.audioSeconds > 0 ? { audioSeconds: probe.audioSeconds } : {}),
    };
    return satisfies
      ? { ok: true, usable: true, state: 'ok', status: 'ok', reason: '', error: '', ...common }
      : {
        ok: false,
        usable: false,
        state: 'incapable',
        status: 'quality_mismatch',
        reason: probe.qualityReason || ('实际为 ' + (probe.actualLabel || actualType) + '，低于请求的 ' + qualityLabel(quality)),
        error: probe.qualityReason || '',
        ...common,
      };
  };
  let cell = null;
  let lastPicked = types[0] || quality;
  for (let index = 0; index < types.length; index++) {
    const pickedType = types[index];
    lastPicked = pickedType;
    const remaining = nativeDeadline - Date.now();
    if (index > 0 && remaining < 200) break;
    const got = await invokeHandler(platform, sample.info, pickedType, nativeDeadline);
    let attemptCell;
    if (got.error) {
      attemptCell = failCell(pickedType, got.timedOut ? 'timeout' : 'unverified', got.error);
    } else {
      attemptCell = await evaluateUrl(got.url, pickedType, nativeDeadline);
    }
    if (!cell || cellScore(attemptCell) >= cellScore(cell)) cell = attemptCell;
    if (cell.ok) break;
  }
  if (!current()) return;
  if (!cell) cell = failCell(lastPicked, 'unverified', '检查超时');
  const nativeAttempt = {
    sample: sample.title,
    state: cell.state,
    actualType: cell.actualType || '',
    actualLabel: cell.actualLabel || '',
    error: cell.ok ? '' : (cell.reason || cell.error || ''),
    elapsedMs: Date.now() - startedAt,
  };
  let crossChosen = null;
  if (!cell.ok) {
    const nativeError = cell.reason || cell.error || '取址失败';
    const fallbackResult = await resolveCrossSourceFallback({
      meta: {
        title: sample.info.title || sample.info.name || '',
        artist: sample.info.artist || sample.info.singer || '',
        duration: firstPositiveDuration(sample.info.duration, sample.info.interval),
      },
      originalPlatform: platform,
      scriptPlatforms: scriptPlatformsFor(entry),
      deadline: overallDeadline,
      scriptName: entry.name,
      reason: nativeError,
      tryPlatform: async (crossPlatform, platformInfo, opts) => {
        const crossCandidates = pickQualityCandidates(entry.qualities?.[crossPlatform], quality);
        const crossTypes = crossCandidates.length ? crossCandidates : [quality];
        let lastFailure = '';
        for (const pickedType of crossTypes) {
          const left = overallDeadline - Date.now();
          if (left < 700) { lastFailure = '取址超时'; break; }
          const got = await invokeHandler(crossPlatform, platformInfo, pickedType, overallDeadline, { crossPlatformFallback: false });
          if (got.error) { lastFailure = got.error; continue; }
          const measured = await evaluateUrl(got.url, pickedType, overallDeadline);
          if (measured.ok) {
            const matched = opts && opts.match ? opts.match : {};
            const candidate = matched.candidate || {};
            const crossMeta = {
              via: crossPlatform,
              crossSource: true,
              nativeFailed: true,
              sourcePlatform: crossPlatform,
              matchedPlatformId: String(candidate.id || ''),
              matched: {
                platform: crossPlatform, id: String(candidate.id || ''), title: candidate.title || '',
                artist: candidate.artist || '', duration: Number(candidate.duration) || 0,
                durationDiff: Number(matched.durationDiff) || 0, score: Number(matched.score) || 0,
              },
              nativeError: String(nativeError).slice(0, 200),
            };
            crossChosen = { cell: { ...measured, ...crossMeta }, platform: crossPlatform, pickedType, url: got.url };
            return { ok: true, hit: { url: got.url, type: measured.actualType || pickedType } };
          }
          lastFailure = measured.reason || measured.error || '播放地址不可用';
        }
        return { ok: false, reason: lastFailure || '取址失败' };
      },
    });
    if (fallbackResult && fallbackResult.ok && crossChosen) {
      cell = crossChosen.cell;
      cell.attempts = [
        nativeAttempt,
        {
          sample: sample.title, state: cell.state, actualType: cell.actualType || '', actualLabel: cell.actualLabel || '',
          error: '', via: crossChosen.platform, crossSource: true, nativeFailed: true,
          sourcePlatform: crossChosen.platform, matchedPlatformId: cell.matchedPlatformId || '',
          nativeError: cell.nativeError || '', elapsedMs: Date.now() - startedAt,
        },
      ];
    }
  }
  if (!Array.isArray(cell.attempts)) cell.attempts = [nativeAttempt];
  cell.elapsedMs = Date.now() - startedAt;
  cell.checkedAt = Date.now();
  cell.testSong = sample.title;
  cell.testMode = 'auto-player';
  if (!current()) return;
  applyHealthCell(entry, platform, quality, cell);
  console.warn('[luoxue][auto] 检查「' + entry.name + '」(' + platform + ' ' + qualityLabel(quality) + '): ' + cell.state +
    (cell.crossSource ? ' · 兜底平台：' + crossPlatformLabel(cell.via) : '') +
    (cell.reason ? '，' + cell.reason : '') + '，耗时 ' + cell.elapsedMs + 'ms');
}

const BOOTSTRAP_REPOS = [
  { id: 'liuyunss/LX-source', slug: 'liuyunss/LX-source', branch: 'master', detection: 'readme-status', priority: 0 },
  { id: 'pdone/lx-music-source', slug: 'pdone/lx-music-source', branch: 'main', healthBranch: 'health-status', detection: 'health-state', priority: 1 },
  { id: 'dialen2/lx-music-source', slug: 'dialen2/lx-music-source', branch: 'main', detection: 'direct-script', file: 'lx-source.js', label: 'Dialen音源', priority: 2 },
  { id: 'Miao-moe/Lumen-Music-Source', slug: 'Miao-moe/Lumen-Music-Source', branch: 'main', detection: 'direct-script', file: 'lumen.js', label: '拾光音源', priority: 3 },
  { id: 'hebijunge/musicfree-plugins', slug: 'hebijunge/musicfree-plugins', branch: 'master', detection: 'direct-script', file: 'plugins/lx.plugin.js', label: '六源合一', priority: 4 },
];
export function listBootstrapRepos() {
  return BOOTSTRAP_REPOS.map((item) => ({ ...item }));
}
const BOOTSTRAP_RETRY_MS = 10 * 60 * 1000;

function cleanMarkdownLabel(value) {
  return String(value || '').replace(/[*_`~]/g, '').replace(/[（(].*$/, '').trim();
}

function expandSourceUrls(url) {
  const urls = [url];
  const add = (value) => { if (value && !urls.includes(value)) urls.push(value); };
  let parsed;
  try { parsed = new URL(url); } catch (_) { return urls; }
  const jsdelivr = parsed.pathname.match(/^\/gh\/([^/]+)\/([^/@]+)@([^/]+)\/(.+\.js)$/i);
  if (jsdelivr) {
    const [, owner, repo, branch, file] = jsdelivr;
    add(`https://testingcf.jsdelivr.net/gh/${owner}/${repo}@${branch}/${file}`);
    const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${file}`;
    add(raw);
    add('https://gh-proxy.com/' + raw);
    return urls;
  }
  const rawMatch = url.match(/^https?:\/\/raw\.githubusercontent\.com\/(.+)$/i);
  if (rawMatch) {
    add('https://ghproxy.net/raw.githubusercontent.com/' + rawMatch[1]);
    add('https://gh-proxy.com/https://raw.githubusercontent.com/' + rawMatch[1]);
  }
  return urls;
}

export function directScriptUrls(spec, fileName) {
  const raw = `https://raw.githubusercontent.com/${spec.slug}/${spec.branch}/${fileName}`;
  return [
    `https://fastly.jsdelivr.net/gh/${spec.slug}@${spec.branch}/${fileName}`,
    `https://gcore.jsdelivr.net/gh/${spec.slug}@${spec.branch}/${fileName}`,
    raw,
    `https://testingcf.jsdelivr.net/gh/${spec.slug}@${spec.branch}/${fileName}`,
    'https://gh-proxy.com/' + raw,
    'https://gh-proxy.org/raw.githubusercontent.com/' + spec.slug + '/' + spec.branch + '/' + fileName,
    'https://ghproxy.net/raw.githubusercontent.com/' + spec.slug + '/' + spec.branch + '/' + fileName,
  ];
}

function parseRepoReadme(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const byDir = new Map();
  let activeLabel = '';
  let skipSection = false;
  let inFence = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^```/.test(line)) { inFence = !inFence; continue; }
    if (!inFence) {
      const heading = line.match(/^#{2,6}\s+(.+?)\s*#*$/);
      if (heading) {
        const title = cleanMarkdownLabel(heading[1]);
        const generic = /^(音源列表|在线导入|其他加速站点|音源可用性|数据来源|软件下载|备用地址|第三方推荐|源状态|失效源|复测记录|更新记录|免责声明)/.test(title);
        activeLabel = generic ? '' : title;
        skipSection = /备用地址|第三方推荐|源状态|软件下载|免责声明|失效源|复测记录|更新记录/.test(title);
        continue;
      }
      const bold = line.match(/^\*\*(.+?)\*\*$/);
      if (bold) { activeLabel = cleanMarkdownLabel(bold[1]); continue; }
    }
    const match = line.match(/https?:\/\/[^\s)>"'`]+/);
    if (!match) continue;
    const url = match[0].replace(/[.,;]+$/, '');
    let parsed;
    try { parsed = new URL(url); } catch (_) { continue; }
    const legacy = parsed.pathname.match(/\/([^/]+)\/latest\.js$/i);
    if (legacy) {
      const dir = decodeURIComponent(legacy[1]);
      let item = byDir.get(dir);
      if (!item) {
        const generic = !activeLabel || /^(其他|在线导入|音源可用性|数据来源)/.test(activeLabel);
        item = { name: generic ? dir : activeLabel, dir, urls: [] };
        byDir.set(dir, item);
      }
      for (const candidateUrl of expandSourceUrls(url)) {
        if (!item.urls.includes(candidateUrl)) item.urls.push(candidateUrl);
      }
      continue;
    }
    if (skipSection || !inFence) continue;
    if (!/\.js$/i.test(parsed.pathname)) continue;
    const fileName = decodeURIComponent(parsed.pathname.split('/').pop() || '');
    if (!/\.js$/i.test(fileName)) continue;
    const dir = fileName.replace(/\.js$/i, '');
    if (!dir) continue;
    let item = byDir.get(dir);
    if (!item) {
      item = { name: activeLabel || dir, dir, urls: [] };
      byDir.set(dir, item);
    } else if (activeLabel && item.name === item.dir) {
      item.name = activeLabel;
    }
    for (const candidateUrl of expandSourceUrls(url)) {
      if (!item.urls.includes(candidateUrl)) item.urls.push(candidateUrl);
    }
  }
  return [...byDir.values()];
}

function parseLiuyunssStatus(markdown) {
  const text = String(markdown || '');
  const block = text.match(/<!--\s*SOURCE_STATUS:START\s-->([\s\S]*?)<!--\s*SOURCE_STATUS:END\s-->/i);
  const body = block ? block[1] : text;
  const sources = {};
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('|') || !line.endsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 2) continue;
    const fileMatch = cells[0].match(/`([^`]+\.js)`/i);
    if (!fileMatch) continue;
    const status = cells[cells.length - 1].replace(/[*_`]/g, '').trim();
    sources[fileMatch[1]] = { available: /可用/.test(status) && !/失效|不可用/.test(status), label: status };
  }
  return { sources };
}

function parsePdoneHealthState(input) {
  let data = input;
  if (typeof input === 'string') {
    try { data = JSON.parse(input); } catch (_) { return { sources: {} }; }
  }
  const raw = data && data.sources && typeof data.sources === 'object' && !Array.isArray(data.sources) ? data.sources : {};
  const sources = {};
  for (const [name, status] of Object.entries(raw)) {
    const label = String(status ?? '').trim();
    sources[name] = { available: label === '可用', label };
  }
  return { sources };
}

async function fetchTextPlayer(url, timeoutMs = 12000) {
  const response = await fetch(unwrapMaskedUrl(url), {
    headers: { 'User-Agent': PROBE_UA },
    signal: AbortSignal.timeout(cappedTimeoutMs(timeoutMs)),
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return await response.text();
}

async function fetchRepoTargetPlayer(spec, kind, branch, name, current) {
  const urls = [
    `https://gcore.jsdelivr.net/gh/${spec.slug}@${branch}/${name}`,
    `https://raw.githubusercontent.com/${spec.slug}/${branch}/${name}`,
    `https://gh-proxy.com/https://raw.githubusercontent.com/${spec.slug}/${branch}/${name}`,
    `https://gh-proxy.org/raw.githubusercontent.com/${spec.slug}/${branch}/${name}`,
    `https://ghproxy.net/raw.githubusercontent.com/${spec.slug}/${branch}/${name}`,
  ];
  const errors = [];
  for (const url of urls) {
    if (!current()) break;
    try {
      const text = await fetchTextPlayer(url);
      if (!text || !text.trim()) { errors.push('内容为空'); continue; }
      if (kind === 'readme') {
        if (/#{2,6}\s+/.test(text) && /https?:\/\/[^\s]+\.js(?:\?[^\s]*)?/i.test(text)) return text;
        errors.push('内容无效');
        continue;
      }
      if (Object.keys(parsePdoneHealthState(text).sources).length) return text;
      errors.push('检测结果为空');
    } catch (e) {
      errors.push(cleanErrorText(e));
    }
  }
  throw new Error((kind === 'readme' ? '订阅仓库说明获取失败：' : '订阅仓库每日检测结果获取失败：') + errors.join('；'));
}

export async function fetchScriptPlayer(candidate, current = () => true) {
  const errors = [];
  for (const url of candidate.urls || []) {
    if (!current()) break;
    try {
      const text = await fetchTextPlayer(url, 15000);
      if (text.length < MIN_SCRIPT_LENGTH) { errors.push('内容过短'); continue; }
      if (text.length > MAX_SCRIPT_SIZE) { errors.push('内容过大'); continue; }
      if (looksLikeHtml(text)) { errors.push('返回了网页'); continue; }
      const probe = await probeScript(candidate.name || 'probe', text);
      if (!probe.ok) {
        // 体积 / 空内容等通用错误不包装成「不是洛雪音源脚本」，避免 2～4MB 合法脚本的误导提示
        errors.push(/^内容过大$|^内容过短$|^脚本内容为空$/.test(probe.reason)
          ? probe.reason
          : '不是洛雪音源脚本：' + probe.reason);
        continue;
      }
      return { text, url };
    } catch (e) {
      errors.push(cleanErrorText(e));
    }
  }
  throw new Error('下载失败：' + errors.slice(0, 3).join('；'));
}

function savedValidScripts() {
  return readSavedState().scripts.filter((item) => item && scriptNameOf(item) && typeof item.source === 'string');
}

async function bootstrapStep(state, isCurrent) {
  if (!state.bootstrap || typeof state.bootstrap !== 'object') {
    if (savedValidScripts().length) return false;
    if (state.bootstrapRetryAt && Date.now() < state.bootstrapRetryAt) return false;
    state.bootstrap = { doneRepos: [], queue: [] };
  }
  const bs = state.bootstrap;
  if (!Array.isArray(bs.doneRepos)) bs.doneRepos = [];
  if (!Array.isArray(bs.queue)) bs.queue = [];
  if (bs.queue.length) {
    const candidate = bs.queue.shift();
    writeAutoState(state);
    try {
      const got = await fetchScriptPlayer(candidate, isCurrent);
      if (!isCurrent()) return false;
      const head = got.text.slice(0, 12000);
      const infoName = String((head.match(/@name[ \t]+([^\r\n*]+)/) || [])[1] || '').trim();
      const name = infoName || candidate.name;
      const current = readSavedState();
      const exists = current.scripts.some((item) => normalizeScriptName(scriptNameOf(item)) === normalizeScriptName(name));
      if (!exists) {
        current.scripts.push({ name, source: got.text, origin: got.url, subscription: candidate.repoId, importedAt: Date.now() });
        if (!current.order.includes(name)) current.order.push(name);
        filesApi().write(STORE_FILE, JSON.stringify({ version: 1, scripts: current.scripts, order: current.order }));
        console.warn('[luoxue][auto] 已导入订阅音源「' + name + '」(' + candidate.repoId + ')');
      }
      state.syncAttemptAt[name] = Date.now();
      writeAutoState(state);
    } catch (e) {
      if (!isCurrent()) return false;
      console.warn('[luoxue][auto] 下载订阅音源「' + candidate.name + '」失败: ' + cleanErrorText(e));
    }
    return true;
  }
  const spec = BOOTSTRAP_REPOS.find((item) => !bs.doneRepos.includes(item.id));
  if (!spec) {
    state.bootstrap = null;
    if (!savedValidScripts().length) state.bootstrapRetryAt = Date.now() + BOOTSTRAP_RETRY_MS;
    writeAutoState(state);
    return false;
  }
  bs.doneRepos.push(spec.id);
  writeAutoState(state);
  try {
    let candidates = [];
    let status = { sources: {} };
    if (spec.detection === 'direct-script') {
      const fileName = spec.file || 'lx-source.js';
      candidates = [{ name: spec.label || fileName.replace(/\.js$/i, ''), dir: fileName.replace(/\.js$/i, ''), urls: directScriptUrls(spec, fileName) }];
      status = { sources: { [fileName]: { available: true, label: '仓库主脚本' } } };
    } else {
      const markdown = await fetchRepoTargetPlayer(spec, 'readme', spec.branch, 'README.md', isCurrent);
      if (!isCurrent()) return false;
      candidates = parseRepoReadme(markdown);
      status = spec.detection === 'health-state'
        ? parsePdoneHealthState(await fetchRepoTargetPlayer(spec, 'health', spec.healthBranch || 'health-status', 'health-state.json', isCurrent))
        : parseLiuyunssStatus(markdown);
    }
    if (!isCurrent()) return false;
    const existingNorms = new Set(savedValidScripts().map((item) => normalizeScriptName(scriptNameOf(item))));
    let added = 0;
    for (const candidate of candidates) {
      const entry = status.sources[candidate.dir + '.js'] || status.sources[candidate.dir];
      if (!entry || !entry.available) continue;
      const norm = normalizeScriptName(candidate.name);
      if (existingNorms.has(norm)) continue;
      if (bs.queue.some((queued) => normalizeScriptName(queued.name) === norm)) continue;
      bs.queue.push({ ...candidate, repoId: spec.id, repoPriority: spec.priority });
      added++;
    }
    console.warn('[luoxue][auto] 订阅仓库「' + spec.id + '」发现 ' + added + ' 个可用音源');
  } catch (e) {
    if (!isCurrent()) return false;
    console.warn('[luoxue][auto] 读取订阅仓库「' + spec.id + '」失败: ' + cleanErrorText(e));
  }
  writeAutoState(state);
  return true;
}

async function autoMaintenanceStep(current, stats = null) {
  const state = readAutoState();
  if (!state) return false;
  if (await bootstrapStep(state, current)) return true;
  if (!current()) return false;
  const refreshItem = nextRefreshItem(state);
  if (refreshItem) {
    state.syncAttemptAt[refreshItem.name] = Date.now();
    writeAutoState(state);
    try {
      await refreshScriptOrigin(refreshItem, current);
    } catch (e) {
      if (!current()) return false;
      console.warn('[luoxue][auto] 拉取「' + refreshItem.name + '」失败: ' + cleanErrorText(e));
    }
    return true;
  }
  syncFromDisk();
  const usableEntries = autoCheckableEntries;
  let job = pickAutoCheckJob(usableEntries());
  const selection = readSourceSelection();
  if (!job && selection.mode !== 'manual') {
    const saved = readSavedState();
    for (const item of saved.scripts) {
      const name = scriptNameOf(item);
      if (!name || loaded.has(name) || autoLoadFailed.has(name)) continue;
      if (!isConsoleRuntime() && selection.builtinRepoId &&
        !isBuiltinRepoScript(item, selection.builtinRepoId)) continue;
      const entry = await ensureScriptEntry(name);
      if (!current()) return false;
      if (!entry) {
        autoLoadFailed.add(name);
        continue;
      }
      job = pickAutoCheckJob(usableEntries());
      if (job) break;
      await sleepMs(0);
      if (!current()) return false;
    }
  }
  if (!job) return false;
  await runAutoCheckJob(job, current);
  if (stats) stats.checked = (Number(stats.checked) || 0) + 1;
  return true;
}

async function autoMaintenanceLoop(current) {
  const sliceStart = Date.now();
  const savedAmbient = pushAmbientDeadline(AUTO_SLICE_MS + TIMEOUT + PREFLIGHT_TIMEOUT + 2000);
  const stats = { checked: 0 };
  let progressed = false;
  let paused = false;
  try {
    while (current() && Date.now() - sliceStart < AUTO_SLICE_MS) {
      if (Date.now() < resolveActiveUntil) {
        paused = true;
        await sleepMs(250);
        continue;
      }
      const did = await autoMaintenanceStep(current, stats);
      if (!current() || !did) break;
      progressed = true;
      await sleepMs(AUTO_GAP_MS);
    }
  } finally {
    popAmbientDeadline(savedAmbient);
    if (stats.checked > 0) {
      try {
        const remaining = countPendingAutoCheck(autoCheckableEntries());
        console.warn('[luoxue][auto] 本轮检查汇总：完成 ' + stats.checked + ' 项，' +
          (remaining > 0 ? '剩余待检查 ' + remaining + ' 项' : '已全部完成'));
      } catch (_) { /* 汇总日志失败不影响维护 */ }
    }
  }
  if (current() && (progressed || paused)) setTimeout(() => { if (current()) kickAutoMaintenance(); }, 4000);
}

/** 播放器侧自动维护（拉取已有音源最新版 + 分片检查建路由表）：火并忘，分片让出，不依赖控制台进程 */
export function kickAutoMaintenance() {
  if (isConsoleRuntime() || autoRunning || !filesApi()) return;
  autoRunning = true;
  const generation = maintenanceGeneration;
  const current = () => generation === maintenanceGeneration;
  autoMaintenanceLoop(current)
    .catch((e) => { if (!current()) return; try { console.warn('[luoxue][auto] 自动维护异常: ' + cleanErrorText(e)); } catch (_) { /* 忽略 */ } })
    .finally(() => { autoRunning = false; });
}

const inFlightResolves = new Map();
const MAX_RESOLVE_FLIGHTS = 64;

function normalizeFlightValue(value) {
  return String(value == null ? '' : value).trim().toLowerCase().replace(/\s+/g, ' ');
}

function resolveScriptSignature(scripts) {
  return (Array.isArray(scripts) ? scripts : []).map((entry) => {
    if (!entry) return '';
    const name = String(entry.name || '').trim();
    const sources = Array.isArray(entry.sources) ? entry.sources.slice().sort().join(',') : '';
    return name + ':' + String(entry.hash || '') + ':' + String(entry.importedAt || '') +
      ':' + (entry.managed ? 'm' : 'a') + ':' + sources;
  }).filter(Boolean).join(';');
}

export function sourceSelectionSignature() {
  const selection = readSourceSelection();
  if (selection.mode === 'manual') return 'manual:' + normalizeFlightValue(selection.name);
  if (selection.builtinRepoId) return 'builtin:' + normalizeFlightValue(selection.builtinRepoId);
  return 'auto';
}

function stableSongKey(musicInfo, fallback = {}) {
  const info = musicInfo || {};
  const ids = [info.songmid, info.hash, info.FileHash, info.id, info.musicId, info.rid, fallback.id, fallback.songmid];
  for (const value of ids) {
    const token = normalizeFlightValue(value);
    if (token) return 'id:' + token;
  }
  const parts = [
    info.name || info.title || fallback.title || fallback.name,
    info.singer || info.artist || fallback.artist || fallback.singer,
    info.interval ?? info.duration ?? fallback.duration ?? fallback.interval,
  ].map(normalizeFlightValue);
  return 'meta:' + parts.join('|');
}

function buildResolveFlightKey({ scripts, source, quality, mode, musicInfo, retryBypass, crossPlatformFallback }) {
  const modeKey = normalizeQualityMode(mode) || 'auto_best';
  return [
    'id',
    normalizeFlightValue(source),
    stableSongKey(musicInfo),
    normalizeFlightValue(quality),
    modeKey,
    retryBypass ? 'rb' : '',
    crossPlatformFallback ? 'xpf' : '',
    sourceSelectionSignature(),
    resolveScriptSignature(scripts),
  ].join('|');
}

async function deliverResolveOutcome(flight, outcome) {
  if (!outcome || typeof outcome !== 'object') return;
  const active = flight.waiters.filter((caller) => caller && !caller.timedOut && !caller.cancelled);
  if (!active.length) return;
  if (outcome.hit) {
    const hit = outcome.hit;
    const chosen = active.find((caller) => caller.liveContext && !(caller.notice && caller.notice.silent)) ||
      active.find((caller) => !(caller.notice && caller.notice.silent)) || active[0];
    if (!chosen) return;
    try {
      await notifySourceHit(hit.from, hit.sourcePlatform || hit.source || '', chosen.notice, {
        actual: hit.type,
        sampleRate: hit.sampleRate,
        bitsPerSample: hit.bitsPerSample,
        avgKbps: hit.avgKbps,
        ...(hit.crossSource ? { crossSource: true, via: hit.via || hit.sourcePlatform || '', sourcePlatform: hit.sourcePlatform || hit.via || '' } : {}),
      });
    } catch (_) { /* 前端提示失败不影响取址 */ }
    return;
  }
  if (outcome.notifyFailure === false) return;
  const chosen = active.find((caller) => !caller.suppressFailureNotice && caller.liveContext) || null;
  if (!chosen) return;
  try { await notifyResolutionFailure(chosen.notice, outcome.reason || ''); } catch (_) { /* 忽略 */ }
}

async function deliverResolveFailure(flight, err) {
  const active = flight.waiters.filter((caller) => caller && !caller.timedOut && !caller.cancelled);
  const chosen = active.find((caller) => !caller.suppressFailureNotice && caller.liveContext) || null;
  if (!chosen) return;
  try { await notifyResolutionFailure(chosen.notice, cleanErrorText(err)); } catch (_) { /* 忽略 */ }
}

function createManualAbortSignal() {
  const listenerEntries = new Set();
  let aborted = false;
  let reason = null;
  const signal = {
    get aborted() { return aborted; },
    get reason() { return reason; },
    addEventListener(type, listener, options) {
      if (type !== 'abort' || typeof listener !== 'function' || aborted) return;
      listenerEntries.add({ listener, once: Boolean(options && options.once) });
    },
    removeEventListener(type, listener) {
      if (type !== 'abort') return;
      for (const entry of [...listenerEntries]) {
        if (entry.listener === listener) listenerEntries.delete(entry);
      }
    },
    throwIfAborted() {
      if (aborted) throw reason || new Error('request aborted');
    },
    _abort(err) {
      if (aborted) return;
      aborted = true;
      reason = err instanceof Error ? err : new Error(typeof err === 'string' && err ? err : 'request aborted');
      const entries = [...listenerEntries];
      listenerEntries.clear();
      for (const entry of entries) {
        try { entry.listener.call(signal, { type: 'abort', target: signal }); } catch (_) { /* ignore */ }
      }
      if (typeof signal.onabort === 'function') {
        try { signal.onabort({ type: 'abort', target: signal }); } catch (_) { /* ignore */ }
      }
    },
  };
  return signal;
}

function maybeAbortResolveFlight(flight) {
  if (!flight || flight.settled) return;
  const flightSignal = flight.signal;
  if (!flightSignal || flightSignal.aborted) return;
  const waiters = Array.isArray(flight.waiters) ? flight.waiters : [];
  const hasActiveWaiter = waiters.some((caller) => caller && !caller.cancelled && !caller.timedOut);
  if (waiters.length > 0 && !hasActiveWaiter) {
    const abortError = new Error('all callers cancelled');
    if (flight.controller && flight.controller.signal) {
      try { flight.controller.abort(abortError); } catch (_) { /* ignore */ }
    } else if (flight.manualSignal) {
      flight.manualSignal._abort(abortError);
    }
    if (inFlightResolves.get(flight.key) === flight) inFlightResolves.delete(flight.key);
  }
}

function startResolveFlight(key, caller, runner) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const manualSignal = controller ? null : createManualAbortSignal();
  const flight = {
    key, waiters: [caller], promise: null, startedAt: Date.now(), deadline: 0,
    controller, manualSignal,
    signal: controller ? controller.signal : manualSignal, settled: false,
  };
  flight.promise = (async () => {
    try {
      const outcome = await runner(flight);
      await deliverResolveOutcome(flight, outcome);
      return outcome;
    } catch (err) {
      await deliverResolveFailure(flight, err);
      throw err;
    } finally {
      flight.settled = true;
      if (inFlightResolves.get(key) === flight) inFlightResolves.delete(key);
    }
  })();
  inFlightResolves.set(key, flight);
  while (inFlightResolves.size > MAX_RESOLVE_FLIGHTS) {
    const oldest = inFlightResolves.keys().next().value;
    if (oldest === key) break;
    inFlightResolves.delete(oldest);
  }
  return flight;
}

function awaitResolveFlight(flight, deadline, caller, options = {}) {
  const signal = caller && caller.signal;
  if (signal && signal.aborted) {
    if (caller) { caller.cancelled = true; caller.timedOut = true; }
    maybeAbortResolveFlight(flight);
    return Promise.resolve({ timedOut: true, cancelled: true });
  }
  const hasDeadline = Number.isFinite(deadline);
  const waitMs = hasDeadline ? Math.max(0, deadline - Date.now()) : null;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let onAbort = null;
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onAbort); } catch (_) { /* ignore */ }
      }
    };
    const onValue = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ timedOut: false, value });
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    if (signal && typeof signal.addEventListener === 'function') {
      onAbort = () => {
        if (settled) return;
        settled = true;
        if (caller) { caller.cancelled = true; caller.timedOut = true; }
        cleanup();
        maybeAbortResolveFlight(flight);
        resolve({ timedOut: true, cancelled: true });
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    flight.promise.then(onValue, onError);
    if (hasDeadline) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timer = null;
        if (caller && options.markTimedOut !== false) caller.timedOut = true;
        cleanup();
        maybeAbortResolveFlight(flight);
        resolve({ timedOut: true });
      }, waitMs);
    }
  });
}

export async function resolveUrlWithId({ musicInfo, source, quality = "320k", mode = 'auto_best', notice = null, officialError = '', deadline, startedAt: givenStartedAt, live = null, suppressFailureNotice = false, retryBypass = false, crossPlatformFallback = false, signal = null }) {
  const startedAt = givenStartedAt || Date.now();
  resolveActiveUntil = Number.isFinite(deadline) ? deadline : startedAt + PLAYER_RESOLVE_BUDGET;
  kickAutoMaintenance();
  const scripts = await readyScripts(deadline);
  if (!scripts.length) return null;
  const liveContext = typeof live === 'boolean' ? live : (notice ? await noticeIsLive(notice) : true);
  if (notice && !notice.silent && notice.trackId != null && liveContext) {
    clearPendingNotice(notice.trackId);
  }
  const key = buildResolveFlightKey({ scripts, source, quality, mode, musicInfo, retryBypass, crossPlatformFallback });
  if (signal && signal.aborted) return null;
  const caller = {
    notice,
    liveContext,
    suppressFailureNotice: Boolean(suppressFailureNotice),
    timedOut: false,
    cancelled: false,
    signal,
  };
  let flight = inFlightResolves.get(key);
  if (flight && flight.signal && flight.signal.aborted) {
    inFlightResolves.delete(key);
    flight = null;
  }
  const sharedDeadline = Math.max(
    Number.isFinite(deadline) ? deadline : 0,
    Date.now() + Math.max(RESOLVE_BUDGET, PLAYER_RESOLVE_BUDGET),
  );
  if (flight) {
    flight.waiters.push(caller);
  } else {
    flight = startResolveFlight(key, caller, async (sharedFlight) => {
      let failureReason = '';
      // 共享底层请求不绑定首个 caller 的 signal：只有全部 waiters 取消才 abort 底层；
      // 每个调用者仍由 awaitResolveFlight 按自己的 deadline/signal 独立返回。
      const hit = await resolveFromScripts({
        scripts, source, quality, mode, musicInfo,
        notice: sharedFlight,
        officialError,
        startedAt,
        deadline: sharedDeadline,
        live: liveContext,
        suppressFailureNotice: true,
        retryBypass,
        crossPlatformFallback: crossPlatformFallback === true,
        suppressHitNotice: true,
        signal: sharedFlight && sharedFlight.signal ? sharedFlight.signal : null,
        onFailure: (reason) => { failureReason = reason || failureReason; },
      });
      return { hit: hit || null, reason: failureReason || officialError || '', notifyFailure: true };
    });
    flight.deadline = sharedDeadline;
  }
  // 真实现场播放（带 notice 的 live caller）在自身 deadline 到点时若共享请求仍在途，
  // 继续等待共享 flight 完成（有上限），避免共享请求 391ms 后成功、前台却提前报失败/跳歌。
  // 无 notice 的直调/测试与预取 caller 维持原有到点返回 null 语义。
  const liveWaitEligible = liveContext && live !== false && Boolean(notice) && !notice.silent;
  const waited = await awaitResolveFlight(flight, deadline, caller, { markTimedOut: !liveWaitEligible });
  if (notice && flight.backupAttempted) notice.backupAttempted = true;
  if (waited.cancelled) return null;
  if (waited.timedOut) {
    console.warn('[luoxue] 同曲取址等待超时（共享请求继续）: ' + source + ' ' + quality);
    if (!liveWaitEligible) return null;
    const baseStartedAt = Number.isFinite(flight.startedAt)
      ? flight.startedAt
      : (Number.isFinite(startedAt) ? startedAt : Date.now());
    const lateCapAt = Math.min(baseStartedAt + liveSharedWaitMaxMs, baseStartedAt + HOST_STREAM_SAFE_MAX_MS);
    if (lateCapAt <= Date.now()) {
      caller.timedOut = true;
      maybeAbortResolveFlight(flight);
      console.warn('[luoxue] 同曲取址等待超时（达到上限，已放弃）: ' + source + ' ' + quality);
      return null;
    }
    const late = await awaitResolveFlight(flight, lateCapAt, caller, { markTimedOut: false });
    if (late.cancelled) return null;
    if (late.timedOut) {
      caller.timedOut = true;
      maybeAbortResolveFlight(flight);
      console.warn('[luoxue] 同曲取址等待超时（达到上限，已放弃）: ' + source + ' ' + quality);
      return null;
    }
    return late.value && late.value.hit ? late.value.hit : null;
  }
  return waited.value && waited.value.hit ? waited.value.hit : null;
}

export async function resolveUrl({ title, artist, duration, quality = '320k', signal = null }) {
  const scripts = await readyScripts();
  if (!scripts.length) return null;
  const key = [
    'name',
    normalizeFlightValue(title),
    normalizeFlightValue(artist),
    normalizeFlightValue(duration),
    normalizeFlightValue(quality),
    sourceSelectionSignature(),
    resolveScriptSignature(scripts),
  ].join('|');
  if (signal && signal.aborted) return null;
  const caller = { notice: null, liveContext: true, suppressFailureNotice: false, timedOut: false, cancelled: false, signal };
  let flight = inFlightResolves.get(key);
  if (flight && flight.signal && flight.signal.aborted) {
    inFlightResolves.delete(key);
    flight = null;
  }
  if (flight) {
    flight.waiters.push(caller);
  } else {
    flight = startResolveFlight(key, caller, async (sharedFlight) => {
      // 脚本的 musicUrl 要的是平台自己的歌曲 ID，不是歌名。
      // 所以先按歌名去各平台搜出最匹配的 ID，再按「脚本支持哪个平台」逐个试。
      const found = await findId({
        title, artist, duration, sources: ['kw', 'kg', 'tx'],
        signal: sharedFlight && sharedFlight.signal ? sharedFlight.signal : null,
      }).catch((e) => {
        console.warn('[luoxue] 按歌名搜索歌曲 ID 失败：' + cleanErrorText(e));
        return null;
      });
      if (!found) {
        console.warn('[luoxue] 没搜到匹配的歌曲 ID，跳过: ' + title);
        return { hit: null, reason: '', notifyFailure: false };
      }
      const source = found.source;
      const musicInfo = {
        name: found.item.title || title,
        singer: found.item.artist || artist,
        title: found.item.title || title,
        artist: found.item.artist || artist,
        interval: found.item.duration || duration,
        duration: found.item.duration || duration,
        songmid: found.item.songmid || found.item.id,
        hash: found.item.FileHash || found.item.id,
        FileHash: found.item.FileHash || found.item.id,
        HQFileHash: found.item.HQFileHash || '',
        SQFileHash: found.item.SQFileHash || '',
        rid: found.item.id,
        id: found.item.id,
        musicId: found.item.id,
        source,
      };
      let failureReason = '';
      const hit = await resolveFromScripts({
        scripts, source, quality, musicInfo,
        suppressFailureNotice: true,
        suppressHitNotice: true,
        signal: sharedFlight && sharedFlight.signal ? sharedFlight.signal : null,
        onFailure: (reason) => { failureReason = reason || failureReason; },
      });
      return { hit: hit || null, reason: failureReason, notifyFailure: true };
    });
  }
  const waited = await awaitResolveFlight(flight, null, caller);
  if (waited.cancelled) return null;
  return waited.value && waited.value.hit ? waited.value.hit : null;
}

function withTimeout(promise, ms, signal = null) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let onAbort = null;
    const cleanup = () => {
      clearTimeout(timer);
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onAbort); } catch (_) { /* ignore */ }
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('音源取址超时'));
    }, ms);
    if (signal) {
      const makeAbortError = () => {
        const reason = signal.reason;
        if (reason instanceof Error) return reason;
        const err = new Error(typeof reason === 'string' && reason ? reason : 'request aborted');
        err.name = 'AbortError';
        return err;
      };
      if (signal.aborted) {
        settled = true;
        cleanup();
        reject(makeAbortError());
        return;
      }
      onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(makeAbortError());
      };
      if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve(promise).then(
      (v) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(v);
      },
      (e) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(e);
      },
    );
  });
}
