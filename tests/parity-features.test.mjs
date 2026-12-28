import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(rootDir, 'plugin.json'), 'utf8'));

const store = new Map();
const files = new Map();
let reportSetting = 'false';
let remoteFetchCalls = [];
let fetchHandler = async () => ({ code: 200 });

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
  platform: process.platform,
  language: () => 'zh-CN',
  t: (s) => String(s),
  setting: (k) => (k === 'reportPlayback' ? reportSetting : ''),
  storage: {
    get: (k) => (store.has(k) ? store.get(k) : null),
    set: (k, v) => store.set(k, v),
    remove: (k) => store.delete(k),
  },
  files: { readText: (n) => files.get(n) ?? '', write: (n, t) => files.set(n, t) },
  cache: { invalidate: () => {} },
  crypto: {
    md5: (s) => crypto.createHash('md5').update(String(s), 'utf8').digest('hex'),
    aesEcbEncrypt: (_key, text) => Buffer.from(text, 'utf8').toString('base64url'),
  },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1:47800/')) {
    return { ok: false, status: 503, headers: { getSetCookie: () => [] }, json: async () => ({}), text: async () => '' };
  }
  remoteFetchCalls.push({ url: u, body: options.body || '' });
  const body = await fetchHandler(u, options);
  return { ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => body, text: async () => JSON.stringify(body) };
};

const mod = await import('../index.js');
const { credSet } = await import('../shared/credential-store.js');
const qqModels = await import('../providers/qq/models.js');
const neModels = await import('../providers/netease/models.js');

after(() => {
  setTimeout(() => process.exit(0), 10).unref();
});

test('plugin.json declares acceptExternalTracks, 4 original qualities, and reportPlayback toggle', () => {
  assert.equal(manifest.acceptExternalTracks, true);
  assert.deepEqual(
    manifest.qualities.map((q) => q.id),
    ['standard', 'high', 'lossless', 'hires'],
  );
  const rp = manifest.settings.find((s) => s.key === 'reportPlayback');
  assert.ok(rp);
  assert.equal(rp.type, 'boolean');
  assert.equal(rp.default, true);
});

test('QQ & NetEase models expose album/artist descriptions and floor reply metadata', () => {
  const qa = qqModels.artist({
    basic_info: { singer_mid: '0025NhlN2yWrP4', name: '周杰伦' },
    wiki: '<info><desc><![CDATA[华语流行男歌手]]></desc></info>',
  });
  assert.equal(qa.description, '华语流行男歌手');
  assert.equal(qa.images.large, 'https://y.gtimg.cn/music/photo_new/T001R1500x1500M0000025NhlN2yWrP4.jpg');

  const qal = qqModels.album({ albumMid: '000MkMni19ClKG', albumName: '叶惠美', desc: '经典专辑简介' });
  assert.equal(qal.description, '经典专辑简介');
  assert.equal(qal.images.large, 'https://y.gtimg.cn/music/photo_new/T002R1500x1500M000000MkMni19ClKG.jpg');

  const qcmt = qqModels.comment({
    CmId: 'c1',
    Content: '主评论',
    Nick: '用户A',
    PubTime: 1700000000,
    PraiseNum: 12,
    ReplyCnt: 5,
    Location: '广东',
    SubComments: [{ CmId: 'sub1', Content: '楼中楼回复', Nick: '用户B', PubTime: 1700000100 }],
  });
  assert.equal(qcmt.replyCount, 5);
  assert.equal(qcmt.location, '广东');
  assert.equal(qcmt.replies.length, 1);
  assert.equal(qcmt.replies[0].text, '楼中楼回复');

  const na = neModels.artist({ id: 6452, name: '周杰伦', briefDesc: '网易云简介' });
  assert.equal(na.description, '网易云简介');
  const nal = neModels.album({ id: 18905, name: '叶惠美', description: '网易云专辑简介' });
  assert.equal(nal.description, '网易云专辑简介');
  const ncmt = neModels.comment({
    commentId: 100,
    content: '网易云主评',
    user: { userId: 1, nickname: 'A' },
    ipLocation: { location: '上海' },
    showFloorComment: { replyCount: 3, comments: [{ commentId: 101, content: '回复1', user: { userId: 2, nickname: 'B' } }] },
  });
  assert.equal(ncmt.replyCount, 3);
  assert.equal(ncmt.location, '上海');
  assert.equal(ncmt.replies.length, 1);
});

