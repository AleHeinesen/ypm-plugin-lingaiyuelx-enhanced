import { detectTrialUrl, inspectAudio, matchesAudioHeader } from '../../shared/audio-probe.js';
import { remainingMs } from '../../shared/deadline.js';

const CDN_TIMEOUT_MS = 4500;
const STAGGER_MS = 350;
const PROBE_BUDGET_MS = 6000;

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

async function verifyQQAudio(url, format, controller, deadline, options = {}) {
  const started = Date.now();
  const remaining = remainingMs(deadline);
  const timeout = remaining == null ? CDN_TIMEOUT_MS : Math.min(CDN_TIMEOUT_MS, remaining);
  if (timeout <= 0) return { kind: 'timeout' };
  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: 'timeout' });
    }, timeout);
  });
  const work = (async () => {
    const response = await fetch(url.href, {
      headers: { Range: 'bytes=0-2047' },
      signal: controller.signal,
    });
    const status = response.status;
    if (status !== 200 && status !== 206) {
      return { kind: status === 408 || status === 504 ? 'timeout' : 'http', status };
    }
    const type = String(response.headers?.get?.('content-type') || '').toLowerCase();
    if (/json|html|xml|text\/plain/i.test(type)) return { kind: 'content', status };
    if (response.url && detectTrialUrl(response.url)) return { kind: 'content', status };
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length || !matchesAudioHeader(bytes, format.ext)) return { kind: 'content', status };
    let info = null;
    if (format.ext === '.flac') {
      const audio = inspectAudio(bytes);
      info = {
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
    return { kind: 'ok', url: url.href, info, status };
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
        if (probe.kind === 'ok' && probe.url) return probe.url;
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
