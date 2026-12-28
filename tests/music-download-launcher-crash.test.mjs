// 控制台进程退出后，console-launcher 应重置状态，下次操作可重新拉起。
// 使用真实宿主 3.2.0 host.spawn 的冻结普通对象形状：只有 wait()，没有事件接口/exitCode/killed。
// 运行：node --test tests/music-download-launcher-crash.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const procs = [];
let spawnCount = 0;
let online = false;

function createHostProcess(pid) {
  let settle;
  const waitPromise = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  const proc = Object.freeze({
    pid,
    write() {},
    closeStdin() {},
    readLine: async () => null,
    wait: () => waitPromise,
    errorOutput: () => '',
    kill: () => { settle.resolve(0); },
  });
  return {
    proc,
    exit: (code = 0) => settle.resolve(code),
    fail: (error = new Error('process failed')) => settle.reject(error),
  };
}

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
    const entry = createHostProcess(9000 + spawnCount);
    procs.push({ bin, args, ...entry });
    return entry.proc;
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

test('真实宿主 wait() 形状：退出（resolve/reject）后重置，下一次 ensure 可重新拉起；在线时保持幂等', async () => {
  assert.equal(spawnCount, 1, '模块加载应尝试拉起一次');
  assert.equal(launcher.consoleStatus().launched, true);

  procs[0].exit(1);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(launcher.consoleStatus().launched, false);
  assert.equal(isConsoleAlive(), false);

  const retry = await launcher.ensureConsoleRunning({ waitMs: 0 });
  assert.equal(retry.ok, false);
  assert.equal(spawnCount, 2, 'wait() resolve 后应允许再次 spawn');

  procs[1].fail(new Error('exit failed'));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(launcher.consoleStatus().launched, false, 'wait() reject 也应重置进程状态');

  const retryAgain = await launcher.ensureConsoleRunning({ waitMs: 0 });
  assert.equal(retryAgain.ok, false);
  assert.equal(spawnCount, 3, 'wait() reject 后应允许再次 spawn');

  online = true;
  const ok = await launcher.ensureConsoleRunning({ waitMs: 200 });
  assert.equal(ok.ok, true);
  assert.equal(spawnCount, 3, '控制台已在线时不应重复拉起');
  launcher.shutdownConsole();
});
