// 网易云 / QQ 音乐官方取址下载管理器（本地控制台进程内运行）。
//
// 合规边界：只调用当前按插件音源 provider 暴露的官方 api.stream，在登录账号已有权限内取址；
// 不走洛雪、跨平台兜底、官方桥接或 index.js 的完整 stream() 回退链。
// VIP/付费/试听/未登录/地区无版权等拿不到完整音频的曲目必须明确失败，绝不写文件、不绕过平台限制。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { validateRemoteUrl, validateRemoteUrlStatic } from '../shared/url-safety.js';
import { detectTrialUrl, normalizeQualityMode } from '../shared/audio-probe.js';

export const DOWNLOAD_CONCURRENCY = 2;
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
export const MAX_REDIRECTS = 5;
export const MAX_TASK_HISTORY = 200;
export const MAX_PENDING_TASKS = 50;
export const PART_SUFFIX = '.ypm-part';
export const DOWNLOAD_QUALITY_MODES = Object.freeze(['auto_best', 'master', 'hires', 'lossless', 'high', 'standard']);
export const DOWNLOAD_UA = 'Mozilla/5.0 (compatible; YPM-Multisource-Downloader/1.0)';

const AUDIO_EXTENSIONS = Object.freeze({ mp3: '.mp3', flac: '.flac', ogg: '.ogg', m4a: '.m4a', wav: '.wav' });
const TERMINAL_STATES = new Set(['done', 'failed', 'cancelled']);

function downloadError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.reason = extra.reason || classifyErrorReason(code, message);
  err.retryable = Boolean(extra.retryable);
  if (extra.status != null) err.status = extra.status;
  else if (code === 'not_found') err.status = 404;
  else if (code === 'conflict') err.status = 409;
  else if (['invalid_request', 'invalid_track', 'invalid_quality', 'invalid_dir', 'invalid_filename', 'dir_unwritable', 'unsupported_source', 'unsupported'].includes(code)) err.status = 400;
  if (extra.cause) err.cause = extra.cause;
  err.downloadError = true;
  return err;
}

function classifyErrorReason(code, message = '') {
  const text = String(message || '');
  if (code === 'cancelled') return 'cancelled';
  if (code === 'queue_full') return 'queue';
  if (code === 'signIn' || /请先.*登录|未登录|需要登录/.test(text)) return 'auth';
  if (code === 'trial' || /试听片段/.test(text)) return 'trial';
  if (code === 'unavailable' || /会员|付费|购买|无版权|地区/.test(text)) return 'entitlement';
  if (code === 'unsupported' || code === 'unsupported_source') return 'unsupported';
  if (code === 'unsafe_url' || code === 'blocked_host' || code === 'redirect_limit') return 'security';
  if (code === 'invalid_content' || code === 'invalid_content_type' || code === 'unsupported_stream' || code === 'empty') return 'content';
  if (code === 'too_large') return 'size';
  if (code === 'timeout' || code === 'network') return 'network';
  if (String(code).startsWith('http_')) return 'http';
  if (code === 'dir_unwritable' || code === 'invalid_dir') return 'directory';
  if (['no_space', 'fs_permission', 'fs_error'].includes(code)) return 'filesystem';
  if (code === 'invalid_request' || code === 'invalid_track' || code === 'invalid_quality' || code === 'invalid_filename') return 'input';
  return 'unknown';
}

export function defaultDownloadDir() {
  return path.resolve(path.join(os.homedir(), 'Music', 'YesPlayMusic'));
}

export function validateDownloadDirInput(value) {
  if (typeof value !== 'string') throw downloadError('invalid_dir', '下载目录必须是绝对路径字符串', { reason: 'directory' });
  const raw = value.trim();
  if (!raw) throw downloadError('invalid_dir', '下载目录不能为空', { reason: 'directory' });
  if (raw.length > 1024) throw downloadError('invalid_dir', '下载目录路径过长', { reason: 'directory' });
  if (raw.includes('\0')) throw downloadError('invalid_dir', '下载目录路径包含非法字符', { reason: 'directory' });
  if (!path.isAbsolute(raw)) throw downloadError('invalid_dir', '下载目录必须是绝对路径', { reason: 'directory' });
  const resolved = path.resolve(raw);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) throw downloadError('invalid_dir', '下载目录不能是磁盘根目录', { reason: 'directory' });
  return resolved;
}

export function configuredDownloadDir(settings) {
  const raw = settings && settings.downloadDir;
  if (typeof raw === 'string' && raw.trim()) {
    try { return validateDownloadDirInput(raw); } catch { /* 非法持久化值回退默认目录 */ }
  }
  return defaultDownloadDir();
}

export function mapFsError(err, prefix = '') {
  const code = err && err.code;
  const label = prefix || '写入失败：';
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return downloadError('no_space', label + '磁盘空间不足，请清理空间或更换下载目录', { reason: 'filesystem', cause: err });
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return downloadError('fs_permission', label + '没有写入下载目录的权限，请检查目录权限或更换目录', { reason: 'filesystem', cause: err });
  }
  if (code === 'ENOENT') {
    return downloadError('fs_error', label + '路径不存在或已被移除', { reason: 'filesystem', cause: err });
  }
  return downloadError('fs_error', label + (err && err.message ? String(err.message) : '文件操作失败'), { reason: 'filesystem', cause: err });
}

