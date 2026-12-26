// QQ 曲目付费/VIP 与无可播地址的可用性策略测试（离线）。
// 运行：node --test tests/qq-track-availability.test.mjs
// 只读 shared/policy.js 的 fallback 开关；不发起任何网络请求。
import test from 'node:test';
import assert from 'node:assert/strict';

let fallbackSetting = true; // 宿主 boolean 设置：true 开启，false 或 "" 关闭

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
  platform: process.platform,
  t: (message) => String(message),
  setting: (key) => (key === 'fallback' ? fallbackSetting : ''),
  ui: { toast: () => {} },
};

const { track, playlistTrack } = await import('../providers/qq/models.js');

const rawSong = (fields = {}) => ({ mid: 'song-mid', name: 'Song', ...fields });

function shapes(value) {
  return [
    ['pay.pay_play', { pay: { pay_play: value } }],
    ['pay.payplay', { pay: { payplay: value } }],
    ['pay_play', { pay_play: value }],
    ['payplay', { payplay: value }],
  ];
}

test('fallback 开启时付费/VIP 曲目仍可点击以尝试回落', () => {
  fallbackSetting = true;
  for (const [label, fields] of shapes(1)) {
    assert.equal(track(rawSong(fields)).unavailable, false, `track ${label}`);
    assert.equal(playlistTrack(rawSong(fields)).unavailable, false, `playlistTrack ${label}`);
  }
  assert.equal(track(rawSong({ status: 1 })).unavailable, false);
  assert.equal(track(rawSong({ status: 2 })).unavailable, false);
  assert.equal(track(rawSong({ status: -1 })).unavailable, false);
  assert.equal(playlistTrack(rawSong({ status: 1 })).unavailable, false);
  assert.equal(playlistTrack(rawSong({ status: 2 })).unavailable, false);
  assert.equal(playlistTrack(rawSong({ status: -1 })).unavailable, false);
});

test('fallback 关闭时多种付费字段形状均置为不可用', () => {
  fallbackSetting = false;
  for (const [label, fields] of shapes(1)) {
    assert.equal(track(rawSong(fields)).unavailable, true, `track ${label} number`);
    assert.equal(playlistTrack(rawSong(fields)).unavailable, true, `playlistTrack ${label} number`);
  }
  for (const [label, fields] of shapes('1')) {
    assert.equal(track(rawSong(fields)).unavailable, true, `track ${label} string`);
    assert.equal(playlistTrack(rawSong(fields)).unavailable, true, `playlistTrack ${label} string`);
  }
});

test('wrapper 外层 pay 回退：fallback 关闭时仍能判定付费不可播', () => {
  fallbackSetting = false;
  const outerShapes = [
    ['pay.pay_play', { pay: { pay_play: 1 } }],
    ['pay.payplay', { pay: { payplay: '1' } }],
    ['pay_play', { pay_play: 1 }],
    ['payplay', { payplay: '1' }],
  ];
  for (const wrapperKey of ['songInfo', 'song_info', 'musicData', 'track']) {
    for (const [label, outer] of outerShapes) {
      const raw = { [wrapperKey]: { mid: 'song-mid', name: 'Song' }, ...outer };
      assert.equal(track(raw).unavailable, true, `track ${wrapperKey} + ${label}`);
      assert.equal(playlistTrack(raw).unavailable, true, `playlistTrack ${wrapperKey} + ${label}`);
    }
  }
});

test('wrapper 外层回退保留优先级且不误判 0/false', () => {
  fallbackSetting = false;
  // 内层显式 0 覆盖外层 1。
  const innerZero = { songInfo: { mid: 'song-mid', name: 'Song', pay_play: 0 }, pay_play: 1 };
  assert.equal(track(innerZero).unavailable, false);
  assert.equal(playlistTrack(innerZero).unavailable, false);
  // 外层只有 0 / false / 空值时不判付费。
  for (const outer of [{ pay_play: 0 }, { payplay: 0 }, { pay_play: false }, { payplay: '' }]) {
    const raw = { songInfo: { mid: 'song-mid', name: 'Song' }, ...outer };
    assert.equal(track(raw).unavailable, false, `track ${JSON.stringify(outer)}`);
    assert.equal(playlistTrack(raw).unavailable, false, `playlistTrack ${JSON.stringify(outer)}`);
  }
  // fallback 开启时外层付费曲目仍可点击。
  fallbackSetting = true;
  const paid = { songInfo: { mid: 'song-mid', name: 'Song' }, pay: { pay_play: 1 } };
  assert.equal(track(paid).unavailable, false);
  assert.equal(playlistTrack(paid).unavailable, false);
});

test('fallback 关闭时保留既有 status 不可用判定', () => {
  fallbackSetting = false;
  for (const status of [1, 2, -1, '1', '2', '-1']) {
    assert.equal(track(rawSong({ status })).unavailable, true, `track status=${status}`);
    assert.equal(playlistTrack(rawSong({ status })).unavailable, true, `playlistTrack status=${status}`);
  }
  for (const status of [0, 3, '0']) {
    assert.equal(track(rawSong({ status })).unavailable, false, `track status=${status}`);
    assert.equal(playlistTrack(rawSong({ status })).unavailable, false, `playlistTrack status=${status}`);
  }
});

test('fallback 关闭时非正数/空值/非数字付费字段不判为付费', () => {
  fallbackSetting = false;
  for (const value of [0, '0', -1, '', null, undefined, 'abc']) {
    for (const [label, fields] of shapes(value)) {
      assert.equal(track(rawSong(fields)).unavailable, false, `track ${label}=${String(value)}`);
      assert.equal(playlistTrack(rawSong(fields)).unavailable, false, `playlistTrack ${label}=${String(value)}`);
    }
  }
  // 字段优先级：pay_play 存在时以它为准（0 覆盖后面的 1）。
  assert.equal(track(rawSong({ pay: { pay_play: 0, payplay: 1 } })).unavailable, false);
  assert.equal(playlistTrack(rawSong({ pay: { pay_play: 0, payplay: 1 } })).unavailable, false);
  // 前一字段为空串时按 ?? 语义仍落在空串上，不回落读取后一字段。
  assert.equal(track(rawSong({ pay_play: '', payplay: 1 })).unavailable, false);
});

test('track 缺失 id 时在 fallback 关闭时不可用，开启时可点', () => {
  fallbackSetting = false;
  assert.equal(track({ name: 'Missing ID' }).unavailable, true);
  fallbackSetting = '';
  assert.equal(track({ name: 'Missing ID' }).unavailable, true);
  fallbackSetting = true;
  assert.equal(track({ name: 'Missing ID' }).unavailable, false);
  fallbackSetting = undefined;
  assert.equal(track({ name: 'Missing ID' }).unavailable, false);
});
