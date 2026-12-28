// 控制台进程退出后，console-launcher 应重置状态，下次操作可重新拉起。
// 运行：node --test tests/music-download-launcher-crash.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

const procs = [];
let spawnCount = 0;
let online = false;

globalThis.host = {
  __console: true,
  dir: 'C:/fake-plugin',
  platform: process.platform,
  t: (m) => String(m),
  setting: () => '',
  storage: { get: () => undefined, set: () => {}, remove: () => {} },
  files: { readText: () => '', write: () => {} },
  ui: { toast: () => {} },
  spawn: (bin, args) => {
    spawnCount += 1;
    const proc = new EventEmitter();
    proc.pid = 9000 + spawnCount;
    proc.killed = false;
    proc.kill = () => { proc.killed = true; proc.emit('exit', 0); };
    procs.push({ bin, args, proc });
    return proc;
  },
};
globalThis.fetch = async (url) => {
  if (!online) throw new Error('offline');
  return { ok: true, status: 200 };
};

const originalWarn = console.warn;
console.warn = () => {};
const launcher = await import('../shared/console-launcher.js');
const { isConsoleAlive } = await import('../shared/console-state.js');
await new Promise((r) => setTimeout(r, 30));
console.warn = originalWarn;

test('控制台进程退出后重置，下一次 ensure 可重新拉起；在线时保持幂等', async () => {
  assert.equal(spawnCount, 1, '模块加载应尝试拉起一次');
  assert.equal(launcher.consoleStatus().launched, true);

  procs[0].proc.emit('exit', 1);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(launcher.consoleStatus().launched, false);
  assert.equal(isConsoleAlive(), false);

  const retry = await launcher.ensureConsoleRunning({ waitMs: 0 });
  assert.equal(retry.ok, false);
  assert.equal(spawnCount, 2, '进程退出后应允许再次 spawn');

  online = true;
  const ok = await launcher.ensureConsoleRunning({ waitMs: 200 });
  assert.equal(ok.ok, true);
  assert.equal(spawnCount, 2, '控制台已在线时不应重复拉起');
  launcher.shutdownConsole();
});
