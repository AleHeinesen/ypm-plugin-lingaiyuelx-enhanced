// 专辑列表分页 + 热门评论分页加载下一页回归测试（全部 mock，不访问网络）。
// 运行：node --test tests/albums-comments-chorus.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as netease from '../providers/netease/api.js';
import * as qq from '../providers/qq/api.js';
import * as neteaseModels from '../providers/netease/models.js';
import * as qqModels from '../providers/qq/models.js';

const storage = new Map();
const files = new Map();
const toasts = [];
const calls = [];
let handler = async () => ({});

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
  cache: { invalidate: () => {} },
  crypto: {
    md5: (text) => 'md5:' + String(text).length,
    aesEcbEncrypt: (_key, text) => Buffer.from(text, 'utf8').toString('base64url'),
  },
  ui: { toast: (text) => toasts.push(String(text)) },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  if (u.includes('y.qq.com')) {
    const body = JSON.parse(options.body || '{}');
    const call = {
      channel: 'qq',
      module: body.req_0?.module,
      method: body.req_0?.method,
      param: body.req_0?.param,
    };
    calls.push(call);
    const response = await handler(call);
    return {
      ok: true,
      status: 200,
      headers: { getSetCookie: () => [] },
      json: async () => response,
    };
  }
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

let root;
try {
  root = await import('../index.js');
} catch (e) {
  console.error('导入 index.js 失败：', e);
  process.exit(1);
}

let failed = false;
async function runCase(name, fn) {
  test(name, async () => {
    try { await fn(); } catch (e) { failed = true; throw e; }
  });
}

const cgiOk = (data) => ({ code: 0, req_0: { code: 0, data } });
const qqRoute = async (call) => cgiOk({});
const neteaseRoute = async () => ({ code: 200 });
const reset = (route = neteaseRoute) => {
  storage.clear();
  files.clear();
  toasts.length = 0;
  calls.length = 0;
  qqModels.songCache.clear();
  handler = route;
};
const neteaseCall = (path) => calls.filter((c) => c.channel === 'netease' && c.path === path).at(-1);
const qqCalls = (method) => calls.filter((c) => c.channel === 'qq' && c.method === method);

const album = (id, extra = {}) => ({
  id,
  name: `专辑${id}`,
  picUrl: `https://img.example/${id}.jpg`,
  picId: id,
  type: 'album',
  size: 10,
  publishTime: 1700000000000,
  description: `简介${id}`,
  artists: [{ id: 7, name: '歌手A' }],
  ...extra,
});
const artistMain = {
  artist: { id: 7, name: '歌手A', picUrl: 'https://img.example/artist.jpg', briefDesc: '歌手简介' },
  hotSongs: [],
};
const albumsPage = (offset, ids, total, extra = {}) => ({
  hotAlbums: ids.map((id) => album(id)),
  total,
  more: offset + ids.length < total,
  ...extra,
});
const range = (start, count) => Array.from({ length: count }, (_, i) => start + i);

runCase('网易云歌手专辑：250 张翻 3 页，字段与简介保留', async () => {
  reset(async (call) => {
    if (call.path === '/api/v1/artist/7') return artistMain;
    if (call.path === '/api/discovery/simiArtist') return { artists: [] };
    if (call.path === '/api/artist/albums/7') {
      const { offset, limit } = call.data;
      assert.equal(limit, 100);
      if (offset === 0) return albumsPage(0, range(1, 100), 250);
      if (offset === 100) return albumsPage(100, range(101, 100), 250);
      if (offset === 200) return albumsPage(200, range(201, 50), 250);
    }
    assert.fail(`意外请求 ${call.path}`);
  });
  const result = await netease.artist({ id: '7' });
  assert.equal(result.albums.length, 250);
  assert.deepEqual(result.albums.map((a) => a.id), range(1, 250).map(String));
  assert.equal(result.albums[0].name, '专辑1');
  assert.equal(result.albums[0].description, '简介1');
  assert.equal(result.albums[0].imageUrl, 'https://img.example/1.jpg');
  assert.equal(result.albums[0].artists[0].name, '歌手A');
  assert.equal(result.artist.description, '歌手简介');
  const offsets = calls
    .filter((c) => c.path === '/api/artist/albums/7')
    .map((c) => c.data.offset);
  assert.deepEqual(offsets, [0, 100, 200]);
});

