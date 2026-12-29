// QQ 自建歌单防御排序回归测试。
// 运行：node --test tests/qq-created-playlists-order.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as accounts from '../shared/accounts.js';
import { credSet } from '../shared/credential-store.js';
import { switchAccount } from '../providers/qq/login.js';
import { fetchCreatedPlaylists, playlists } from '../providers/qq/api.js';

const storage = new Map();
const files = new Map();
const calls = [];
const rowsByUin = new Map();
let handler = async () => ({ code: 0, req_0: { code: 0, data: {} } });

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
  crypto: { md5: (text) => 'md5:' + String(text).length },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  if (!u.includes('/cgi-bin/musics.fcg')) throw new Error('未预期的请求地址：' + u);
  const body = JSON.parse(options.body || '{}');
  const call = { method: body.req_0?.method, param: body.req_0?.param };
  calls.push(call);
  const data = await handler(call);
  return { ok: true, status: 200, json: async () => ({ code: 0, req_0: { code: 0, data } }) };
};

const seedAccount = (userId) => accounts.upsert('qq', {
  id: String(userId), name: 'u' + userId, imageUrl: '',
  credential: { uin: String(userId), musickey: 'key-' + userId, loginType: 6 },
});
let epochSeq = 7000;
const reset = (userId = '100') => {
  storage.clear();
  files.clear();
  calls.length = 0;
  rowsByUin.clear();
  accounts.clear('qq');
  credSet('p:qq:sessionEpoch', epochSeq += 100);
  seedAccount('100');
  seedAccount('200');
  switchAccount(userId);
  calls.length = 0;
};

const unsortedRows = [
  { tid: 11, dirid: 1, dirName: 'Second', title: 'Second', sortWeight: 20002, songNum: 2, picUrl: 'https://y.qq.com/photo_new/second.jpg' },
  { tid: 12, dirid: 2, dirName: 'MissingA', title: 'MissingA', songNum: 1 },
  { tid: 201, dirid: 201, dirName: '我喜欢', title: '我喜欢', sortWeight: 0, songNum: 5 },
  { tid: 13, dirid: 3, dirName: 'First', title: 'First', sortWeight: 20001, songNum: 3 },
  { tid: 14, dirid: 4, dirName: 'BadWeight', title: 'BadWeight', sortWeight: 'not-a-number', songNum: 4 },
  { tid: 15, dirid: 5, dirName: 'MissingB', title: 'MissingB', songNum: 6 },
  { tid: 16, dirid: 6, dirName: 'NumericString', title: 'NumericString', sortWeight: '100', songNum: 7 },
];

test('fetchCreatedPlaylists 写入缓存前稳定排序：201 优先、sortWeight 升序、缺值保持原相对顺序且字段不丢', async () => {
  reset('100');
  rowsByUin.set('100', unsortedRows);
  handler = async (call) => (call.method === 'GetPlaylistByUin' ? { v_playlist: rowsByUin.get(String(call.param.uin)) } : {});

  const rows = await fetchCreatedPlaylists();
  assert.deepEqual(rows.map((x) => x.dirName), [
    '我喜欢', 'NumericString', 'First', 'Second', 'MissingA', 'BadWeight', 'MissingB',
  ]);
  assert.equal(rows[0].dirid, 201);
  const second = rows.find((x) => x.dirName === 'Second');
  assert.equal(second.tid, 11);
  assert.equal(second.sortWeight, 20002);
  assert.equal(second.songNum, 2);
  assert.equal(second.picUrl, 'https://y.qq.com/photo_new/second.jpg');
  assert.equal(calls.length, 1);
});

test('playlists() 复用已排序缓存，201 被 specialDir 过滤后顺序与缓存一致', async () => {
  reset('100');
  rowsByUin.set('100', unsortedRows);
  handler = async (call) => (call.method === 'GetPlaylistByUin' ? { v_playlist: rowsByUin.get(String(call.param.uin)) } : {});

  await fetchCreatedPlaylists();
  const list = await playlists();
  assert.deepEqual(list.map((x) => x.name), [
    'NumericString', 'First', 'Second', 'MissingA', 'BadWeight', 'MissingB',
  ]);
  assert.equal(list.every((x) => x.mine === true && x.fixed === false), true);
  assert.equal(calls.length, 1, 'playlists() 应命中 fetchCreatedPlaylists 的缓存');
});

