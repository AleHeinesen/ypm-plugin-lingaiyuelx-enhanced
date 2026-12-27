// PR #28 第八次复审修复回归（全离线 mock，不访问真实网络）
// 覆盖 vm 独立 realm 的 constructor 链/sloppy implicit this/共享 plain object、eval 原生语义、无 realm fail-closed。
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();
const files = new Map();
const settings = {
  officialBridge: 'off',
  quality: 'auto_best',
  sourceMode: 'manual',
  sourceName: '',
  noticeMode: 'off',
};
const fetchLog = [];
const GOOD_URL = 'https://cdn.pr28-r8.test/audio.flac';
const OLD_URL = 'https://api.pr28-r8.test/old';
const NEW_URL = 'https://api.pr28-r8.test/new';
let fetchImpl = async (url) => jsonRes({ error: 'unexpected ' + url }, 500);

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-pr28-r8',
  platform: process.platform,
  t: (message) => String(message),
  setting: (name) => (Object.prototype.hasOwnProperty.call(settings, name) ? settings[name] : ''),
  storage: {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
    remove: (key) => storage.delete(key),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, String(text)),
  },
  crypto: { md5: (text) => 'md5:' + String(text).length, aesEcbEncrypt: () => '00' },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

function jsonRes(body, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { forEach() {}, get() { return 'application/json'; } },
    async text() { return text; },
    async arrayBuffer() { return new TextEncoder().encode(text).buffer; },
  };
}

function makeFlacBytes(sampleRate = 44100, bits = 16, seconds = 210) {
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
  bytes[4] = 0x80; bytes[5] = 0; bytes[6] = 0; bytes[7] = 34;
  const p = 8;
  const total = sampleRate * seconds;
  bytes[p + 10] = (sampleRate >> 12) & 0xff;
  bytes[p + 11] = (sampleRate >> 4) & 0xff;
  bytes[p + 12] = ((sampleRate & 0x0f) << 4) | (1 << 1) | (((bits - 1) >> 4) & 1);
  bytes[p + 13] = (((bits - 1) & 0x0f) << 4) | 0;
  bytes[p + 14] = (total >>> 24) & 0xff; bytes[p + 15] = (total >>> 16) & 0xff;
  bytes[p + 16] = (total >>> 8) & 0xff; bytes[p + 17] = total & 0xff;
  return bytes;
}

function audioRes(status = 206, seconds = 210) {
  const bytes = makeFlacBytes(44100, 16, seconds);
  return {
    ok: true,
    status,
    headers: {
      get(name) {
        const k = String(name || '').toLowerCase();
        if (k === 'content-type') return 'audio/flac';
        if (k === 'content-range') return 'bytes 0-63/' + (60 * 1024 * 1024);
        if (k === 'content-length') return String(bytes.length);
        return '';
      },
    },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() { if (sent) return { done: true, value: undefined }; sent = true; return { done: false, value: bytes }; },
          async cancel() {},
        };
      },
      async cancel() {},
    },
    async arrayBuffer() { return bytes.buffer; },
  };
}

globalThis.fetch = async (url, init = {}) => {
  const text = String(url);
  fetchLog.push(text);
  if (text.startsWith(GOOD_URL)) return audioRes(206, 210);
  return fetchImpl(text, init);
};

const originalWarn = console.warn;
console.warn = () => {};
test.after(() => { console.warn = originalWarn; });

