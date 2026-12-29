// 音乐下载 MVP：官方 provider stream 必须尊重显式音质参数，并保留试听/会员拒绝。
// 运行：node --test tests/music-download-provider-quality.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();
const toasts = [];
const settings = { quality: 'standard', 'netease:quality': 'standard', 'qq:quality': 'standard' };
let neteaseRequests = [];
let qqRequests = [];
let neteaseResponse = null;
let qqVkeyResponse = null;
let qqProbeResponse = null;
let fetchCalls = 0;

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
  platform: process.platform,
  t: (message) => String(message),
  setting: (key) => settings[key] ?? '',
  storage: {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
    remove: (key) => storage.delete(key),
  },
  files: {
    readText: () => '',
    write: () => {},
  },
  cache: { invalidate: () => {} },
  crypto: {
    md5: (text) => 'md5:' + String(text).length,
    aesEcbEncrypt: (_key, text) => Buffer.from(String(text), 'utf8').toString('base64url'),
  },
  ui: { toast: (text) => toasts.push(String(text)) },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

function decodeNeteaseBody(options) {
  const params = new URLSearchParams(String(options.body || '')).get('params') || '';
  const raw = Buffer.from(params, 'base64url').toString('utf8');
  const parts = raw.split('-36cd479b6b5-');
  return JSON.parse(parts[1] || '{}');
}

globalThis.fetch = async (url, options = {}) => {
  fetchCalls += 1;
  const u = String(url);
  if (u.includes('interfacepc.music.163.com/eapi/song/enhance/player/url/v1')) {
    const body = decodeNeteaseBody(options);
    neteaseRequests.push({ level: body.level, ids: body.ids });
    const payload = typeof neteaseResponse === 'function' ? neteaseResponse(body) : neteaseResponse;
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json', getSetCookie: () => [] },
      json: async () => payload,
    };
  }
  if (u.includes('u.y.qq.com/cgi-bin/musics.fcg')) {
    const body = JSON.parse(String(options.body || '{}'));
    const req = body.req_0 || {};
    qqRequests.push({ module: req.module, method: req.method, param: req.param });
    if (req.method === 'get_song_detail_yqq') {
      const id = req.param.song_mid || String(req.param.song_id);
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          code: 0,
          req_0: {
            code: 0,
            data: {
              track_info: {
                id: 1001,
                mid: id,
                name: '测试歌曲',
                interval: 180,
                type: 0,
                singer: [{ name: '测试歌手' }],
                album: { name: '测试专辑' },
                file: { media_mid: id },
              },
            },
          },
        }),
      };
    }
    if (req.method === 'UrlGetVkey') {
      const filename = req.param.filename?.[0] || '';
      const payload = typeof qqVkeyResponse === 'function' ? qqVkeyResponse(req.param, filename) : qqVkeyResponse;
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ code: 0, req_0: { code: 0, data: payload } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ code: 0, req_0: { code: 0, data: {} } }),
    };
  }
  // QQ 官方 CDN Range 探测
  const probe = qqProbeResponse || { status: 206, bytes: Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0]) };
  return {
    ok: probe.status >= 200 && probe.status < 300,
    status: probe.status,
    headers: {
      get: (name) => {
        const key = String(name).toLowerCase();
        if (key === 'content-type') return 'audio/mpeg';
        if (key === 'content-length') return String(probe.bytes.length);
        return '';
      },
    },
    arrayBuffer: async () => probe.bytes,
  };
};

const netease = await import('../providers/netease/api.js');
const qq = await import('../providers/qq/api.js');

const neteaseUrl = (level) => `https://m10.music.126.net/2026/abcdef/${level}.mp3`;
const neteasePayload = (level) => ({
  code: 200,
  data: [{
    url: neteaseUrl(level),
    type: 'mp3',
    level,
    br: level === 'standard' ? 128000 : 320000,
    size: 1024,
    freeTrialInfo: null,
  }],
});

