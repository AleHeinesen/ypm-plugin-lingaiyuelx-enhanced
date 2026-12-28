// 网易云歌词 romalrc/romaji 回归测试（全 mock，不访问网络）。
// 运行：node --test tests/netease-lyrics-romaji.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { credSet, credRemove } from '../shared/credential-store.js';
import * as netease from '../providers/netease/api.js';

const storage = new Map();
const files = new Map();
const calls = [];
let hideSetting = false;
let handler = async () => ({ code: 200 });

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
  platform: process.platform,
  t: (message) => String(message),
  setting: (key) => (key === 'hideLyricTranslation' ? hideSetting : ''),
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
  crypto: {
    md5: (text) => 'md5:' + String(text).length,
    aesEcbEncrypt: (_key, text) => Buffer.from(text, 'utf8').toString('base64url'),
  },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  assert.ok(u.startsWith('https://interfacepc.music.163.com/eapi/'), `意外请求地址 ${u}`);
  const params = new URLSearchParams(options.body || '').get('params') || '';
  const decoded = Buffer.from(params, 'base64url').toString('utf8');
  const parts = decoded.split('-36cd479b6b5-');
  const path = parts[0].replace(/^\/eapi\//, '/api/');
  let data = {};
  try { data = JSON.parse(parts[1] || '{}'); } catch { /* 非 eapi */ }
  const call = { channel: 'netease', path, data };
  calls.push(call);
  const body = await handler(call);
  return {
    ok: true,
    status: 200,
    headers: { getSetCookie: () => [] },
    json: async () => body,
  };
};

const reset = (route = async () => ({ code: 200 })) => {
  storage.clear();
  files.clear();
  calls.length = 0;
  hideSetting = false;
  handler = route;
};

const LRC = '[00:01.000]こんにちは\n[00:03.000]さようなら';
const TLYRIC = '[00:01.050]你好\n[00:03.000]再见';
const ROMA = '[00:01.000]ko n ni chi wa\n[00:03.020]sa yo u na ra';
const YRC = '[1000,2000](1000,400,0)こんにちは\n[3000,2000](3000,500,0)さようなら';

const lyricPayload = (extra = {}) => ({
  code: 200,
  lrc: { lyric: LRC },
  tlyric: { lyric: TLYRIC },
  romalrc: { lyric: ROMA },
  yrc: { lyric: YRC },
  ...extra,
});

test('romalrc：顶层 romaji 仅非空时返回，逐行按时间匹配，保留 lrc/translation/words', async () => {
  reset(async () => lyricPayload());
  const result = await netease.lyrics({ id: '536622304' });

  assert.equal(calls.length, 1, '旧歌词接口已返回 romalrc，不应额外请求 /lyric/new');
  assert.equal(calls[0].path, '/api/song/lyric');
  assert.equal(calls[0].data.rv, -1);
  assert.equal(calls[0].data.id, '536622304');
  assert.equal(result.lrc, LRC);
  assert.equal(result.translation, TLYRIC);
  assert.equal(result.romaji, ROMA);
  assert.equal(result.lines.length, 2);
  assert.deepEqual(result.lines[0], {
    start: 1000,
    end: 3000,
    text: 'こんにちは',
    translation: '你好',
    romaji: 'ko n ni chi wa',
    words: [{ start: 1000, end: 1400, text: 'こんにちは' }],
  });
  assert.deepEqual(result.lines[1], {
    start: 3000,
    end: 5000,
    text: 'さようなら',
    translation: '再见',
    romaji: 'sa yo u na ra',
    words: [{ start: 3000, end: 3500, text: 'さようなら' }],
  });
});

test('hideLyricTranslation：true/"true"/1/"1" 只隐藏翻译，保留顶层与逐行 romaji', async () => {
  for (const value of [true, 'true', 1, '1']) {
    reset(async () => lyricPayload());
    hideSetting = value;
    const result = await netease.lyrics({ id: '536622304' });

    assert.equal(result.translation, '', `hideLyricTranslation=${JSON.stringify(value)} 应清空 translation`);
    assert.equal(result.romaji, ROMA);
    assert.equal(result.lines.length, 2);
    for (const line of result.lines) {
      assert.ok(line.romaji, '隐藏翻译后逐行 romaji 必须保留');
      assert.equal('translation' in line, false, '隐藏翻译后逐行不应残留 translation');
    }
  }
});

