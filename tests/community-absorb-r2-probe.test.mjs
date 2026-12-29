// 社区改动第二轮吸纳回归测试（项 3）：inspectAudio 无长度 MP3 识别
// 运行：node --test tests/community-absorb-r2-probe.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectAudio } from '../shared/audio-probe.js';

// ---------- 项 3：inspectAudio 无长度 MP3 识别 ----------

// MPEG1 Layer III, 128kbps, 44100Hz, stereo: 0xFF 0xFB 0x90 0x00，帧长 417 字节
function makeMp3Frames(total = 2048) {
  const bytes = new Uint8Array(total);
  const frameLength = 417;
  for (let at = 0; at + 4 <= total; at += frameLength) {
    bytes.set([0xff, 0xfb, 0x90, 0x00], at);
  }
  return bytes;
}

function pseudoRandomBytes(length, seed = 0x12345678) {
  const bytes = new Uint8Array(length);
  let x = seed >>> 0;
  for (let i = 0; i < length; i++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    bytes[i] = x & 0xff;
  }
  return bytes;
}

test('inspectAudio: 2048 字节窗口内连续多帧无 Xing 的 MP3 识别为 mp3 并给出采样率/码率', () => {
  const bytes = makeMp3Frames(2048);
  const info = inspectAudio(bytes, NaN);
  assert.equal(info.container, 'mp3');
  assert.equal(info.codec, 'mp3');
  assert.equal(info.sampleRate, 44100);
  assert.equal(info.headerKbps, 128);
});

test('inspectAudio: 单个合法帧头后接随机垃圾（第二帧头不成立）不误判为 mp3', () => {
  const bytes = pseudoRandomBytes(2048);
  bytes.set([0xff, 0xfb, 0x90, 0x00], 0);
  const info = inspectAudio(bytes, NaN);
  assert.notEqual(info.container, 'mp3');
});

test('inspectAudio: 非音频随机字节不误判', () => {
  const bytes = new Uint8Array(256);
  bytes.fill(0x11);
  const info = inspectAudio(bytes, NaN);
  assert.notEqual(info.container, 'mp3');
});