runCase('网易云歌手专辑：封顶 500 张、重复页/空页/报错均早停', async () => {
  reset(async (call) => {
    if (call.path === '/api/v1/artist/8') return { artist: { id: 8, name: '歌手B' }, hotSongs: [] };
    if (call.path === '/api/discovery/simiArtist') return { artists: [] };
    if (call.path === '/api/artist/albums/8') {
      const { offset } = call.data;
      return albumsPage(offset, range(offset + 1, 100), 900);
    }
    return { code: 200 };
  });
  const capped = await netease.artist({ id: '8' });
  assert.equal(capped.albums.length, 500);
  assert.deepEqual(
    calls.filter((c) => c.path === '/api/artist/albums/8').map((c) => c.data.offset),
    [0, 100, 200, 300, 400],
  );

  // 重复页：第二页只有重复 id，不应继续请求第三页。
  reset(async (call) => {
    if (call.path === '/api/v1/artist/9') return { artist: { id: 9, name: '歌手C' }, hotSongs: [] };
    if (call.path === '/api/discovery/simiArtist') return { artists: [] };
    if (call.path === '/api/artist/albums/9') {
      const { offset } = call.data;
      return albumsPage(offset, offset === 0 ? range(1, 100) : range(1, 100), 300);
    }
    return { code: 200 };
  });
  const dup = await netease.artist({ id: '9' });
  assert.equal(dup.albums.length, 100);
  assert.equal(calls.filter((c) => c.path === '/api/artist/albums/9').length, 2);

  // 空页停止；报错保留已拿到的第一页。
  reset(async (call) => {
    if (call.path === '/api/v1/artist/10') return { artist: { id: 10, name: '歌手D' }, hotSongs: [] };
    if (call.path === '/api/discovery/simiArtist') return { artists: [] };
    if (call.path === '/api/artist/albums/10') {
      if (call.data.offset === 0) return albumsPage(0, range(1, 100), 300);
      return { hotAlbums: [], more: true, total: 300 };
    }
    return { code: 200 };
  });
  const emptyPage = await netease.artist({ id: '10' });
  assert.equal(emptyPage.albums.length, 100);
  assert.equal(calls.filter((c) => c.path === '/api/artist/albums/10').length, 2);

  reset(async (call) => {
    if (call.path === '/api/v1/artist/11') return { artist: { id: 11, name: '歌手E' }, hotSongs: [] };
    if (call.path === '/api/discovery/simiArtist') return { artists: [] };
    if (call.path === '/api/artist/albums/11') {
      if (call.data.offset === 0) return albumsPage(0, range(1, 100), 300);
      return { code: 500, message: 'boom' };
    }
    return { code: 200 };
  });
  const partial = await netease.artist({ id: '11' });
  assert.equal(partial.albums.length, 100);

  // 不足页：首页只返回 40 张，下一页 offset 必须按实际返回数推进。
  reset(async (call) => {
    if (call.path === '/api/v1/artist/12') return { artist: { id: 12, name: '歌手F' }, hotSongs: [] };
    if (call.path === '/api/discovery/simiArtist') return { artists: [] };
    if (call.path === '/api/artist/albums/12') {
      if (call.data.offset === 0) return albumsPage(0, range(1, 40), 70);
      if (call.data.offset === 40) return albumsPage(40, range(41, 30), 70);
    }
    assert.fail(`意外请求 ${call.path} offset=${call.data?.offset}`);
  });
  const shortPages = await netease.artist({ id: '12' });
  assert.equal(shortPages.albums.length, 70);
  assert.deepEqual(
    calls.filter((c) => c.path === '/api/artist/albums/12').map((c) => c.data.offset),
    [0, 40],
  );
});

const qqAlbum = (id) => ({
  albumMid: `mid${id}`,
  albumName: `QQ专辑${id}`,
  totalNum: 5,
  publishDate: '2024-01-01',
  desc: `QQ简介${id}`,
  singer_list: [{ mid: 'singer1', name: '歌手A' }],
});

runCase('QQ 歌手专辑：250 张翻页并保留字段/简介', async () => {
  reset(async (call) => {
    if (call.method === 'GetSingerDetail') {
      return cgiOk({ singer_list: [{ basic_info: { mid: 'art1', name: '歌手A' }, ex_info: { desc: 'QQ歌手简介' } }] });
    }
    if (call.method === 'GetSingerSongList') return cgiOk({ songList: [] });
    if (call.method === 'GetAlbumList') {
      const { begin, number } = call.param;
      assert.equal(number, 100);
      const count = begin === 200 ? 50 : 100;
      return cgiOk({
        albumList: range(begin + 1, count).map(qqAlbum),
        total: 250,
      });
    }
    return cgiOk({});
  });
  const result = await qq.artist({ id: 'art1' });
  assert.equal(result.albums.length, 250);
  assert.deepEqual(result.albums.map((a) => a.id), range(1, 250).map((x) => `mid${x}`));
  assert.equal(result.albums[0].name, 'QQ专辑1');
  assert.equal(result.albums[0].description, 'QQ简介1');
  assert.equal(result.albums[0].trackCount, 5);
  assert.equal(result.artist.description, 'QQ歌手简介');
  assert.deepEqual(qqCalls('GetAlbumList').map((c) => c.param.begin), [0, 100, 200]);
});