test('无 romalrc 或 romalrc 为空时不多出空 romaji 字段', async () => {
  const payloads = [
    { code: 200, lrc: { lyric: LRC }, tlyric: { lyric: TLYRIC }, yrc: { lyric: YRC } },
    { code: 200, lrc: { lyric: LRC }, tlyric: { lyric: TLYRIC }, yrc: { lyric: YRC }, romalrc: { lyric: '' } },
  ];
  for (const payload of payloads) {
    reset(async () => payload);
    const result = await netease.lyrics({ id: '536622304' });
    assert.equal(Object.hasOwn(result, 'romaji'), false);
    assert.equal(result.lines.length, 2);
    for (const line of result.lines) {
      assert.equal(Object.hasOwn(line, 'romaji'), false);
    }
    assert.equal(result.lines[0].translation, '你好');
  }
});

test('YRC 正文里的普通括号不被当成时间标签，逐字文本保持完整', async () => {
  const yrc = [
    '[1000,3000](1000,500,0)hello (world) (1500,500,0)again',
    '[5000,1000]plain (text)',
  ].join('\n');
  reset(async () => ({
    code: 200,
    lrc: { lyric: '[00:01.000]hello (world) again\n[00:05.000]plain (text)' },
    romalrc: { lyric: '[00:01.000]ha ro\n[00:05.000]pu re' },
    yrc: { lyric: yrc },
  }));
  const result = await netease.lyrics({ id: '536622304' });

  const first = result.lines[0];
  assert.equal(first.text, 'hello (world) again');
  assert.deepEqual(first.words.map((word) => word.text), ['hello (world) ', 'again']);
  assert.equal(first.romaji, 'ha ro');
  const second = result.lines[1];
  assert.equal(second.text, 'plain (text)');
  assert.equal(Object.hasOwn(second, 'words'), false);
  assert.equal(second.romaji, 'pu re');
});

test('lyrics 不吞 signIn 错误：接口返回 401 时直接抛出且不再回退请求', async () => {
  reset(async () => ({ code: 401, message: '需要登录' }));
  await assert.rejects(
    () => netease.lyrics({ id: '536622304' }),
    (error) => error?.code === 'signIn',
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/song/lyric');
  assert.equal(calls.some((call) => call.path === '/api/song/lyric/new'), false);
});

test('云盘内嵌歌词替换：读取 cloud.romalrc，缺失时清掉在线旧 romaji 且保留 lines=undefined', async () => {
  const setCloudAccount = () => {
    credSet('p:netease:cookies', { MUSIC_U: 'test-cookie' });
    credSet('p:netease:account', { id: '424242', name: '测试账号' });
  };
  try {
    // 云盘返回 romalrc：替换后使用云盘罗马音。
    reset(async (call) => {
      if (call.path === '/api/song/lyric') {
        return { code: 200, lrc: { lyric: '暂无歌词' }, romalrc: { lyric: '[00:01.000]stale romaji' } };
      }
      if (call.path === '/api/cloud/lyric/get') {
        assert.equal(call.data.songId, '536622304');
        assert.equal(call.data.userId, '424242');
        return {
          lrc: { lyric: '[00:01.000]cloud lrc' },
          tlyric: { lyric: '[00:01.000]cloud trans' },
          romalrc: { lyric: '[00:01.000]cloud romaji' },
        };
      }
      assert.fail(`意外请求 ${call.path}`);
    });
    setCloudAccount();
    let result = await netease.lyrics({ id: '536622304' });
    assert.equal(result.lrc, '[00:01.000]cloud lrc');
    assert.equal(result.translation, '[00:01.000]cloud trans');
    assert.equal(result.romaji, '[00:01.000]cloud romaji');
    assert.equal('lines' in result, false);

    // 云盘未返回 romalrc：不能残留在线接口的旧 romaji。
    reset(async (call) => {
      if (call.path === '/api/song/lyric') {
        return { code: 200, lrc: { lyric: '暂无歌词' }, romalrc: { lyric: '[00:01.000]stale romaji' } };
      }
      if (call.path === '/api/cloud/lyric/get') {
        return { lrc: { lyric: '[00:01.000]cloud lrc only' }, tlyric: { lyric: '[00:01.000]cloud trans' } };
      }
      assert.fail(`意外请求 ${call.path}`);
    });
    setCloudAccount();
    result = await netease.lyrics({ id: '536622304' });
    assert.equal(result.lrc, '[00:01.000]cloud lrc only');
    assert.equal(Object.hasOwn(result, 'romaji'), false);
    assert.equal(result.translation, '[00:01.000]cloud trans');
    assert.equal('lines' in result, false);
  } finally {
    credRemove('p:netease:cookies');
    credRemove('p:netease:account');
  }
});
