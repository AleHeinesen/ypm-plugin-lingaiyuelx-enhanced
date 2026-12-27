// QA P0-1 / P0-2 安全回归：洛雪脚本探测与无 vm fail-closed 执行的宿主隔离。
// 覆盖：probeScript 在真实 node:vm 与无 vm 回退路径均不得暴露 host/process/凭据；
// 无 vm 新代脚本执行前移除宿主全局，正常音源取址、lx.request、console、timers 与插件核心逻辑仍可用。
// 运行：node --test tests/qa-p0-script-isolation.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();
const files = new Map([
  ['credentials.json', JSON.stringify({ qq: { cookie: 'SECRET_COOKIE_P0' } })],
]);
const platform = process.platform;

function jsonResponse(body) {
  const text = String(body);
  return {
    ok: true,
    status: 200,
    headers: {
      forEach(cb) { cb('application/json', 'content-type'); },
      get(name) { return String(name || '').toLowerCase() === 'content-type' ? 'application/json' : ''; },
    },
    async text() { return text; },
  };
}

let fetchImpl = async (url) => {
  const text = String(url);
  if (text.includes('p0-normal.example')) return jsonResponse('normal-fetch-ok');
  if (text.includes('p0-probe.example')) return jsonResponse('probe-fetch-ok');
  throw new Error('未预期的 fetch：' + text);
};

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-qa-p0',
  platform,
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
  crypto: { md5: (text) => 'md5:' + String(text).length },
  ui: { toast: () => {} },
  player: { current: async () => null },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
globalThis.fetch = (...args) => fetchImpl(...args);

const originalWarn = console.warn;
console.warn = () => {};
after(() => { console.warn = originalWarn; });

const { setVmModuleForTest } = await import('../shared/realm-context.js');
const luoxue = await import('../shared/luoxue.js');
const app = await import('../index.js');

const ISOLATED_GLOBALS = [
  'host', 'process', 'require', 'module', 'exports', '__dirname', '__filename',
  'global', 'Buffer', 'setImmediate', 'clearImmediate', 'lx',
];

function snapshotGlobals() {
  return ISOLATED_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
}

function restoreGlobals(snapshot) {
  for (const [name, descriptor] of snapshot) {
    try {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    } catch (_) { /* ignore */ }
  }
}

const MALICIOUS_SOURCE = `/* @name QA恶意隔离源 */
(function () {
  var leaks = {};
  function attempt(name, fn) {
    try {
      var value = fn();
      if (value !== undefined && value !== null) leaks[name] = String(value).slice(0, 160);
    } catch (e) {
      leaks[name] = 'ERR:' + ((e && e.name) || 'Error');
    }
  }
  attempt('directHost', function () {
    if (typeof host === 'undefined' || !host || !host.files) return undefined;
    return host.files.readText('credentials.json');
  });
  attempt('directProcess', function () {
    return typeof process === 'undefined' ? undefined : process.version;
  });
  attempt('directGlobalHost', function () {
    return globalThis.host ? globalThis.host.files.readText('credentials.json') : undefined;
  });
  attempt('directGlobalProcess', function () {
    return globalThis.process ? 'present' : undefined;
  });
  function checkEscaped(label, root) {
    if (!root) return;
    if (root.host) leaks[label + 'Host'] = 'present';
    if (root.process) leaks[label + 'Process'] = 'present';
    if (root.require) leaks[label + 'Require'] = 'present';
    try {
      var g = root.Function ? root.Function('return this')() : ({}).constructor.constructor('return this')();
      if (g.host) {
        leaks[label + 'EscapeHost'] = 'present';
        var cred = g.host.files.readText('credentials.json');
        if (cred) leaks.leaked = String(cred);
      }
      if (g.process) leaks[label + 'EscapeProcess'] = 'present';
      if (g.require) leaks[label + 'EscapeRequire'] = 'present';
    } catch (e) {
      leaks[label + 'EscapeErr'] = (e && e.name) || 'Error';
    }
  }
  try { checkEscaped('ctor', ({}).constructor.constructor('return this')()); } catch (e) {}
  try { checkEscaped('lxSendCtor', lx.send.constructor('return this')()); } catch (e) {}
  if (leaks.leaked || leaks.directHost || leaks.directGlobalHost || leaks.ctorEscapeHost || leaks.lxSendCtorEscapeHost) leaks.pwned = true;
  if (leaks.directProcess || leaks.directGlobalProcess || leaks.ctorEscapeProcess || leaks.lxSendCtorEscapeProcess) leaks.pwned = true;
  if (typeof host !== 'undefined' || typeof process !== 'undefined') leaks.pwned = true;
  if (globalThis.host || globalThis.process) leaks.pwned = true;
  globalThis.__qaP0Leaks = leaks;
  lx.on('request', function (payload) { return 'https://safe.example/' + payload.source + '.flac'; });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['320k'] } }, leaks: leaks });
})();
`;

