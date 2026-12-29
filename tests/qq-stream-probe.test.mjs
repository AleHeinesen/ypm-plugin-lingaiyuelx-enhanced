// QQ 音频探测并发、预算、错误分层与 URL 校验回归测试。
// 运行：node --test tests/qq-stream-probe.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { audioUrls, probeQQAudio } from '../providers/qq/audio.js';
import { matchesAudioHeader } from '../shared/audio-probe.js';

const storage = new Map();
const files = new Map();
const settings = {};

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
  platform: process.platform,
  t: (message) => String(message),
  setting: (key) => (Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : ''),
  storage: {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
    remove: (key) => storage.delete(key),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, text),
  },
  cache: { invalidate: () => {} },
  crypto: { md5: (text) => 'md5:' + String(text).length },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

const MP3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0]);
const SONG_MID = 'testMid000001';
const SECRET_PURL = '/M800' + SONG_MID + SONG_MID + '.mp3?vkey=SECRETVKEY&sign=SECRETSIG';

function makeFlacBytes(sampleRate = 44100, bits = 16, seconds = 200) {
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
  bytes[4] = 0x80; bytes[5] = 0; bytes[6] = 0; bytes[7] = 34;
  const p = 8;
  const channels = 2;
  const total = Math.round(sampleRate * seconds);
  bytes[p + 10] = (sampleRate >> 12) & 0xff;
  bytes[p + 11] = (sampleRate >> 4) & 0xff;
  bytes[p + 12] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 7) << 1) | (((bits - 1) >> 4) & 1);
  bytes[p + 13] = (((bits - 1) & 0x0f) << 4) | ((Math.floor(total / 4294967296)) & 0x0f);
  const lo = total >>> 0;
  bytes[p + 14] = (lo >>> 24) & 0xff;
  bytes[p + 15] = (lo >>> 16) & 0xff;
  bytes[p + 16] = (lo >>> 8) & 0xff;
  bytes[p + 17] = lo & 0xff;
  return bytes;
}

const jsonResponse = (payload) => ({
  ok: true,
  status: 200,
  headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : '') },
  json: async () => payload,
});

function cdnResponse({ status = 206, contentType = 'audio/mpeg', bytes = MP3_BYTES, url = '' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: {
      get: (name) => {
        const key = String(name).toLowerCase();
        if (key === 'content-type') return contentType;
        if (key === 'content-length') return String(bytes.length);
        return '';
      },
    },
    arrayBuffer: async () => bytes,
  };
}

let song = { id: 1001, mid: SONG_MID, name: '测试歌曲', interval: 200, type: 0, singer: [{ name: '测试歌手' }], album: { name: '测试专辑' }, file: { media_mid: SONG_MID } };
let vkeyHandler = () => ({ sip: ['https://isure.stream.qqmusic.qq.com/'], midurlinfo: [{ filename: 'M800' + SONG_MID + SONG_MID + '.mp3', purl: SECRET_PURL, result: 0 }] });
let cdnHandler = async () => cdnResponse();
let cdnRequests = [];
let qqCalls = [];

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  if (u.includes('u.y.qq.com/cgi-bin/musics.fcg')) {
    const body = JSON.parse(String(options.body || '{}'));
    const req = body.req_0 || {};
    qqCalls.push({ method: req.method, param: req.param });
    if (req.method === 'get_song_detail_yqq') {
      return jsonResponse({
        code: 0,
        req_0: { code: 0, data: { track_info: { ...song, mid: req.param?.song_mid || song.mid } } },
      });
    }
    if (req.method === 'UrlGetVkey') {
      const filename = req.param?.filename?.[0] || '';
      const data = await vkeyHandler(req.param || {}, filename);
      return jsonResponse({ code: 0, req_0: { code: 0, data } });
    }
    return jsonResponse({ code: 0, req_0: { code: 0, data: {} } });
  }
  cdnRequests.push({ url: u, range: options.headers?.Range, signal: options.signal, at: Date.now() });
  return cdnHandler(u, options);
};

const qq = await import('../providers/qq/api.js');
const { songCache } = await import('../providers/qq/models.js');
const { shouldFallbackToLuoxue } = await import('../index.js');