function samePath(a, b) {
  const left = path.normalize(String(a));
  const right = path.normalize(String(b));
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export async function ensureDownloadDir(rawDir, fsOps = fs) {
  const dir = validateDownloadDirInput(rawDir);
  let stat = null;
  try {
    stat = await fsOps.stat(dir);
  } catch (e) {
    if (e && e.code !== 'ENOENT') {
      throw downloadError('dir_unwritable', '无法访问下载目录：' + (e.code || e.message || '未知错误'), { reason: 'directory', cause: e });
    }
  }
  if (stat && typeof stat.isDirectory === 'function' && !stat.isDirectory()) {
    throw downloadError('dir_unwritable', '下载目录路径不是文件夹：' + dir, { reason: 'directory' });
  }
  if (!stat) {
    try {
      await fsOps.mkdir(dir, { recursive: true });
    } catch (e) {
      throw downloadError('dir_unwritable', '无法创建下载目录：' + (e && e.code ? e.code : (e && e.message) || dir), { reason: 'directory', cause: e });
    }
  }
  // 校验 realpath：拒绝下载目录本身是符号链接/联接点而指向其它位置（父目录的常规符号链接如 macOS /var 允许）。
  if (typeof fsOps.realpath === 'function') {
    let realDir;
    let expectedDir;
    try {
      realDir = await fsOps.realpath(dir);
      const parentReal = await fsOps.realpath(path.dirname(dir));
      expectedDir = path.join(parentReal, path.basename(dir));
    } catch (e) {
      throw downloadError('dir_unwritable', '无法解析下载目录的真实路径：' + (e && e.code ? e.code : (e && e.message) || dir), { reason: 'directory', cause: e });
    }
    if (!samePath(realDir, expectedDir)) {
      throw downloadError('dir_unwritable', '下载目录不能是符号链接或指向其它位置：' + dir, { reason: 'directory' });
    }
  }
  const probePath = resolveOutputPath(dir, `.ypm-write-test-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    await fsOps.writeFile(probePath, '', { flag: 'wx' });
    await fsOps.unlink(probePath);
  } catch (e) {
    try { await fsOps.unlink(probePath); } catch { /* 清不掉探测文件也不掩盖原始错误 */ }
    if (e && e.downloadError) throw e;
    const mapped = mapFsError(e, '下载目录不可写：');
    throw downloadError('dir_unwritable', mapped.message, { reason: 'directory', cause: e });
  }
  return dir;
}

export async function cleanupPartFiles(rawDir, fsOps = fs) {
  const dir = validateDownloadDirInput(rawDir);
  let names = [];
  try {
    names = await fsOps.readdir(dir);
  } catch (e) {
    if (e && e.code === 'ENOENT') return 0;
    throw mapFsError(e, '读取下载目录失败：');
  }
  let removed = 0;
  for (const entry of names) {
    const name = typeof entry === 'string' ? entry : entry && entry.name;
    // 只清理本插件创建的 .ypm-part 临时文件，绝不触碰其它程序的 *.part 文件。
    if (typeof name !== 'string' || !name.endsWith(PART_SUFFIX) || name.length <= PART_SUFFIX.length) continue;
    try {
      await fsOps.unlink(path.join(dir, String(name)));
      removed += 1;
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'EISDIR' || e.code === 'EPERM')) continue;
      /* 清理残留是尽力而为，不阻塞启动 */
    }
  }
  return removed;
}

export function isWindowsReservedName(value) {
  const name = String(value || '').trim();
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name);
}

export function sanitizeFilenamePart(value) {
  let text = String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .trim();
  if (!text) return '';
  if (isWindowsReservedName(text)) text = '_' + text;
  return text;
}

export function truncateUtf8(value, maxBytes) {
  const text = String(value == null ? '' : value);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

export function buildFilenameBase({ title, artist, trackId } = {}) {
  const t = sanitizeFilenamePart(title || '');
  const a = sanitizeFilenamePart(artist || '');
  const fallback = sanitizeFilenamePart(trackId || '') || 'unknown';
  let base = a && t ? `${a} - ${t}` : (t || a || `track-${fallback}`);
  base = truncateUtf8(base, 180)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .trim();
  if (!base) base = `track-${fallback}`;
  if (isWindowsReservedName(base)) base = '_' + base;
  return base;
}

export function resolveOutputPath(dir, filename) {
  const resolvedDir = validateDownloadDirInput(dir);
  const name = String(filename == null ? '' : filename);
  if (!name || name === '.' || name === '..' || name !== path.basename(name) || /[\\/]/.test(name) || name.includes('\0')) {
    throw downloadError('invalid_filename', '文件名不合法，已拒绝写入目录外的路径', { reason: 'input' });
  }
  const full = path.resolve(resolvedDir, name);
  const rel = path.relative(resolvedDir, full);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) || path.dirname(full) !== resolvedDir) {
    throw downloadError('invalid_filename', '文件名试图逃逸下载目录，已拒绝', { reason: 'input' });
  }
  return full;
}

export function normalizeAudioFormat(value) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (!text) return '';
  const base = text.split(';')[0].trim();
  if (base === 'mp3' || base === '.mp3' || base === 'mpeg' || base === 'audio/mpeg' || base === 'audio/mp3' || base === 'audio/mpeg3') return 'mp3';
  if (base === 'flac' || base === '.flac' || base.includes('flac')) return 'flac';
  if (base === 'ogg' || base === '.ogg' || base === 'oga' || base === 'opus' || base.includes('ogg') || base.includes('opus')) return 'ogg';
  if (base === 'm4a' || base === '.m4a' || base === 'mp4' || base === '.mp4' || base.includes('m4a') || base.includes('mp4')) return 'm4a';
  if (base === 'wav' || base === '.wav' || base.includes('wav')) return 'wav';
  return '';
}

export function detectAudioFormat(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'fLaC') return 'flac';
  if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'OggS') return 'ogg';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp') return 'm4a';
  if (buf.length >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return 'mp3';
  // MPEG 音频帧同步：11 位全 1，且 layer 位不能是 00（00 通常是 AAC ADTS，不是我们支持的 MP3）
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0) return 'mp3';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WAVE') return 'wav';
  return '';
}

export function validateDownloadRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw downloadError('invalid_request', '请求体必须是 JSON 对象', { reason: 'input' });
  }
  const allowed = new Set(['source', 'trackId', 'quality']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw downloadError('invalid_request', '未知请求字段：' + key, { reason: 'input' });
  }
  const source = input.source;
  if (source !== 'netease' && source !== 'qq') {
    throw downloadError('unsupported_source', '仅支持网易云与 QQ 音乐', { reason: 'unsupported' });
  }
  const trackId = input.trackId;
  if (typeof trackId !== 'string' || !trackId) {
    throw downloadError('invalid_track', '无效的歌曲编号', { reason: 'input' });
  }
  if (source === 'netease' ? !/^\d{1,32}$/.test(trackId) : !/^[A-Za-z0-9_-]{1,128}$/.test(trackId)) {
    throw downloadError('invalid_track', source === 'netease' ? '无效的网易云歌曲编号' : '无效的 QQ 音乐歌曲编号', { reason: 'input' });
  }
  let quality = null;
  if (input.quality !== undefined && input.quality !== null) {
    if (typeof input.quality !== 'string' || !DOWNLOAD_QUALITY_MODES.includes(input.quality)) {
      throw downloadError('invalid_quality', '无效的音质设置', { reason: 'input' });
    }
    quality = input.quality;
  }
  return { source, trackId, quality };
}

export function isOfficialCdnHost(source, hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  if (source === 'netease') {
    return host === 'music.126.net' || host.endsWith('.music.126.net')
      || host === 'music.127.net' || host.endsWith('.music.127.net');
  }
  if (source === 'qq') {
    return host === 'aqqmusic.tc.qq.com'
      || host.endsWith('.qqmusic.qq.com')
      || host.endsWith('.qqmusic.tc.qq.com');
  }
  return false;
}

function cleanMeta(value, maxLength = 200) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function formatFromResult(result = {}) {
  for (const key of ['type', 'format', 'ext', 'mime', 'contentType']) {
    const value = result && result[key];
    if (typeof value === 'string' && value.trim()) {
      const normalized = normalizeAudioFormat(value);
      if (normalized) return normalized;
    }
  }
  if (result && typeof result.url === 'string') {
    try {
      const ext = path.extname(new URL(result.url).pathname).slice(1);
      const normalized = normalizeAudioFormat(ext);
      if (normalized) return normalized;
    } catch { /* URL 校验会在下载阶段负责 */ }
  }
  return '';
}

function headerValue(response, name) {
  const headers = response && response.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    return value == null ? '' : String(value);
  }
  const lower = String(name).toLowerCase();
  if (typeof headers === 'object') {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) {
        const value = headers[key];
        return value == null ? '' : String(value);
      }
    }
  }
  return '';
}

function isAllowedAudioContentType(value) {
  const raw = String(value || '').trim();
  if (!raw) return true;
  const contentType = raw.split(';')[0].trim().toLowerCase();
  if (!contentType) return true;
  if (contentType.includes('html') || contentType.includes('json') || contentType.includes('xml') || contentType.startsWith('text/')) return false;
  if (contentType.startsWith('audio/')) return true;
  return [
    'application/octet-stream',
    'binary/octet-stream',
    'application/x-flac',
    'application/flac',
    'application/ogg',
    'application/mp4',
    'application/x-m4a',
    'video/mp4',
  ].includes(contentType);
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value);
  throw downloadError('invalid_content', '下载流返回了无法识别的数据块', { reason: 'content' });
}

function createAsyncIteratorReader(iterable) {
  const iterator = iterable[Symbol.asyncIterator]();
  return {
    async read() {
      const next = await iterator.next();
      return { done: Boolean(next.done), value: next.value };
    },
    async cancel() {
      if (iterator && typeof iterator.return === 'function') {
        try { await iterator.return(); } catch { /* ignore */ }
      }
    },
  };
}

function getBodyReader(response) {
  const body = response && response.body;
  if (body && typeof body.getReader === 'function') return body.getReader();
  if (body && typeof body[Symbol.asyncIterator] === 'function') return createAsyncIteratorReader(body);
  throw downloadError('unsupported_stream', '当前下载响应不支持流式读取，无法保证下载体积上限，已拒绝下载', { reason: 'content' });
}

function abortErrorFor(signal, fallbackMessage = '下载请求被取消') {
  if (signal && signal.aborted) {
    if (signal.reason instanceof Error) return signal.reason;
    return downloadError('cancelled', fallbackMessage, { reason: 'cancelled' });
  }
  return downloadError('cancelled', fallbackMessage, { reason: 'cancelled' });
}

function raceWithSignal(promise, signal, fallbackMessage = '下载请求被取消') {
  if (signal && signal.aborted) return Promise.reject(abortErrorFor(signal, fallbackMessage));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, abortErrorFor(signal, fallbackMessage));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

function withTimeoutFallback(promise, timeoutMs, fallback = null) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function httpErrorMessage(status) {
  if (status === 401) return '下载服务器要求认证（HTTP 401），当前账号无权下载该内容';
  if (status === 403) return '下载被拒绝（HTTP 403），该内容可能需要会员权限、地址已失效或当前无权访问';
  if (status === 404 || status === 410) return '下载地址已失效（HTTP ' + status + '）';
  if (status === 408) return '下载服务器请求超时（HTTP 408）';
  if (status === 429) return '下载请求过于频繁（HTTP 429），请稍后重试';
  if (status >= 500) return '下载服务器暂时不可用（HTTP ' + status + '）';
  return '下载服务器返回错误（HTTP ' + status + '）';
}

async function defaultImportProvider(source) {
  if (source === 'netease') return import('../providers/netease/api.js');
  if (source === 'qq') return import('../providers/qq/api.js');
  throw downloadError('unsupported_source', '仅支持网易云与 QQ 音乐', { reason: 'unsupported' });
}

async function defaultResolveOfficial({ source, trackId, quality, deadline }) {
  const api = await defaultImportProvider(source);
  if (!api || typeof api.stream !== 'function') {
    throw downloadError('unsupported_source', '该音源不支持下载', { reason: 'unsupported' });
  }
  // 仅调用官方 provider 的 stream()，在账号权限范围内取址；下载必须先登录，不经过 index.js 的 fallback 链。
  return api.stream({ id: trackId, quality, deadline, requireAuth: true });
}

async function defaultResolveDetail({ source, trackId, deadline }) {
  const api = await defaultImportProvider(source);
  if (!api || typeof api.detail !== 'function') return null;
  try {
    return await api.detail(trackId, { deadline });
  } catch {
    return null;
  }
}

class DownloadManager {
  constructor(options = {}) {
    const concurrency = Number(options.concurrency);
    this.concurrency = Number.isInteger(concurrency) && concurrency > 0 ? concurrency : DOWNLOAD_CONCURRENCY;
    const maxBytes = Number(options.maxBytes);
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : MAX_DOWNLOAD_BYTES;
    const maxRedirects = Number(options.maxRedirects);
    this.maxRedirects = Number.isInteger(maxRedirects) && maxRedirects >= 0 ? maxRedirects : MAX_REDIRECTS;
    const maxRetries = Number(options.maxRetries);
    this.maxRetries = Number.isInteger(maxRetries) && maxRetries >= 0 ? maxRetries : 1;
    this.resolveTimeoutMs = Number.isFinite(options.resolveTimeoutMs) ? options.resolveTimeoutMs : 25000;
    this.metadataTimeoutMs = Number.isFinite(options.metadataTimeoutMs) ? options.metadataTimeoutMs : 8000;
    this.headerTimeoutMs = Number.isFinite(options.headerTimeoutMs) ? options.headerTimeoutMs : 20000;
    this.stallTimeoutMs = Number.isFinite(options.stallTimeoutMs) ? options.stallTimeoutMs : 30000;
    this.totalTimeoutMs = Number.isFinite(options.totalTimeoutMs) ? options.totalTimeoutMs : 15 * 60 * 1000;
    this.retryDelayMs = Number.isFinite(options.retryDelayMs) ? Math.max(0, options.retryDelayMs) : 600;
    this.maxHistory = Number.isInteger(options.maxHistory) && options.maxHistory > 0 ? options.maxHistory : MAX_TASK_HISTORY;
    const maxPendingTasks = Number(options.maxPendingTasks);
    this.maxPendingTasks = Number.isInteger(maxPendingTasks) && maxPendingTasks > 0 ? maxPendingTasks : MAX_PENDING_TASKS;
    this.getSettings = typeof options.getSettings === 'function' ? options.getSettings : () => ({});
    this.resolveOfficial = typeof options.resolveOfficial === 'function' ? options.resolveOfficial : defaultResolveOfficial;
    this.resolveDetail = typeof options.resolveDetail === 'function' ? options.resolveDetail : defaultResolveDetail;
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    this.resolveHost = typeof options.resolveHost === 'function' ? options.resolveHost : undefined;
    this.fs = options.fs || fs;
    const logger = options.logger || console;
    this.logger = {
      info: typeof logger.info === 'function' ? logger.info.bind(logger) : () => {},
      warn: typeof logger.warn === 'function' ? logger.warn.bind(logger) : () => {},
      debug: typeof logger.debug === 'function' ? logger.debug.bind(logger) : () => {},
    };
    this.jobs = [];
    this.byId = new Map();
    this.queue = [];
    this.active = new Set();
    this.idleWaiters = [];
  }

  getDefaultDir() {
    return defaultDownloadDir();
  }

  getDownloadDir() {
    let settings = {};
    try { settings = this.getSettings() || {}; } catch { settings = {}; }
    return configuredDownloadDir(settings);
  }

  currentQuality(source) {
    let settings = {};
    try { settings = this.getSettings() || {}; } catch { settings = {}; }
    while (source) {
      const global = normalizeQualityMode(settings.quality);
      if (global && DOWNLOAD_QUALITY_MODES.includes(global)) return global;
      const scopedQuality = normalizeQualityMode(settings[source + ':quality']);
      if (scopedQuality && DOWNLOAD_QUALITY_MODES.includes(scopedQuality)) return scopedQuality;
      break;
    }
    return 'auto_best';
  }

  async init() {
    const dir = this.getDownloadDir();
    try {
      const removed = await cleanupPartFiles(dir, this.fs);
      if (removed > 0) this.logger.info('[download] 启动清理残留 .ypm-part 临时文件 ' + removed + ' 个');
      return removed;
    } catch (e) {
      this.logger.warn('[download] 启动清理残留 .ypm-part 临时文件失败：' + (e && e.code ? e.code : 'error'));
      return 0;
    }
  }

  async cleanupParts(dir) {
    return cleanupPartFiles(dir || this.getDownloadDir(), this.fs);
  }

  snapshot(job) {
    return {
      id: job.id,
      source: job.source,
      trackId: job.trackId,
      title: job.title || job.trackId,
      artist: job.artist || '',
      requestedQuality: job.requestedQuality,
      quality: job.quality || job.requestedQuality,
      level: job.level || null,
      format: job.format || null,
      bitRate: job.bitRate || null,
      status: job.status,
      bytes: job.bytes || 0,
      total: job.total == null ? null : job.total,
      percent: job.percent == null ? null : job.percent,
      attempts: job.attempts || 0,
      retries: Math.max(0, (job.attempts || 0) - 1),
      error: job.error || null,
      errorCode: job.errorCode || null,
      reason: job.reason || null,
      fileName: job.fileName || null,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null,
    };
  }

  get(id) {
    const job = this.byId.get(String(id || ''));
    return job ? this.snapshot(job) : null;
  }

  getJob(id) {
    return this.get(id);
  }

  list() {
    return this.jobs.map((job) => this.snapshot(job));
  }

  listJobs() {
    return this.list();
  }

  state() {
    return {
      jobs: this.list(),
      active: this.active.size,
      queued: this.jobs.filter((job) => job.status === 'queued').length,
      downloadDir: this.getDownloadDir(),
      defaultDir: this.getDefaultDir(),
    };
  }

  _newJobRecord(fields) {
    let resolveSettled;
    const settled = new Promise((resolve) => { resolveSettled = resolve; });
    return {
      id: randomUUID(),
      source: fields.source,
      trackId: fields.trackId,
      requestedQuality: fields.requestedQuality,
      dir: fields.dir,
      title: '',
      artist: '',
      quality: null,
      level: null,
      format: null,
      bitRate: null,
      status: 'queued',
      bytes: 0,
      total: null,
      percent: null,
      attempts: 0,
      error: null,
      errorCode: null,
      reason: null,
      fileName: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      cancelRequested: false,
      cancelHooks: new Set(),
      controller: null,
      fileHandle: null,
      partPath: null,
      finalPath: null,
      settled,
      resolveSettled,
    };
  }

  async enqueue(input) {
    const parsed = validateDownloadRequest(input);
    const requestedQuality = parsed.quality || this.currentQuality(parsed.source);
    const dir = this.getDownloadDir();
    const duplicate = this.jobs.find((job) => (
      job.source === parsed.source
      && job.trackId === parsed.trackId
      && job.requestedQuality === requestedQuality
      && !TERMINAL_STATES.has(job.status)
    ));
    if (duplicate) return { job: this.snapshot(duplicate), duplicate: true };

    const pendingCount = this.jobs.reduce((count, job) => count + (TERMINAL_STATES.has(job.status) ? 0 : 1), 0)
      + (this.pendingReservations || 0);
    if (pendingCount >= this.maxPendingTasks) {
      throw downloadError(
        'queue_full',
        '下载队列已满（最多 ' + this.maxPendingTasks + ' 个未完成任务），请等待现有任务完成或取消后再试',
        { status: 429, reason: 'queue' },
      );
    }

    // 先占住名额再等待目录写探测，避免并发入队绕过上限或重复做写探测。
    this.pendingReservations = (this.pendingReservations || 0) + 1;
    try {
      let ensuredDir;
      try {
        ensuredDir = await ensureDownloadDir(dir, this.fs);
      } catch (e) {
        if (e && e.downloadError) throw e;
        throw downloadError('dir_unwritable', '下载目录不可用：' + ((e && e.message) || '未知错误'), { reason: 'directory', cause: e });
      }
      // 等待目录探测期间可能有同任务入队，再次去重。
      const duplicateLater = this.jobs.find((job) => (
        job.source === parsed.source
        && job.trackId === parsed.trackId
        && job.requestedQuality === requestedQuality
        && !TERMINAL_STATES.has(job.status)
      ));
      if (duplicateLater) return { job: this.snapshot(duplicateLater), duplicate: true };

      const job = this._newJobRecord({ ...parsed, requestedQuality, dir: ensuredDir });
      this.jobs.push(job);
      this.byId.set(job.id, job);
      this._pruneHistory();
      this.queue.push(job.id);
      this.logger.info('[download] 已加入队列 ' + job.source + ':' + job.trackId + '（音质 ' + requestedQuality + '）');
      this._pump();
      return { job: this.snapshot(job), duplicate: false };
    } finally {
      this.pendingReservations = Math.max(0, (this.pendingReservations || 1) - 1);
    }
  }

  _pruneHistory() {
    if (this.jobs.length <= this.maxHistory) return;
    const removable = this.jobs.filter((job) => TERMINAL_STATES.has(job.status));
    while (this.jobs.length > this.maxHistory && removable.length) {
      const old = removable.shift();
      this.jobs = this.jobs.filter((job) => job !== old);
      this.byId.delete(old.id);
    }
  }

  async cancel(id) {
    const job = this.byId.get(String(id || ''));
    if (!job) throw downloadError('not_found', '下载任务不存在', { reason: 'input', status: 404 });
    if (job.status === 'done' || job.status === 'failed') {
      throw downloadError('conflict', '任务已结束，无法取消', { reason: 'input', status: 409 });
    }
    if (job.status === 'cancelled') return this.snapshot(job);
    job.cancelRequested = true;
    job.updatedAt = Date.now();
    if (job.status === 'queued') {
      this.queue = this.queue.filter((item) => item !== job.id);
      job.status = 'cancelled';
      job.error = null;
      job.errorCode = 'cancelled';
      job.reason = 'cancelled';
      job.finishedAt = Date.now();
      this._settleJob(job);
      this._notifyIdle();
      return this.snapshot(job);
    }
    if (job.controller && !job.controller.signal.aborted) {
      job.controller.abort(downloadError('cancelled', '已取消', { reason: 'cancelled' }));
    }
    for (const hook of [...job.cancelHooks]) {
      try { hook(); } catch { /* ignore */ }
    }
    await job.settled;
    return this.snapshot(job);
  }

  async retry(id) {
    const job = this.byId.get(String(id || ''));
    if (!job) throw downloadError('not_found', '下载任务不存在', { reason: 'input', status: 404 });
    if (!TERMINAL_STATES.has(job.status)) {
      throw downloadError('conflict', '任务尚未结束，无法重试', { reason: 'input', status: 409 });
    }
    if (job.status === 'done') {
      throw downloadError('conflict', '任务已完成，无需重试', { reason: 'input', status: 409 });
    }
    let resolveSettled;
    job.settled = new Promise((resolve) => { resolveSettled = resolve; });
    job.resolveSettled = resolveSettled;
    job.status = 'queued';
    job.bytes = 0;
    job.total = null;
    job.percent = null;
    job.attempts = 0;
    job.error = null;
    job.errorCode = null;
    job.reason = null;
    job.quality = null;
    job.level = null;
    job.format = null;
    job.bitRate = null;
    job.fileName = null;
    job.cancelRequested = false;
    job.controller = null;
    job.fileHandle = null;
    job.partPath = null;
    job.finalPath = null;
    job.startedAt = null;
    job.finishedAt = null;
    job.updatedAt = Date.now();
    this.queue.push(job.id);
    this._pump();
    return this.snapshot(job);
  }

  clear() {
    const kept = [];
    let cleared = 0;
    for (const job of this.jobs) {
      if (TERMINAL_STATES.has(job.status)) {
        this.byId.delete(job.id);
        cleared += 1;
      } else {
        kept.push(job);
      }
    }
    this.jobs = kept;
    return { cleared, jobs: this.list() };
  }

  waitForJob(id) {
    const job = this.byId.get(String(id || ''));
    if (!job) return Promise.reject(downloadError('not_found', '下载任务不存在', { reason: 'input', status: 404 }));
    return job.settled.then(() => this.snapshot(job));
  }

  waitForIdle() {
    if (!this.active.size && !this.queue.length) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  _settleJob(job) {
    if (typeof job.resolveSettled === 'function') {
      const resolve = job.resolveSettled;
      job.resolveSettled = null;
      resolve();
    }
  }

  _notifyIdle() {
    if (this.active.size || this.queue.length) return;
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  _pump() {
    while (this.active.size < this.concurrency) {
      const nextId = this.queue.shift();
      if (!nextId) break;
      const job = this.byId.get(nextId);
      if (!job || job.status !== 'queued') continue;
      this.active.add(job.id);
      job.finished = this._runJob(job);
    }
    this._notifyIdle();
  }

  _throwIfCancelled(job) {
    if (job.cancelRequested) throw downloadError('cancelled', '已取消', { reason: 'cancelled' });
  }

  _sleep(ms, job) {
    if (job.cancelRequested) return Promise.reject(downloadError('cancelled', '已取消', { reason: 'cancelled' }));
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        job.cancelHooks.delete(hook);
        if (error) reject(error);
        else resolve();
      };
      const hook = () => finish(downloadError('cancelled', '已取消', { reason: 'cancelled' }));
      timer = setTimeout(() => finish(), ms);
      job.cancelHooks.add(hook);
      if (job.cancelRequested) hook();
    });
  }

  _normalizeError(error, job, controller) {
    if (job.cancelRequested) return downloadError('cancelled', '已取消', { reason: 'cancelled' });
    if (error && error.downloadError) return error;
    const signal = controller && controller.signal;
    if (signal && signal.aborted) {
      const reason = signal.reason;
      if (reason && reason.downloadError) return reason;
      if (reason instanceof Error && reason.code === 'cancelled') return downloadError('cancelled', '已取消', { reason: 'cancelled' });
    }
    const providerCode = error && error.code;
    const message = (error && error.message) ? String(error.message) : '下载失败';
    if (providerCode === 'UNSAFE_URL') return downloadError('unsafe_url', message, { reason: 'security' });
    if (providerCode === 'signIn') return downloadError('signIn', message || '请先登录账号后再下载', { reason: 'auth' });
    if (providerCode === 'unavailable') {
      const reason = /登录|未登录/.test(message) ? 'auth' : (/试听/.test(message) ? 'trial' : 'entitlement');
      return downloadError('unavailable', message, { reason });
    }
    if (providerCode === 'unsupported') return downloadError('unsupported', message, { reason: 'unsupported' });
    if (providerCode === 'network' || providerCode === 'timeout') {
      return downloadError(providerCode, message || '网络请求失败，请检查网络后重试', {
        retryable: error.retryable !== false,
        reason: 'network',
        cause: error,
      });
    }
    const lower = message.toLowerCase();
    const causeCode = String((error && error.code) || (error && error.cause && error.cause.code) || '');
    const isNetwork = /ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EPIPE|UND_ERR_/.test(causeCode)
      || /terminated|fetch failed|network|socket|econn|timed out|connection reset/.test(lower)
      || (error && error.name === 'TypeError');
    if (isNetwork) return downloadError('network', '网络连接中断或请求失败，请检查网络后重试', { retryable: true, reason: 'network', cause: error });
    if (error && error.name === 'AbortError') return downloadError('timeout', '下载请求超时或被中断', { retryable: true, reason: 'network', cause: error });
    if (providerCode === 'failed' || providerCode === 'http' || !providerCode) {
      const retryable = Boolean(error && error.retryable);
      return downloadError(providerCode || 'failed', message, { retryable, reason: retryable ? 'network' : 'unknown', cause: error });
    }
    return downloadError(String(providerCode), message, { retryable: Boolean(error && error.retryable), reason: 'unknown', cause: error });
  }

  async _resolveAttempt(job, controller) {
    const deadline = Date.now() + this.resolveTimeoutMs;
    const resolveTimer = setTimeout(() => {
      if (!controller.signal.aborted) {
        controller.abort(downloadError('timeout', '获取下载地址超时，请稍后重试', { retryable: true, reason: 'network' }));
      }
    }, this.resolveTimeoutMs);
    try {
      const officialPromise = Promise.resolve().then(() => this.resolveOfficial({
        source: job.source,
        trackId: job.trackId,
        quality: job.requestedQuality,
        deadline,
      }));
      let detailPromise = Promise.resolve(null);
      if (!job.title && typeof this.resolveDetail === 'function') {
        detailPromise = Promise.resolve()
          .then(() => this.resolveDetail({ source: job.source, trackId: job.trackId, deadline }))
          .catch(() => null);
      }
      const streamResult = await raceWithSignal(officialPromise, controller.signal);
      let detail = null;
      try {
        detail = await raceWithSignal(
          withTimeoutFallback(detailPromise, this.metadataTimeoutMs, null),
          controller.signal,
        );
      } catch (e) {
        if (controller.signal.aborted) throw e;
        detail = null;
      }
      if (detail && typeof detail === 'object') {
        const title = cleanMeta(detail.title);
        const artist = cleanMeta(detail.artist);
        if (title) job.title = title;
        if (artist) job.artist = artist;
      }
      if (!streamResult || typeof streamResult !== 'object') {
        throw downloadError('unavailable', '未获取到可下载的官方音频地址，该歌曲可能需要会员或当前账号无权下载', { reason: 'entitlement' });
      }
      if (streamResult.trial || streamResult.isTrial || streamResult.is_try
        || (streamResult.freeTrialInfo && streamResult.freeTrialInfo !== 'null')) {
        throw downloadError('trial', '该歌曲仅提供试听片段，已拒绝下载', { reason: 'trial' });
      }
      const url = typeof streamResult.url === 'string' ? streamResult.url.trim() : '';
      if (!url) {
        throw downloadError('unavailable', '未获取到可下载的官方音频地址，该歌曲可能需要会员或当前账号无权下载', { reason: 'entitlement' });
      }
      if (detectTrialUrl(url)) {
        throw downloadError('trial', '该歌曲仅提供试听片段，已拒绝下载', { reason: 'trial' });
      }
      const actualQuality = normalizeQualityMode(streamResult.quality) || normalizeQualityMode(streamResult.level) || '';
      job.quality = actualQuality || job.requestedQuality;
      job.level = cleanMeta(streamResult.level || streamResult.quality, 64) || null;
      const bitRate = Number(streamResult.bitRate);
      job.bitRate = Number.isFinite(bitRate) && bitRate > 0 ? bitRate : null;
      return { url, expectedFormat: formatFromResult(streamResult) };
    } finally {
      clearTimeout(resolveTimer);
    }
  }

  async _validateDownloadUrl(source, rawUrl) {
    let checked;
    try {
      checked = validateRemoteUrlStatic(rawUrl);
    } catch (e) {
      throw downloadError('unsafe_url', (e && e.message) || '下载地址不安全，已拒绝', { reason: 'security', cause: e });
    }
    const url = checked.url;
    if (url.port && url.port !== '443') {
      throw downloadError('blocked_host', '下载地址使用了非标准端口，已拒绝', { reason: 'security' });
    }
    if (!isOfficialCdnHost(source, checked.hostname)) {
      throw downloadError('blocked_host', '下载地址不是受信任的官方音频域名，已拒绝：' + checked.hostname, { reason: 'security' });
    }
    try {
      const options = this.resolveHost ? { resolveHost: this.resolveHost } : {};
      const validated = await validateRemoteUrl(rawUrl, options);
      return validated.href;
    } catch (e) {
      throw downloadError('unsafe_url', (e && e.message) || '下载地址不安全，已拒绝', { reason: 'security', cause: e });
    }
  }

  async _fetchFollowingRedirects(job, rawUrl, controller) {
    if (!this.fetchImpl) throw downloadError('network', '当前环境不支持网络请求，无法下载', { reason: 'network' });
    let currentUrl = rawUrl;
    for (let hop = 0; hop <= this.maxRedirects; hop += 1) {
      await this._validateDownloadUrl(job.source, currentUrl);
      this._throwIfCancelled(job);
      let response;
      const headerTimer = setTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort(downloadError('timeout', '连接下载服务器超时，请稍后重试', { retryable: true, reason: 'network' }));
        }
      }, this.headerTimeoutMs);
      try {
        response = await this.fetchImpl(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          credentials: 'omit',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
          headers: { 'User-Agent': DOWNLOAD_UA, Accept: 'audio/*,*/*;q=0.8' },
          signal: controller.signal,
        });
      } catch (e) {
        throw this._normalizeError(e, job, controller);
      } finally {
        clearTimeout(headerTimer);
      }
      if (!response || typeof response !== 'object') {
        throw downloadError('network', '下载服务器未返回有效响应', { retryable: true, reason: 'network' });
      }
      const status = Number(response.status) || 0;
      const location = headerValue(response, 'location');
      if (status >= 300 && status < 400 && location) {
        if (hop >= this.maxRedirects) {
          throw downloadError('redirect_limit', '下载地址重定向次数过多，已拒绝', { reason: 'security' });
        }
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl).href;
        } catch {
          throw downloadError('unsafe_url', '下载重定向地址无效，已拒绝', { reason: 'security' });
        }
        currentUrl = nextUrl;
        continue;
      }
      if (status < 200 || status >= 300) {
        const retryable = status === 408 || status === 429 || status >= 500;
        throw downloadError('http_' + status, httpErrorMessage(status), { retryable, reason: 'http' });
      }
      const finalUrl = typeof response.url === 'string' && response.url ? response.url : currentUrl;
      if (finalUrl !== currentUrl) await this._validateDownloadUrl(job.source, finalUrl);
      return { response, finalUrl };
    }
    throw downloadError('redirect_limit', '下载地址重定向次数过多，已拒绝', { reason: 'security' });
  }

  async _readChunk(reader, controller, job) {
    const signal = controller.signal;
    if (signal.aborted) throw abortErrorFor(signal);
    this._throwIfCancelled(job);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const onAbort = () => finish(reject, abortErrorFor(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        const timeoutError = downloadError('timeout', '下载数据接收超时，请稍后重试', { retryable: true, reason: 'network' });
        if (!signal.aborted) controller.abort(timeoutError);
        finish(reject, timeoutError);
      }, this.stallTimeoutMs);
      Promise.resolve().then(() => reader.read()).then(
        (result) => finish(resolve, result),
        (error) => {
          if (signal.aborted) finish(reject, abortErrorFor(signal));
          else finish(reject, error);
        },
      );
    });
  }

  async _pathExists(target) {
    try {
      await this.fs.stat(target);
      return true;
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return false;
      throw mapFsError(e, '检查目标文件失败：');
    }
  }

  async _allocateFile(dir, baseName, ext) {
    const resolvedDir = validateDownloadDirInput(dir);
    const cleanBase = String(baseName || 'track').trim() || 'track';
    for (let index = 0; index < 1000; index += 1) {
      const suffix = index === 0 ? '' : ` (${index})`;
      const fileName = `${cleanBase}${suffix}${ext}`;
      const finalPath = resolveOutputPath(resolvedDir, fileName);
      if (await this._pathExists(finalPath)) continue;
      const partPath = resolveOutputPath(resolvedDir, fileName + PART_SUFFIX);
      let handle;
      try {
        handle = await this.fs.open(partPath, 'wx');
      } catch (e) {
        if (e && e.code === 'EEXIST') continue;
        throw mapFsError(e, '无法创建下载文件：');
      }
      return { finalPath, partPath, fileName, handle };
    }
    throw downloadError('fs_error', '同名文件过多，无法生成安全文件名', { reason: 'filesystem' });
  }

  async _writeAll(handle, buffer) {
    let offset = 0;
    while (offset < buffer.length) {
      let result;
      try {
        result = await handle.write(buffer, offset, buffer.length - offset);
      } catch (e) {
        throw mapFsError(e, '写入下载文件失败：');
      }
      const written = typeof result === 'number' ? result : Number(result && result.bytesWritten);
      if (!Number.isFinite(written) || written <= 0) {
        throw downloadError('fs_error', '写入下载文件失败：写入字节数为 0', { reason: 'filesystem' });
      }
      offset += written;
    }
  }

  async _cleanupPart(job) {
    const handle = job.fileHandle;
    job.fileHandle = null;
    if (handle) {
      try { await handle.close(); } catch { /* ignore */ }
    }
    const partPath = job.partPath;
    job.partPath = null;
    job.finalPath = null;
    if (partPath) {
      try {
        await this.fs.unlink(partPath);
      } catch (e) {
        if (!e || e.code !== 'ENOENT') {
          this.logger.warn('[download] 清理临时文件失败：' + ((e && e.code) || 'error'));
        }
      }
    }
  }

  async _publishPart(job, baseName, ext) {
    const dir = validateDownloadDirInput(job.dir);
    const cleanBase = String(baseName || 'track').trim() || 'track';
    const partPath = job.partPath;
    for (let index = 0; index < 1000; index += 1) {
      const suffix = index === 0 ? '' : ` (${index})`;
      const fileName = `${cleanBase}${suffix}${ext}`;
      const finalPath = resolveOutputPath(dir, fileName);
      // 优先用硬链接原子独占发布：目标已存在（含符号链接/目录）时内核返回 EEXIST，绝不覆盖。
      if (typeof this.fs.link === 'function') {
        try {
          await this.fs.link(partPath, finalPath);
          try {
            await this.fs.unlink(partPath);
          } catch (e) {
            if (!e || e.code !== 'ENOENT') this.logger.warn('[download] 清理临时文件失败：' + ((e && e.code) || 'error'));
          }
          return { fileName, finalPath };
        } catch (e) {
          if (e && e.code === 'EEXIST') continue;
          // FAT/exFAT/网络盘等可能不支持硬链接，返回 EPERM/EINVAL/EXDEV 等错误；
          // 这些情况回退到 wx 占位 + rename 的独占发布流程。
          const linkFallbackCodes = ['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EINVAL', 'EXDEV', 'EMLINK'];
          if (!e || !linkFallbackCodes.includes(e.code)) {
            throw mapFsError(e, '保存下载文件失败：');
          }
        }
      }
      // 回退：先用 'wx' 原子独占占位，再 rename 替换自己的占位；目标已存在时继续下一个同名后缀。
      let placeholder;
      try {
        placeholder = await this.fs.open(finalPath, 'wx');
      } catch (e) {
        if (e && e.code === 'EEXIST') continue;
        throw mapFsError(e, '保存下载文件失败：');
      }
      try {
        await placeholder.close();
      } catch { /* 占位句柄关闭失败不影响后续 rename */ }
      try {
        await this.fs.rename(partPath, finalPath);
      } catch (e) {
        try { await this.fs.unlink(finalPath); } catch { /* ignore */ }
        throw mapFsError(e, '保存下载文件失败：');
      }
      return { fileName, finalPath };
    }
    throw downloadError('fs_error', '同名文件过多，无法生成安全文件名', { reason: 'filesystem' });
  }

  async _downloadAttempt(job, resolved, controller) {
    job.status = 'downloading';
    job.bytes = 0;
    job.total = null;
    job.percent = null;
    job.updatedAt = Date.now();
    try {
      await ensureDownloadDir(job.dir, this.fs);
    } catch (e) {
      if (e && e.downloadError) {
        if (e.code === 'dir_unwritable') e.reason = 'directory';
        throw e;
      }
      throw downloadError('dir_unwritable', '下载目录不可用：' + ((e && e.message) || '未知错误'), { reason: 'directory', cause: e });
    }
    const { response } = await this._fetchFollowingRedirects(job, resolved.url, controller);
    const contentType = headerValue(response, 'content-type');
    if (!isAllowedAudioContentType(contentType)) {
      try { if (response.body && typeof response.body.cancel === 'function') response.body.cancel().catch?.(() => {}); } catch { /* ignore */ }
      throw downloadError('invalid_content_type', '下载响应不是音频内容（Content-Type 不受支持），已拒绝写入', { reason: 'content' });
    }
    const lengthHeader = headerValue(response, 'content-length');
    let total = null;
    if (lengthHeader) {
      const parsedLength = Number(lengthHeader);
      if (Number.isFinite(parsedLength) && parsedLength >= 0) {
        if (parsedLength > this.maxBytes) {
          try { if (response.body && typeof response.body.cancel === 'function') response.body.cancel().catch?.(() => {}); } catch { /* ignore */ }
          throw downloadError('too_large', `文件超过大小上限（${Math.floor(this.maxBytes / 1024 / 1024)} MB），已拒绝下载`, { reason: 'size' });
        }
        if (parsedLength > 0) total = parsedLength;
      }
    }
    job.total = total;
    const reader = getBodyReader(response);
    let finishedReading = false;
    try {
      const headParts = [];
      let headBytes = 0;
      let bytes = 0;
      while (true) {
        const chunk = await this._readChunk(reader, controller, job);
        if (chunk && chunk.done) {
          finishedReading = true;
          break;
        }
        const buf = toBuffer(chunk && chunk.value);
        if (!buf || !buf.length) continue;
        bytes += buf.length;
        if (bytes > this.maxBytes) {
          throw downloadError('too_large', `文件超过大小上限（${Math.floor(this.maxBytes / 1024 / 1024)} MB），已拒绝下载`, { reason: 'size' });
        }
        headParts.push(buf);
        headBytes += buf.length;
        if (headBytes >= 16) break;
      }
      if (bytes === 0) {
        throw downloadError('empty', '下载内容为空，已拒绝写入', { reason: 'content' });
      }
      const head = Buffer.concat(headParts);
      const detected = detectAudioFormat(head);
      if (!detected) {
        throw downloadError('invalid_content', '下载内容不是受支持的音频格式（可能返回了错误页面），已拒绝写入', { reason: 'content' });
      }
      if (resolved.expectedFormat && detected !== resolved.expectedFormat) {
        throw downloadError('invalid_content', `音频格式不匹配：平台声明 ${resolved.expectedFormat}，实际内容为 ${detected}`, { reason: 'content' });
      }
      const ext = AUDIO_EXTENSIONS[detected];
      const baseName = buildFilenameBase({ title: job.title, artist: job.artist, trackId: job.trackId });
      const allocated = await this._allocateFile(job.dir, baseName, ext);
      job.finalPath = allocated.finalPath;
      job.partPath = allocated.partPath;
      job.fileHandle = allocated.handle;
      job.fileName = allocated.fileName;
      job.format = detected;
      await this._writeAll(job.fileHandle, head);
      job.bytes = bytes;
      job.percent = total ? Math.min(100, Math.floor((bytes / total) * 100)) : null;
      job.updatedAt = Date.now();
      if (!finishedReading) {
        while (true) {
          const chunk = await this._readChunk(reader, controller, job);
          if (chunk && chunk.done) {
            finishedReading = true;
            break;
          }
          const buf = toBuffer(chunk && chunk.value);
          if (!buf || !buf.length) continue;
          bytes += buf.length;
          if (bytes > this.maxBytes) {
            throw downloadError('too_large', `文件超过大小上限（${Math.floor(this.maxBytes / 1024 / 1024)} MB），已拒绝下载`, { reason: 'size' });
          }
          await this._writeAll(job.fileHandle, buf);
          job.bytes = bytes;
          job.total = total;
          job.percent = total ? Math.min(100, Math.floor((bytes / total) * 100)) : null;
          job.updatedAt = Date.now();
        }
      }
      if (bytes <= 0) throw downloadError('empty', '下载内容为空，已拒绝写入', { reason: 'content' });
      const handle = job.fileHandle;
      job.fileHandle = null;
      if (handle) {
        try { await handle.close(); } catch (e) { throw mapFsError(e, '关闭下载文件失败：'); }
      }
      const published = await this._publishPart(job, baseName, ext);
      job.fileName = published.fileName;
      job.finalPath = published.finalPath;
      job.partPath = null;
      job.finalPath = null;
      job.total = total || bytes;
      job.bytes = bytes;
      job.percent = 100;
      job.status = 'done';
      job.error = null;
      job.errorCode = null;
      job.reason = null;
      job.finishedAt = Date.now();
      job.updatedAt = job.finishedAt;
      this.logger.info(`[download] 完成 ${job.source}:${job.trackId}（${job.format}，${job.bytes} 字节）`);
    } finally {
      if (reader && !finishedReading) {
        try { await reader.cancel(); } catch { /* abort/错误路径下尽力取消，不覆盖原始错误 */ }
      }
      if (job.partPath || job.fileHandle) {
        await this._cleanupPart(job).catch(() => {});
      }
    }
  }

  async _runJob(job) {
    job.startedAt = Date.now();
    job.updatedAt = job.startedAt;
    try {
      let lastError = null;
      for (let attempt = 1; attempt <= this.maxRetries + 1; attempt += 1) {
        this._throwIfCancelled(job);
        job.attempts = attempt;
        job.status = 'resolving';
        job.updatedAt = Date.now();
        const controller = new AbortController();
        job.controller = controller;
        const totalTimer = setTimeout(() => {
          if (!controller.signal.aborted) {
            controller.abort(downloadError('timeout', '下载超时，请检查网络后重试', { retryable: true, reason: 'network' }));
          }
        }, this.totalTimeoutMs);
        try {
          const resolved = await this._resolveAttempt(job, controller);
          this._throwIfCancelled(job);
          await this._downloadAttempt(job, resolved, controller);
          lastError = null;
          break;
        } catch (e) {
          const normalized = this._normalizeError(e, job, controller);
          await this._cleanupPart(job).catch(() => {});
          if (job.cancelRequested || normalized.code === 'cancelled') {
            throw downloadError('cancelled', '已取消', { reason: 'cancelled' });
          }
          lastError = normalized;
          if (!normalized.retryable || attempt > this.maxRetries) throw normalized;
          job.bytes = 0;
          job.total = null;
          job.percent = null;
          job.format = null;
          job.fileName = null;
          job.status = 'resolving';
          job.updatedAt = Date.now();
          await this._sleep(this.retryDelayMs * attempt, job);
        } finally {
          clearTimeout(totalTimer);
          if (job.controller === controller) job.controller = null;
        }
      }
      if (lastError) throw lastError;
    } catch (e) {
      const normalized = this._normalizeError(e, job, job.controller);
      const cancelled = job.cancelRequested || normalized.code === 'cancelled';
      await this._cleanupPart(job).catch(() => {});
      job.status = cancelled ? 'cancelled' : 'failed';
      job.error = cancelled ? null : (normalized.message || '下载失败');
      job.errorCode = cancelled ? 'cancelled' : (normalized.code || 'failed');
      job.reason = cancelled ? 'cancelled' : (normalized.reason || classifyErrorReason(job.errorCode, job.error));
      job.finishedAt = Date.now();
      job.updatedAt = job.finishedAt;
      if (cancelled) {
        this.logger.info('[download] 已取消 ' + job.source + ':' + job.trackId);
      } else {
        this.logger.warn('[download] 失败 ' + job.source + ':' + job.trackId + '：' + job.errorCode + ' / ' + job.reason);
      }
    } finally {
      await this._cleanupPart(job).catch(() => {});
      job.updatedAt = Date.now();
      if (job.status === 'done' && !job.finishedAt) job.finishedAt = job.updatedAt;
      this.active.delete(job.id);
      this._settleJob(job);
      this._notifyIdle();
      this._pump();
    }
  }
}

export function createDownloadManager(options = {}) {
  const manager = new DownloadManager(options);
  return {
    enqueue: (input) => manager.enqueue(input),
    create: (input) => manager.enqueue(input),
    list: () => manager.list(),
    listJobs: () => manager.listJobs(),
    get: (id) => manager.get(id),
    getJob: (id) => manager.getJob(id),
    state: () => manager.state(),
    cancel: (id) => manager.cancel(id),
    retry: (id) => manager.retry(id),
    clear: () => manager.clear(),
    init: () => manager.init(),
    cleanupParts: (dir) => manager.cleanupParts(dir),
    getDownloadDir: () => manager.getDownloadDir(),
    getDefaultDir: () => manager.getDefaultDir(),
    waitForJob: (id) => manager.waitForJob(id),
    waitForIdle: () => manager.waitForIdle(),
  };
}