runCase('QQ 歌手专辑：封顶 500 张，重复页/失败不无限翻页', async () => {
  reset(async (call) => {
    if (call.method === 'GetSingerDetail') return cgiOk({ singer_list: [{ basic_info: { mid: 'art2', name: '歌手B' } }] });
    if (call.method === 'GetSingerSongList') return cgiOk({ songList: [] });
    if (call.method === 'GetAlbumList') {
      const { begin } = call.param;
      return cgiOk({ albumList: range(begin + 1, 100).map(qqAlbum), totalNum: 900 });
    }
    return cgiOk({});
  });
  const capped = await qq.artist({ id: 'art2' });
  assert.equal(capped.albums.length, 500);
  assert.deepEqual(qqCalls('GetAlbumList').map((c) => c.param.begin), [0, 100, 200, 300, 400]);

  reset(async (call) => {
    if (call.method === 'GetSingerDetail') return cgiOk({ singer_list: [{ basic_info: { mid: 'art3', name: '歌手C' } }] });
    if (call.method === 'GetSingerSongList') return cgiOk({ songList: [] });
    if (call.method === 'GetAlbumList') {
      return cgiOk({ albumList: range(1, 100).map(qqAlbum), totalNum: 300 });
    }
    return cgiOk({});
  });
  const dup = await qq.artist({ id: 'art3' });
  assert.equal(dup.albums.length, 100);
  assert.equal(qqCalls('GetAlbumList').length, 2);

  reset(async (call) => {
    if (call.method === 'GetSingerDetail') return cgiOk({ singer_list: [{ basic_info: { mid: 'art4', name: '歌手D' } }] });
    if (call.method === 'GetSingerSongList') return cgiOk({ songList: [] });
    if (call.method === 'GetAlbumList') {
      if (call.param.begin === 0) return cgiOk({ albumList: range(1, 100).map(qqAlbum), totalNum: 300 });
      return { code: 500, req_0: { code: 500, data: {} } };
    }
    return cgiOk({});
  });
  const partial = await qq.artist({ id: 'art4' });
  assert.equal(partial.albums.length, 100);
});

const neteaseComment = (id, extra = {}) => ({
  commentId: id,
  content: `评论${id}`,
  user: { userId: id, nickname: `用户${id}`, avatarUrl: 'https://img.example/u.jpg' },
  time: 1700000000000 + id,
  likedCount: 3,
  liked: false,
  beReplied: [{ beRepliedCommentId: id - 1, user: { nickname: `用户${id - 1}` }, content: `评论${id - 1}` }],
  ...extra,
});

const neteaseCommentIds = (start, count = 20) => Array.from({ length: count }, (_, i) => start + i);
const neteaseCommentsPage = (ids, { total = 1969751, hasMore = true, cursor = '' } = {}) => ({
  data: {
    comments: ids.map((id) => neteaseComment(id)),
    totalCount: total,
    hasMore,
    cursor,
    sortType: 2,
  },
});

// 按真实接口行为模拟：pageNo=1 才忽略 cursor；pageNo>1 必须带上一页 cursor，否则 400。
const neteaseCommentRoute = (call) => {
  if (call.path !== '/api/v2/resource/comments') return { code: 200 };
  const { pageNo, sortType, cursor } = call.data;
  const page = Number(pageNo) || 1;
  if (page > 1 && !cursor) return { code: 400, message: '参数错误' };
  if (sortType === 2) {
    if (page === 1) return neteaseCommentsPage(neteaseCommentIds(100), { cursor: 'normalHot#20', hasMore: true });
    if (cursor === 'normalHot#20') return neteaseCommentsPage(neteaseCommentIds(200), { cursor: 'normalHot#40', hasMore: true });
    if (cursor === 'normalHot#40') return neteaseCommentsPage(neteaseCommentIds(300), { cursor: 'normalHot#110', hasMore: true });
    if (cursor === 'normalHot#110') return neteaseCommentsPage(neteaseCommentIds(400), { cursor: 'normalHot#130', hasMore: false });
    return { code: 400, message: '参数错误' };
  }
  if (page === 1) return neteaseCommentsPage(neteaseCommentIds(500), { cursor: '1700000000020', hasMore: true });
  if (cursor === '1700000000020') return neteaseCommentsPage(neteaseCommentIds(520), { cursor: '1700000000010', hasMore: true });
  if (cursor === '1700000000010') return neteaseCommentsPage(neteaseCommentIds(540), { cursor: '1700000000000', hasMore: false });
  return { code: 400, message: '参数错误' };
};

runCase("NetEase keeps comments, previews and quotes in the requested thread across sorts and pages", async () => {
  const plugin = root;
  for (const [method, threadId, other] of [
    ["comments", "R_SO_4_42", "R_AL_3_42"],
    ["albumComments", "R_AL_3_42", "R_SO_4_42"],
  ]) {
    for (const sort of ["recommend", "hot", "new"]) {
      const foreign = { commentId: 91, threadId: "R_SO_4_123", content: "foreign" };
      reset(({ data }) => {
        assert.equal(data.threadId, threadId);
        if (data.pageNo === 1) return { code: 200, data: {
          comments: [
            foreign,
            { ...foreign, threadId: other },
            { commentId: 10, threadId, content: "local", beReplied: [foreign],
              showFloorComment: { comments: [foreign, { commentId: 11, content: "preview" }] } },
            { commentId: 12, content: "legacy", beReplied: [{ content: "quote" }] },
          ],
          totalCount: 120, hasMore: true, cursor: "next",
        } };
        assert.equal(data.cursor, "next");
        return { code: 200, data: {
          comments: [foreign, { commentId: 20, threadId, content: "second" }], hasMore: false,
        } };
      });
      const first = await plugin[method]({ id: "netease:42", sort });
      assert.deepEqual(Array.from(first.comments, c => c.id), ["10", "12"]);
      assert.equal(first.total, 120);
      assert.equal(first.comments[0].replyTo, undefined);
      assert.deepEqual(Array.from(first.comments[0].replies, c => c.id), ["11"]);
      assert.equal(first.comments[1].replyTo.text, "quote");
      const next = await plugin[method]({ id: "netease:42", sort, offset: 2, cursor: first.cursor });
      assert.deepEqual(Array.from(next.comments, c => c.id), ["20"]);
      assert.equal(next.more, false);
    }
  }
});

