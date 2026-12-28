// 嵌套实体 ID 命名空间与裸 QQ MID 路由回归测试。
// 运行：node --test tests/nested-id-namespace.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();
const files = new Map();
let activeProvider = 'netease';

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
  platform: process.platform,
  t: (message) => String(message),
  setting: (key) => (key === 'activeProvider' ? activeProvider : ''),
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

globalThis.fetch = async (url) => {
  throw new Error('本测试不应触发网络请求：' + String(url));
};

const { target, tagTrack, tagAlbum, tagArtist } = await import('../index.js');

test('嵌套 ID：QQ track/album/artist 在活跃账号为 netease 时仍路由到 QQ', () => {
  activeProvider = 'netease';
  const track = tagTrack('qq', {
    id: '0039MnYb0qxYhV',
    name: 'Song',
    album: { id: '002fRO0N4FftzY', name: 'Album', artistId: '001fNHEf1SFEFN', artists: [{ id: '001fNHEf1SFEFN', name: 'A' }] },
    artists: [{ id: '001fNHEf1SFEFN', name: 'A' }, { id: '003OUlho2HcRHC', name: 'B' }],
  });
  assert.equal(track.id, 'qq:0039MnYb0qxYhV');
  assert.equal(track.album.id, 'qq:002fRO0N4FftzY');
  assert.equal(track.album.artistId, 'qq:001fNHEf1SFEFN');
  assert.deepEqual(track.album.artists.map((x) => x.id), ['qq:001fNHEf1SFEFN']);
  assert.deepEqual(track.artists.map((x) => x.id), ['qq:001fNHEf1SFEFN', 'qq:003OUlho2HcRHC']);

  assert.deepEqual({ provider: target(track.album.id).provider, id: target(track.album.id).id }, { provider: 'qq', id: '002fRO0N4FftzY' });
  assert.deepEqual({ provider: target(track.artists[1].id).provider, id: target(track.artists[1].id).id }, { provider: 'qq', id: '003OUlho2HcRHC' });
});

test('嵌套 ID：网易云 track/album/artist 在活跃账号为 QQ 时仍路由到 netease', () => {
  activeProvider = 'qq';
  const track = tagTrack('netease', {
    id: 186001,
    name: 'Song',
    album: { id: 123456, name: 'Album', artists: [{ id: 789, name: 'A' }] },
    artists: [{ id: 789, name: 'A' }],
  });
  assert.equal(track.id, 'netease:186001');
  assert.equal(track.album.id, 'netease:123456');
  assert.equal(track.album.artists[0].id, 'netease:789');
  assert.equal(track.artists[0].id, 'netease:789');
  assert.deepEqual({ provider: target(track.album.id).provider, id: target(track.album.id).id }, { provider: 'netease', id: '123456' });
  assert.deepEqual({ provider: target(track.artists[0].id).provider, id: target(track.artists[0].id).id }, { provider: 'netease', id: '789' });

  const album = tagAlbum('netease', { id: 123456, artistId: 789, artists: [{ id: 789 }] });
  assert.equal(album.id, 'netease:123456');
  assert.equal(album.artistId, 'netease:789');
  assert.equal(album.artists[0].id, 'netease:789');
  assert.equal(target(album.artistId).provider, 'netease');
  assert.equal(tagArtist('netease', { id: 789 }).id, 'netease:789');
});

test('嵌套 ID：空字符串/缺失/null 原样保留，不生成 provider: 空 id', () => {
  activeProvider = 'netease';
  const track = tagTrack('qq', {
    id: '',
    album: { id: '', artistId: null, artists: [{ id: '' }, { id: null }, {}] },
    artists: [{ id: undefined }, { id: '' }],
  });
  assert.equal(track.id, '');
  assert.equal(track.album.id, '');
  assert.equal(track.album.artistId, null);
  assert.deepEqual(track.album.artists.map((x) => x.id), ['', null, undefined]);
  assert.deepEqual(track.artists.map((x) => x.id), [undefined, '']);
  assert.equal(tagAlbum('qq', { id: null, artistId: '' }).id, null);
  assert.equal(tagAlbum('qq', { id: null, artistId: '' }).artistId, '');
  assert.equal(tagArtist('qq', { id: undefined }).id, undefined);
  assert.equal(tagAlbum('qq', null), null);
  assert.equal(tagTrack('qq', undefined), undefined);
});

test('嵌套 ID：已带任意平台前缀不二次编码（幂等）', () => {
  activeProvider = 'netease';
  const track = tagTrack('qq', {
    id: 'qq:abc',
    album: { id: 'netease:42', artistId: 'qq:def', artists: [{ id: 'qq:ghi' }, { id: 'netease:99' }] },
    artists: [{ id: 'qq:jkl' }, { id: 'netease:77' }],
  });
  assert.equal(track.id, 'qq:abc');
  assert.equal(track.album.id, 'netease:42');
  assert.equal(track.album.artistId, 'qq:def');
  assert.deepEqual(track.album.artists.map((x) => x.id), ['qq:ghi', 'netease:99']);
  assert.deepEqual(track.artists.map((x) => x.id), ['qq:jkl', 'netease:77']);
  assert.equal(tagEntityIdViaTag('qq', 'qq:abc'), 'qq:abc');
});

function tagEntityIdViaTag(provider, id) {
  return tagArtist(provider, { id }).id;
}

test('嵌套 ID：不修改传入对象（浅拷贝嵌套对象）', () => {
  const album = { id: 'alb', artists: [{ id: 'a1' }] };
  const artist = { id: 'a2' };
  const track = { id: 't1', album, artists: [artist] };
  const tagged = tagTrack('qq', track);
  assert.notEqual(tagged, track);
  assert.notEqual(tagged.album, album);
  assert.notEqual(tagged.album.artists, album.artists);
  assert.notEqual(tagged.album.artists[0], album.artists[0]);
  assert.notEqual(tagged.artists, track.artists);
  assert.notEqual(tagged.artists[0], artist);
  assert.equal(track.id, 't1');
  assert.equal(album.id, 'alb');
  assert.equal(album.artists[0].id, 'a1');
  assert.equal(artist.id, 'a2');
  assert.equal(tagged.album.id, 'qq:alb');
  assert.equal(tagged.album.artists[0].id, 'qq:a1');
  assert.equal(tagged.artists[0].id, 'qq:a2');
});

test('target：14 位含字母裸 QQ MID 推断为 qq，纯数字网易云 ID 不误判', () => {
  activeProvider = 'netease';
  const mid = target('0039MnYb0qxYhV');
  assert.equal(mid.provider, 'qq');
  assert.equal(mid.id, '0039MnYb0qxYhV');
  const short = target('abc123');
  assert.equal(short.provider, 'netease');
  const pureDigits14 = target('12345678901234');
  assert.equal(pureDigits14.provider, 'netease');
  assert.equal(pureDigits14.id, '12345678901234');
  const tooLong = target('0039MnYb0qxYhV0');
  assert.equal(tooLong.provider, 'netease');
  const prefixed = target('netease:0039MnYb0qxYhV');
  assert.equal(prefixed.provider, 'netease');
  assert.equal(prefixed.id, '0039MnYb0qxYhV');
  activeProvider = 'qq';
  assert.equal(target('12345678901234').provider, 'qq');
  assert.equal(target('netease:186001').provider, 'netease');
});
