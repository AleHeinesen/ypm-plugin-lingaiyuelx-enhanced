// 将插件运行期 console 输出同步写入统一缓存目录 cache/logs/diagnostics.log，
// 遵循按日归档、保留 3 天、无单次上限并计入缓存总上限的统一规则。
import { unmaskText } from './unmask.js';
import { getHost } from './host-context.js';

const LOG_NAME = 'diagnostics';
const LEGACY_LOG_FILE = 'logs/diagnostics.log';
const FALLBACK_MAX_CHARS = 256 * 1024;
const MAX_MESSAGE = 16 * 1024;
const FLUSH_DELAY_MS = 250;
const live = { pending: '', timer: null, cleanedLegacy: false };

function cacheLogApi() {
  const hostApi = getHost();
  return hostApi && hostApi.cache && typeof hostApi.cache.appendLog === 'function'
    ? hostApi.cache
    : null;
}

function isConsoleRuntime() {
  const hostApi = getHost();
  return Boolean(hostApi && hostApi.__console === true);
}

function filesApi() {
  const hostApi = getHost();
  return hostApi && hostApi.files &&
    typeof hostApi.files.readText === 'function' &&
    typeof hostApi.files.write === 'function'
    ? hostApi.files
    : null;
}

function pad(value, width = 2) {
  let text = String(value);
  while (text.length < width) text = '0' + text;
  return text;
}

function stamp() {
  const now = new Date();
  return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + ' ' +
    pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds()) + '.' +
    pad(now.getMilliseconds(), 3);
}

function formatArg(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack || (value.name + ': ' + value.message);
  if (value && typeof value === 'object') {
    if (typeof value.stack === 'string' && value.stack) return value.stack;
    try {
      const text = JSON.stringify(value);
      if (text !== undefined) return text;
    } catch (_) { /* 循环对象改用 String */ }
  }
  return String(value);
}

function flush(force = false) {
  if (!force && !live.pending) return;
  const chunk = live.pending;
  live.pending = '';
  if (!chunk) return;
  const cacheLog = cacheLogApi();
  if (cacheLog) {
    if (!live.cleanedLegacy) {
      live.cleanedLegacy = true;
      try {
        const files = filesApi();
        if (files && typeof files.remove === 'function') files.remove(LEGACY_LOG_FILE);
      } catch (_) { /* 忽略旧日志清理失败 */ }
    }
    try {
      cacheLog.appendLog(LOG_NAME, chunk);
    } catch (_) { /* 日志落盘失败不影响插件 */ }
    return;
  }
  const files = filesApi();
  if (!files) return;
  try {
    const previous = files.readText(LEGACY_LOG_FILE) || '';
    let next = previous + chunk;
    if (next.length > FALLBACK_MAX_CHARS) {
      next = next.slice(next.length - FALLBACK_MAX_CHARS);
      const firstBreak = next.indexOf('\n');
      if (firstBreak >= 0 && firstBreak < 240) next = next.slice(firstBreak + 1);
    }
    files.write(LEGACY_LOG_FILE, next);
  } catch (_) { /* 日志落盘失败不影响插件 */ }
}

function scheduleFlush(immediate = false) {
  if (immediate) {
    if (live.timer != null) {
      try { clearTimeout(live.timer); } catch (_) { /* 忽略 */ }
      live.timer = null;
    }
    flush(true);
    return;
  }
  if (live.timer != null) return;
  live.timer = setTimeout(() => {
    live.timer = null;
    flush(true);
  }, FLUSH_DELAY_MS);
}

function appendEntry(prefix, message, detail = '') {
  let body = unmaskText(String(message == null ? '' : message)).slice(0, MAX_MESSAGE);
  let extra = unmaskText(String(detail == null ? '' : detail)).slice(0, MAX_MESSAGE);
  if (!body && !extra) body = '';
  let out = '[' + stamp() + '] ' + prefix + '\n';
  const writeBody = (text) => {
    const normalized = String(text || '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    if (!normalized) return;
    for (const line of normalized.split('\n')) out += (line ? '  ' + line : '') + '\n';
  };
  writeBody(body);
  if (extra && extra !== body) writeBody(extra);
  live.pending += out;
  scheduleFlush(live.pending.length >= 64 * 1024);
}

export function markDiagnostic(event, message = '', detail = '') {
  if (isConsoleRuntime()) return;
  appendEntry('lifecycle/' + String(event || 'event'), message, detail);
}

if (!isConsoleRuntime() && typeof globalThis.console === 'object' && globalThis.console) {
  const native = globalThis.console;
  const wrap = (level) => {
    const original = typeof native[level] === 'function' ? native[level] : null;
    return (...args) => {
      try {
        const text = args.map(formatArg).join(' ');
        appendEntry('console/' + level, text);
      } catch (_) { /* 采集失败不影响原生输出 */ }
      if (original) {
        try { original.apply(native, args); } catch (_) { /* 忽略宿主 console 异常 */ }
      }
    };
  };
  try {
    globalThis.console = {
      log: wrap('log'),
      info: wrap('info'),
      warn: wrap('warn'),
      error: wrap('error'),
      debug: wrap('debug'),
    };
  } catch (_) { /* 宿主拒绝替换 console 时仍保留原输出 */ }
}
