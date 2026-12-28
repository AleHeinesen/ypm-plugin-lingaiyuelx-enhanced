// 网易云发现页/首页 P2 增强离线测试：新碟地区分页、精品歌单、歌手榜、分类组、首页货架与 locale 对齐。
// 运行：node --test tests/netease-discovery-enhancements.test.mjs
// mock host.crypto.aesEcbEncrypt 为可逆编码，使 fetch stub 能直接读出 eapi 路径与参数。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { credSet } from '../shared/credential-store.js';
import * as accounts from '../shared/accounts.js';
import { applyActiveNeteaseSession } from '../providers/netease/client.js';
import { browse, home, switchAccount } from '../providers/netease/api.js';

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
  cache: { invalidate: (...args) => invalidated.push(args.flat()) },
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
  if (u.includes('y.qq.com')) {
    throw new Error('本测试不访问 QQ 音乐：' + u);
  }
  const params = new URLSearchParams(options.body || '').get('params') || '';
  const decoded = Buffer.from(params, 'base64url').toString('utf8');
  const parts = decoded.split('-36cd479b6b5-');
  const path = parts[0].replace(/^\/eapi\//, '/api/');
  let data = {};
  try { data = JSON.parse(parts[1] || '{}'); } catch (_) { /* 非 eapi 请求 */ }
  const call = { path, data, url: u };
  calls.push(call);
  const body = await handler(call);
  return {
    ok: true,
    status: 200,
    headers: { getSetCookie: () => [] },
    json: async () => body,
  };
};

// index.js 导入时启动轮询定时器，测试结束必须显式退出。
let root;
try {
  root = await import('../index.js');
} catch (e) {
  console.error('导入 index.js 失败：', e);
  process.exit(1);
}

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const waitFor = async (predicate, label) => {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('等待超时：' + label);
};
const seedAccount = (userId) => {
  const account = { id: String(userId), name: 'user' + userId, imageUrl: '' };
  const cookies = { MUSIC_U: 'token-' + userId, __csrf: 'csrf-' + userId };
  accounts.upsert('netease', { ...account, credential: { cookies, account } });
  applyActiveNeteaseSession();
};
let epochSeq = 2000;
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
const makeHandler = (routes) => async (call) => {
  const entry = routes[call.path];
  if (typeof entry === 'function') return await entry(call);
  if (entry !== undefined) return entry;
  return { code: 200 };
};
const baseHome = (overrides = {}) => ({
  '/api/personalized/playlist': { result: [{ id: 900, name: 'A推荐', creator: { userId: 200 } }] },
  '/api/toplist': { list: [] },
  '/api/personalized/newsong': { result: [{ id: 901, name: 'A新歌' }] },
  '/api/user/playlist': { playlist: [], more: false },
  '/api/play-record/song/list': { data: { list: [] } },
  ...overrides,
});
const albumItems = (count, offset = 0) => Array.from({ length: count }, (_, i) => ({
  id: 1000 + offset + i,
  name: `专辑${offset + i}`,
  picUrl: `https://img.example/album${offset + i}.jpg`,
  artists: [{ id: 10, name: '专辑歌手' }],
  publishTime: 1700000000000,
  size: 3,
  type: 'Album',
}));
const lastCall = (path) => calls.filter((c) => c.path === path).at(-1);
const linksOf = (section) => section?.links || [];
const filterLinks = (page) => (page.filters || []).flat().filter((x) => typeof x.page === 'string' && /(?:上一页|下一页)/.test(x.title));

let failed = false;
async function runCase(name, fn) {
  test(name, async () => {
    try { await fn(); } catch (e) { failed = true; throw e; }
  });
}

