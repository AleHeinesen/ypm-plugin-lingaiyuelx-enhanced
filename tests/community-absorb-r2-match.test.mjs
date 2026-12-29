// 社区改动第二轮吸纳回归测试（项 2）：官方桥接匹配质量与 detail 元数据
// 运行：node --test tests/community-absorb-r2-match.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { detail as neteaseDetail } from '../providers/netease/api.js';
import { detail as qqDetail } from '../providers/qq/api.js';
import { rankOfficialCandidates, rankOfficialSearchResult } from '../shared/official-match.js';

const storage = new Map();
const files = new Map();
const prompts = [];

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-r2',
  platform: process.platform,
  t: (message) => String(message),
  setting: () => '',
  storage: {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
    remove: (key) => storage.delete(key),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, text),
  },
  crypto: {
    md5: (text) => 'md5:' + String(text).length,
    aesEcbEncrypt: (_key, text) => Buffer.from(text, 'utf8').toString('base64url'),
  },
  ui: { toast: () => {} },
  signInPrompt: (value) => prompts.push(value),
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

function jsonResponse(body, setCookies = []) {
  return {
    ok: true,
    status: 200,
    headers: { getSetCookie: () => setCookies.slice(), forEach: () => {} },
    json: async () => body,
  };
}

let handler = async () => jsonResponse({ code: 200 });
let lastCall = null;

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  if (u.includes('y.qq.com')) {
    let body = {};
    try { body = JSON.parse(options.body || '{}'); } catch (_) { /* ignore */ }
    const call = { url: u, path: 'qq:' + (body.req_0?.method || ''), data: body, headers: options.headers || {} };
    lastCall = call;
    return handler(call);
  }
  const params = new URLSearchParams(options.body || '').get('params') || '';
  let path = '';
  let data = {};
  try {
    const decoded = Buffer.from(params, 'base64url').toString('utf8');
    const parts = decoded.split('-36cd479b6b5-');
    path = parts[0].replace(/^\/eapi\//, '/api/');
    data = JSON.parse(parts[1] || '{}');
  } catch (_) { /* 非 eapi 请求 */ }
  const call = { url: String(url), path, data, headers: options.headers || {} };
  lastCall = call;
  return handler(call);
};

function reset() {
  storage.clear();
  files.clear();
  prompts.length = 0;
  lastCall = null;
  handler = async () => jsonResponse({ code: 200 });
  files.set('credentials.json', JSON.stringify({ 'p:netease:sessionEpoch': 1 }));
}