runCase("NetEase skips a foreign-only page without looping on a repeated cursor", async () => {
  const plugin = root;
  let requests = 0;
  reset(({ data }) => {
    requests++;
    assert.ok(requests <= 3);
    const threadId = data.pageNo === 2 ? data.threadId : "R_SO_4_123";
    return { code: 200, data: {
      comments: [{ threadId, commentId: data.pageNo }], totalCount: 90,
      hasMore: true, cursor: data.pageNo === 1 ? "c1" : "c2",
    } };
  });
  const first = await plugin.comments({ id: "netease:42", sort: "recommend" });
  assert.deepEqual(Array.from(first.comments, c => c.id), ["2"]);
  assert.equal(first.cursor, "3:c2");
  const last = await plugin.comments({ id: "netease:42", sort: "recommend", offset: 1, cursor: first.cursor });
  assert.equal(last.comments.length, 0);
  assert.equal(last.more, false);
  assert.equal(requests, 3);
});

runCase("NetEase floor replies belong to the requested song or album and parent", async () => {
  const plugin = root;
  for (const [method, threadId] of [["commentReplies", "R_SO_4_42"], ["albumCommentReplies", "R_AL_3_42"]]) {
    reset(({ data, path }) => {
      assert.equal(path, "/api/resource/comment/floor/get");
      assert.equal(data.threadId, threadId);
      assert.equal(String(data.parentCommentId), "10");
      return { code: 200, data: { comments: [
        { commentId: 12, threadId: "R_SO_4_333", parentCommentId: 10 },
        { commentId: 13, threadId, parentCommentId: 90 },
        { commentId: 14, parentCommentId: 10 },
        { commentId: 15, threadId },
      ] } };
    });
    const result = await plugin[method]({ id: "netease:42", commentId: "10" });
    assert.deepEqual(Array.from(result.comments, c => c.id), ["14", "15"]);
  }
});