test('切号不串缓存：不同 uin 各自排序与缓存，切回旧账号重新请求不读新账号缓存', async () => {
  reset('100');
  rowsByUin.set('100', unsortedRows);
  rowsByUin.set('200', [
    { tid: 21, dirid: 1, dirName: 'OtherSecond', title: 'OtherSecond', sortWeight: 50 },
    { tid: 22, dirid: 2, dirName: 'OtherFirst', title: 'OtherFirst', sortWeight: 10 },
  ]);
  handler = async (call) => (call.method === 'GetPlaylistByUin' ? { v_playlist: rowsByUin.get(String(call.param.uin)) } : {});

  const first = await playlists();
  assert.deepEqual(first.map((x) => x.name), ['NumericString', 'First', 'Second', 'MissingA', 'BadWeight', 'MissingB']);
  assert.equal(calls.at(-1).param.uin, '100');

  switchAccount('200');
  const second = await playlists();
  assert.deepEqual(second.map((x) => x.name), ['OtherFirst', 'OtherSecond']);
  assert.equal(calls.at(-1).param.uin, '200');
  assert.equal(calls.filter((x) => x.method === 'GetPlaylistByUin').length, 2);

  switchAccount('100');
  const back = await playlists();
  assert.deepEqual(back.map((x) => x.name), ['NumericString', 'First', 'Second', 'MissingA', 'BadWeight', 'MissingB']);
  assert.equal(calls.filter((x) => x.method === 'GetPlaylistByUin').length, 3, '切回旧账号必须重新取数而不是串用新账号缓存');
  assert.equal(calls.at(-1).param.uin, '100');
});

test('dirId 驼峰也能识别 201；无 sortWeight 时保持原顺序不变', async () => {
  reset('100');
  rowsByUin.set('100', [
    { tid: 31, dirId: 3, title: 'C' },
    { tid: 32, dirId: 201, title: 'Liked' },
    { tid: 33, dirId: 4, title: 'A' },
    { tid: 34, dirId: 5, title: 'B' },
  ]);
  handler = async (call) => (call.method === 'GetPlaylistByUin' ? { v_playlist: rowsByUin.get(String(call.param.uin)) } : {});
  const rows = await fetchCreatedPlaylists();
  assert.deepEqual(rows.map((x) => x.title), ['Liked', 'C', 'A', 'B']);
});

test('边界：空白 dirid 回退 dirId=201；空白 sortWeight 按缺失处理并排在有效权重之后', async () => {
  reset('100');
  rowsByUin.set('100', [
    { tid: 41, dirid: '', dirId: 201, title: 'LikedBlankDirid', sortWeight: ' ' },
    { tid: 42, dirid: 1, title: 'SpaceWeight', sortWeight: ' ' },
    { tid: 43, dirid: 2, title: 'Heavy', sortWeight: 20 },
    { tid: 44, dirid: 3, title: 'EmptyWeight', sortWeight: '' },
    { tid: 45, dirid: 4, title: 'Light', sortWeight: ' 10 ' },
    { tid: 46, dirid: 5, title: 'Zero', sortWeight: 0 },
  ]);
  handler = async (call) => (call.method === 'GetPlaylistByUin' ? { v_playlist: rowsByUin.get(String(call.param.uin)) } : {});
  const rows = await fetchCreatedPlaylists();
  assert.deepEqual(rows.map((x) => x.title), [
    'LikedBlankDirid', 'Zero', 'Light', 'Heavy', 'SpaceWeight', 'EmptyWeight',
  ]);
  assert.equal(rows[0].dirid, '');
  assert.equal(rows[0].dirId, 201);
});