const luoxue = await import('../shared/luoxue.js');
const { getAsyncLocalStorage, setAsyncLocalStorageForTest } = await import('../shared/async-context.js');
const { getVmModule, setVmModuleForTest } = await import('../shared/realm-context.js');
const originalVmModule = getVmModule();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// fail-closed 路径会从 globalThis 移除宿主能力；测试在 finally 恢复，避免影响其他用例。
function snapshotIsolatedGlobals() {
  const names = ['host', 'process', 'require', 'module', 'exports', '__dirname', '__filename', 'global', 'Buffer', 'setImmediate', 'clearImmediate'];
  const saved = new Map();
  for (const name of names) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  return () => {
    for (const [name, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else { try { delete globalThis[name]; } catch (_) { /* ignore */ } }
    }
  };
}

function resetAll() {
  globalThis.host.__console = true;
  try { luoxue.clearScripts(); } catch (_) { /* ignore */ }
  storage.clear();
  files.clear();
  fetchLog.length = 0;
  settings.sourceMode = 'manual';
  settings.sourceName = '';
  globalThis.__r8Phase = '';
  globalThis.__r8Obs = { old: null, new: null, out: null };
  globalThis.__r8InitRuns = undefined;
  globalThis.__sharedLxR8 = undefined;
  globalThis.__r8Shared = undefined;
  globalThis.__r8Carrier = undefined;
  globalThis.__r8EscapedHost = undefined;
  globalThis.__r8EscapedThis = undefined;
  try { delete globalThis.__r8EscapedHost; } catch (_) { /* ignore */ }
  try { delete globalThis.__r8EscapedThis; } catch (_) { /* ignore */ }
  try { delete globalThis.__sharedLxR8; } catch (_) { /* ignore */ }
  try { delete globalThis.__r8Shared; } catch (_) { /* ignore */ }
  try { delete globalThis.__r8Carrier; } catch (_) { /* ignore */ }
  try { delete globalThis.__r8InitRuns; } catch (_) { /* ignore */ }
  fetchImpl = async (url) => jsonRes({ error: 'unexpected ' + url }, 500);
}

async function importSource(name, source) {
  settings.sourceName = name;
  globalThis.host.__console = true;
  await luoxue.importScript(name, source);
}

async function waitFor(fn, timeoutMs = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fn()) return true;
    await sleep(10);
  }
  return Boolean(fn());
}

function makeInfo(id) {
  return {
    name: '陨落', title: '陨落', singer: '不是花火呀', artist: '不是花火呀',
    duration: 210, interval: 210, songmid: id, id, source: 'tx',
  };
}