runCase('网易云评论：真实 cursor 形态、热门/最新 offset 多页、cursor 兼容与字段', async () => {
  reset(neteaseCommentRoute);

  // index 默认 sort = hot，默认走 sortType=2，首页带真实字段。
  const first = await root.comments({ id: '1001' });
  assert.equal(first.comments.length, 20);
  const firstCall = neteaseCall('/api/v2/resource/comments');
  assert.equal(firstCall.data.sortType, 2);
  assert.equal(firstCall.data.pageNo, 1);
  assert.equal(firstCall.data.pageSize, 20);
  assert.equal(firstCall.data.threadId, 'R_SO_4_1001');
  assert.equal(firstCall.data.cursor, undefined);
  assert.equal(first.total, 1969751);
  assert.equal(first.more, true);
  assert.equal(first.cursor, '2:normalHot#20');
  assert.deepEqual(first.sorts, ['recommend', 'hot', 'new']);

  const c = first.comments[0];
  assert.equal(c.id, '100');
  assert.equal(c.text, '评论100');
  assert.equal(c.user.name, '用户100');
  assert.equal(c.likes, 3);
  assert.equal(c.replyTo.id, '99');
  assert.equal(c.replyTo.user.name, '用户99');
  assert.equal(c.replyCount, 0);
  assert.equal(c.location, '');
  assert.equal('replies' in c, false);

  // 宿主只传 offset：热门第二页必须带上一页服务端 cursor，pageNo>1。
  calls.length = 0;
  const hot2 = await netease.comments({ id: '1001', sort: 'hot', offset: 20 });
  let last = neteaseCall('/api/v2/resource/comments');
  assert.equal(last.data.pageNo, 2);
  assert.equal(last.data.sortType, 2);
  assert.equal(last.data.cursor, 'normalHot#20');
  assert.equal(hot2.comments[0].id, '200');
  assert.equal(hot2.cursor, '3:normalHot#40');

  // 热门服务端 cursor 会跳号（#40 -> #110），必须继续链式使用响应返回的 cursor。
  const hot3 = await netease.comments({ id: '1001', sort: 'hot', offset: 40 });
  last = neteaseCall('/api/v2/resource/comments');
  assert.equal(last.data.pageNo, 3);
  assert.equal(last.data.cursor, 'normalHot#40');
  assert.equal(hot3.comments[0].id, '300');
  assert.equal(hot3.more, true);
  assert.equal(hot3.cursor, '4:normalHot#110');
  const hot4 = await netease.comments({ id: '1001', sort: 'hot', offset: 60 });
  last = neteaseCall('/api/v2/resource/comments');
  assert.equal(last.data.pageNo, 4);
  assert.equal(last.data.cursor, 'normalHot#110');
  assert.equal(hot4.comments[0].id, '400');
  assert.equal(hot4.more, false);

  // cursor 兼容：显式传回 encoded cursor 仍能从对应页续翻。
  calls.length = 0;
  const hotCursor = await netease.comments({ id: '1001', sort: 'hot', cursor: first.cursor });
  last = neteaseCall('/api/v2/resource/comments');
  assert.equal(last.data.pageNo, 2);
  assert.equal(last.data.sortType, 2);
  assert.equal(last.data.cursor, 'normalHot#20');
  assert.equal(hotCursor.comments[0].id, '200');
  assert.equal(hotCursor.cursor, '3:normalHot#40');

  // Recommend uses its own sort type.
  calls.length = 0;
  await netease.comments({ id: '1001', sort: 'recommend' });
  assert.equal(neteaseCall('/api/v2/resource/comments').data.sortType, 99);

  // 最新第一页不带 cursor，返回时间戳 cursor。
  calls.length = 0;
  const newFirst = await netease.comments({ id: '1001', sort: 'new' });
  assert.equal(newFirst.comments[0].id, '500');
  assert.equal(newFirst.more, true);
  assert.equal(newFirst.cursor, '2:1700000000020');
  last = neteaseCall('/api/v2/resource/comments');
  assert.equal(last.data.sortType, 3);
  assert.equal(last.data.pageNo, 1);
  assert.equal(last.data.cursor, undefined);

  // 最新按 offset 续页：pageNo 递增，cursor 用上一页返回的时间戳。
  const newSecond = await netease.comments({ id: '1001', sort: 'new', offset: 20 });
  last = neteaseCall('/api/v2/resource/comments');
  assert.equal(last.data.sortType, 3);
  assert.equal(last.data.pageNo, 2);
  assert.equal(last.data.cursor, '1700000000020');
  assert.equal(newSecond.comments[0].id, '520');
  assert.equal(newSecond.cursor, '3:1700000000010');

  const newThird = await netease.comments({ id: '1001', sort: 'new', offset: 40 });
  last = neteaseCall('/api/v2/resource/comments');
  assert.equal(last.data.pageNo, 3);
  assert.equal(last.data.cursor, '1700000000010');
  assert.equal(newThird.comments[0].id, '540');
  assert.equal(newThird.more, false);
  assert.equal(newThird.cursor, '');

  // 最新显式 cursor 兼容。
  calls.length = 0;
  const newExplicit = await netease.comments({ id: '1001', sort: 'new', cursor: '2:1700000000020' });
  last = neteaseCall('/api/v2/resource/comments');
  assert.equal(last.data.pageNo, 2);
  assert.equal(last.data.cursor, '1700000000020');
  assert.equal(newExplicit.comments[0].id, '520');
});

