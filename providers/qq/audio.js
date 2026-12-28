import { audioTotalBytes, detectTrialUrl, inspectAudio, matchesAudioHeader } from '../../shared/audio-probe.js';
import { remainingMs } from '../../shared/deadline.js';

const CDN_TIMEOUT_MS = 4500;
const STAGGER_MS = 350;

// Keep URL validation ahead of scheduling. Different bases can resolve to the same URL.
function audioUrls(data, path, filename) {
  const bases = data.sip == null || (Array.isArray(data.sip) && !data.sip.length)
    ? ['https://isure.stream.qqmusic.qq.com/'] : data.sip;
  if (!Array.isArray(bases)) return [];
  const urls = new Map();
  for (const base of bases) {
    if (typeof base !== 'string' || !/^https?:\/\//.test(base)) continue;
    let url;
    try { url = new URL(path, base.replace(/^http:/, 'https:')); } catch (_) { continue; }
    const official = url.hostname === 'aqqmusic.tc.qq.com' || url.hostname.endsWith('.qqmusic.qq.com') || url.hostname.endsWith('.qqmusic.tc.qq.com');
    if (!official || url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) continue;
    if (url.pathname.split('/').pop() !== filename || detectTrialUrl(url.href)) continue;
    urls.set(url.href, url);
  }
  return [...urls.values()];
}

async function verifyQQAudio(url, format, controller, deadline) {
  const started = Date.now();
  const timeout = Math.min(CDN_TIMEOUT_MS, deadline - started);
  if (timeout <= 0) return { kind: 'timeout' };
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url.href, {
      headers: { Range: 'bytes=0-2047' },
      signal: controller.signal,
    });
    const status = res.status;
    if (status !== 200 && status !== 206) {
      return { kind: status === 408 || status === 504 ? 'timeout' : 'http', status };
    }
    const type = res.headers.get('content-type') || '';
    if (/json|html|xml|text\/plain/i.test(type) || detectTrialUrl(res.url)) return { kind: 'content', status };
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!matchesAudioHeader(bytes, format.ext)) return { kind: 'content', status };
    const size = audioTotalBytes(res);
    const info = inspectAudio(bytes, size || NaN);
    const result = { url: url.href };
    if (size) Object.assign(result, { size, sizeVerified: true });
    if (info.sampleRate) result.sampleRate = info.sampleRate;
    if (info.bitsPerSample >= 4 && info.bitsPerSample <= 32) result.bitDepth = info.bitsPerSample;
    if (info.avgKbps || info.headerKbps) result.bitRate = (info.avgKbps || info.headerKbps) * 1000;
    return result;
  } catch (e) {
    // The Go fetch bridge reports transport errors as TypeError.
    const timedOut = controller.signal.aborted || e?.name === 'TimeoutError' ||
      (e?.name === 'TypeError' && /^fetch failed: .*(?:timeout|timed out|deadline exceeded)$/i.test(e.message));
    return { kind: timedOut ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

// Run at most two probes at once. Refill a free slot promptly after a failure.
export async function probeQQAudio(data, path, filename, format, deadline, failures) {
  const urls = audioUrls(data, path, filename);
  if (!urls.length) {
    failures.set('address', null);
    return null;
  }
  const active = new Map();
  let next = 0, timer;
  function launch() {
    const url = urls[next++];
    const controller = new AbortController();
    const started = Date.now();
    const result = verifyQQAudio(url, format, controller, deadline)
      .then(probe => ({ controller, probe, host: url.hostname, started }));
    active.set(controller, result);
  }
  launch();
  const stagger = new Promise(resolve => { timer = setTimeout(() => resolve(null), STAGGER_MS); });
  try {
    while (active.size) {
      const pending = [...active.values()];
      if (active.size === 1 && next < urls.length) pending.push(stagger);
      const done = await Promise.race(pending);
      if (done) {
        active.delete(done.controller);
        const { probe, host, started } = done;
        if (probe.url) return probe;
        failures.set(probe.kind, probe.status);
        console.warn('[qq] probe host=' + host + ' quality=' + format.level + ' result=' + probe.kind +
          ' status=' + (probe.status || '-') + ' elapsed=' + (Date.now() - started) + 'ms');
      }
      if (next < urls.length) {
        if (remainingMs(deadline) <= 1) {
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