test('multisource exports all synced ops, gates playback reporting, and supports Strategy 1 externalTracks', async () => {
  for (const fn of ['qualities', 'artistSongs', 'commentReplies', 'albumComments', 'albumCommentReplies', 'trackStats', 'addToPlaylist']) {
    assert.equal(typeof mod[fn], 'function', `missing export ${fn}`);
  }
  credSet('p:netease:cookies', { MUSIC_U: 'tok' });
  credSet('p:netease:account', { id: '42', name: 'Me' });
  remoteFetchCalls = [];
  reportSetting = 'false';
  await mod.nowPlaying({ track: { id: 'netease:186016', duration: 269000 } });
  await mod.scrobble({ track: { id: 'netease:186016', duration: 269000 }, played: 180000 });
  await mod.playEnded({ track: { id: 'netease:186016', duration: 269000 }, played: 269000 });
  assert.equal(remoteFetchCalls.length, 0, 'no remote reporting request may fire when reportPlayback=false');

  // Strategy 1 externalTracks on a NetEase playlist: matches real catalog ID (even grey/unavailable) and adds it; fails cleanly when absent.
  fetchHandler = async (u, options) => {
    const params = new URLSearchParams(options.body || '').get('params') || '';
    const decoded = Buffer.from(params, 'base64url').toString('utf8');
    const payload = JSON.parse(decoded.split('-36cd479b6b5-')[1] || '{}');
    if (u.includes('/cloudsearch/pc')) {
      if (String(payload.s || '').includes('晴天')) {
        return {
          code: 200,
          result: {
            songCount: 1,
            songs: [{ id: 186016, name: '晴天', ar: [{ id: 6452, name: '周杰伦' }], al: { id: 18905, name: '叶惠美' }, dt: 269000, privilege: { st: -200 } }],
          },
        };
      }
      return { code: 200, result: { songCount: 0, songs: [] } };
    }
    if (u.includes('/playlist/manipulate/tracks')) return { code: 200 };
    return { code: 200 };
  };

  remoteFetchCalls = [];
  await mod.addToPlaylist({
    id: 'netease:7',
    trackIds: [],
    externalTracks: [{ source: 'kugou-lite', id: 'kg1', name: '晴天', artists: ['周杰伦'], album: '叶惠美', duration: 269000 }],
  });
  assert.ok(remoteFetchCalls.some((c) => c.url.includes('/playlist/manipulate/tracks')));

  await assert.rejects(
    mod.addToPlaylist({
      id: 'netease:7',
      trackIds: [],
      externalTracks: [{ source: 'kugou-lite', id: 'kg2', name: '独占不存在歌曲XYZ', artists: ['无人'], duration: 200000 }],
    }),
    { code: 'unavailable' },
  );
});

test('qualities() always lists all 4 standard tiers for QQ and NetEase, marking missing ones unavailable', async () => {
  fetchHandler = async (u, options) => {
    if (u.includes('musics.fcg')) {
      return {
        code: 0,
        req_0: {
          code: 0,
          data: {
            track_info: {
              mid: '003jtqQ109Mqno',
              interval: 295,
              pay: { pay_play: 0 },
              file: {
                size_128mp3: 4720000,
                size_320mp3: 11800000,
                size_flac: 34900000,
                size_hires: 0,
              },
            },
          },
        },
      };
    }
    if (u.includes('/song/music/detail/get')) {
      return {
        code: 200,
        data: {
          l: { br: 128000, size: 4720000 },
          h: { br: 320000, size: 11800000 },
          sq: { br: 950000, size: 34900000 },
          hr: null,
        },
      };
    }
    if (u.includes('/v3/song/detail')) {
      return { code: 200, privileges: [{ st: 0, fee: 0, plLevel: 'hires', maxBrLevel: 'lossless' }] };
    }
    return { code: 200 };
  };

  const qqList = await mod.qualities({ id: 'qq:003jtqQ109Mqno' });
  assert.deepEqual(qqList.map((x) => x.id), ['standard', 'high', 'lossless', 'hires']);
  assert.equal(qqList[0].available, true);
  assert.equal(qqList[2].size, 34900000);
  assert.equal(qqList[3].available, false);
  assert.ok(qqList[3].reason);

  const neList = await mod.qualities({ id: 'netease:186016' });
  assert.deepEqual(neList.map((x) => x.id), ['standard', 'high', 'lossless', 'hires']);
  assert.equal(neList[0].available, true);
  assert.equal(neList[2].available, true);
  assert.equal(neList[3].available, false);
  assert.ok(neList[3].reason);
});