function reset() {
  storage.clear();
  files.clear();
  songCache.clear();
  cdnRequests = [];
  qqCalls = [];
  song = { id: 1001, mid: SONG_MID, name: '测试歌曲', interval: 200, type: 0, singer: [{ name: '测试歌手' }], album: { name: '测试专辑' }, file: { media_mid: SONG_MID } };
  vkeyHandler = (param, filename) => ({
    sip: ['https://isure.stream.qqmusic.qq.com/'],
    midurlinfo: [{ filename, purl: '/' + filename + '?vkey=SECRETVKEY&sign=SECRETSIG', result: 0 }],
  });
  cdnHandler = async () => cdnResponse();
  settings.quality = 'high';
  settings['qq:quality'] = 'high';
}

const hang = (options, onAbort) => new Promise((resolve, reject) => {
  const signal = options?.signal;
  if (signal?.aborted) {
    onAbort?.();
    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    return;
  }
  signal?.addEventListener('abort', () => {
    onAbort?.();
    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  }, { once: true });
});

test('matchesAudioHeader：MP3/ID3 与大 ID3 首段、FLAC STREAMINFO、HTML 拒绝', () => {
  assert.equal(matchesAudioHeader(MP3_BYTES, '.mp3'), true);
  assert.equal(matchesAudioHeader(new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x7f, 0x7f, 0x7f]), '.mp3'), true);
  assert.equal(matchesAudioHeader(new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e]), '.mp3'), false);
  assert.equal(matchesAudioHeader(makeFlacBytes(44100, 16, 200), '.flac'), true);
  assert.equal(matchesAudioHeader(makeFlacBytes(44100, 16, 200), '.mp3'), false);
});

test('audioUrls：仅官方 https、无 userinfo、端口 443、拒绝试听、去重、非法 sip 不静默回退', () => {
  const filename = 'M800' + SONG_MID + SONG_MID + '.mp3';
  const path = '/' + filename;
  assert.deepEqual(audioUrls({}, path, filename).map((u) => u.href), ['https://isure.stream.qqmusic.qq.com' + path]);
  assert.deepEqual(audioUrls({ sip: [] }, path, filename).map((u) => u.href), ['https://isure.stream.qqmusic.qq.com' + path]);
  assert.equal(audioUrls({ sip: ['https://evil.example/'] }, path, filename).length, 0);
  assert.equal(audioUrls({ sip: ['https://user:pass@isure.stream.qqmusic.qq.com/'] }, path, filename).length, 0);
  assert.equal(audioUrls({ sip: ['https://isure.stream.qqmusic.qq.com:8443/'] }, path, filename).length, 0);
  assert.equal(audioUrls({ sip: ['https://isure.stream.qqmusic.qq.com/'] }, path, filename)[0].protocol, 'https:');
  assert.equal(audioUrls({ sip: ['http://isure.stream.qqmusic.qq.com/'] }, path, filename)[0].protocol, 'https:');
  assert.equal(audioUrls({ sip: ['https://a.qqmusic.qq.com/', 'https://a.qqmusic.qq.com'] }, path, filename).length, 1);
  assert.equal(audioUrls({ sip: ['https://a.qqmusic.tc.qq.com/'] }, path, filename).length, 1);
  assert.equal(audioUrls({ sip: ['https://aqqmusic.tc.qq.com/'] }, path, filename).length, 1);
  assert.equal(audioUrls({ sip: ['https://a.qqmusic.qq.com/'] }, '/other.mp3', filename).length, 0);
  assert.equal(audioUrls({ sip: ['https://a.qqmusic.qq.com/'] }, '/remapped/other.flac', 'whatever.flac', { mappedPath: true }).length, 1);
  assert.equal(audioUrls({ sip: ['https://a.qqmusic.qq.com/'] }, '/RS02' + filename, filename).length, 0);
  assert.equal(audioUrls({ sip: ['https://a.qqmusic.qq.com/'] }, path + '?fromtag=preview', filename).length, 0);
});

test('stream：2.7s 才返回的 CDN 探测仍成功（不被旧 2.5s 单路超时误杀）', async () => {
  reset();
  const started = Date.now();
  cdnHandler = async (url, options) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 2700);
      options.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      }, { once: true });
    });
    return cdnResponse({ bytes: MP3_BYTES });
  };
  const result = await qq.stream({ id: SONG_MID, quality: 'high' });
  assert.equal(result.level, 'high');
  assert.equal(result.type, 'mp3');
  assert.match(result.url, /^https:\/\/isure\.stream\.qqmusic\.qq\.com\//);
  assert.equal(cdnRequests.length, 1);
  assert.equal(cdnRequests[0].range, 'bytes=0-2047');
  assert.ok(Date.now() - started >= 2500);
});

