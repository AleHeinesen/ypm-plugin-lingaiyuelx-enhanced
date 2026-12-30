import { audioTotalBytes, detectTrialUrl, inspectAudio, matchesAudioHeader } from '../../shared/audio-probe.js';
import { remainingMs } from '../../shared/deadline.js';

const CDN_TIMEOUT_MS = 4500;
const STAGGER_MS = 350;
const PROBE_BUDGET_MS = 6000;
const PROBE_PREFIX_BYTES = 2048;
const MAX_UNSTREAMED_BYTES = 1024 * 1024;

function isOfficialCdn(hostname) {
  return hostname === 'aqqmusic.tc.qq.com'
    || hostname.endsWith('.qqmusic.qq.com')
    || hostname.endsWith('.qqmusic.tc.qq.com');
}

// 先做地址校验再调度；不同 base 归一后可能指向同一 URL，需要去重。
export function audioUrls(data, path, filename, options = {}) {
  const mappedPath = Boolean(options.mappedPath);
  const bases = data?.sip == null || (Array.isArray(data.sip) && !data.sip.length)
    ? ['https://isure.stream.qqmusic.qq.com/']
    : data.sip;
  if (!Array.isArray(bases)) return [];
  const urls = new Map();
  for (const rawBase of bases) {
    if (typeof rawBase !== 'string' || !/^https?:\/\//i.test(rawBase)) continue;
    let url;
    try {
      url = new URL(path, rawBase.replace(/^http:/i, 'https:'));
    } catch (_) {
      continue;
    }
    if (!isOfficialCdn(url.hostname) || url.protocol !== 'https:' || url.username || url.password) continue;
    if (url.port && url.port !== '443') continue;
    // master/atmos2 的官方地址文件名会被服务端重映射，不能按 basename 强校验。
    if (!mappedPath && url.pathname.split('/').pop() !== filename) continue;
    if (detectTrialUrl(url.href)) continue;
    urls.set(url.href, url);
  }
  return [...urls.values()];
}

function cancelResponseBody(response) {
  const body = response?.body;
  if (!body || typeof body.cancel !== 'function') return Promise.resolve();
  try {
    return Promise.resolve(body.cancel()).catch(() => {});
  } catch (_) {
    return Promise.resolve();
  }
}

function probeContentLength(response) {
  try {
    const raw = response?.headers?.get?.('content-length');
    if (raw == null || String(raw).trim() === '') return NaN;
    return Number(raw);
  } catch (_) {
    return NaN;
  }
}

// 探测只需要文件头：优先流式读前 2048 字节并及时 cancel，避免 200 忽略 Range 时读入整首。
async function readProbeBytes(response, status) {
  const body = response?.body;
  const reader = body && typeof body.getReader === 'function' ? body.getReader() : null;
  if (reader) {
    const chunks = [];
    let total = 0;
    try {
      while (total < PROBE_PREFIX_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.length) continue;
        const view = value instanceof Uint8Array ? value : new Uint8Array(value);
        const take = Math.min(view.length, PROBE_PREFIX_BYTES - total);
        chunks.push(view.subarray(0, take));
        total += take;
        if (take < view.length) break;
      }
    } finally {
      try { await reader.cancel?.(); } catch (_) { /* 已关闭 */ }
      await cancelResponseBody(response);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }
  const length = probeContentLength(response);
  // 无流兼容路径也必须有可信长度上限；缺失长度时不得无上限读入整首。
  if (!Number.isFinite(length) || length < 0 || length > MAX_UNSTREAMED_BYTES) {
    await cancelResponseBody(response);
    return null;
  }
  let all = null;
  if (typeof response?.arrayBuffer === 'function') all = new Uint8Array(await response.arrayBuffer());
  else if (typeof response?.bytes === 'function') all = new Uint8Array(await response.bytes());
  else {
    await cancelResponseBody(response);
    return new Uint8Array(0);
  }
  const out = all.length > PROBE_PREFIX_BYTES ? all.slice(0, PROBE_PREFIX_BYTES) : all;
  await cancelResponseBody(response);
  return out;
}

async function verifyQQAudio(url, format, controller, deadline, options = {}) {
  const started = Date.now();
  const remaining = remainingMs(deadline);
  const timeout = remaining == null ? CDN_TIMEOUT_MS : Math.min(CDN_TIMEOUT_MS, remaining);
  if (timeout <= 0) return { kind: 'timeout' };
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      // Let abort-aware transports finish cleanup before reusing their slot.
      timer = setTimeout(() => resolve({ kind: 'timeout' }), 0);
    }, timeout);
  });
  const work = (async () => {
    const response = await fetch(url.href, {
      headers: { Range: 'bytes=0-2047' },
      signal: controller.signal,
    });
    const status = response.status;
    if (status !== 200 && status !== 206) {
      await cancelResponseBody(response);
      return { kind: status === 408 || status === 504 ? 'timeout' : 'http', status };
    }
    let finalUrl = url.href;
    if (response.url) {
      let parsedFinal = null;
      try { parsedFinal = new URL(String(response.url)); } catch (_) { parsedFinal = null; }
      const allowed = parsedFinal
        && parsedFinal.protocol === 'https:'
        && !parsedFinal.username && !parsedFinal.password
        && (!parsedFinal.port || parsedFinal.port === '443')
        && isOfficialCdn(parsedFinal.hostname);
      if (!allowed) {
        await cancelResponseBody(response);
        return { kind: 'address', status };
      }
      if (detectTrialUrl(parsedFinal.href)) {
        await cancelResponseBody(response);
        return { kind: 'content', status };
      }
      finalUrl = parsedFinal.href;
    }
    const type = String(response.headers?.get?.('content-type') || '').toLowerCase();
    if (/json|html|xml|text\/plain/i.test(type)) {
      await cancelResponseBody(response);
      return { kind: 'content', status };
    }
    const bytes = await readProbeBytes(response, status);
    if (!bytes) return { kind: 'content', status, reason: 'too-large' };
    if (!bytes.length || !matchesAudioHeader(bytes, format.ext)) return { kind: 'content', status };
    const size = audioTotalBytes(response);
    const audio = inspectAudio(bytes, size || NaN);
    let info = null;
    if (format.ext === '.flac') {
      if (audio.container !== 'flac' || !(audio.sampleRate > 0)) {
        return { kind: 'content', status, reason: 'flac' };
      }
      info = {
        container: audio.container,
        sampleRate: audio.sampleRate,
        channels: audio.channels,
        bitsPerSample: audio.bitsPerSample,
        duration: audio.audioSeconds,
      };
    }
    if (typeof options.validate === 'function') {
      const reason = options.validate({ bytes, info, format });
      if (reason) return { kind: 'content', status, reason };
    }
    const measured = { url: finalUrl };
    if (size) Object.assign(measured, { size, sizeVerified: true });
    if (audio.sampleRate) measured.sampleRate = audio.sampleRate;
    if (audio.bitsPerSample >= 4 && audio.bitsPerSample <= 32) measured.bitDepth = audio.bitsPerSample;
    if (audio.avgKbps || audio.headerKbps) measured.bitRate = (audio.avgKbps || audio.headerKbps) * 1000;
    return { kind: 'ok', url: finalUrl, info, status, measured };
  })().catch((e) => {
    // Go fetch bridge 会把传输错误报成 TypeError。
    const aborted = controller.signal.aborted
      || e?.name === 'TimeoutError'
      || e?.name === 'AbortError'
      || (e?.name === 'TypeError' && /^fetch failed: .*(?:timeout|timed out|deadline exceeded)$/i.test(String(e?.message || '')));
    return { kind: aborted ? 'timeout' : 'network' };
  });
  try {
    return await Promise.race([work, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

// 最多两路并发：首路立即探测，第二路错峰 350ms；有合法音频立即返回并中止其余。
export async function probeQQAudio(data, path, filename, format, deadline, failures = new Map(), options = {}) {
  const urls = audioUrls(data, path, filename, options);
  if (!urls.length) {
    failures.set('address', null);
    return null;
  }
  const startedAt = Date.now();
  const effectiveDeadline = Math.min(Number.isFinite(deadline) ? deadline : Infinity, startedAt + PROBE_BUDGET_MS);
  const active = new Map();
  let next = 0;
  let timer;
  function launch() {
    const url = urls[next++];
    const controller = new AbortController();
    const started = Date.now();
    const result = verifyQQAudio(url, format, controller, effectiveDeadline, options)
      .then((probe) => ({ controller, probe, host: url.hostname, started }));
    active.set(controller, result);
  }
  launch();
  const stagger = new Promise((resolve) => { timer = setTimeout(() => resolve(null), STAGGER_MS); });
  try {
    while (active.size) {
      const pending = [...active.values()];
      if (active.size === 1 && next < urls.length) pending.push(stagger);
      const done = await Promise.race(pending);
      if (done) {
        active.delete(done.controller);
        const { probe, host, started } = done;
        if (probe.kind === 'ok' && probe.url) return options.measured ? probe.measured : probe.url;
        failures.set(probe.kind, probe.status);
        console.warn('[qq] probe host=' + host + ' quality=' + format.level + ' result=' + probe.kind +
          ' status=' + (probe.status || '-') + ' elapsed=' + (Date.now() - started) + 'ms');
      }
      if (next < urls.length) {
        if (remainingMs(effectiveDeadline) <= 1) {
          failures.set('timeout', null);
          break;
        }
        launch();
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
    for (const controller of active.keys()) controller.abort();
  }
}
