// 控制台启动器 node 候选顺序测试（Windows 优先绝对路径）。
// 运行：node --test tests/console-launcher-node-candidates.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

// 导入 console-launcher 会触发控制台存活探测；mock 成已存活，避免真的连端口或启动进程。
globalThis.fetch = async () => ({ ok: true });
globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
  platform: 'windows',
  t: (message) => String(message),
  setting: () => '',
  ui: { toast: () => {} },
  spawn: () => ({ pid: 1, kill() {} }),
};

const { nodeCandidates } = await import('../shared/console-launcher.js');
await new Promise((resolve) => setTimeout(resolve, 10));

test('Windows 候选顺序把 Program Files node.exe（含 x86）放在 node 之前', () => {
  globalThis.host.platform = 'windows';
  assert.deepEqual(nodeCandidates(), [
    'C:/Program Files/nodejs/node.exe',
    'C:/Program Files (x86)/nodejs/node.exe',
    'node',
  ]);
});

test('其它平台候选顺序保留 node 在前与既有回退路径', () => {
  globalThis.host.platform = 'darwin';
  assert.deepEqual(nodeCandidates(), [
    'node',
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
  ]);
  globalThis.host.platform = 'linux';
  assert.deepEqual(nodeCandidates(), [
    'node',
    '/usr/bin/node',
    '/usr/local/bin/node',
    '/snap/bin/node',
  ]);
});