test('stream：重复 CDN base 归一去重，只探测一次', async () => {
  reset();
  vkeyHandler = (param, filename) => ({
    sip: ['https://isure.stream.qqmusic.qq.com/', 'https://isure.stream.qqmusic.qq.com'],
    midurlinfo: [{ filename, purl: '/' + filename + '?vkey=SECRETVKEY', result: 0 }],
  });
  const result = await qq.stream({ id: SONG_MID, quality: 'high' });
  assert.equal(result.level, 'high');
  assert.equal(cdnRequests.length, 1);
});

test('probeQQAudio：首路挂起时第二路约 350ms 错峰获胜，abort 首路且不启动第三路', async () => {
  reset();
  const format = { ext: '.mp3', level: 'high' };
  const data = { sip: ['https://a.qqmusic.qq.com/', 'https://b.qqmusic.qq.com/', 'https://c.qqmusic.qq.com/'] };
  const starts = [];
  let firstAborted = false;
  let thirdStarted = false;
  cdnHandler = async (url, options) => {
    const host = new URL(url).hostname;
    starts.push({ host, at: Date.now() });
    if (host.startsWith('a.')) return hang(options, () => { firstAborted = true; });
    if (host.startsWith('b.')) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(cdnResponse({ bytes: MP3_BYTES })), 30);
        options.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    }
    thirdStarted = true;
    return cdnResponse({ bytes: MP3_BYTES });
  };
  const failures = new Map();
  const t0 = Date.now();
  const url = await probeQQAudio(data, '/M800test.mp3', 'M800test.mp3', format, Date.now() + 3000, failures, {});
  assert.match(url, /^https:\/\/b\.qqmusic\.qq\.com\//);
  assert.equal(starts.length, 2);
  assert.equal(thirdStarted, false);
  assert.equal(firstAborted, true);
  assert.ok(starts[1].at - starts[0].at >= 300, '第二路应错峰约 350ms 后启动');
  assert.ok(Date.now() - t0 < 1500);
});

test('probeQQAudio：caller deadline 覆盖整体预算并 abort 清理挂起探测', async () => {
  reset();
  const format = { ext: '.mp3', level: 'high' };
  const data = { sip: ['https://a.qqmusic.qq.com/', 'https://b.qqmusic.qq.com/'] };
  const aborted = [];
  cdnHandler = async (url, options) => hang(options, () => aborted.push(new URL(url).hostname));
  const failures = new Map();
  const t0 = Date.now();
  const url = await probeQQAudio(data, '/M800test.mp3', 'M800test.mp3', format, Date.now() + 150, failures, {});
  const elapsed = Date.now() - t0;
  assert.equal(url, null);
  assert.equal(failures.has('timeout'), true);
  assert.ok(elapsed >= 100 && elapsed < 900, '应受 caller deadline 约束，实际 ' + elapsed + 'ms');
  assert.equal(aborted.length, 1);
  assert.equal(aborted[0], 'a.qqmusic.qq.com');
});

test('probeQQAudio：多 CDN 探测最大并发 2，总耗时受 deadline 限制', async () => {
  reset();
  const format = { ext: '.mp3', level: 'high' };
  const data = { sip: ['https://a.qqmusic.qq.com/', 'https://b.qqmusic.qq.com/', 'https://c.qqmusic.qq.com/', 'https://d.qqmusic.qq.com/'] };
  let active = 0;
  let maxActive = 0;
  cdnHandler = async (url, options) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 300);
        options.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
      return cdnResponse({ status: 503, contentType: 'text/html' });
    } finally {
      active -= 1;
    }
  };
  const failures = new Map();
  const t0 = Date.now();
  const url = await probeQQAudio(data, '/M800test.mp3', 'M800test.mp3', format, Date.now() + 900, failures, {});
  const elapsed = Date.now() - t0;
  assert.equal(url, null);
  assert.equal(maxActive, 2, '最大并发必须为 2');
  assert.ok(elapsed >= 800 && elapsed < 1400, '整体探测预算应受 deadline 限制，实际 ' + elapsed + 'ms');
  assert.equal(failures.has('http') || failures.has('timeout'), true);
});