await runCase('new-albums：默认请求兼容，返回地区/filters/分页与专辑模型', async () => {
  reset('100');
  handler = makeHandler({
    '/api/album/new': { code: 200, total: 45, albums: albumItems(20) },
  });
  const page = await browse({ page: 'new-albums' });
  const call = lastCall('/api/album/new');
  assert.equal(call.data.area, 'ALL');
  assert.equal(call.data.limit, 20);
  assert.equal(call.data.offset, 0);
  assert.equal(call.data.total, true);
  assert.equal(page.title, '新碟上架');
  assert.equal(page.tabs.find((x) => x.page === 'new-albums').selected, true);
  assert.ok(page.tabs.find((x) => x.page === 'highquality'));
  assert.ok(page.tabs.find((x) => x.page === 'artists'));
  const grid = page.sections[0];
  assert.equal(grid.style, 'grid');
  assert.equal(grid.albums.length, 20);
  assert.equal(grid.albums[0].id, '1000');
  assert.equal(grid.albums[0].name, '专辑0');
  assert.equal(grid.albums[0].artists[0].name, '专辑歌手');
  const areas = page.filters[0];
  assert.deepEqual(areas.map((x) => x.page), [
    'new-albums:ALL:0', 'new-albums:ZH:0', 'new-albums:EA:0', 'new-albums:JP:0', 'new-albums:KR:0',
  ]);
  assert.deepEqual(areas.map((x) => x.title), ['全部', '华语', '欧美', '日本', '韩国']);
  assert.equal(areas.find((x) => x.selected).page, 'new-albums:ALL:0');
  const pageLinks = filterLinks(page);
  assert.deepEqual(pageLinks.map((x) => [x.title, x.page]), [['下一页', 'new-albums:ALL:20']]);
});

await runCase('new-albums：地区筛选、偏移翻页、未知地区回退与响应异常可读', async () => {
  reset('100');
  handler = makeHandler({
    '/api/album/new': ({ data }) => ({ code: 200, total: 45, albums: albumItems(20, data.offset) }),
  });
  const page = await browse({ page: 'new-albums:EA:20' });
  const call = lastCall('/api/album/new');
  assert.equal(call.data.area, 'EA');
  assert.equal(call.data.offset, 20);
  assert.equal(call.data.limit, 20);
  assert.equal(page.filters[0].find((x) => x.selected).page, 'new-albums:EA:0');
  assert.deepEqual(filterLinks(page).map((x) => [x.title, x.page]), [
    ['上一页', 'new-albums:EA:0'],
    ['下一页', 'new-albums:EA:40'],
  ]);
  assert.equal(page.sections[0].albums[0].id, '1020');

  const fallback = await browse({ page: 'new-albums:ZZ:0' });
  assert.equal(lastCall('/api/album/new').data.area, 'ALL');
  assert.equal(fallback.filters[0].find((x) => x.selected).page, 'new-albums:ALL:0');

  handler = makeHandler({ '/api/album/new': { code: 200 } });
  await assert.rejects(
    () => browse({ page: 'new-albums:JP:0' }),
    (e) => e.code === 'failed' && /无法识别的响应/.test(e.message),
  );
  handler = makeHandler({ '/api/album/new': { code: 500, message: '服务繁忙' } });
  await assert.rejects(
    () => browse({ page: 'new-albums:KR:0' }),
    (e) => e.code === 'failed' && /网易云请求失败（500）：服务繁忙/.test(e.message),
  );
});

await runCase('highquality：分类请求、歌单模型与 lasttime 游标翻页', async () => {
  reset('100');
  handler = makeHandler({
    '/api/playlist/highquality/list': ({ data }) => {
      if (data.cat === '民谣' && data.lasttime === 0) {
        return {
          code: 200, more: true, lasttime: 1716889486000, total: 71,
          playlists: [{
            id: 701, name: '精品民谣', coverImgUrl: 'https://img.example/hq.jpg',
            creator: { userId: 100, nickname: '我' }, trackCount: 12, playCount: 99, subscribed: true,
          }],
        };
      }
      if (data.cat === '民谣' && data.lasttime === 1716889486000) {
        return { code: 200, more: false, lasttime: 0, playlists: [{ id: 702, name: '精品民谣二' }] };
      }
      return { code: 200, more: false, playlists: [] };
    },
  });
  const page = await browse({ page: 'highquality:民谣:0' });
  const call = lastCall('/api/playlist/highquality/list');
  assert.equal(call.data.cat, '民谣');
  assert.equal(call.data.limit, 30);
  assert.equal(call.data.lasttime, 0);
  assert.equal(page.title, '精品歌单');
  assert.equal(page.tabs.find((x) => x.page === 'highquality').selected, true);
  const playlist = page.sections[0].playlists[0];
  assert.equal(playlist.id, '701');
  assert.equal(playlist.name, '精品民谣');
  assert.equal(playlist.owner, '我');
  assert.equal(playlist.mine, true);
  assert.equal(playlist.saved, true);
  assert.equal(playlist.plays, 99);
  assert.equal(playlist.trackCount, 12);
  assert.equal(page.filters[0].find((x) => x.selected).title, '民谣');
  assert.deepEqual(page.filters[0].map((x) => x.title), ['全部', '流行', '摇滚', '民谣', '电子', '说唱', '爵士', '古风', '轻音乐', '古典']);
  assert.deepEqual(filterLinks(page).map((x) => [x.title, x.page]), [['下一页', 'highquality:民谣:1716889486000']]);

  const page2 = await browse({ page: 'highquality:民谣:1716889486000' });
  assert.equal(lastCall('/api/playlist/highquality/list').data.lasttime, 1716889486000);
  assert.equal(page2.sections[0].playlists[0].id, '702');
  assert.deepEqual(filterLinks(page2), []);
  assert.equal(page2.filters.length, 1);

  const fallback = await browse({ page: 'highquality' });
  assert.equal(lastCall('/api/playlist/highquality/list').data.cat, '全部');
  assert.equal(fallback.filters[0].find((x) => x.selected).title, '全部');
});