test('chorus() returns highlight timestamps for both QQ (try_begin/try_end) and NetEase (/api/song/chorus)', async () => {
  fetchHandler = async (u) => {
    if (u.includes('musics.fcg')) {
      return {
        code: 0,
        req_0: {
          code: 0,
          data: {
            track_info: {
              mid: '0039MnYb0qxYhV',
              interval: 269,
              file: { media_mid: '0039MnYb0qxYhV', try_begin: 84346, try_end: 142843 },
            },
          },
        },
      };
    }
    if (u.includes('/song/chorus')) {
      return { code: 200, chorus: [{ id: 186016, startTime: 84498, endTime: 142301 }] };
    }
    return { code: 200 };
  };

  assert.deepEqual(await mod.chorus({ id: 'qq:0039MnYb0qxYhV' }), [{ startTime: 84346, endTime: 142843 }]);
  assert.deepEqual(await mod.chorus({ id: 'netease:186016' }), [{ startTime: 84498, endTime: 142301 }]);
});

test('QQ & NetEase comment models extract attached images and stickers without badge icons', () => {
  const qc = qqModels.comment({
    CmId: 'c_img_1',
    Content: '',
    Nick: '晴天听众',
    Pic: 'https://music-file.y.qq.com/comment/u/abc/1.jpeg',
    EmoPic: 'https://y.qq.com/music/common/upload/t_comment_emo/10211149.gif',
    VipIcon: 'http://y.qq.com/vip.png',
    IdentityPic: 'https://y.qq.com/badge.png',
    PdStaticPic: 'http://y.gtimg.cn/pendant.gif',
    SubComments: [{ CmId: 'sub_1', Content: '', Pic: 'https://music-file.y.qq.com/comment/u/abc/2.png' }],
  });
  const decodeImg = (u) => u.startsWith('http://127.0.0.1:47800/api/qq/image?url=')
    ? decodeURIComponent(u.slice('http://127.0.0.1:47800/api/qq/image?url='.length))
    : u;
  assert.deepEqual(qc.images.map(decodeImg), [
    'https://music-file.y.qq.com/comment/u/abc/1.jpeg',
    'https://y.qq.com/music/common/upload/t_comment_emo/10211149.gif',
  ]);
  assert.equal(qc.replies.length, 1);
  assert.deepEqual(qc.replies[0].images.map(decodeImg), ['https://music-file.y.qq.com/comment/u/abc/2.png']);

  const nc = neModels.comment({
    commentId: 9001,
    content: '',
    contentPicUrl: 'http://p1.music.126.net/pic.jpg',
    expressionUrl: 'https://p2.music.126.net/emo.png',
    user: { userId: 7, nickname: '网易云用户' },
  });
  assert.deepEqual(nc.images, [
    'https://p1.music.126.net/pic.jpg',
    'https://p2.music.126.net/emo.png',
  ]);
});