test('stream：全档位共享统一探测预算，超时后不继续下一档', async () => {
  reset();
  song.interval = 200;
  vkeyHandler = (param, filename) => ({
    sip: ['https://a.qqmusic.qq.com/', 'https://b.qqmusic.qq.com/'],
    midurlinfo: [{ filename, purl: '/remapped/master.flac?x=1', result: 0 }],
  });
  cdnHandler = async (url, options) => hang(options);
  const t0 = Date.now();
  await assert.rejects(
    qq.stream({ id: SONG_MID, quality: 'auto_best', deadline: Date.now() + 180 }),
    (err) => {
      assert.equal(err.code, 'failed');
      assert.equal(err.retryable, true);
      assert.equal(err.qqProbeTimeout, true);
      assert.equal(err.qqProbeFailure, true);
      assert.match(err.message, /QQ音乐音频验证超时，请稍后重试/);
      return true;
    },
  );
  assert.ok(Date.now() - t0 < 900);
  assert.equal(qqCalls.filter((x) => x.method === 'UrlGetVkey').length, 1);
});

test('错误分层：timeout/network/http/content/address 的 code、retryable、文案与回落语义', async () => {
  // timeout
  reset();
  cdnHandler = async (url, options) => hang(options);
  await assert.rejects(qq.stream({ id: SONG_MID, quality: 'high', deadline: Date.now() + 120 }), (err) => {
    assert.equal(err.code, 'failed');
    assert.equal(err.retryable, true);
    assert.equal(err.qqProbeTimeout, true);
    assert.equal(err.qqProbeFailure, true);
    assert.match(err.message, /QQ音乐音频验证超时，请稍后重试/);
    assert.equal(shouldFallbackToLuoxue(err, { enabled: true, hasSource: true }), true);
    return true;
  });

  // network
  reset();
  cdnHandler = async () => { throw Object.assign(new TypeError('fetch failed'), { name: 'TypeError' }); };
  await assert.rejects(qq.stream({ id: SONG_MID, quality: 'high' }), (err) => {
    assert.equal(err.code, 'failed');
    assert.equal(err.retryable, true);
    assert.equal(err.qqProbeFailure, true);
    assert.equal(err.qqProbeTimeout, undefined);
    assert.match(err.message, /无法连接QQ音乐，请检查网络或稍后重试/);
    assert.equal(shouldFallbackToLuoxue(err, { enabled: true, hasSource: true }), false);
    return true;
  });

  // http 503 / 429 retryable, 404 non-retryable
  for (const [status, retryable] of [[503, true], [429, true], [404, false]]) {
    reset();
    cdnHandler = async () => cdnResponse({ status, contentType: 'text/html' });
    await assert.rejects(qq.stream({ id: SONG_MID, quality: 'high' }), (err) => {
      assert.equal(err.code, 'failed');
      assert.equal(err.retryable, retryable);
      assert.equal(err.status, status);
      assert.equal(err.qqProbeFailure, true);
      assert.match(err.message, new RegExp('QQ音乐服务暂时不可用（HTTP ' + status + '），请稍后重试'));
      assert.equal(shouldFallbackToLuoxue(err, { enabled: true, hasSource: true }), false);
      return true;
    });
  }

  // content: JSON/HTML content-type 或音频头不匹配
  for (const response of [
    { status: 206, contentType: 'text/html', bytes: MP3_BYTES },
    { status: 206, contentType: 'audio/mpeg', bytes: new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c]) },
  ]) {
    reset();
    cdnHandler = async () => cdnResponse(response);
    await assert.rejects(qq.stream({ id: SONG_MID, quality: 'high' }), (err) => {
      assert.equal(err.code, 'failed');
      assert.equal(err.retryable, false);
      assert.equal(err.qqProbeFailure, true);
      assert.match(err.message, /QQ音乐返回的音频格式异常，请稍后重试/);
      assert.equal(shouldFallbackToLuoxue(err, { enabled: true, hasSource: true }), false);
      return true;
    });
  }

  // address: 非空非法 sip 列表不静默回退
  reset();
  vkeyHandler = (param, filename) => ({
    sip: ['https://evil.example/'],
    midurlinfo: [{ filename, purl: '/' + filename, result: 0 }],
  });
  await assert.rejects(qq.stream({ id: SONG_MID, quality: 'high' }), (err) => {
    assert.equal(err.code, 'failed');
    assert.equal(err.retryable, false);
    assert.equal(err.qqProbeFailure, true);
    assert.match(err.message, /QQ音乐返回了暂不支持的音频地址，请更新插件或稍后重试/);
    assert.equal(shouldFallbackToLuoxue(err, { enabled: true, hasSource: true }), false);
    return true;
  });

  // 无 purl 保持现有会员/无版权 unavailable 语义
  reset();
  vkeyHandler = (param, filename) => ({
    sip: ['https://isure.stream.qqmusic.qq.com/'],
    midurlinfo: [{ filename, purl: '', result: 0 }],
  });
  await assert.rejects(qq.stream({ id: SONG_MID, quality: 'high' }), (err) => {
    assert.equal(err.code, 'unavailable');
    assert.equal(cdnRequests.length, 0);
    return true;
  });
});