await runCase('artists：歌手榜地区筛选、客户端分页与歌手图片模型', async () => {
  reset('100');
  const artists = Array.from({ length: 45 }, (_, i) => ({
    id: 2000 + i,
    name: `歌手${i + 1}`,
    picUrl: `https://img.example/artist${i}.jpg`,
    briefDesc: i === 0 ? '歌手简介' : '',
  }));
  handler = makeHandler({
    '/api/toplist/artist': { code: 200, list: { artists } },
  });
  const page = await browse({ page: 'artists:2:0' });
  assert.equal(lastCall('/api/toplist/artist').data.type, 2);
  assert.equal(page.title, '歌手榜');
  assert.equal(page.tabs.find((x) => x.page === 'artists').selected, true);
  assert.equal(page.sections[0].style, 'grid');
  assert.equal(page.sections[0].artists.length, 20);
  const first = page.sections[0].artists[0];
  assert.equal(first.id, '2000');
  assert.equal(first.name, '歌手1');
  assert.equal(first.description, '歌手简介');
  assert.equal(first.imageUrl, 'https://img.example/artist0.jpg');
  assert.match(first.images.small, /param=256y256/);
  assert.deepEqual(page.filters[0].map((x) => x.title), ['华语', '欧美', '日本', '韩国']);
  assert.equal(page.filters[0].find((x) => x.selected).title, '欧美');
  assert.deepEqual(filterLinks(page).map((x) => [x.title, x.page]), [['下一页', 'artists:2:20']]);

  const page2 = await browse({ page: 'artists:2:20' });
  assert.equal(page2.sections[0].artists[0].id, '2020');
  assert.deepEqual(filterLinks(page2).map((x) => [x.title, x.page]), [
    ['上一页', 'artists:2:0'],
    ['下一页', 'artists:2:40'],
  ]);
  const page3 = await browse({ page: 'artists:2:40' });
  assert.equal(page3.sections[0].artists.length, 5);
  assert.deepEqual(filterLinks(page3).map((x) => [x.title, x.page]), [['上一页', 'artists:2:20']]);

  const defaultType = await browse({ page: 'artists' });
  assert.equal(lastCall('/api/toplist/artist').data.type, 1);
  assert.equal(defaultType.filters[0].find((x) => x.selected).title, '华语');
  const invalidType = await browse({ page: 'artists:9:0' });
  assert.equal(lastCall('/api/toplist/artist').data.type, 1);
  assert.equal(invalidType.filters[0].find((x) => x.selected).title, '华语');
});