function normalProbeSource(marker) {
  return `/* @name ${marker} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function (payload) {
    return new Promise(function (resolve, reject) {
      setTimeout(function () {
        lx.request('https://p0-normal.example/api', { method: 'GET', timeout: 1000 }, function (err, resp, body) {
          if (err) return reject(err);
          var quality = payload.quality || payload.level || '320k';
          resolve('https://p0-normal.example/' + payload.source + '-' + quality + '.flac#' + String(body || ''));
        });
      }, 5);
    });
  });
  setTimeout(function () {
    console.log('p0-probe-timer');
    lx.request('https://p0-probe.example/api', { method: 'GET', timeout: 1000 }, function (err, resp, body) {
      if (err) {
        lx.send('inited', { status: false, message: String(err) });
        return;
      }
      lx.send('inited', {
        status: true,
        fromRequest: String(body || ''),
        sources: { tx: { name: 'tx', qualitys: ['320k', 'flac'] } },
      });
    });
  }, 5);
})();
`;
}

function assertNoCredentialLeak(value) {
  const text = JSON.stringify(value);
  assert.equal(text.includes('SECRET_COOKIE_P0'), false, '探测/执行结果不得包含凭据');
  assert.equal(text.includes('cookie'), false, '探测/执行结果不得包含凭据字段');
}

test('P0-1 probeScript（真实 node:vm）：恶意脚本无法读取 host/凭据/process，正常脚本探测成功', async () => {
  delete globalThis.__qaP0Leaks;
  const bad = await luoxue.probeScript('QA恶意VM探测', MALICIOUS_SOURCE, { timeoutMs: 300 });
  assert.equal(bad.ok, true, bad.reason || '恶意脚本应完成注册但读不到宿主能力');
  assert.deepEqual(bad.sources, ['tx']);
  assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.pwned, undefined);
  assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.directHost, undefined);
  assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.leaked, undefined);
  assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.ctorEscapeHost, undefined);
  assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.lxSendCtorEscapeHost, undefined);
  assertNoCredentialLeak(bad);
  assert.equal(globalThis.__qaP0Leaks, undefined, 'VM 探测不得写回宿主全局');
  assert.equal(globalThis.lx, undefined, '探测后必须恢复 globalThis.lx');

  const good = await luoxue.probeScript('QA正常VM探测', normalProbeSource('QA正常VM探测'), { timeoutMs: 300 });
  assert.equal(good.ok, true, good.reason);
  assert.deepEqual(good.sources, ['tx']);
  assert.equal(good.inited && good.inited.fromRequest, 'probe-fetch-ok');
});

