// 网易云云盘歌曲红心业务 400 回退喜欢歌单测试（离线 mock）。
// 运行：node --test tests/netease-cloud-liked-fallback.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { credSet } from '../shared/credential-store.js';
import * as accounts from '../shared/accounts.js';
import { applyActiveNeteaseSession } from '../providers/netease/client.js';
import { switchAccount, like, addToPlaylist } from '../providers/netease/api.js';

const storage = new Map();
const files = new Map();
const invalidated = [];
const calls = [];
let handler = async () => ({ code: 200 });

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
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
  cache: { invalidate: (...args) => invalidated.push(...args.flat()) },
  crypto: {
    md5: (text) => 'md5:' + String(text).length,
    aesEcbEncrypt: (_key, text) => Buffer.from(text, 'utf8').toString('base64url'),
  },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

globalThis.fetch = async (url, options = {}) => {
  const params = new URLSearchParams(options.body || '').get('params') || '';
  const decoded = Buffer.from(params, 'base64url').toString('utf8');
  const parts = decoded.split('-36cd479b6b5-');
  const path = parts[0].replace(/^\/eapi\//, '/api/');
  let data = {};
  try { data = JSON.parse(parts[1] || '{}'); } catch (_) { /* 非 eapi 请求 */ }
  const call = { path, data };
  calls.push(call);
  const body = await handler(call);
  return {
    ok: true,
    status: 200,
    headers: { getSetCookie: () => [] },
    json: async () => body,
  };
};

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

const seedAccount = (userId) => {
  const account = { id: String(userId), name: 'user' + userId, imageUrl: '' };
  const cookies = { MUSIC_U: 'token-' + userId, __csrf: 'csrf-' + userId };
  accounts.upsert('netease', { ...account, credential: { cookies, account } });
  applyActiveNeteaseSession();
};

let epochSeq = 5000;
const reset = (userId = '100') => {
  storage.clear();
  files.clear();
  invalidated.length = 0;
  calls.length = 0;
  accounts.clear('netease');
  credSet('p:netease:sessionEpoch', ++epochSeq);
  seedAccount('100');
  seedAccount('200');
  switchAccount(userId);
  invalidated.length = 0;
  calls.length = 0;
};

// 生成云盘红心回退测试环境；options 可覆盖单步响应/行为。
function fixture(options = {}) {
  const env = {
    present: Boolean(options.present),
    target: null,
    readsAfterWrite: 0,
    wrote: false,
    detailCalls: 0,
    writes: [],
    paths: () => calls.map((c) => c.path),
  };
  handler = async (call) => {
    if (options.onCall) {
      const result = await options.onCall(call, env);
      if (result !== undefined) return result;
    }
    if (call.path === '/api/radio/like') {
      if (options.onRadioLike) {
        const result = await options.onRadioLike(call, env);
        if (result !== undefined) return result;
      }
      return { code: options.radioCode ?? 400 };
    }
    if (call.path === '/api/v1/cloud/get/byids') {
      if (options.onCloud) {
        const result = await options.onCloud(call, env);
        if (result !== undefined) return result;
      }
      return options.cloudReply ?? { code: 200, data: [{ songId: 765 }] };
    }
    if (call.path === '/api/user/playlist') {
      if (options.onUserPlaylist) {
        const result = await options.onUserPlaylist(call, env);
        if (result !== undefined) return result;
      }
      return {
        playlist: [{ id: 555, name: '我喜欢的音乐', specialType: 5, creator: { userId: 100 } }],
        more: false,
      };
    }
    if (call.path === '/api/v6/playlist/detail') {
      env.detailCalls++;
      if (options.onDetail) {
        const result = await options.onDetail(call, env);
        if (result !== undefined) return result;
      }
      // 写后按配置模拟最终一致：延迟若干次回读才反映写入。
      if (env.wrote && env.target !== null && options.applyWrite !== false) {
        env.readsAfterWrite++;
        if (env.readsAfterWrite > (options.delayReads || 0)) {
          env.present = env.target;
          env.target = null;
        }
      }
      const base = options.playlist ? (typeof options.playlist === 'function' ? options.playlist(env) : options.playlist) : {
        id: 555,
        name: '我喜欢的音乐',
        specialType: 5,
        creator: { userId: 100 },
        trackIds: env.present ? [{ id: 765, at: 1700000000000 }] : [],
      };
      if (base && base.trackCount == null && Array.isArray(base.trackIds)) {
        return { code: 200, playlist: { ...base, trackCount: base.trackIds.length } };
      }
      return { code: 200, playlist: base };
    }
    if (call.path === '/api/playlist/manipulate/tracks') {
      env.writes.push([call.data.op, call.data.pid, call.data.trackIds, call.data.imme]);
      env.wrote = true;
      if (options.onWrite) {
        const result = await options.onWrite(call, env);
        if (result !== undefined) return result;
      }
      if (options.applyWrite !== false) {
        const target = call.data.op === 'add';
        if ((options.delayReads || 0) > 0) env.target = target;
        else env.present = target;
      }
      return { code: 200 };
    }
    if (call.path === '/api/song/like/get') {
      return { code: 200, ids: env.present ? [765] : [] };
    }
    return { code: 200 };
  };
  return env;
}

const setLikedCache = () => {
  storage.set('p:netease:likedIds', ['888']);
  storage.set('p:netease:likedAt', 1700000000000);
};

const assertCacheCleared = () => {
  assert.equal(storage.get('p:netease:likedIds'), undefined, 'likedIds 应清空');
  assert.equal(storage.get('p:netease:likedAt'), undefined, 'likedAt 应清空');
  assert.ok(invalidated.includes('library/tracks'), '应失效 library/tracks');
  assert.ok(invalidated.includes('library'), '应失效 library');
};

const assertPlaylistCacheInvalidated = (pid = '555') => {
  assert.ok(invalidated.includes(`playlist/${pid}`), '应失效 playlist/' + pid);
  assert.ok(invalidated.includes('library/playlists'), '应失效 library/playlists');
};

function runCase(name, fn) {
  test(name, async () => {
    await fn();
  });
}

await runCase('云盘曲业务 400 回退喜欢歌单：add/del 单曲写入、读回确认并清缓存', async () => {
  reset('100');
  const env = fixture();
  setLikedCache();
  await like({ id: '765', on: true });
  assert.deepEqual(env.writes, [['add', '555', '["765"]', 'true']]);
  assert.equal(storage.get('p:netease:likedIds'), undefined);
  assert.equal(storage.get('p:netease:likedAt'), undefined);
  assertCacheCleared();
  assertPlaylistCacheInvalidated();
  assert.ok(env.paths().includes('/api/user/playlist'), '应取得当前账号喜欢歌单 ID');
  const detailCountAfterAdd = env.detailCalls;
  assert.equal(detailCountAfterAdd, 2, '写前校验 + 写后读回');

  // 已处于目标状态时不重复写。
  setLikedCache();
  await like({ id: '765', on: true });
  assert.deepEqual(env.writes, [['add', '555', '["765"]', 'true']]);
  assertCacheCleared();

  // on=false：歌单详情包含目标曲，del 后读回确认移出。
  setLikedCache();
  await like({ id: '765', on: false });
  assert.deepEqual(env.writes, [
    ['add', '555', '["765"]', 'true'],
    ['del', '555', '["765"]', 'true'],
  ]);
  assert.equal(env.present, false);
  assertCacheCleared();
});

await runCase('正常红心成功路径只发原 /api/radio/like 请求', async () => {
  reset('100');
  const env = fixture({ radioCode: 200 });
  setLikedCache();
  await like({ id: '765', on: true });
  assert.deepEqual(env.paths(), ['/api/radio/like']);
  assert.equal(env.writes.length, 0);
  assertCacheCleared();
});

await runCase('非云盘曲业务 400 原样抛出，不触碰歌单', async () => {
  reset('100');
  const env = fixture({ cloudReply: { code: 200, data: [] } });
  await assert.rejects(
    () => like({ id: '765', on: true }),
    (e) => e.code === 'failed' && e.upstreamCode === 400 && /400/.test(e.message),
  );
  assert.deepEqual(env.paths(), ['/api/radio/like', '/api/v1/cloud/get/byids']);
  assert.equal(env.writes.length, 0);
});

await runCase('非 400 业务错误保持原样，不回退歌单', async () => {
  for (const code of [301, 405, 500, -462]) {
    reset('100');
    const env = fixture({ radioCode: code });
    await assert.rejects(
      () => like({ id: '765', on: true }),
      (e) => e.code === (code === 301 ? 'signIn' : 'failed'),
    );
    assert.deepEqual(env.paths(), ['/api/radio/like'], `code=${code} 不应回退`);
    assert.equal(env.writes.length, 0);
  }
});

await runCase('云盘确认失败（空/非本曲）拒绝写入并抛原错误', async () => {
  for (const cloudReply of [
    { code: 200, data: [] },
    { code: 200, data: [{ songId: 999 }] },
    { code: 200 },
  ]) {
    reset('100');
    const env = fixture({ cloudReply });
    await assert.rejects(
      () => like({ id: '765', on: true }),
      (e) => e.upstreamCode === 400,
    );
    assert.equal(env.writes.length, 0);
    assert.equal(env.detailCalls, 0, '确认非本曲后不应读取歌单');
  }
});

await runCase('非本人喜欢歌单/非 specialType 5/trackIds 不完整均拒绝写入', async () => {
  const playlists = [
    { id: 555, specialType: 5, creator: { userId: 200 }, trackIds: [] }, // owner 不符
    { id: 555, specialType: 5, userId: 200, creator: { userId: 100 }, trackIds: [] }, // userId 不符
    { id: 555, specialType: 0, creator: { userId: 100 }, trackIds: [] }, // 非喜欢歌单
    { id: 555, specialType: 5, creator: { userId: 100 }, trackIds: [{ id: 1 }], trackCount: 2 }, // trackIds 不完整
    { id: 999, specialType: 5, creator: { userId: 100 }, trackIds: [] }, // 歌单 ID 不符
  ];
  for (const playlist of playlists) {
    reset('100');
    const env = fixture({ playlist });
    await assert.rejects(() => like({ id: '765', on: true }));
    assert.equal(env.writes.length, 0, JSON.stringify(playlist));
  }
});

await runCase('找不到喜欢歌单 ID 时拒绝写入并抛原 400', async () => {
  reset('100');
  const env = fixture({
    onUserPlaylist: () => ({ code: 200, playlist: [], more: false }),
  });
  await assert.rejects(
    () => like({ id: '765', on: true }),
    (e) => e.upstreamCode === 400,
  );
  assert.equal(env.writes.length, 0);
  assert.equal(env.detailCalls, 0);
});

await runCase('写后读回始终不一致：只写一次、退避后再确认并明确报错', async () => {
  reset('100');
  const env = fixture({ applyWrite: false });
  setLikedCache();
  const started = Date.now();
  await assert.rejects(
    () => like({ id: '765', on: true }),
    (e) => e.code === 'failed' && /未能确认歌单更新/.test(e.message),
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1000, '应等待退避后再回读，实际 ' + elapsed + 'ms');
  assert.equal(env.writes.length, 1, '不得重复写入');
  assert.equal(env.detailCalls, 3, '写前校验 + 立即回读 + 退避后回读');
  // 写入请求已经成功，远端可能已生效：确认失败也必须让喜欢/歌单/宿主缓存失效。
  assertCacheCleared();
  assertPlaylistCacheInvalidated();
});

await runCase('写后短时间未一致但退避后一致：回读确认成功并清缓存', async () => {
  reset('100');
  const env = fixture({ delayReads: 1 });
  setLikedCache();
  await like({ id: '765', on: true });
  assert.equal(env.writes.length, 1);
  assert.equal(env.detailCalls, 3, '写前校验 + 立即回读 + 退避后回读');
  assert.equal(env.present, true);
  assertCacheCleared();
});

await runCase('切号发生在云盘确认在途：不写旧账号歌单、不污染新账号缓存', async () => {
  reset('100');
  const env = fixture({
    onCloud: () => {
      switchAccount('200');
      setLikedCache();
      return { code: 200, data: [{ songId: 765 }] };
    },
  });
  await assert.rejects(() => like({ id: '765', on: true }), (e) => e.code === 'signIn');
  assert.equal(env.writes.length, 0);
  assert.equal(env.detailCalls, 0);
  assert.deepEqual(storage.get('p:netease:likedIds'), ['888']);
  assert.equal(storage.get('p:netease:likedAt'), 1700000000000);
});

await runCase('切号发生在歌单详情在途（写前）：不写旧账号歌单、不污染新账号缓存', async () => {
  reset('100');
  const env = fixture({
    onDetail: () => {
      switchAccount('200');
      setLikedCache();
      return {
        code: 200,
        playlist: { id: 555, specialType: 5, creator: { userId: 100 }, trackIds: [] },
      };
    },
  });
  await assert.rejects(() => like({ id: '765', on: true }), (e) => e.code === 'signIn');
  assert.equal(env.writes.length, 0);
  assert.deepEqual(storage.get('p:netease:likedIds'), ['888']);
  assert.equal(storage.get('p:netease:likedAt'), 1700000000000);
});

await runCase('切号发生在写入在途：写入后停止回读并报错，不污染新账号缓存', async () => {
  reset('100');
  const env = fixture({
    onWrite: () => {
      switchAccount('200');
      setLikedCache();
      return { code: 200 };
    },
  });
  await assert.rejects(() => like({ id: '765', on: true }), (e) => e.code === 'signIn');
  assert.equal(env.writes.length, 1, '已发出的写入无法撤回');
  assert.equal(env.detailCalls, 1, '写后切号不应再回读旧账号歌单');
  assert.deepEqual(storage.get('p:netease:likedIds'), ['888']);
  assert.equal(storage.get('p:netease:likedAt'), 1700000000000);
});

await runCase('切号发生在写入后回读在途：报错且不污染新账号缓存', async () => {
  reset('100');
  const env = fixture({
    onDetail: (call, e) => {
      if (!e.wrote) return undefined;
      switchAccount('200');
      setLikedCache();
      return {
        code: 200,
        playlist: { id: 555, specialType: 5, creator: { userId: 100 }, trackIds: [{ id: 765 }] },
      };
    },
  });
  await assert.rejects(() => like({ id: '765', on: true }), (e) => e.code === 'signIn');
  assert.equal(env.writes.length, 1);
  assert.equal(env.detailCalls, 2, '写前校验 + 写后回读');
  assert.deepEqual(storage.get('p:netease:likedIds'), ['888']);
  assert.equal(storage.get('p:netease:likedAt'), 1700000000000);
});

await runCase('写成功后回读抛出网络异常：缓存仍失效且下一次重试可成功', async () => {
  reset('100');
  let failReadback = true;
  const env = fixture({
    onDetail: (call, e) => {
      if (e.wrote && failReadback) {
        failReadback = false;
        throw new Error('readback network down');
      }
      return undefined;
    },
  });
  setLikedCache();
  await assert.rejects(
    () => like({ id: '765', on: true }),
    (e) => e.code === 'failed' && e.retryable === true,
  );
  assert.equal(env.writes.length, 1);
  assertCacheCleared();
  assertPlaylistCacheInvalidated();

  // 下一次重试不受上次失败影响：可继续写入并确认。
  setLikedCache();
  await like({ id: '765', on: false });
  assert.equal(env.writes.length, 2);
  assert.deepEqual(env.writes[1], ['del', '555', '["765"]', 'true']);
  assert.equal(env.present, false);
  assertCacheCleared();
  assertPlaylistCacheInvalidated();
});

await runCase('写后 1200ms 退避等待期间切号：不再回读旧账号、不污染新账号缓存', async () => {
  reset('100');
  let scheduled = false;
  const env = fixture({
    onDetail: (call, e) => {
      if (e.wrote && !scheduled) {
        scheduled = true;
        setTimeout(() => {
          switchAccount('200');
          setLikedCache();
        }, 30);
        // 立即回读返回旧状态，触发退避等待。
        return {
          code: 200,
          playlist: { id: 555, specialType: 5, creator: { userId: 100 }, trackIds: [] },
        };
      }
      return undefined;
    },
  });
  const started = Date.now();
  await assert.rejects(() => like({ id: '765', on: true }), (e) => e.code === 'signIn');
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1000, '应经历退避等待，实际 ' + elapsed + 'ms');
  assert.equal(env.writes.length, 1);
  assert.equal(env.detailCalls, 2, '写前校验 + 立即回读；切号后不应再回读');
  assert.deepEqual(storage.get('p:netease:likedIds'), ['888']);
  assert.equal(storage.get('p:netease:likedAt'), 1700000000000);
});

await runCase('云盘回退写入与歌单增删共用同一串行队列', async () => {
  reset('100');
  const gate = deferred();
  let firstWriteStarted = false;
  const env = fixture({
    onWrite: async (call) => {
      if (!firstWriteStarted && call.data.trackIds === '["765"]') {
        firstWriteStarted = true;
        await gate.promise;
      }
      return undefined;
    },
  });
  const likePromise = like({ id: '765', on: true });
  for (let i = 0; i < 100 && !firstWriteStarted; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(firstWriteStarted, true, '云盘回退写入应已开始');
  const addPromise = addToPlaylist({ id: '555', trackIds: ['999'] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.writes.length, 1, '同一 orderKey 的第二个写入必须排队等待');
  gate.resolve();
  await Promise.all([likePromise, addPromise]);
  const writes = calls.filter((c) => c.path === '/api/playlist/manipulate/tracks')
    .map((c) => [c.data.op, c.data.pid, c.data.trackIds, c.data.imme]);
  assert.deepEqual(writes, [
    ['add', '555', '["765"]', 'true'],
    ['add', '555', '["999"]', 'true'],
  ]);
});