await runCase('分类组：保留 8 个快捷分类并补齐 5 组分类与歌单翻页', async () => {
  reset('100');
  handler = makeHandler({
    '/api/playlist/list': {
      code: 200, more: true,
      playlists: [{ id: 801, name: '民谣歌单', coverImgUrl: 'https://img.example/pl.jpg', creator: { userId: 200, nickname: '别人' } }],
    },
  });
  const page = await browse({ page: 'playlists:民谣:30' });
  const call = lastCall('/api/playlist/list');
  assert.equal(call.data.cat, '民谣');
  assert.equal(call.data.order, 'hot');
  assert.equal(call.data.limit, 30);
  assert.equal(call.data.offset, 30);
  assert.equal(call.data.total, true);
  assert.equal(page.title, '推荐歌单');
  assert.equal(page.sections[0].playlists[0].id, '801');
  assert.equal(page.sections[0].playlists[0].mine, false);
  assert.equal(page.sections[0].playlists[0].owner, '别人');
  const choices = page.filters[0];
  assert.deepEqual(choices.slice(0, 8).map((x) => x.title), ['全部', '华语', '欧美', '日语', '韩语', '轻音乐', '古典', '电子']);
  const more = choices[8];
  assert.equal(more.title, '更多分类');
  assert.deepEqual(more.groups.map((g) => g.title), ['语种', '风格', '场景', '情感', '主题']);
  assert.deepEqual(more.groups.map((g) => g.options.length), [6, 23, 12, 12, 18]);
  const folk = more.groups[1].options.find((x) => x.title === '民谣');
  assert.equal(folk.page, 'playlists:民谣:0');
  assert.equal(folk.selected, true);
  for (const group of more.groups) {
    for (const option of group.options) {
      assert.match(option.page, /^playlists:.+:0$/);
      assert.equal(typeof option.selected, 'boolean');
    }
  }
  assert.deepEqual(filterLinks(page).map((x) => [x.title, x.page]), [
    ['上一页', 'playlists:民谣:0'],
    ['下一页', 'playlists:民谣:60'],
  ]);
});

await runCase('index.js browse：新发现页仍按现有 prefix 路由并给 filters/groups/links 加音源前缀', async () => {
  reset('100');
  handler = makeHandler({
    '/api/playlist/highquality/list': { code: 200, more: true, lasttime: 123, playlists: [{ id: 1, name: '精品' }] },
    '/api/playlist/list': { code: 200, more: false, playlists: [] },
  });
  const hq = await root.browse({ page: 'netease:highquality:全部:0' });
  assert.equal(hq.sections[0].playlists[0].id, 'netease:1');
  assert.equal(hq.tabs.find((x) => x.page === 'netease:highquality').selected, true);
  assert.ok(hq.filters[0].every((x) => x.page.startsWith('netease:highquality:')));
  assert.equal(filterLinks(hq)[0].page, 'netease:highquality:全部:123');

  const pl = await root.browse({ page: 'netease:playlists:民谣:0' });
  assert.ok(pl.filters[0].slice(0, 8).every((x) => x.page.startsWith('netease:playlists:')));
  const groups = pl.filters[0][8].groups;
  assert.ok(groups.every((g) => g.options.every((x) => x.page.startsWith('netease:playlists:'))));
});

await runCase('home()：新增最新专辑/推荐歌手货架成功，保留现有 sections 与发现入口', async () => {
  reset('100');
  handler = makeHandler(baseHome({
    '/api/album/new': { code: 200, albums: albumItems(15) },
    '/api/toplist/artist': {
      code: 200,
      list: {
        artists: Array.from({ length: 15 }, (_, i) => ({
          id: 3000 + i, name: `推荐歌手${i + 1}`, picUrl: `https://img.example/ar${i}.jpg`,
        })),
      },
    },
  }));
  const page = await home();
  assert.equal(lastCall('/api/album/new').data.area, 'ALL');
  assert.equal(lastCall('/api/album/new').data.limit, 12);
  assert.equal(lastCall('/api/album/new').data.offset, 0);
  assert.equal(lastCall('/api/toplist/artist').data.type, 1);
  const titles = page.sections.map((s) => s.title);
  for (const title of ['推荐歌单', '新歌速递', '最新专辑', '推荐歌手', '发现音乐']) {
    assert.ok(titles.includes(title), `首页应包含 ${title}`);
  }
  assert.equal(page.sections[0].style, 'modes');
  const albumShelf = page.sections.find((s) => s.title === '最新专辑');
  assert.equal(albumShelf.style, 'shelf');
  assert.equal(albumShelf.albums.length, 12);
  assert.equal(albumShelf.albums[0].id, '1000');
  assert.equal(albumShelf.albums[0].name, '专辑0');
  const artistShelf = page.sections.find((s) => s.title === '推荐歌手');
  assert.equal(artistShelf.style, 'shelf');
  assert.equal(artistShelf.artists.length, 12);
  assert.equal(artistShelf.artists[0].id, '3000');
  assert.equal(artistShelf.artists[0].name, '推荐歌手1');
  assert.match(artistShelf.artists[0].images.small, /param=256y256/);
  const discover = page.sections.find((s) => s.title === '发现音乐');
  assert.deepEqual(discover.links.map((x) => x.page), [
    'charts', 'new-albums', 'highquality:全部:0', 'artists:1', 'playlists:全部:0',
  ]);
});