test('mappedPath 例外：master/atmos2 文件名被重映射仍能通过探测；非 mappedPath 仍校验文件名', async () => {
  for (const { quality, code, expected } of [
    { quality: 'master', code: 'AI00', expected: 'master' },
    { quality: 'auto_best', code: 'Q000', expected: 'atmos2' },
  ]) {
    reset();
    song.interval = 200;
    vkeyHandler = (param, filename) => ({
      sip: ['https://aqqmusic.tc.qq.com/'],
      midurlinfo: filename.startsWith(code)
        ? [{ filename, purl: '/remapped/' + filename + '.remap.flac?x=1', result: 0 }]
        : [{ filename, purl: '', result: 0 }],
    });
    cdnHandler = async () => cdnResponse({ contentType: 'audio/flac', bytes: makeFlacBytes(44100, 16, 200) });
    const result = await qq.stream({ id: SONG_MID, quality, deadline: Date.now() + 2000 });
    assert.equal(result.level, expected);
    assert.equal(result.type, 'flac');
    assert.match(result.url, /^https:\/\/aqqmusic\.tc\.qq\.com\//);
  }

  reset();
  song.interval = 200;
  vkeyHandler = (param, filename) => ({
    sip: ['https://isure.stream.qqmusic.qq.com/'],
    midurlinfo: [{ filename, purl: '/different-name.mp3', result: 0 }],
  });
  cdnHandler = async () => cdnResponse({ contentType: 'audio/mpeg', bytes: MP3_BYTES });
  await assert.rejects(qq.stream({ id: SONG_MID, quality: 'high' }), (err) => {
    assert.equal(err.code, 'failed');
    assert.match(err.message, /暂不支持的音频地址/);
    assert.equal(cdnRequests.length, 0);
    return true;
  });
});

test('FLAC 时长校验与试听拒绝无回归', async () => {
  reset();
  song.interval = 200;
  vkeyHandler = (param, filename) => ({
    sip: ['https://aqqmusic.tc.qq.com/'],
    midurlinfo: [{ filename, purl: '/remapped/master.flac', result: 0 }],
  });
  cdnHandler = async () => cdnResponse({ contentType: 'audio/flac', bytes: makeFlacBytes(44100, 16, 20) });
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(' '));
  try {
    await assert.rejects(qq.stream({ id: SONG_MID, quality: 'master', deadline: Date.now() + 2000 }), (err) => {
      assert.equal(err.code, 'failed');
      assert.equal(err.retryable, false);
      assert.match(err.message, /音频格式异常/);
      return true;
    });
  } finally {
    console.warn = origWarn;
  }
  assert.match(warns.join('\n'), /跳过时长不符的 master 音频/);

  reset();
  vkeyHandler = (param, filename) => ({
    sip: ['https://isure.stream.qqmusic.qq.com/'],
    midurlinfo: [{ filename, purl: '/' + filename, result: 0, is_try: 1 }],
  });
  await assert.rejects(qq.stream({ id: SONG_MID, quality: 'high' }), (err) => {
    assert.equal(err.code, 'unavailable');
    assert.equal(cdnRequests.length, 0);
    return true;
  });

  reset();
  vkeyHandler = (param, filename) => ({
    sip: ['https://isure.stream.qqmusic.qq.com/'],
    midurlinfo: [{ filename, purl: '/RS02' + filename, result: 0 }],
  });
  await assert.rejects(qq.stream({ id: SONG_MID, quality: 'high' }), (err) => {
    assert.equal(err.code, 'unavailable');
    assert.equal(cdnRequests.length, 0);
    return true;
  });
});

