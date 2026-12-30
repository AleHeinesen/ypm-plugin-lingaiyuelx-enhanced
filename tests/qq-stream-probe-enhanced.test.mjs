import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import test, { beforeEach } from 'node:test';

const files = new Map();
const storage = new Map();
const settings = new Map();
globalThis.host = {
  __console: true, t: s => s, language: () => 'zh-CN',
  setting: k => settings.get(k) ?? '',
  storage: { get: k => storage.get(k), set: (k, v) => storage.set(k, v), remove: k => storage.delete(k) },
  files: { readText: k => files.get(k) ?? '', write: (k, v) => files.set(k, v) },
  crypto: { md5: () => 'test' }, ui: { toast() {} },
};

const hosts = ['aqqmusic.tc.qq.com', 'sjy6.stream.qqmusic.qq.com', 'isure.stream.qqmusic.qq.com'];
const backup = 'https://backup.example/fixture.mp3';
const calls = [];
let bases, respond, vkeyError;
function mp3Bytes() {
  const bytes = new Uint8Array(2048);
  for (let pos = 0; pos + 4 <= bytes.length; pos += 417) bytes.set([0xff, 0xfb, 0x90, 0x00], pos);
  return bytes;
}
function audio() {
  return new Response(mp3Bytes(), { status: 206, headers: {
    'content-type': 'audio/mpeg', 'content-range': 'bytes 0-2047/3200128',
  } });
}
globalThis.fetch = async (url, init = {}) => {
  const { hostname } = new URL(url);
  if (hostname === '127.0.0.1') return new Response('{}');
  if (hostname === 'u.y.qq.com') {
    if (vkeyError) throw vkeyError;
    const { method, param } = JSON.parse(init.body).req_0;
    assert.equal(method, 'UrlGetVkey');
    const [filename] = param.filename;
    return Response.json({ req_0: { data: {
      midurlinfo: [{ filename, purl: filename + '?vkey=private-value' }], sip: bases,
    } } });
  }
  if (url === backup) return audio();
  calls.push({ hostname, signal: init.signal, range: init.headers.Range, at: Date.now() });
  return respond(hostname, init.signal);
};

const plugin = await import('../index.js');
const qq = await import('../providers/qq/api.js');
const { songCache } = await import('../providers/qq/models.js');
const id = 'testMedia';
const play = (options = {}) => qq.stream({ id, quality: 'standard', ...options });
const fromPlugin = () => plugin.stream({ id: 'qq:' + id, quality: 'standard', silent: true });
const timeout = () => { throw new DOMException('timed out', 'TimeoutError'); };
const stall = (_, signal) => wait(15000, null, { signal });
beforeEach(() => {
  songCache.set(id, { mid: id, file: { media_mid: id }, name: 'Fixture', interval: 200, singer: [{ name: 'Test' }] });
  settings.clear();
  calls.length = 0;
  bases = hosts.slice(0, 2).map(h => 'https://' + h + '/');
  respond = timeout;
  vkeyError = null;
});

test('probe timeouts retain a retryable error when fallback is disabled', async () => {
  await assert.rejects(fromPlugin(), { code: 'failed', retryable: true, message: /超时/ });
  assert.deepEqual(calls.map(c => c.hostname), hosts.slice(0, 2));
});

test('an unsafe address is rejected before any probe', async () => {
  bases = ['https://untrusted.example/'];
  await assert.rejects(play(), { retryable: false, message: /不支持的音频地址/ });
  assert.equal(calls.length, 0);
});

test('a non-audio payload is distinct from an unsupported address', async () => {
  for (const response of [() => new Response('<html>oops'), () => new Response(new Uint8Array(2048))]) {
    respond = response;
    await assert.rejects(play(), { code: 'failed', retryable: false, message: /格式|内容/ });
  }
});

test('a transport failure does not masquerade as a format or address issue', async () => {
  respond = () => { throw new TypeError('connection reset'); };
  await assert.rejects(play(), { code: 'failed', retryable: true, message: /网络|连接/ });
});

test('a valid response after 2.7 seconds is usable and duplicate hosts are not retried', async () => {
  bases = [bases[0], bases[0]];
  respond = async (_, signal) => { await wait(2700, undefined, { signal }); return audio(); };
  assert.equal(new URL((await play()).url).hostname, hosts[0]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].range, 'bytes=0-2047');
});