runCase('网易云评论：冷缓存 offset 重放、空页/失效 cursor 终止、错误语义明确', async () => {
  reset(async (call) => {
    if (call.path !== '/api/v2/resource/comments') return { code: 200 };
    const { threadId, pageNo, sortType, cursor } = call.data;
    const page = Number(pageNo) || 1;
    if (threadId === 'R_SO_4_301') return { code: 301, message: '需要登录' };
    if (threadId === 'R_SO_4_500') return { code: 500, message: 'boom' };
    if (page > 1 && !cursor) return { code: 400, message: '参数错误' };
    if (threadId === 'R_SO_4_900') {
      if (page === 1) return neteaseCommentsPage(neteaseCommentIds(900), { total: 40, cursor: 'c1', hasMore: true });
      if (cursor === 'c1') return neteaseCommentsPage(neteaseCommentIds(920), { total: 40, cursor: 'c2', hasMore: false });
      return { code: 400, message: '参数错误' };
    }
    if (threadId === 'R_SO_4_700') return neteaseCommentsPage([], { total: 0, cursor: '', hasMore: false });
    if (threadId === 'R_SO_4_800') {
      if (page === 1) return neteaseCommentsPage(neteaseCommentIds(800), { total: 21, cursor: 'next-empty', hasMore: true });
      return neteaseCommentsPage([], { total: 21, cursor: '0', hasMore: false });
    }
    if (threadId === 'R_SO_4_600') {
      if (page === 1) return neteaseCommentsPage(neteaseCommentIds(600), { total: 50, cursor: 'expired', hasMore: true });
      return { code: 400, message: '参数错误' };
    }
    if (threadId === 'R_SO_4_950') {
      if (page === 1) return neteaseCommentsPage(neteaseCommentIds(900), { total: 40, cursor: 'n1', hasMore: true });
      if (cursor === 'n1') return neteaseCommentsPage(neteaseCommentIds(920), { total: 40, cursor: 'n2', hasMore: false });
      return { code: 400, message: '参数错误' };
    }
    return neteaseCommentsPage(neteaseCommentIds(1), { total: 1, cursor: '', hasMore: false });
  });

  // 未登录/服务异常必须抛错，不能静默空页或永久加载。
  await assert.rejects(() => netease.comments({ id: '301' }), (e) => e.code === 'signIn');
  await assert.rejects(() => netease.comments({ id: '500' }), (e) => e.code === 'failed');

  // 空评论首页：more=false，cursor 为空。
  calls.length = 0;
  const empty = await netease.comments({ id: '700' });
  assert.equal(empty.comments.length, 0);
  assert.equal(empty.more, false);
  assert.equal(empty.cursor, '');
  assert.equal(calls.filter((c) => c.path === '/api/v2/resource/comments').length, 1);

  // 后续页返回空评论：立即结束，more=false。
  calls.length = 0;
  await netease.comments({ id: '800' });
  const emptyPage = await netease.comments({ id: '800', offset: 20 });
  assert.equal(emptyPage.comments.length, 0);
  assert.equal(emptyPage.more, false);
  assert.equal(emptyPage.total, 21);

  // 失效 cursor 返回 400：按空页终止，保留 total，不抛错卡住宿主。
  calls.length = 0;
  await netease.comments({ id: '600' });
  const stale = await netease.comments({ id: '600', offset: 20 });
  assert.equal(stale.comments.length, 0);
  assert.equal(stale.more, false);
  assert.equal(stale.cursor, '');
  assert.equal(stale.total, 50);

  // 缺服务端 cursor 的旧 cursor 不请求第 2 页，直接空页结束。
  calls.length = 0;
  const staleCursor = await netease.comments({ id: '600', cursor: '2:' });
  assert.equal(staleCursor.comments.length, 0);
  assert.equal(staleCursor.more, false);
  assert.equal(calls.filter((c) => c.path === '/api/v2/resource/comments').length, 0);

  // 冷缓存直接 offset=20：从第一页重放拿到 cursor，再请求第二页。
  calls.length = 0;
  const cold = await netease.comments({ id: '900', sort: 'new', offset: 20 });
  const coldCalls = calls.filter((c) => c.path === '/api/v2/resource/comments');
  assert.equal(coldCalls.length, 2);
  assert.equal(coldCalls[0].data.pageNo, 1);
  assert.equal(coldCalls[0].data.cursor, undefined);
  assert.equal(coldCalls[1].data.pageNo, 2);
  assert.equal(coldCalls[1].data.cursor, 'c1');
  assert.equal(cold.comments[0].id, '920');
  assert.equal(cold.more, false);

  // 宿主去重后 offset 变小（18 而不是 20）：直接取下一页，不应重复请求第一页造成循环。
  calls.length = 0;
  await netease.comments({ id: '950', sort: 'hot' });
  const dedup = await netease.comments({ id: '950', sort: 'hot', offset: 18 });
  const dedupCalls = calls.filter((c) => c.path === '/api/v2/resource/comments');
  assert.equal(dedupCalls.length, 2);
  assert.equal(dedupCalls[0].data.pageNo, 1);
  assert.equal(dedupCalls[1].data.pageNo, 2);
  assert.equal(dedupCalls[1].data.cursor, 'n1');
  assert.equal(dedup.comments[0].id, '920');
});

const qqComment = (id, extra = {}) => ({
  CmId: String(id),
  SeqNo: `seq${id}`,
  Content: `QQ评论${id}`,
  Nick: `QQ用户${id}`,
  EncryptUin: `uin${id}`,
  PubTime: 1700000000 + id,
  PraiseNum: 5,
  IsPraised: 0,
  Location: '上海',
  ReplyCnt: 2,
  SubComments: [
    {
      CmId: String(id * 10 + 1),
      Content: `QQ楼中楼${id}`,
      Nick: '回复者',
      PubTime: 1700000100 + id,
      PraiseNum: 1,
    },
  ],
  ...extra,
});
const qqCommentData = (rows, extra = {}) => ({
  CommentList: { Comments: rows, HasMore: 1, Total: 45 },
  TotalCmNum: 45,
  ...extra,
});

runCase('identical numeric QQ and NetEase IDs stay separate for songs, albums and replies', async () => {
  reset(call => {
    if (call.channel === 'netease') {
      return { code: 200, data: { comments: [neteaseComment(7, { threadId: call.data.threadId })] } };
    }
    return cgiOk(qqCommentData([qqComment(7, { SongId: 0, AlbumId: 0 })]));
  });
  for (const [list, floor, type, thread] of [
    ['comments', 'commentReplies', 1, 'R_SO_4_42'],
    ['albumComments', 'albumCommentReplies', 2, 'R_AL_3_42'],
  ]) {
    for (const [sort, method] of [['recommend', 'GetRecCommentList'], ['hot', 'GetHotCommentList'], ['new', 'GetNewCommentList']]) {
      const ne = await root[list]({ id: 'netease:42', sort });
      assert.equal(ne.comments[0].text, '评论7');
      assert.equal(calls.at(-1).data.threadId, thread);
      const page = await root[list]({ id: 'qq:42', sort });
      assert.equal(page.comments[0].text, 'QQ评论7');
      assert.equal(calls.at(-1).method, method);
      assert.equal(calls.at(-1).param.BizType, type);
      assert.equal(calls.at(-1).param.BizId, '42');
      await root[list]({ id: 'qq:42', sort, cursor: page.cursor, offset: 1 });
      assert.equal(calls.at(-1).param.LastCommentSeqNo, 'seq7');
    }
    await root[floor]({ id: 'qq:42', commentId: '7' });
    assert.equal(calls.at(-1).method, 'GetReplyCommentList');
    assert.equal(calls.at(-1).param.BizType, type);
    assert.equal(calls.at(-1).param.BizId, '42');
    assert.equal(calls.at(-1).param.RootCmId, '7');
  }
});

