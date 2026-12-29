// 社区改动第二轮吸纳回归测试（项 3）：inspectAudio 无长度 MP3 识别
// 运行：node --test tests/community-absorb-r2-probe.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectAudio } from '../shared/audio-probe.js';

// ---------- 项 3：inspectAudio 无长度 MP3 识别 ----------

test('inspectAudio: chunked 无 Xing 头的 MP3 帧仍识别为 mp3 并给出采样率/码率', () => {
  // MPEG1 Layer III, 128kbps, 44100Hz, stereo: 0xFF 0xFB 0x90 0x00
  const bytes = new Uint8Array(256);
  bytes.set([0xff, 0xfb, 0x90, 0x00], 0);
  const info = inspectAudio(bytes, NaN);
  assert.equal(info.container, 'mp3');
  assert.equal(info.codec, 'mp3');
  assert.equal(info.sampleRate, 44100);
  assert.equal(info.headerKbps, 128);
});

test('inspectAudio: 非音频随机字节不误判', () => {
  const bytes = new Uint8Array(256);
  bytes.fill(0x11);
  const info = inspectAudio(bytes, NaN);
  assert.notEqual(info.container, 'mp3');
});