test('a staggered second CDN wins and cancels the first without starting the third', async () => {
  bases.push('https://' + hosts[2] + '/');
  respond = (hostname, signal) => hostname === hosts[0] ? stall(hostname, signal) : audio();
  const result = await play({ deadline: Date.now() + 1600 });
  assert.equal(new URL(result.url).hostname, hosts[1]);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].at - calls[0].at >= 100 && calls[1].at - calls[0].at < 1000);
  assert.ok(calls[0].signal.aborted);
  assert.ok(!calls[1].signal.aborted);
});

test('a short caller deadline caps the entire list and cancels outstanding probes', async () => {
  bases.push('https://' + hosts[2] + '/');
  respond = stall;
  const start = Date.now();
  await assert.rejects(play({ deadline: start + 110 }), { retryable: true, message: /超时/ });
  assert.ok(Date.now() - start < 280);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].signal.aborted);
});

test('all qualities and CDNs share a finite probe budget and at most two active requests', async () => {
  bases.push('https://' + hosts[2] + '/');
  let active = 0, maxActive = 0;
  respond = async (host, signal) => {
    maxActive = Math.max(maxActive, ++active);
    try { return await stall(host, signal); } finally { active--; }
  };
  const start = Date.now();
  await assert.rejects(play({ quality: '', deadline: start + 12000 }), { retryable: true, message: /超时/ });
  assert.equal(maxActive, 2);
  assert.equal(active, 0);
  assert.ok(Date.now() - start < 6700);
});

test('only probe timeouts enable configured QQ fallback in normal and automatic modes', async t => {
  const toasts = [];
  t.mock.method(host.ui, 'toast', msg => toasts.push(msg));
  files.set('luoxue/scripts.json', JSON.stringify({ order: ['Fixture'], scripts: [{
    name: 'Fixture', importedAt: 1, enabled: true,
    source: `// @name Fixture
      lx.on(lx.EVENT_NAMES.request, ({ source, info }) => {
        if (source !== 'tx' || info.musicInfo.songmid !== 'testMedia' || info.type !== '128k') throw new Error('Wrong target');
        return Promise.resolve('${backup}');
      });
      lx.send(lx.EVENT_NAMES.inited, { sources: { tx: { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } });`,
  }] }));
  settings.set('fallback', 'true');
  for (const mode of ['off', 'auto']) {
    settings.set('officialBridge', mode);
    const result = await fromPlugin();
    assert.equal(result.url, backup);
    assert.equal(result.size, 3200128);
    assert.equal(result.sizeVerified, true);
    assert.equal(result.quality, 'standard');
  }
  assert.equal(toasts.length, 0);
  await plugin.streamSelected({ id: 'qq:' + id, quality: 'high' });
  assert.equal(toasts.length, 0);
  const probes = calls.length;
  await plugin.streamSelected({ id: 'qq:' + id, quality: 'standard' });
  await plugin.streamSelected({ id: 'qq:' + id, quality: 'standard' });
  assert.equal(toasts.length, 1);
  assert.equal(calls.length, probes);
  settings.set('officialBridge', 'off');
  settings.set('fallback', 'false');
  await assert.rejects(fromPlugin(), { retryable: true, message: /超时/ });
  settings.set('fallback', 'true');
  respond = () => Response.json({ error: 'invalid content' });
  await assert.rejects(fromPlugin(), { retryable: false, message: /格式|内容/ });
  vkeyError = new TypeError('other failure');
  await assert.rejects(fromPlugin(), { retryable: true, message: /网络/ });
});

test('partial ID3 metadata and a FLAC header are valid only for the requested format', async () => {
  const bytes = new Uint8Array(2048);
  bytes.set([73, 68, 51, 4, 0, 0, 0, 1, 0, 0]);
  respond = () => new Response(bytes);
  assert.equal((await play()).type, 'mp3');
  bytes.fill(0);
  bytes.set([102, 76, 97, 67, 0, 0, 0, 34]);
  new DataView(bytes.buffer).setBigUint64(18, (44100n << 44n) | (1n << 41n) | (15n << 36n) | 8820000n);
  assert.equal((await play({ quality: 'lossless' })).type, 'flac');
  await assert.rejects(play(), { message: /格式|内容/ });
});

test('HTTP failures report status while a fast first CDN avoids redundant probes', async () => {
  respond = () => new Response(null, { status: 503 });
  await assert.rejects(play(), { message: /503/, retryable: true });
  calls.length = 0;
  respond = audio;
  assert.equal(new URL((await play()).url).hostname, hosts[0]);
  assert.equal(calls.length, 1);
});