runCase('QQ 评论：默认 hot、cursor/offset 翻页、new 排序', async () => {
  reset(async (call) => {
    if (call.module === 'music.globalComment.CommentRead') {
      const { method, param } = call;
      if (method === 'GetHotCommentList') {
        if (param.LastCommentSeqNo === 'seq20') {
          return cgiOk(qqCommentData(range(21, 5).map((id) => qqComment(id)), {
            CommentList: { Comments: range(21, 5).map((id) => qqComment(id)), HasMore: 0, Total: 45 },
          }));
        }
        return cgiOk(qqCommentData(range(1, 20).map((id) => qqComment(id))));
      }
      if (method === 'GetNewCommentList') return cgiOk(qqCommentData([qqComment(901)]));
      if (method === 'GetRecCommentList') return cgiOk(qqCommentData([qqComment(902)]));
    }
    return cgiOk({});
  });

  const first = await root.comments({ id: 'qq:123456' });
  assert.equal(first.comments.length, 20);
  assert.equal(first.more, true);
  assert.equal(first.cursor, '1:seq20');
  assert.deepEqual(first.sorts, ['recommend', 'hot', 'new']);
  let call = qqCalls('GetHotCommentList')[0];
  assert.equal(call.param.BizType, 1);
  assert.equal(call.param.BizId, '123456');
  assert.equal(call.param.PageNum, 0);
  assert.equal(call.param.PageSize, 20);
  assert.equal(call.param.LastCommentSeqNo, '');
  const c = first.comments[0];
  assert.equal(c.text, 'QQ评论1');
  assert.equal(c.user.name, 'QQ用户1');
  assert.equal(c.replyCount, 2);
  assert.equal(c.location, '上海');
  assert.equal(c.replies[0].text, 'QQ楼中楼1');

  const second = await qq.comments({ id: '123456', sort: 'hot', cursor: first.cursor });
  assert.equal(second.comments.length, 5);
  assert.equal(second.more, false);
  assert.equal(second.cursor, '');
  call = qqCalls('GetHotCommentList')[1];
  assert.equal(call.param.PageNum, 1);
  assert.equal(call.param.LastCommentSeqNo, 'seq20');

  // 冷缓存 offset 兼容：先走到 page0 再取 page1。
  calls.length = 0;
  const offsetFirst = await qq.comments({ id: '654321', sort: 'hot', offset: 0 });
  assert.equal(offsetFirst.cursor, '1:seq20');
  calls.length = 0;
  await qq.comments({ id: '654321', sort: 'hot', offset: 20 });
  const offsetCalls = qqCalls('GetHotCommentList');
  assert.equal(offsetCalls.length, 1);
  assert.equal(offsetCalls[0].param.PageNum, 1);
  assert.equal(offsetCalls[0].param.LastCommentSeqNo, 'seq20');

  // 无缓存时直接 offset=20：必须先走第一页拿到 SeqNo。
  calls.length = 0;
  await qq.comments({ id: '111222', sort: 'hot', offset: 20 });
  const walked = qqCalls('GetHotCommentList');
  assert.equal(walked.length, 2);
  assert.equal(walked[0].param.PageNum, 0);
  assert.equal(walked[1].param.PageNum, 1);
  assert.equal(walked[1].param.LastCommentSeqNo, 'seq20');

  calls.length = 0;
  const newest = await qq.comments({ id: '123456', sort: 'new' });
  assert.equal(newest.comments[0].text, 'QQ评论901');
  assert.equal(qqCalls('GetNewCommentList')[0].param.SelfSeeEnable, 1);

  // Recommend must not reuse the hot cursor.
  calls.length = 0;
  const rec = await qq.comments({ id: '123456', sort: 'recommend' });
  assert.equal(rec.comments[0].text, 'QQ评论902');
  assert.equal(qqCalls('GetRecCommentList').length, 1);
  assert.equal(qqCalls('GetHotCommentList').length, 0);
});