test('探测日志脱敏：只含 host/quality/类别/状态/耗时，不含 vkey 或签名 URL', async () => {
  reset();
  vkeyHandler = (param, filename) => ({
    sip: ['https://a.qqmusic.qq.com/', 'https://b.qqmusic.qq.com/'],
    midurlinfo: [{ filename, purl: '/' + filename + '?vkey=SECRETVKEY&sign=SECRETSIG', result: 0 }],
  });
  let calls = 0;
  cdnHandler = async (url, options) => {
    calls += 1;
    if (calls === 1) return cdnResponse({ status: 503, contentType: 'text/html' });
    return hang(options);
  };
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(' '));
  try {
    await assert.rejects(qq.stream({ id: SONG_MID, quality: 'high', deadline: Date.now() + 300 }));
  } finally {
    console.warn = origWarn;
  }
  const logs = warns.join('\n');
  assert.match(logs, /\[qq\] probe host=a\.qqmusic\.qq\.com quality=high result=http status=503/);
  assert.doesNotMatch(logs, /SECRETVKEY|SECRETSIG|vkey=|sign=|https?:\/\//);
});

test('9 份 locale 均包含超时/格式/不支持地址文案且 key 集合一致', () => {
  const dir = new URL('../locales/', import.meta.url);
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  assert.equal(files.length, 9);
  const keys = [
    'QQ音乐音频验证超时，请稍后重试',
    'QQ音乐返回的音频格式异常，请稍后重试',
    'QQ音乐返回了暂不支持的音频地址，请更新插件或稍后重试',
  ];
  let reference = '';
  for (const file of files) {
    const map = JSON.parse(fs.readFileSync(new URL(file, dir), 'utf8'));
    const sortedKeys = Object.keys(map).sort().join('\n');
    if (!reference) reference = sortedKeys;
    assert.equal(sortedKeys, reference, file + ' 的 key 集合应与其它 locale 一致');
    for (const key of keys) {
      assert.equal(typeof map[key], 'string', file + ' 缺少 ' + key);
      assert.ok(map[key].trim().length > 0, file + ' 的 ' + key + ' 不能为空');
    }
  }
});

function probeFixture({
  status = 200,
  contentType = 'audio/mpeg',
  contentLength = '',
  url = '',
  bytes = MP3_BYTES,
  chunks = null,
  body = undefined,
  state = { bodyCancel: 0, readerCancel: 0, reads: 0, arrayBuffer: 0 },
} = {}) {
  const response = {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: {
      get: (name) => {
        const key = String(name || '').toLowerCase();
        if (key === 'content-type') return contentType;
        if (key === 'content-length') return contentLength;
        return '';
      },
    },
    body,
    async arrayBuffer() {
      state.arrayBuffer += 1;
      return bytes;
    },
  };
  if (chunks) {
    response.body = {
      getReader() {
        let at = 0;
        return {
          async read() {
            state.reads += 1;
            if (at >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: chunks[at++] };
          },
          async cancel() { state.readerCancel += 1; },
        };
      },
      async cancel() { state.bodyCancel += 1; },
    };
  }
  return { response, state };
}

const probeFormat = { ext: '.mp3', level: 'high', quality: 'high' };
const probeData = { sip: ['https://isure.stream.qqmusic.qq.com/'] };
const probeFile = 'M800' + SONG_MID + SONG_MID + '.mp3';
const probePath = '/' + probeFile;

async function runProbe(response) {
  const origFetch = globalThis.fetch;
  const failures = new Map();
  globalThis.fetch = async () => response;
  try {
    const url = await probeQQAudio(probeData, probePath, probeFile, probeFormat, Date.now() + 2000, failures, {});
    return { url, failures };
  } finally {
    globalThis.fetch = origFetch;
  }
}