test('early HTTP failure leaves a staggered spare for a stalled replacement', async () => {
  bases.push('https://' + hosts[2] + '/');
  respond = (host, signal) => {
    if (host === hosts[0]) return new Response(null, { status: 404 });
    return host === hosts[1] ? stall(host, signal) : audio();
  };
  assert.equal(new URL((await play({ deadline: Date.now() + 1100 })).url).hostname, hosts[2]);
  assert.ok(calls[1].signal.aborted);
});

test('timeout, address and format errors are translated in every plugin locale', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = new URL('../locales/', import.meta.url);
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const catalog = JSON.parse(readFileSync(new URL(file, dir), 'utf8'));
    for (const key of ['QQ音乐音频验证超时，请稍后重试', 'QQ音乐返回的音频格式异常，请稍后重试', 'QQ音乐返回了暂不支持的音频地址，请更新插件或稍后重试']) {
      assert.ok(catalog[key], file + ' missing ' + key);
    }
  }
});

test('host transport timeouts keep their classification without exposing URL parameters', async t => {
  const warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(message));
  respond = () => { throw new TypeError('fetch failed: dial tcp: i/o timeout'); };
  await assert.rejects(fromPlugin(), { message: /超时/, retryable: true });
  assert.ok(warnings.some(s => s.includes(hosts[0]) && s.includes('timeout')));
  assert.ok(warnings.every(s => !s.includes('private-value') && !s.includes('vkey=')));
});

test('a malformed CDN list is not silently replaced with a different host', async () => {
  bases = ['ftp://untrusted.example/'];
  respond = audio;
  await assert.rejects(play(), { message: /不支持的音频地址/ });
  assert.equal(calls.length, 0);
});

test('QQ forwards the winning file size and FLAC resolution from the existing range probe', async () => {
  const bytes = new Uint8Array(2048);
  bytes.set([102, 76, 97, 67, 0, 0, 0, 34]);
  songCache.get(id).interval = 244;
  const info = (48000n << 44n) | (1n << 41n) | (23n << 36n) | 11710800n;
  new DataView(bytes.buffer).setBigUint64(18, info);
  respond = () => new Response(bytes, { status: 206, headers: {
    'content-length': '2048', 'content-range': 'bytes 0-2047/51905883',
  } });
  const result = await play({ quality: 'hires' });
  assert.equal(calls.length, 1);
  assert.equal(result.size, 51905883);
  assert.equal(result.sizeVerified, true);
  assert.equal(result.sampleRate, 48000);
  assert.equal(result.bitDepth, 24);
  assert.equal(result.bitRate, 1702000);
});

test('a partial response never supplies the slice length as the full size', async () => {
  for (const header of ['', 'bytes 0-2047/*', 'bytes 0-2047/18', 'bytes 0-4095/51905883', 'bytes 0-2047/9007199254740992']) {
    respond = () => new Response(mp3Bytes(), {
      status: 206, headers: { 'content-range': header, 'content-length': '2048' },
    });
    const result = await play();
    assert.ok(!result.size && !result.sizeVerified);
    assert.equal(result.sampleRate, 44100);
    assert.equal(result.bitDepth, undefined);
  }
});

test('a complete response uses the full Content-Length', async () => {
  respond = () => new Response(mp3Bytes(), {
    status: 200, headers: { 'content-length': '2048' },
  });
  const result = await play();
  assert.equal(result.size, 2048);
  assert.equal(result.sizeVerified, true);
});

test('a failed backup does not blame membership or expose provider errors', async () => {
  files.set('luoxue/scripts.json', JSON.stringify({ order: ['Offline'], scripts: [{
    name: 'Offline', importedAt: 1, enabled: true,
    source: `// @name Offline
      lx.on(lx.EVENT_NAMES.request, () => { throw new Error('private-value'); });
      lx.send(lx.EVENT_NAMES.inited, { sources: { tx: { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } });`,
  }] }));
  settings.set('fallback', 'true');
  vkeyError = Object.assign(new Error('denied'), { code: 'unavailable' });
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => new URL(url).hostname === 'u.y.qq.com'
    ? Response.json({ req_0: { data: { midurlinfo: [{ purl: '', result: 1 }] } } })
    : original(url, init);
  try {
    settings.set('fallback', 'false');
    await assert.rejects(fromPlugin(), { code: 'unavailable' });
    settings.set('fallback', 'true');
    for (const mode of ['off', 'auto']) {
      settings.set('officialBridge', mode);
      await assert.rejects(fromPlugin(), e => e.code === 'failed' && e.retryable && /备用/.test(e.message) && !/private-value|会员/.test(e.message));
    }
  } finally { globalThis.fetch = original; }
});