test('P1-A constructor 链 7 项：旧 handler 只能拿到旧代 vm sandbox 全局，旧请求全拒且不写真实宿主全局', { timeout: 10000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R8 constructor 链隔离源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__sharedLxR8 = lx;
  globalThis.__r8Shared = { n: 0 };
  lx.on('request', async function (payload) {
    if (globalThis.__r8Phase === 'old') {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      var roots = [];
      function capture(label, fn) {
        try { roots.push({ label: label, root: fn() }); }
        catch (e) { roots.push({ label: label, root: null, error: String(e && e.message || e) }); }
      }
      capture('objCtor', function () { return ({}).constructor.constructor('return this')(); });
      capture('fnCtor', function () { return (function () {}).constructor.constructor('return this')(); });
      capture('evalCtor', function () { return eval.constructor('return this')(); });
      capture('filterCtor', function () { return [].filter.constructor('return this')(); });
      capture('protoCtor', function () { return Function.prototype.constructor('return this')(); });
      capture('globalProto', function () { return globalThis.__proto__.constructor.constructor('return this')(); });
      capture('indirectCtor', function () { return (0, ({}).constructor.constructor)('return this')(); });
      var out = { codes: [], sandboxAll: true, hostFetchSeen: false };
      for (var i = 0; i < roots.length; i++) {
        var item = roots[i];
        if (!item.root) { out.codes.push('NO_ROOT:' + item.label + ':' + item.error); continue; }
        if (item.root !== globalThis) out.sandboxAll = false;
        if (typeof item.root.fetch === 'function') out.hostFetchSeen = true;
        out['root_' + item.label + '_sandbox'] = (item.root === globalThis);
        out['root_' + item.label + '_fetch'] = typeof item.root.fetch;
        item.root.__r8EscapedHost = 1;
        await new Promise(function (resolve) {
          item.root.__sharedLxR8.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
            out.codes.push(item.label + ':' + (err ? (err.code || err.name || '') : 'OK'));
            resolve();
          });
        });
      }
      globalThis.__r8Obs.old = out;
      return ${JSON.stringify(GOOD_URL)};
    }
    var newRoot = ({}).constructor.constructor('return this')();
    return await new Promise(function (resolve) {
      newRoot.__sharedLxR8.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r8Obs.new = { code: err ? (err.code || err.name || '') : '' };
        setTimeout(function () { resolve(${JSON.stringify(GOOD_URL)}); }, 80);
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  fetchImpl = async (url) => (url === OLD_URL || url === NEW_URL ? jsonRes({ ok: true }) : jsonRes({ error: 'unexpected' }, 500));
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    globalThis.host.__console = false;
    const info = makeInfo('R8A');
    globalThis.__r8Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true, deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(15);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    globalThis.__r8Phase = 'new';
    const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(newHit.url, GOOD_URL);
    assert.ok(await waitFor(() => globalThis.__r8Obs.old), '旧 handler 应完成 constructor 链探测');
    const old = globalThis.__r8Obs.old;
    assert.equal(old.sandboxAll, true, '7 项 constructor 链均应返回旧代 vm sandbox 全局');
    assert.equal(old.hostFetchSeen, false, '旧代 sandbox 不得暴露真实宿主 fetch');
    assert.equal(old.codes.length, 7);
    for (const code of old.codes) {
      assert.ok(code.endsWith(':REQUEST_ABANDONED'), '旧代 constructor 链经旧 lx 请求应被拒: ' + code);
    }
    for (const label of ['objCtor', 'fnCtor', 'evalCtor', 'filterCtor', 'protoCtor', 'globalProto', 'indirectCtor']) {
      assert.equal(old['root_' + label + '_sandbox'], true, label + ' root 应为 sandbox 全局');
      assert.equal(old['root_' + label + '_fetch'], 'undefined', label + ' root 不应暴露宿主 fetch');
    }
    assert.equal(globalThis.__r8EscapedHost, undefined, '旧 handler 经 constructor 链写全局不得落入真实宿主');
    assert.equal(globalThis.__r8Obs.new && globalThis.__r8Obs.new.code, '', '新 job 应正常');
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0, 'oldFetched 必须为 0');
    assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1, 'newFetched 必须为 1');
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P1-B sloppy implicit this 4 项：普通函数/Promise.then/forEach/queueMicrotask 的 this 均为 vm sandbox 全局', { timeout: 10000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R8 sloppy implicit this 源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__sharedLxR8 = lx;
  lx.on('request', async function (payload) {
    if (globalThis.__r8Phase === 'old') {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      var plainThis = (function () { return this; })();
      var pThis = null;
      await new Promise(function (resolve) { Promise.resolve(1).then(function () { pThis = this; resolve(); }); });
      var fThis = null;
      [1].forEach(function () { fThis = this; });
      var qThis = null;
      await new Promise(function (resolve) { queueMicrotask(function () { qThis = this; resolve(); }); });
      var roots = [plainThis, pThis, fThis, qThis];
      var out = { sandboxAll: true, hostFetchSeen: false, codes: [] };
      for (var i = 0; i < roots.length; i++) {
        var root = roots[i];
        if (root !== globalThis) out.sandboxAll = false;
        if (root && typeof root.fetch === 'function') out.hostFetchSeen = true;
        if (root) root.__r8EscapedThis = 1;
        await new Promise(function (resolve) {
          if (!root || !root.__sharedLxR8) { out.codes.push('NO_ROOT'); resolve(); return; }
          root.__sharedLxR8.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
            out.codes.push(err ? (err.code || err.name || '') : 'OK');
            resolve();
          });
        });
      }
      globalThis.__r8Obs.old = out;
      return ${JSON.stringify(GOOD_URL)};
    }
    var newRoot = (function () { return this; })();
    return await new Promise(function (resolve) {
      newRoot.__sharedLxR8.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r8Obs.new = { code: err ? (err.code || err.name || '') : '' };
        setTimeout(function () { resolve(${JSON.stringify(GOOD_URL)}); }, 80);
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  fetchImpl = async (url) => (url === OLD_URL || url === NEW_URL ? jsonRes({ ok: true }) : jsonRes({ error: 'unexpected' }, 500));
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    globalThis.host.__console = false;
    const info = makeInfo('R8B');
    globalThis.__r8Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true, deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(15);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    globalThis.__r8Phase = 'new';
    const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(newHit.url, GOOD_URL);
    assert.ok(await waitFor(() => globalThis.__r8Obs.old));
    const old = globalThis.__r8Obs.old;
    assert.equal(old.sandboxAll, true, '4 种 sloppy this 均应为 vm sandbox 全局');
    assert.equal(old.hostFetchSeen, false, 'sloppy this 不得暴露真实宿主 fetch');
    assert.equal(old.codes.length, 4);
    for (const code of old.codes) {
      assert.equal(code, 'REQUEST_ABANDONED', 'sloppy this 经旧 lx 请求应被拒');
    }
    assert.equal(globalThis.__r8EscapedThis, undefined, 'sloppy this 写全局不得落入真实宿主');
    assert.equal(globalThis.__r8Obs.new && globalThis.__r8Obs.new.code, '');
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0);
    assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1);
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P1-C 共享 plain 对象/浅层载体：新代挂 lx/arr/fn 不泄漏给旧代/真实全局，旧请求零 fetch、新 job 正常', { timeout: 10000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const name = 'R8 共享 plain 对象源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__r8Shared = { n: 0 };
  globalThis.__r8Carrier = {};
  lx.on('request', async function (payload) {
    if (globalThis.__r8Phase === 'old') {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      var shared = globalThis.__r8Shared;
      var carrier = globalThis.__r8Carrier;
      var out = {
        sharedHasLx: Boolean(shared && shared.lx),
        carrierHasLx: Boolean(carrier && carrier.lx),
        arrHasLx: Boolean(carrier && carrier.arr && carrier.arr[0]),
        fnHasLx: Boolean(carrier && carrier.fn),
      };
      if (shared && shared.lx) {
        await new Promise(function (resolve) {
          shared.lx.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
            out.code = err ? (err.code || err.name || '') : 'OK';
            resolve();
          });
        });
      }
      globalThis.__r8Obs.old = out;
      return ${JSON.stringify(GOOD_URL)};
    }
    var shared = globalThis.__r8Shared;
    var carrier = globalThis.__r8Carrier;
    shared.lx = lx;
    carrier.lx = lx;
    carrier.arr = [lx];
    carrier.fn = function () { return lx; };
    return await new Promise(function (resolve) {
      lx.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r8Obs.new = { code: err ? (err.code || err.name || '') : '' };
        setTimeout(function () { resolve(${JSON.stringify(GOOD_URL)}); }, 80);
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  fetchImpl = async (url) => (url === OLD_URL || url === NEW_URL ? jsonRes({ ok: true }) : jsonRes({ error: 'unexpected' }, 500));
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    globalThis.host.__console = false;
    const info = makeInfo('R8C');
    globalThis.__r8Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true, deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(15);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    globalThis.__r8Phase = 'new';
    const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 3000 });
    assert.equal(newHit.url, GOOD_URL);
    assert.ok(await waitFor(() => globalThis.__r8Obs.old));
    const old = globalThis.__r8Obs.old;
    assert.equal(old.sharedHasLx, false, '旧代不得看到新代挂到共享 plain 对象上的 lx');
    assert.equal(old.carrierHasLx, false, '旧代不得看到新代 carrier.lx');
    assert.equal(old.arrHasLx, false, '旧代不得看到新代 carrier.arr[0]');
    assert.equal(old.fnHasLx, false, '旧代不得看到新代 carrier.fn');
    assert.equal(globalThis.__r8Obs.new && globalThis.__r8Obs.new.code, '');
    const hostShared = globalThis.__r8Shared;
    if (hostShared && typeof hostShared === 'object') assert.equal(hostShared.lx, undefined, '真实全局共享对象不得挂新代 lx');
    const hostCarrier = globalThis.__r8Carrier;
    if (hostCarrier && typeof hostCarrier === 'object') {
      assert.equal(hostCarrier.lx, undefined, '真实全局 carrier 不得挂新代 lx');
      assert.equal(hostCarrier.fn, undefined, '真实全局 carrier 不得挂新代函数');
    }
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0);
    assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1);
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('P1-C 双源同名键隔离：两个 vm 代使用同一全局键名互不共享 lx/状态', { timeout: 10000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  const nameA = 'R8 双源同名 A';
  const nameB = 'R8 双源同名 B';
  const makeScript = (name, url) => `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__r8Shared = { owner: ${JSON.stringify(name)}, lx: lx };
  lx.on('request', async function (payload) {
    var other = globalThis.__r8Shared.owner !== ${JSON.stringify(name)};
    return await new Promise(function (resolve) {
      lx.request(${JSON.stringify(url)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r8Obs.${name === nameA ? 'new' : 'old'} = { code: err ? (err.code || err.name || '') : '', owner: globalThis.__r8Shared.owner, lxOwn: globalThis.__r8Shared.lx === lx };
        resolve(${JSON.stringify(GOOD_URL)});
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  const A_URL = 'https://api.pr28-r8.test/a';
  const B_URL = 'https://api.pr28-r8.test/b';
  fetchImpl = async (url) => (url === A_URL || url === B_URL ? jsonRes({ ok: true }) : jsonRes({ error: 'unexpected' }, 500));
  try {
    await importSource(nameA, makeScript(nameA, A_URL));
    await importSource(nameB, makeScript(nameB, B_URL));
    settings.sourceMode = 'auto';
    settings.sourceName = '';
    const loadedList = await luoxue.getLoadedSources();
    const entryA = loadedList.find((x) => x.name === nameA);
    const entryB = loadedList.find((x) => x.name === nameB);
    assert.ok(entryA && entryB);
    globalThis.host.__console = false;
    const infoA = makeInfo('R8DA');
    const infoB = makeInfo('R8DB');
    const hitA = await entryA.request('tx', 'flac', infoA, { deadline: Date.now() + 3000 });
    const hitB = await entryB.request('tx', 'flac', infoB, { deadline: Date.now() + 3000 });
    assert.equal(hitA.url, GOOD_URL);
    assert.equal(hitB.url, GOOD_URL);
    assert.equal(globalThis.__r8Obs.new && globalThis.__r8Obs.new.owner, nameA);
    assert.equal(globalThis.__r8Obs.new.lxOwn, true);
    assert.equal(globalThis.__r8Obs.old && globalThis.__r8Obs.old.owner, nameB);
    assert.equal(globalThis.__r8Obs.old.lxOwn, true);
    assert.equal(fetchLog.filter((u) => u === A_URL).length, 1);
    assert.equal(fetchLog.filter((u) => u === B_URL).length, 1);
  } finally {
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('eval 原生语义：direct eval 访问局部变量/函数、语句完成值、var 进入调用者作用域，Function/eval 仍留在 sandbox', { timeout: 8000 }, async () => {
  resetAll();
  const name = 'R8 eval 语义源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function () {
    var localVar = 7;
    function localFn() { return 9; }
    var out = {};
    out.directLocal = eval('localVar');
    out.directFn = eval('localFn()');
    out.expr = eval('1+1');
    out.completion = eval('1+1; 2+2');
    out.varBefore = typeof probeVar;
    out.varEval = eval('var probeVar=5; probeVar');
    out.varAfter = probeVar;
    out.varType = typeof probeVar;
    out.indirectThisSandbox = ((0, eval)('this') === globalThis);
    out.functionThisSandbox = (Function('return this')() === globalThis);
    globalThis.__r8Obs.out = out;
    return ${JSON.stringify(GOOD_URL)};
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  await importSource(name, script);
  const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
  globalThis.host.__console = false;
  const hit = await entry.request('tx', 'flac', makeInfo('R8EVAL'), { deadline: Date.now() + 3000 });
  assert.equal(hit.url, GOOD_URL);
  assert.ok(await waitFor(() => globalThis.__r8Obs.out));
  const out = globalThis.__r8Obs.out;
  assert.equal(out.directLocal, 7, 'direct eval 应访问调用者局部变量');
  assert.equal(out.directFn, 9, 'direct eval 应访问调用者局部函数');
  assert.equal(out.expr, 2);
  assert.equal(out.completion, 4, 'eval 应返回语句完成值 4');
  assert.equal(out.varBefore, 'undefined');
  assert.equal(out.varEval, 5);
  assert.equal(out.varAfter, 5, 'eval var 声明应进入调用者作用域');
  assert.equal(out.varType, 'number');
  assert.equal(out.indirectThisSandbox, true, '(0,eval) this 应为 sandbox 全局');
  assert.equal(out.functionThisSandbox, true, 'Function return this 应为 sandbox 全局');
});

test('无 realm fail-closed：旧 handler 未 settle 时新请求等待旧 raw settle 后复用原 host，不重执行脚本', { timeout: 10000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  setVmModuleForTest(null);
  const name = 'R8 failclosed 复用源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__r8InitRuns = (globalThis.__r8InitRuns || 0) + 1;
  lx.on('request', async function (payload) {
    if (globalThis.__r8Phase === 'old') {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      await new Promise(function (resolve) {
        lx.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
          globalThis.__r8Obs.old = { code: err ? (err.code || err.name || '') : '' };
          resolve();
        });
      });
      return ${JSON.stringify(GOOD_URL)};
    }
    return await new Promise(function (resolve) {
      lx.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        globalThis.__r8Obs.new = { code: err ? (err.code || err.name || '') : '' };
        resolve(${JSON.stringify(GOOD_URL)});
      });
    });
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  fetchImpl = async (url) => (url === OLD_URL || url === NEW_URL ? jsonRes({ ok: true }) : jsonRes({ error: 'unexpected' }, 500));
  const restoreGlobals = snapshotIsolatedGlobals();
  const testHost = globalThis.host;
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    testHost.__console = false;
    const info = makeInfo('R8FC1');
    globalThis.__r8Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true, deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(10);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    globalThis.__r8Phase = 'new';
    const newHit = await entry.request('tx', 'flac', info, { deadline: Date.now() + 1500 });
    assert.equal(newHit.url, GOOD_URL, '旧 raw settle 后应复用原 host 启动新 job');
    assert.ok(globalThis.__r8Obs.old);
    assert.equal(globalThis.__r8Obs.old.code, 'REQUEST_ABANDONED', '排空期旧 handler 请求必须被拒');
    assert.equal(globalThis.__r8Obs.new && globalThis.__r8Obs.new.code, '', '复用后新 job 请求正常');
    assert.equal(globalThis.__r8InitRuns, 1, 'fail-closed 不得重新执行脚本顶层');
    assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0);
    assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1);
  } finally {
    restoreGlobals();
    setVmModuleForTest(originalVmModule);
    setAsyncLocalStorageForTest(originalStorage);
  }
});

test('无 realm fail-closed：旧 handler 永不 settle 时新请求明确隔离超时失败，不并发落入新 job 且旧迟到请求被拒', { timeout: 10000 }, async () => {
  resetAll();
  const originalStorage = getAsyncLocalStorage();
  setAsyncLocalStorageForTest(null);
  setVmModuleForTest(null);
  const name = 'R8 failclosed 永不 settle 源';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  globalThis.__r8InitRuns = (globalThis.__r8InitRuns || 0) + 1;
  lx.on('request', async function (payload) {
    if (globalThis.__r8Phase === 'old') {
      return await new Promise(function () {
        setTimeout(function () {
          lx.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
            globalThis.__r8Obs.old = { code: err ? (err.code || err.name || '') : '' };
          });
        }, 20);
      });
    }
    globalThis.__r8Obs.new = { started: true };
    return ${JSON.stringify(GOOD_URL)};
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  fetchImpl = async (url) => (url === OLD_URL || url === NEW_URL ? jsonRes({ ok: true }) : jsonRes({ error: 'unexpected' }, 500));
  const restoreGlobals = snapshotIsolatedGlobals();
  const testHost = globalThis.host;
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    testHost.__console = false;
    const info = makeInfo('R8FC2');
    globalThis.__r8Phase = 'old';
    const c1 = new AbortController();
    const oldPromise = entry.request('tx', 'flac', info, {
      signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true, deadline: Date.now() + 3000,
    }).catch((e) => e);
    await sleep(10);
    c1.abort(new Error('旧 job 放弃'));
    await oldPromise;
    globalThis.__r8Phase = 'new';
    const started = Date.now();
    const newErr = await entry.request('tx', 'flac', info, { deadline: Date.now() + 140 }).catch((e) => e);
    assert.ok(newErr instanceof Error, '旧 handler 永不 settle 时新请求应明确失败');
    assert.equal(newErr.code, 'SOURCE_ISOLATION_TIMEOUT', '应返回明确隔离超时错误: ' + JSON.stringify(newErr));
    assert.ok(Date.now() - started < 500, '应在 deadline 附近及时失败');
    await sleep(50);
    assert.ok(globalThis.__r8Obs.old, '旧 handler 迟到请求应到达拒绝回调');
    assert.equal(globalThis.__r8Obs.old.code, 'REQUEST_ABANDONED', '排空期旧请求必须被拒');
    assert.equal(globalThis.__r8Obs.new, null, '新 job 不得与旧 handler 并发混淆执行');
    assert.equal(globalThis.__r8InitRuns, 1, 'fail-closed 不得重新执行脚本');
    assert.equal(fetchLog.length, 0, '旧/新请求均不得发出真实 fetch');
  } finally {
    restoreGlobals();
    setVmModuleForTest(originalVmModule);
    setAsyncLocalStorageForTest(originalStorage);
  }
});