await runCase('home()：新货架请求失败时优雅降级，首页其余内容照常返回', async () => {
  reset('100');
  handler = makeHandler(baseHome({
    '/api/album/new': { code: 500, message: '专辑接口故障' },
    '/api/toplist/artist': async () => { throw new Error('network down'); },
  }));
  const page = await home();
  const titles = page.sections.map((s) => s.title);
  assert.equal(titles.includes('最新专辑'), false);
  assert.equal(titles.includes('推荐歌手'), false);
  for (const title of ['推荐歌单', '新歌速递', '发现音乐']) {
    assert.ok(titles.includes(title), `降级后仍应包含 ${title}`);
  }
  assert.equal(page.sections[0].style, 'modes');
});

await runCase('home()：新货架在途切号（含 A→B→A）后旧专辑/歌手不得串入', async () => {
  reset('100');
  const gate = deferred();
  let albumStarted = false;
  handler = makeHandler(baseHome({
    '/api/album/new': async () => {
      albumStarted = true;
      await gate.promise;
      return { code: 200, albums: [{ id: 7001, name: 'A最新专辑', picUrl: 'https://a.example/a.jpg' }] };
    },
    '/api/toplist/artist': {
      code: 200,
      list: { artists: [{ id: 7002, name: 'A推荐歌手', picUrl: 'https://a.example/ar.jpg' }] },
    },
  }));
  const promise = home();
  await waitFor(() => albumStarted, '最新专辑请求');
  switchAccount('200');
  switchAccount('100');
  gate.resolve();
  const page = await promise;
  const text = JSON.stringify(page);
  assert.equal(text.includes('A最新专辑'), false, '不能出现旧账号最新专辑');
  assert.equal(text.includes('A推荐歌手'), false, '不能出现旧账号推荐歌手');
  assert.equal(text.includes('https://a.example'), false, '不能出现旧账号封面');
  const titles = page.sections.map((s) => s.title);
  assert.equal(titles.includes('最新专辑'), false);
  assert.equal(titles.includes('推荐歌手'), false);
});

await runCase('locales：9 份文案 key 集合一致，发现页新文案齐全且非空', async () => {
  const names = ['de', 'en', 'es', 'fr', 'ja', 'ko', 'ru', 'zh-CN', 'zh-TW'];
  const required = [
    '更多分类', '精品歌单', '歌手榜', '推荐歌手', '日本', '韩国', '语种', '风格', '场景', '情感', '主题',
    '说唱', '爵士', '古风', '小语种', '舞曲', '乡村', 'R&B/Soul', '民族', '英伦', '金属', '朋克', '蓝调',
    '雷鬼', '世界音乐', '拉丁', 'New Age', '后摇', 'Bossa Nova', '清晨', '夜晚', '工作', '午休', '下午茶',
    '地铁', '驾车', '旅行', '散步', '酒吧', '怀旧', '清新', '浪漫', '放松', '孤独', '感动', '兴奋', '快乐',
    '安静', '思念', '综艺', '影视原声', '儿童', '校园', '游戏', '70后', '80后', '90后', '网络歌曲', 'KTV',
    '经典', '吉他', '钢琴', '器乐', '00后',
  ];
  const dicts = Object.fromEntries(names.map((name) => [
    name,
    JSON.parse(fs.readFileSync(new URL(`../locales/${name}.json`, import.meta.url), 'utf8')),
  ]));
  const baseKeys = Object.keys(dicts['zh-CN']).sort();
  for (const name of names) {
    assert.deepEqual(Object.keys(dicts[name]).sort(), baseKeys, `${name}.json key 集合应与 zh-CN 一致`);
    for (const key of required) {
      assert.equal(typeof dicts[name][key], 'string', `${name}.json 缺少 ${key}`);
      assert.ok(dicts[name][key].trim().length > 0, `${name}.json 的 ${key} 不能为空`);
    }
  }
});

after(() => setImmediate(() => process.exit(failed ? 1 : 0)));