runCase('评论/歌手/专辑 model 向后兼容字段；增强扩展接口可用', () => {
  const naive = neteaseModels.comment({
    commentId: 1,
    content: '普通评论',
    user: { userId: 2, nickname: '甲' },
    time: 1000,
    likedCount: 9,
  });
  assert.equal(naive.replyCount, 0);
  assert.equal(naive.location, '');
  assert.equal('replies' in naive, false);
  assert.equal(naive.text, '普通评论');
  const neteaseReply = neteaseModels.comment({
    commentId: 2,
    content: '回复内容',
    user: { userId: 3, nickname: '乙' },
    beReplied: [{ beRepliedCommentId: 1, user: { nickname: '甲' }, content: '普通评论' }],
  });
  assert.equal(neteaseReply.replyTo.id, '1');
  assert.equal(neteaseReply.replyTo.user.name, '甲');

  const neteaseArtist = neteaseModels.artist({ id: 1, name: 'A', briefDesc: '简介' });
  assert.equal(neteaseArtist.description, '简介');
  assert.equal('description' in neteaseModels.artist({ id: 1, name: 'A' }), false);
  assert.equal(neteaseModels.album({ id: 2, name: 'B', description: '专辑简介' }).description, '专辑简介');

  const qqPlain = qqModels.comment({ CmId: '1', Content: '普通', Nick: '乙', PubTime: 100 });
  assert.equal(qqPlain.replyCount, 0);
  assert.equal(qqPlain.location, '');
  assert.equal('replies' in qqPlain, false);
  const qqReply = qqModels.comment({
    CmId: '2', Content: '回复', Nick: '丙', ParentComment: { CmId: '1', Nick: '乙', Content: '普通' },
  });
  assert.equal(qqReply.replyTo.id, '1');
  assert.equal(qqReply.replyTo.user.name, '乙');
  assert.equal(qqModels.artist({ name: 'A', ex_info: { desc: 'QQ简介' } }).description, 'QQ简介');
  assert.equal(qqModels.album({ mid: 'm1', name: 'B', desc: '专辑简介' }).description, '专辑简介');

  for (const name of ['commentReplies', 'albumComments', 'albumCommentReplies', 'trackStats', 'chorus']) {
    for (const api of [root, netease, qq]) assert.equal(typeof api[name], 'function', name);
  }
});

runCase('QQ 歌手专辑：首页重复 key 去重展示但仍按服务端原始条数推进 begin', async () => {
  reset(async (call) => {
    if (call.method === 'GetSingerDetail') return cgiOk({ singer_list: [{ basic_info: { mid: 'artDup', name: '歌手Dup' }, ex_info: { desc: '简介' } }] });
    if (call.method === 'GetSingerSongList') return cgiOk({ songList: [] });
    if (call.method === 'GetAlbumList') {
      const { begin, number } = call.param;
      assert.equal(number, 100);
      if (begin === 0) {
        const items = range(1, 100).map(qqAlbum);
        // 首页原始返回 100 条，其中尾部 4 条与前面重复（唯一 96 个 key）
        return cgiOk({ albumList: items.slice(0, 96).concat(items.slice(0, 4)), total: 250 });
      }
      if (begin === 100) return cgiOk({ albumList: range(101, 100).map(qqAlbum), total: 250 });
      return cgiOk({ albumList: [], total: 250 });
    }
    return cgiOk({});
  });
  const result = await qq.artist({ id: 'artDup' });
  const begins = qqCalls('GetAlbumList').map((c) => c.param.begin);
  assert.deepEqual(begins.slice(0, 2), [0, 100], '下一页 begin 必须按首页服务端原始返回 100 条推进，而非去重后的 96');
  const ids = result.albums.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length, '展示列表不应包含重复专辑');
  assert.equal(ids.length, 196, '首页去重后 96 + 第二页 100');
});

runCase('QQ 评论：offset/cursor 取不到 SeqNo 时返回空页，不重复第一页', async () => {
  reset(async (call) => {
    if (call.method === 'GetHotCommentList') {
      return cgiOk({ CommentList: { Comments: [], HasMore: 1, Total: 45 }, TotalCmNum: 45 });
    }
    return cgiOk({});
  });
  const res = await qq.comments({ id: '555666', sort: 'hot', offset: 20 });
  assert.equal(res.comments.length, 0);
  assert.equal(res.more, false);
  assert.equal(res.cursor, '');
  assert.equal(res.total, 45);
  let hotCalls = qqCalls('GetHotCommentList');
  assert.equal(hotCalls.length, 1, '只应请求 page0 尝试取 SeqNo，不得再用空 SeqNo 请求 page1');
  assert.equal(hotCalls[0].param.PageNum, 0);
  assert.equal(hotCalls[0].param.LastCommentSeqNo, '');

  calls.length = 0;
  const stale = await qq.comments({ id: '555666', sort: 'hot', cursor: '2:' });
  assert.equal(stale.comments.length, 0);
  assert.equal(stale.more, false);
  assert.equal(stale.cursor, '');
  hotCalls = qqCalls('GetHotCommentList');
  assert.equal(hotCalls.length, 1, 'stale cursor 缺 SeqNo 同样只走 walk，不得请求 page2');
  assert.equal(hotCalls[0].param.PageNum, 0);
});

after(() => {
  setImmediate(() => process.exit(failed ? 1 : 0));
});