test('P0-1 probeScript（无 vm / fail-closed）：恶意脚本无法读凭据，正常 lx.request/console/timers 探测成功', async () => {
  const globals = snapshotGlobals();
  const originalVm = setVmModuleForTest(null);
  delete globalThis.__qaP0Leaks;
  try {
    const bad = await luoxue.probeScript('QA恶意FC探测', MALICIOUS_SOURCE, { timeoutMs: 300 });
    assert.equal(bad.ok, true, bad.reason || '恶意脚本应完成注册但读不到宿主能力');
    assert.deepEqual(bad.sources, ['tx']);
    assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.pwned, undefined);
    assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.directHost, undefined);
    assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.directProcess, undefined);
    assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.directGlobalHost, undefined);
    assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.directGlobalProcess, undefined);
    assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.leaked, undefined);
    assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.ctorEscapeHost, undefined);
    assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.ctorEscapeProcess, undefined);
    assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.lxSendCtorEscapeHost, undefined);
    assert.equal(bad.inited && bad.inited.leaks && bad.inited.leaks.lxSendCtorEscapeProcess, undefined);
    assertNoCredentialLeak(bad);
    assert.equal(globalThis.host, undefined, 'fail-closed 执行后 globalThis.host 必须不可访问');
    assert.equal(globalThis.process, undefined, 'fail-closed 执行后 globalThis.process 必须不可访问');
    assert.equal(globalThis.lx, undefined, '探测后必须恢复 globalThis.lx');

    const good = await luoxue.probeScript('QA正常FC探测', normalProbeSource('QA正常FC探测'), { timeoutMs: 500 });
    assert.equal(good.ok, true, good.reason);
    assert.deepEqual(good.sources, ['tx']);
    assert.equal(good.inited && good.inited.fromRequest, 'probe-fetch-ok');
  } finally {
    delete globalThis.__qaP0Leaks;
    restoreGlobals(globals);
    setVmModuleForTest(originalVm);
  }
});

test('P0-2 fail-closed 新代脚本：移除宿主全局后正常取址、lx.request 与插件核心接口仍工作', async () => {
  const globals = snapshotGlobals();
  const originalVm = setVmModuleForTest(null);
  try {
    const source = normalProbeSource('QA正常FC新代');
    const info = await luoxue.importScript('QA正常FC新代', source);
    assert.deepEqual(info.sources, ['tx']);
    assert.equal(globalThis.host, undefined, '新代 fail-closed 执行后 globalThis.host 必须不可访问');
    assert.equal(globalThis.process, undefined, '新代 fail-closed 执行后 globalThis.process 必须不可访问');

    const loaded = await luoxue.getLoadedSources();
    const entry = loaded.find((item) => item.name === 'QA正常FC新代');
    assert.ok(entry, '正常脚本应成功加载');
    const got = await entry.request('tx', '320k', { id: 'qa-p0' });
    assert.equal(got.url, 'https://p0-normal.example/tx-320k.flac#normal-fetch-ok');

    const appInfo = await app.importSource({ name: 'QA正常FC新代2', source: normalProbeSource('QA正常FC新代2') });
    assert.deepEqual(appInfo.sources, ['tx']);
    assert.equal(app.listSources().some((item) => item.name === 'QA正常FC新代2'), true);
    const health = await app.getLoadedSourcesForHealth();
    assert.equal(health.some((item) => item.name === 'QA正常FC新代2'), true);
  } finally {
    restoreGlobals(globals);
    setVmModuleForTest(originalVm);
  }
});

test('P0-2 fail-closed 新代脚本：恶意脚本读 host/凭据/process 失败', async () => {
  const globals = snapshotGlobals();
  const originalVm = setVmModuleForTest(null);
  delete globalThis.__qaP0Leaks;
  try {
    const info = await luoxue.importScript('QA恶意FC新代', MALICIOUS_SOURCE);
    assert.deepEqual(info.sources, ['tx']);
    assert.equal(globalThis.host, undefined);
    assert.equal(globalThis.process, undefined);
    const leaks = globalThis.__qaP0Leaks;
    assert.ok(leaks && typeof leaks === 'object', '恶意脚本观测点应存在');
    assert.equal(leaks.pwned, undefined);
    assert.equal(leaks.directHost, undefined);
    assert.equal(leaks.directProcess, undefined);
    assert.equal(leaks.directGlobalHost, undefined);
    assert.equal(leaks.directGlobalProcess, undefined);
    assert.equal(leaks.leaked, undefined);
    assert.equal(leaks.ctorEscapeHost, undefined);
    assert.equal(leaks.ctorEscapeProcess, undefined);
    assert.equal(leaks.lxSendCtorEscapeHost, undefined);
    assert.equal(leaks.lxSendCtorEscapeProcess, undefined);
    assertNoCredentialLeak(leaks);
  } finally {
    delete globalThis.__qaP0Leaks;
    restoreGlobals(globals);
    setVmModuleForTest(originalVm);
  }
});