test('P2-1 大 ID3 只放行 MP3；合法无总样本 FLAC 放行，超时长/大 ID3 拒绝', async () => {
  const bigId3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0, 0, 0x7f, 0x7f, 0x7f, 0x7f]);
  assert.equal(matchesAudioHeader(bigId3, '.mp3'), true);
  assert.equal(matchesAudioHeader(bigId3, '.flac'), false);
  const flac = makeFlacBytes(44100, 16, 200);
  assert.equal(matchesAudioHeader(flac, '.flac'), true);
  const flacNoDuration = makeFlacBytes(44100, 16, 0);
  assert.equal(matchesAudioHeader(flacNoDuration, '.flac'), true);

  // mappedPath master 收到大 ID3 字节：不能当 FLAC 放行
  reset();
  song.interval = 200;
  vkeyHandler = (param, filename) => ({
    sip: ['https://aqqmusic.tc.qq.com/'],
    midurlinfo: [{ filename, purl: '/remapped/' + filename, result: 0 }],
  });
  cdnHandler = async () => cdnResponse({ contentType: 'audio/flac', bytes: bigId3 });
  await assert.rejects(qq.stream({ id: SONG_MID, quality: 'master', deadline: Date.now() + 2000 }), (err) => {
    assert.equal(err.code, 'failed');
    assert.equal(err.retryable, false);
    assert.match(err.message, /音频格式异常/);
    return true;
  });

  // 短曲（expected <= 10s）且 totalSamples=0（未知时长）：合法 FLAC 应放行
  reset();
  song.interval = 5;
  vkeyHandler = (param, filename) => ({
    sip: ['https://aqqmusic.tc.qq.com/'],
    midurlinfo: [{ filename, purl: '/remapped/' + filename, result: 0 }],
  });
  cdnHandler = async () => cdnResponse({ contentType: 'audio/flac', bytes: flacNoDuration });
  const shortResult = await qq.stream({ id: SONG_MID, quality: 'master', deadline: Date.now() + 2000 });
  assert.equal(shortResult.level, 'master');
  assert.equal(shortResult.type, 'flac');

  // expected > 10s 且 totalSamples=0：无法确认时长，拒绝
  reset();
  song.interval = 200;
  vkeyHandler = (param, filename) => ({
    sip: ['https://aqqmusic.tc.qq.com/'],
    midurlinfo: [{ filename, purl: '/remapped/' + filename, result: 0 }],
  });
  cdnHandler = async () => cdnResponse({ contentType: 'audio/flac', bytes: flacNoDuration });
  await assert.rejects(qq.stream({ id: SONG_MID, quality: 'master', deadline: Date.now() + 2000 }), (err) => {
    assert.equal(err.code, 'failed');
    assert.equal(err.retryable, false);
    assert.match(err.message, /音频格式异常/);
    return true;
  });

  // expected > 10s 且时长明显不符：拒绝
  reset();
  song.interval = 200;
  vkeyHandler = (param, filename) => ({
    sip: ['https://aqqmusic.tc.qq.com/'],
    midurlinfo: [{ filename, purl: '/remapped/' + filename, result: 0 }],
  });
  cdnHandler = async () => cdnResponse({ contentType: 'audio/flac', bytes: makeFlacBytes(44100, 16, 100) });
  await assert.rejects(qq.stream({ id: SONG_MID, quality: 'master', deadline: Date.now() + 2000 }), (err) => {
    assert.equal(err.code, 'failed');
    assert.equal(err.retryable, false);
    assert.match(err.message, /音频格式异常/);
    return true;
  });

  // 非 mappedPath 的 .flac 同样拒绝大 ID3
  reset();
  song.interval = 200;
  vkeyHandler = (param, filename) => ({
    sip: ['https://isure.stream.qqmusic.qq.com/'],
    midurlinfo: [{ filename, purl: '/' + filename, result: 0 }],
  });
  cdnHandler = async () => cdnResponse({ contentType: 'audio/flac', bytes: bigId3 });
  await assert.rejects(qq.stream({ id: SONG_MID, quality: 'lossless', deadline: Date.now() + 2000 }), (err) => {
    assert.equal(err.code, 'failed');
    assert.equal(err.retryable, false);
    assert.match(err.message, /音频格式异常/);
    return true;
  });
});