function seedSession(cookies, accountInfo = null, epoch = 1) {
  const state = { 'p:netease:sessionEpoch': epoch, 'p:netease:cookies': cookies };
  if (accountInfo) state['p:netease:account'] = accountInfo;
  files.set('credentials.json', JSON.stringify(state));
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// ---------- 项 2：官方桥接匹配质量 ----------

const detail = { title: '晴天', artist: '周杰伦', duration: 269, year: 2003, albumId: 'a1' };

function track(id, albumId, released, extra = {}) {
  return {
    id,
    name: '晴天',
    artists: [{ name: '周杰伦' }],
    duration: 269000,
    album: { id: albumId, released },
    ...extra,
  };
}

test('rankOfficialCandidates: 年份差超过 1 年的再版候选被过滤', () => {
  const tracks = [
    track(1, 'same', '2003-07-31'),
    track(2, 'same', '2015-01-01'),
  ];
  const ranked = rankOfficialCandidates(detail, tracks);
  assert.deepEqual(ranked.map((x) => x.id), ['1']);
});

test('rankOfficialCandidates: 年份过滤若清空全部候选则保留过滤前候选（软收敛）', () => {
  const tracks = [track(1, 'albumA', '2003-07-31')];
  const ranked = rankOfficialCandidates({ ...detail, year: 2020 }, tracks);
  assert.deepEqual(ranked.map((x) => x.id), ['1']);
});

test('rankOfficialCandidates: 跨专辑候选收敛到最高分候选所属专辑，不把两个专辑塞进结果', () => {
  const tracks = [
    track(1, 'albumA', '2003-07-31'),
    track(2, 'albumB', '2003-08-01'),
    track(3, 'albumA', '2003-07-31'),
  ];
  const ranked = rankOfficialCandidates(detail, tracks);
  assert.deepEqual(ranked.map((x) => x.id), ['1', '3']);
  assert.ok(ranked.length <= 3);
  assert.ok(ranked.every((x) => x.id !== '2'));
});

test('rankOfficialCandidates: 跨专辑收敛保留 albumId 未知的候选', () => {
  const tracks = [
    track(1, 'albumA', '2003-07-31'),
    track(2, 'albumB', '2003-08-01'),
    track(3, '', ''),
  ];
  const ranked = rankOfficialCandidates(detail, tracks);
  assert.deepEqual(ranked.map((x) => x.id), ['1', '3']);
});

test('rankOfficialCandidates: 同专辑候选（单曲+精选同专辑）正常返回，不错误全拒', () => {
  const tracks = [
    track(1, 'albumA', '2003-07-31'),
    track(2, 'albumA', '2003-07-31'),
  ];
  const ranked = rankOfficialCandidates(detail, tracks);
  assert.deepEqual(ranked.map((x) => x.id), ['1', '2']);
});

test('rankOfficialCandidates: ISRC 一致时优先只保留 ISRC 命中的候选', () => {
  const tracks = [
    track(1, 'albumA', '2003-07-31', { isrc: 'ISRC-1' }),
    track(2, 'albumB', '2003-08-01', { isrc: 'ISRC-2' }),
  ];
  const ranked = rankOfficialCandidates({ ...detail, isrc: 'ISRC-1' }, tracks);
  assert.deepEqual(ranked.map((x) => x.id), ['1']);
});

test('rankOfficialCandidates: Live/Remix 版本仍被 versionsMatch 拒绝', () => {
  const live = { ...track(1, 'albumA', '2003-07-31'), name: '晴天 (Live)' };
  const remix = { ...track(2, 'albumA', '2003-07-31'), name: '晴天 (Remix)' };
  assert.deepEqual(rankOfficialCandidates(detail, [live]), []);
  assert.deepEqual(rankOfficialCandidates(detail, [remix]), []);
});

test('rankOfficialSearchResult: result.partial 为真时返回空，防御性不走桥接', () => {
  const tracks = [track(1, 'albumA', '2003-07-31')];
  assert.deepEqual(rankOfficialSearchResult(detail, { partial: true, tracks }), []);
  assert.equal(rankOfficialSearchResult(detail, { partial: false, tracks }).length, 1);
});

// ---------- 项 2：detail() 元数据（仅 detail 返回值，不改 model.track） ----------

test('netease detail(): 返回官方匹配用的专辑/年份/曲序/别名/ISRC 元数据', async () => {
  reset();
  handler = async () => jsonResponse({
    code: 200,
    songs: [{
      name: '晴天',
      ar: [{ name: '周杰伦' }],
      dt: 269000,
      al: { id: 12345, name: '叶惠美', publishTime: Date.UTC(2003, 6, 31, 12, 0, 0) },
      no: 2,
      cd: 1,
      alia: ['晴天别名'],
      isrc: 'CN-ABC-03-00001',
    }],
  });
  const d = await neteaseDetail('1001');
  assert.equal(d.title, '晴天');
  assert.equal(d.artist, '周杰伦');
  assert.equal(d.duration, 269);
  assert.deepEqual(d.artists, ['周杰伦']);
  assert.equal(d.album, '叶惠美');
  assert.equal(d.albumId, '12345');
  assert.equal(d.trackNo, 2);
  assert.equal(d.disc, 1);
  assert.deepEqual(d.aliases, ['晴天别名']);
  assert.equal(d.isrc, 'CN-ABC-03-00001');
  assert.equal(d.durationMs, 269000);
  assert.equal(d.year, 2003);
});

test('qq detail(): 返回官方匹配用的专辑/年份/曲序/别名/ISRC 元数据', async () => {
  reset();
  handler = async (call) => {
    assert.equal(call.path, 'qq:get_song_detail_yqq');
    return jsonResponse({
      code: 0,
      req_0: {
        code: 0,
        data: {
          track_info: {
            id: 123,
            mid: 'qq-mid-1',
            name: '晴天',
            singer: [{ name: '周杰伦', mid: 'singer-1' }],
            album: { id: 'album-1', mid: 'album-mid-1', name: '叶惠美', publishDate: '2003-07-31' },
            interval: 269,
            index_album: 2,
            disc: 1,
            subtitle: '晴天别名',
            isrc: 'CN-ABC-03-00001',
          },
        },
      },
    });
  };
  const d = await qqDetail('qq-mid-1');
  assert.equal(d.title, '晴天');
  assert.equal(d.artist, '周杰伦');
  assert.equal(d.duration, 269);
  assert.deepEqual(d.artists, ['周杰伦']);
  assert.equal(d.album, '叶惠美');
  assert.equal(d.albumId, 'album-mid-1');
  assert.equal(d.trackNo, 2);
  assert.equal(d.disc, 1);
  assert.deepEqual(d.aliases, ['晴天别名']);
  assert.equal(d.isrc, 'CN-ABC-03-00001');
  assert.equal(d.durationMs, 269000);
  assert.equal(d.year, 2003);
});

test('qq detail(): publishDate/pubtime 为异常巨大时间戳时不抛错，仍返回基本字段', async () => {
  for (const publishDate of [1e20, '999999999999999999999999']) {
    reset();
    handler = async () => jsonResponse({
      code: 0,
      req_0: {
        code: 0,
        data: {
          track_info: {
            id: 124,
            mid: 'qq-mid-2',
            name: '晴天',
            singer: [{ name: '周杰伦', mid: 'singer-1' }],
            album: { id: 'album-2', mid: 'album-mid-2', name: '叶惠美', publishDate },
            interval: 269,
          },
        },
      },
    });
    const d = await qqDetail('qq-mid-2');
    assert.ok(d, `publishDate=${publishDate} 不应返回 null`);
    assert.equal(d.title, '晴天');
    assert.equal(d.artist, '周杰伦');
    assert.equal(d.duration, 269);
    assert.equal(d.album, '叶惠美');
    assert.equal(d.year, 0);
  }
});