test('signIn() supports interactive platform group switching from NetEase to QQ Cookie login', async () => {
  const prompts = [];
  const events = [
    { type: 'group', id: 'qq' },
    { type: 'tab', id: 'cookie' },
    { type: 'submit', values: { uin: '', cookie: 'uin=o012345678; qqmusic_key=Q_H_L_test_key; euin=oK6k123' } },
  ];
  globalThis.host.signInPrompt = (p = {}) => prompts.push(p);
  globalThis.host.signInWait = async () => events.shift() || { type: 'cancel' };
  fetchHandler = async (u, opt) => {
    if (u.includes('/unikey')) return { code: 200, unikey: 'ne_qr_key' };
    if (u.includes('musicu.fcg') || u.includes('musics.fcg')) {
      return { code: 0, req_0: { code: 0, data: { info: { nick: 'QQCookie用户', uin: '12345678', headurl: '' } } } };
    }
    return { code: 200 };
  };
  try {
    const acct = await mod.signIn();
    assert.ok(acct);
    assert.equal(acct.id, 'qq:12345678');
    assert.ok(prompts.some((p) => p.activeGroup === 'netease' && p.tabs?.length === 5));
    assert.ok(prompts.some((p) => p.activeGroup === 'qq' && p.tabs?.map((t) => t.id).join(',') === 'wechat,qq,web,cookie'));
  } finally {
    delete globalThis.host.signInWait;
  }
});

test('catalog and official matching share the host decision, preserving the subprovider and track fields', async () => {
  credSet('p:netease:cookies', { MUSIC_U: 'tok' });
  credSet('p:netease:account', { id: '42' });
  const calls = [];
  globalThis.host.matchTracks = (target, tracks) => {
    calls.push(target);
    return tracks.map(({ id }) => ({ id, score: 91, confident: false, write: false }));
  };
  try {
    fetchHandler = async () => ({ code: 200, result: { songCount: 60, songs: [{
      id: 123, name: 'Rain (Live)', ar: [{ name: 'Nova' }], dt: 180000, no: 3, cd: '02', alia: ['雨'],
    }] } });
    await assert.rejects(mod.addToPlaylist({ id: 'netease:7', externalTracks: [
      { name: 'Rain', artists: ['Nova'], duration: 180000 },
    ] }), { code: 'unavailable' });
    assert.equal(calls.length, 2);
    const res = await mod.search({ provider: 'netease', query: 'Rain', matching: true });
    assert.equal(res.nextOffset, 1);
    const t = res.tracks[0];
    assert.deepEqual([t.id, t.name, t.disc, t.trackNo, t.aliases], ['netease:123', 'Rain (Live)', 2, 3, ['雨']]);
    const { rankOfficialCandidates } = await import('../shared/official-match.js');
    assert.deepEqual(rankOfficialCandidates({ title: 'Rain (Live)', artist: 'Nova', duration: 180 }, [t]), []);
    assert.equal(calls.at(-1).duration, 180000);
    await assert.rejects(mod.search({ provider: 'qq', query: 'Rain', matching: true, deadline: Date.now() - 1 }));
    for (const map of [qqModels.track, qqModels.playlistTrack]) {
      const q = map({ mid: 'abc', title: 'Rain', interval: 5, index_album: 3, index_cd: 2, isrc: 'USABC2201234' });
      assert.deepEqual([q.duration, q.trackNo, q.disc, q.isrc], [5000, 3, 2, 'USABC2201234']);
    }
  } finally {
    delete globalThis.host.matchTracks;
  }
});

test('matching does not infer QQ tiers from an empty file object', async () => {
  fetchHandler = async () => ({ code: 0, req_0: { code: 0, data: {
    track_info: { mid: 'OnlyMetadata', file: {}, interval: 180 },
  } } });
  await assert.rejects(mod.qualities({ id: 'qq:OnlyMetadata', matching: true }));
});

test('matching rejects missing NetEase tiers and propagates cancellation to both calls', async () => {
  const signals = [];
  const controller = new AbortController();
  fetchHandler = async (_, options) => {
    signals.push(options.signal);
    return { code: 200, data: {}, privileges: [{}] };
  };
  await assert.rejects(mod.qualities({ id: 'netease:77', matching: true, signal: controller.signal }));
  assert.equal(signals.length, 2);
  controller.abort();
  assert.ok(signals.every(s => s.aborted));
  fetchHandler = async () => { throw new Error('offline'); };
  await assert.rejects(mod.qualities({ id: 'netease:77', matching: true }));
});