test('P2-2 200 忽略 Range 只读前 2048 字节并 cancel；无流大响应拒绝', async () => {
  const big = new Uint8Array(4096);
  big.set([0x49, 0x44, 0x33, 0x03, 0, 0, 0x7f, 0x7f, 0x7f, 0x7f], 0);
  for (const status of [200, 206]) {
    const state = { bodyCancel: 0, readerCancel: 0, reads: 0, arrayBuffer: 0 };
    const { response } = probeFixture({ status, contentLength: String(50 * 1024 * 1024), chunks: [big], state });
    const { url } = await runProbe(response);
    assert.equal(url, 'https://isure.stream.qqmusic.qq.com/' + probeFile);
    assert.equal(state.reads, 1, '读取首个块到 2048 字节后应停止，不再 read');
    assert.ok(state.readerCancel >= 1, '应 cancel reader');
    assert.ok(state.bodyCancel >= 1, '应 cancel body');
    assert.equal(state.arrayBuffer, 0, '不应调用 arrayBuffer 读整首');
  }

  const state = { bodyCancel: 0, readerCancel: 0, reads: 0, arrayBuffer: 0 };
  const { response } = probeFixture({ status: 200, contentLength: String(50 * 1024 * 1024), bytes: MP3_BYTES, state });
  const { url, failures } = await runProbe(response);
  assert.equal(url, null);
  assert.ok(failures.has('content'));
  assert.equal(state.arrayBuffer, 0, '无流 200 大响应不得退化为无上限 arrayBuffer');

  // 无流 206 大响应：同样拒绝，不得因 206 跳过长度上限
  for (const [status, contentLength] of [[206, String(50 * 1024 * 1024)], [200, '']]) {
    const state2 = { bodyCancel: 0, readerCancel: 0, reads: 0, arrayBuffer: 0 };
    const fixture = probeFixture({ status, contentLength, bytes: MP3_BYTES, state: state2 });
    const result = await runProbe(fixture.response);
    assert.equal(result.url, null);
    assert.ok(result.failures.has('content'));
    assert.equal(state2.arrayBuffer, 0, `无流 status=${status} content-length=${contentLength || '(缺失)'} 不得 arrayBuffer 全量读取`);
  }

  // 无流小响应（Content-Length 已知且在上限内）：兼容路径仍可正常通过
  {
    const state3 = { bodyCancel: 0, readerCancel: 0, reads: 0, arrayBuffer: 0 };
    const fixture = probeFixture({ status: 200, contentLength: String(MP3_BYTES.length), bytes: MP3_BYTES, state: state3 });
    const result = await runProbe(fixture.response);
    assert.equal(result.url, 'https://isure.stream.qqmusic.qq.com/' + probeFile);
    assert.equal(state3.arrayBuffer, 1);
  }
});

test('P2-5 提前返回取消响应体；重定向后复验最终地址并返回最终 URL', async () => {
  for (const scenario of [
    { status: 503, contentType: 'text/html', expected: 'http' },
    { status: 200, contentType: 'text/html', expected: 'content' },
    { status: 200, contentType: 'audio/mpeg', bytes: new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c]), expected: 'content' },
  ]) {
    const state = { bodyCancel: 0, readerCancel: 0, reads: 0, arrayBuffer: 0 };
    const { response } = probeFixture({
      ...scenario,
      state,
      body: { async cancel() { state.bodyCancel += 1; } },
    });
    const { url, failures } = await runProbe(response);
    assert.equal(url, null);
    assert.ok(failures.has(scenario.expected));
    assert.ok(state.bodyCancel >= 1, '提前返回应 cancel 响应体');
  }

  // 重定向到非白名单域名 -> address，并取消 body
  {
    const state = { bodyCancel: 0, readerCancel: 0, reads: 0, arrayBuffer: 0 };
    const { response } = probeFixture({
      status: 206, url: 'https://evil.example/' + probeFile, state,
      body: { async cancel() { state.bodyCancel += 1; } },
    });
    const { url, failures } = await runProbe(response);
    assert.equal(url, null);
    assert.ok(failures.has('address'));
    assert.ok(state.bodyCancel >= 1);
  }

  // 重定向到官方试听 URL -> content，并取消 body
  {
    const state = { bodyCancel: 0, readerCancel: 0, reads: 0, arrayBuffer: 0 };
    const { response } = probeFixture({
      status: 206, url: 'https://isure.stream.qqmusic.qq.com/' + probeFile + '?fromtag=preview', state,
      body: { async cancel() { state.bodyCancel += 1; } },
    });
    const { url, failures } = await runProbe(response);
    assert.equal(url, null);
    assert.ok(failures.has('content'));
    assert.ok(state.bodyCancel >= 1);
  }

  // 合法官方重定向：返回复验后的最终 URL
  {
    const finalUrl = 'https://aqqmusic.tc.qq.com/redirected/' + probeFile;
    const { response } = probeFixture({ status: 206, url: finalUrl, contentLength: String(MP3_BYTES.length), bytes: MP3_BYTES });
    const { url } = await runProbe(response);
    assert.equal(url, finalUrl);
  }
});