test('netease.stream 尊重显式 quality，不被全局设置覆盖', async () => {
  settings.quality = 'standard';
  settings['netease:quality'] = 'standard';
  neteaseRequests = [];
  neteaseResponse = (body) => neteasePayload(body.level);
  const result = await netease.stream({ id: '123456', quality: 'high', credential: { cookies: { MUSIC_U: 'cookie' } } });
  assert.deepEqual(neteaseRequests.map((r) => r.level), ['exhigh']);
  assert.equal(result.quality, 'high');
  assert.equal(result.type, 'mp3');
  assert.match(result.url, /^https:\/\//);

  neteaseRequests = [];
  settings.quality = 'high';
  neteaseResponse = (body) => neteasePayload(body.level);
  const standard = await netease.stream({ id: '123456', quality: 'standard', credential: { cookies: { MUSIC_U: 'cookie' } } });
  assert.deepEqual(neteaseRequests.map((r) => r.level), ['standard']);
  assert.equal(standard.quality, 'standard');
});

test('netease.stream 缺省或非法 quality 回退当前设置', async () => {
  neteaseRequests = [];
  settings.quality = 'high';
  neteaseResponse = (body) => neteasePayload(body.level);
  await netease.stream({ id: '123457', credential: { cookies: { MUSIC_U: 'cookie' } } });
  assert.deepEqual(neteaseRequests.map((r) => r.level), ['exhigh']);

  neteaseRequests = [];
  await netease.stream({ id: '123457', quality: 'not-a-quality', credential: { cookies: { MUSIC_U: 'cookie' } } });
  assert.deepEqual(neteaseRequests.map((r) => r.level), ['exhigh']);
});

test('netease.stream 显式 quality 仍拒绝试听片段与会员限制', async () => {
  neteaseRequests = [];
  settings.quality = 'standard';
  neteaseResponse = () => ({
    code: 200,
    data: [{ url: neteaseUrl('exhigh'), type: 'mp3', level: 'exhigh', br: 320000, freeTrialInfo: { start: 0, end: 30 } }],
  });
  await assert.rejects(
    () => netease.stream({ id: '123458', quality: 'high', credential: { cookies: { MUSIC_U: 'cookie' } } }),
    (err) => err.code === 'unavailable' && /会员|购买|无版权/.test(err.message),
  );

  neteaseRequests = [];
  neteaseResponse = () => ({
    code: 200,
    data: [{ url: 'https://m10.music.126.net/2026/abcdef/RS02abc.mp3', type: 'mp3', level: 'exhigh', br: 320000 }],
  });
  await assert.rejects(
    () => netease.stream({ id: '123459', quality: 'high', credential: { cookies: { MUSIC_U: 'cookie' } } }),
    (err) => err.code === 'unavailable',
  );
});

const qqTailFor = (id) => id;
const qqVkeyFor = (id) => (param, filename) => ({
  sip: ['https://isure.stream.qqmusic.qq.com/'],
  midurlinfo: [{
    filename,
    purl: `https://isure.stream.qqmusic.qq.com/${filename}`,
    result: 0,
  }],
});

test('qq.stream 尊重显式 quality，不被全局设置覆盖', async () => {
  settings.quality = 'standard';
  settings['qq:quality'] = 'standard';
  qqRequests = [];
  qqProbeResponse = { status: 206, bytes: Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0]) };
  qqVkeyResponse = qqVkeyFor('midHigh');
  const result = await qq.stream({ id: 'midHigh', quality: 'high', credential: { uin: '1', musickey: 'key' } });
  const vkeys = qqRequests.filter((r) => r.method === 'UrlGetVkey');
  assert.equal(vkeys.length, 1);
  assert.equal(vkeys[0].param.filename[0], 'M800' + qqTailFor('midHigh') + '.mp3');
  assert.equal(result.quality, 'high');
  assert.equal(result.type, 'mp3');

  qqRequests = [];
  settings.quality = 'high';
  const standard = await qq.stream({ id: 'midStd', quality: 'standard', credential: { uin: '1', musickey: 'key' } });
  const vkeys2 = qqRequests.filter((r) => r.method === 'UrlGetVkey');
  assert.equal(vkeys2.length, 1);
  assert.equal(vkeys2[0].param.filename[0], 'M500' + qqTailFor('midStd') + '.mp3');
  assert.equal(standard.quality, 'standard');
});

test('qq.stream 缺省或非法 quality 回退当前设置', async () => {
  qqRequests = [];
  settings.quality = 'high';
  qqProbeResponse = { status: 206, bytes: Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0]) };
  qqVkeyResponse = qqVkeyFor('midDefault');
  await qq.stream({ id: 'midDefault', credential: { uin: '1', musickey: 'key' } });
  let vkeys = qqRequests.filter((r) => r.method === 'UrlGetVkey');
  assert.equal(vkeys[0].param.filename[0], 'M800' + qqTailFor('midDefault') + '.mp3');

  qqRequests = [];
  await qq.stream({ id: 'midInvalid', quality: 'bogus', credential: { uin: '1', musickey: 'key' } });
  vkeys = qqRequests.filter((r) => r.method === 'UrlGetVkey');
  assert.equal(vkeys[0].param.filename[0], 'M800' + qqTailFor('midInvalid') + '.mp3');
});

test('qq.stream 显式 quality 仍拒绝试听/不完整曲目', async () => {
  qqRequests = [];
  settings.quality = 'standard';
  qqProbeResponse = { status: 206, bytes: Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0]) };
  qqVkeyResponse = (param, filename) => ({
    sip: ['https://isure.stream.qqmusic.qq.com/'],
    midurlinfo: [{ filename, purl: `https://isure.stream.qqmusic.qq.com/${filename}`, result: 0, is_try: 1 }],
  });
  await assert.rejects(
    () => qq.stream({ id: 'midTrial', quality: 'high', credential: { uin: '1', musickey: 'key' } }),
    (err) => err.code === 'unavailable',
  );

  qqRequests = [];
  qqVkeyResponse = (param, filename) => ({
    sip: ['https://isure.stream.qqmusic.qq.com/'],
    midurlinfo: [{
      filename,
      purl: `https://isure.stream.qqmusic.qq.com/RS02${filename}`,
      result: 0,
    }],
  });
  await assert.rejects(
    () => qq.stream({ id: 'midPreview', quality: 'high', credential: { uin: '1', musickey: 'key' } }),
    (err) => err.code === 'unavailable',
  );
});

test('下载取址 requireAuth 未登录时返回 signIn，且零网络请求', async () => {
  storage.clear();
  neteaseRequests = [];
  qqRequests = [];
  fetchCalls = 0;
  await assert.rejects(
    () => netease.stream({ id: '123460', quality: 'high', requireAuth: true }),
    (err) => err.code === 'signIn' && /请先登录网易云音乐后再下载/.test(err.message),
  );
  assert.equal(fetchCalls, 0, '网易云未登录下载拒绝不得发起取址请求');
  await assert.rejects(
    () => qq.stream({ id: 'midNoAuth', quality: 'high', requireAuth: true }),
    (err) => err.code === 'signIn' && /请先登录 QQ 音乐后再下载/.test(err.message),
  );
  assert.equal(fetchCalls, 0, 'QQ 未登录下载拒绝不得发起取址请求');
});
