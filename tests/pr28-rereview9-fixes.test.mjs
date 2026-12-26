// PR #28 第九次复审修复回归（全离线 mock，不访问真实网络）
// 覆盖 vm sandbox 标准 Web/计算全局：atob/btoa、TextEncoder/Decoder、URL/URLSearchParams、
// AbortController/Signal、structuredClone、performance、crypto、Buffer，以及隔离/旧代拒绝不回归。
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
const GOOD_URL = 'https://cdn.pr28-r9.test/audio.flac';
const OLD_URL = 'https://api.pr28-r9.test/old';
const NEW_URL = 'https://api.pr28-r9.test/new';
const CANCEL_URL = 'https://api.pr28-r9.test/cancel';
const ABORTED_URL = 'https://api.pr28-r9.test/already-aborted';
const OK_URL = 'https://api.pr28-r9.test/ok';
let fetchImpl = async (url) => jsonRes({ error: 'unexpected ' + url }, 500);

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-pr28-r9',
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

function makeFlacBytes() {
  const bytes = new Uint8Array(8 + 34 + 64);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
  bytes[4] = 0x80; bytes[7] = 34;
  return bytes;
}

function audioRes() {
  const bytes = makeFlacBytes();
  return {
    ok: true,
    status: 206,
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
  if (text.startsWith(GOOD_URL)) return audioRes();
  if (text === CANCEL_URL) {
    return await new Promise((resolve, reject) => {
      const signal = init && init.signal;
      const onAbort = () => {
        const err = new Error('fetch aborted');
        err.name = 'AbortError';
        err.code = 'ABORT_ERR';
        reject(err);
      };
      if (signal && signal.aborted) onAbort();
      else if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  return fetchImpl(text, init);
};

const originalWarn = console.warn;
console.warn = () => {};
test.after(() => { console.warn = originalWarn; });

const luoxue = await import('../shared/luoxue.js');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resetAll() {
  globalThis.host.__console = true;
  try { luoxue.clearScripts(); } catch (_) { /* ignore */ }
  storage.clear();
  files.clear();
  fetchLog.length = 0;
  settings.sourceMode = 'manual';
  settings.sourceName = '';
  globalThis.__r9Obs = { old: null, new: null, out: null };
  globalThis.__r9Phase = '';
  fetchImpl = async (url) => jsonRes({ ok: true, url });
}

async function importSource(name, source) {
  settings.sourceName = name;
  globalThis.host.__console = true;
  await luoxue.importScript(name, source);
}

async function waitFor(fn, timeoutMs = 1500) {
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

function handlerScript(name, body) {
  return `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', async function (payload) {
    var out = {};
    try {
${body}
    } catch (e) {
      out.unexpected = String(e && e.stack || e);
    }
    globalThis.__r9Obs.out = out;
    return ${JSON.stringify(GOOD_URL)};
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
}

async function runScript(name, body) {
  resetAll();
  await importSource(name, handlerScript(name, body));
  const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
  const hit = await entry.request('tx', 'flac', makeInfo('R9'), { deadline: Date.now() + 3000 });
  assert.equal(hit.url, GOOD_URL);
  assert.ok(await waitFor(() => globalThis.__r9Obs && globalThis.__r9Obs.out), '脚本应上报结果');
  const out = globalThis.__r9Obs.out;
  assert.equal(out.unexpected, undefined, '脚本不应有未捕获异常: ' + out.unexpected);
  return out;
}

test('P1-1 vm 全局存在/类型 + atob/btoa 二进制与非法输入', { timeout: 10000 }, async () => {
  const out = await runScript('R9 base64', `
    out.types = {};
    ['atob','btoa','TextEncoder','TextDecoder','URL','URLSearchParams','AbortController','AbortSignal','structuredClone','Buffer','performance','crypto'].forEach(function (k) {
      out.types[k] = typeof globalThis[k];
    });
    out.fetchType = typeof fetch;
    out.processType = typeof process;
    out.requireType = typeof require;
    out.bridgeType = typeof globalThis.__lxHostBridgeR8;
    out.btoa = btoa('hello');
    out.atob = atob('aGVsbG8=');
    var bin = String.fromCharCode(0, 255, 128, 65);
    out.binRoundtrip = Array.from(atob(btoa(bin))).map(function (c) { return c.charCodeAt(0); }).join(',');
    try { btoa(String.fromCharCode(256)); } catch (e) { out.btoaErr = e.name; }
    try { atob('!!!'); } catch (e) { out.atobErr = e.name; }
    try { atob('a'); } catch (e) { out.atobLenErr = e.name; }
    try { atob('ab=c'); } catch (e) { out.atobPadErr = e.name; }
    out.sandbox = atob.constructor('return this')() === globalThis && btoa.constructor('return this')() === globalThis;
  `);
  for (const k of ['atob', 'btoa', 'TextEncoder', 'TextDecoder', 'URL', 'URLSearchParams', 'AbortController', 'AbortSignal', 'structuredClone', 'Buffer']) {
    assert.equal(out.types[k], 'function', k + ' 应为函数');
  }
  assert.equal(out.types.performance, 'object');
  assert.equal(out.types.crypto, 'object');
  assert.equal(out.fetchType, 'undefined');
  assert.equal(out.processType, 'undefined');
  assert.equal(out.requireType, 'undefined');
  assert.equal(out.bridgeType, 'undefined');
  assert.equal(out.btoa, 'aGVsbG8=');
  assert.equal(out.atob, 'hello');
  assert.equal(out.binRoundtrip, '0,255,128,65');
  assert.equal(out.btoaErr, 'InvalidCharacterError');
  assert.equal(out.atobErr, 'InvalidCharacterError');
  assert.equal(out.atobLenErr, 'InvalidCharacterError');
  assert.equal(out.atobPadErr, 'InvalidCharacterError');
  assert.equal(out.sandbox, true);
});

test('P1-1 TextEncoder/TextDecoder UTF-8、代理对/非法字节/BOM/fatal', { timeout: 10000 }, async () => {
  const out = await runScript('R9 text encoding', `
    var enc = new TextEncoder();
    var bytes = enc.encode('A你😀');
    out.encoding = enc.encoding;
    out.isU8 = bytes instanceof Uint8Array;
    out.bytes = Array.from(bytes).join(',');
    var dec = new TextDecoder();
    out.decEnc = dec.encoding;
    out.decode = dec.decode(bytes);
    out.decodeAB = dec.decode(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    var bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x41]);
    out.bomDefault = new TextDecoder().decode(bom);
    out.bomKeep = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bom);
    var bad = new Uint8Array([0x41, 0xc3, 0x28, 0xff]);
    out.replacement = new TextDecoder().decode(bad);
    try { new TextDecoder('utf-8', { fatal: true }).decode(bad); } catch (e) { out.fatalErr = e.name; }
    try { new TextDecoder('gbk'); } catch (e) { out.labelErr = e.name; }
    try { dec.decode('not bytes'); } catch (e) { out.typeErr = e.name; }
    out.sandbox = enc.constructor.constructor('return this')() === globalThis && dec.constructor.constructor('return this')() === globalThis;
  `);
  assert.equal(out.encoding, 'utf-8');
  assert.equal(out.decEnc, 'utf-8');
  assert.equal(out.isU8, true);
  assert.equal(out.bytes, '65,228,189,160,240,159,152,128');
  assert.equal(out.decode, 'A你😀');
  assert.equal(out.decodeAB, 'A你😀');
  assert.equal(out.bomDefault, 'A');
  assert.equal(out.bomKeep, '\uFEFFA');
  assert.equal(out.replacement, 'A\uFFFD(\uFFFD');
  assert.equal(out.fatalErr, 'TypeError');
  assert.equal(out.labelErr, 'RangeError');
  assert.equal(out.typeErr, 'TypeError');
  assert.equal(out.sandbox, true);
});

test('P1-1 URL/URLSearchParams 解析、相对 base、属性/迭代/变更与非法 URL', { timeout: 10000 }, async () => {
  const out = await runScript('R9 url', `
    var u = new URL('/a/b?x=1&x=2&y=hello+world#frag', 'https://user:pass@Example.com:8443/root');
    out.parts = {
      href: u.href, origin: u.origin, protocol: u.protocol, username: u.username, password: u.password,
      host: u.host, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search, hash: u.hash,
    };
    out.getY = u.searchParams.get('y');
    out.allX = u.searchParams.getAll('x').join(',');
    out.hasX = u.searchParams.has('x');
    out.size0 = u.searchParams.size;
    u.searchParams.set('x', '9');
    out.afterSet = u.search + '|' + u.href;
    u.searchParams.append('z', 'a b');
    out.afterAppend = u.search;
    u.searchParams.delete('y');
    out.afterDelete = u.search;
    u.searchParams.sort();
    out.afterSort = u.search;
    var keys = []; for (var k of u.searchParams.keys()) keys.push(k); out.keys = keys.join(',');
    var vals = []; for (var v of u.searchParams.values()) vals.push(v); out.vals = vals.join(',');
    var entries = []; for (var p of u.searchParams.entries()) entries.push(p.join('=')); out.entries = entries.join('&');
    var iter = []; for (var q of u.searchParams) iter.push(q[0] + ':' + q[1]); out.iter = iter.join(',');
    var each = []; u.searchParams.forEach(function (val, key) { each.push(key + '=' + val); }); out.forEach = each.join('&');
    var u2 = new URL('https://example.org:8080/p?q=1');
    u2.pathname = '/z'; u2.hash = 'h';
    out.mutated = u2.href;
    u2.href = 'https://b.test/x?k=v';
    out.hrefSet = u2.href;
    var fromPairs = new URLSearchParams([['a', '1'], ['b', 'two words']]);
    out.pairs = fromPairs.toString();
    var fromObj = new URLSearchParams({ a: '1', b: '2' }); out.obj = fromObj.toString();
    var badType = false;
    try { new URL('not a url'); } catch (e) { badType = e instanceof TypeError; }
    out.badType = badType;
    out.canParse = URL.canParse('https://a.test/') && !URL.canParse('::bad::');
    out.sandbox = u.constructor.constructor('return this')() === globalThis && u.searchParams.constructor.constructor('return this')() === globalThis;
  `);
  assert.deepEqual(out.parts, {
    href: 'https://user:pass@example.com:8443/a/b?x=1&x=2&y=hello+world#frag',
    origin: 'https://example.com:8443', protocol: 'https:', username: 'user', password: 'pass',
    host: 'example.com:8443', hostname: 'example.com', port: '8443', pathname: '/a/b',
    search: '?x=1&x=2&y=hello+world', hash: '#frag',
  });
  assert.equal(out.getY, 'hello world');
  assert.equal(out.allX, '1,2');
  assert.equal(out.hasX, true);
  assert.equal(out.size0, 3);
  assert.ok(out.afterSet.startsWith('?x=9&y=hello+world'));
  assert.ok(out.afterAppend.endsWith('&z=a+b'));
  assert.equal(out.afterDelete, '?x=9&z=a+b');
  assert.equal(out.afterSort, '?x=9&z=a+b');
  assert.equal(out.keys, 'x,z');
  assert.equal(out.vals, '9,a b');
  assert.equal(out.entries, 'x=9&z=a b');
  assert.equal(out.iter, 'x:9,z:a b');
  assert.equal(out.forEach, 'x=9&z=a b');
  assert.equal(out.mutated, 'https://example.org:8080/z?q=1#h');
  assert.equal(out.hrefSet, 'https://b.test/x?k=v');
  assert.equal(out.pairs, 'a=1&b=two+words');
  assert.equal(out.obj, 'a=1&b=2');
  assert.equal(out.badType, true);
  assert.equal(out.canParse, true);
  assert.equal(out.sandbox, true);
});

test('P1-1 AbortController/AbortSignal：abort/reason/监听/静态 abort/any/timeout', { timeout: 10000 }, async () => {
  const out = await runScript('R9 abort signal', `
    var c = new AbortController();
    var sig = c.signal;
    var events = [];
    var removed = function () { events.push('removed'); };
    sig.addEventListener('abort', function (ev) { events.push('a:' + ev.type); });
    sig.addEventListener('abort', removed);
    sig.removeEventListener('abort', removed);
    var onceCount = 0;
    sig.addEventListener('abort', function () { onceCount++; }, { once: true });
    sig.onabort = function () { out.onabortCalled = true; };
    out.preAborted = sig.aborted;
    out.reasonBefore = sig.reason === undefined;
    c.abort('why');
    out.aborted = sig.aborted;
    out.reason = sig.reason;
    out.events = events.join(',');
    out.onceCount = onceCount;
    var late = false; sig.addEventListener('abort', function () { late = true; }); out.late = late;
    var thrown = ''; try { sig.throwIfAborted(); } catch (e) { thrown = String(e); } out.throwReason = thrown;
    var s2 = AbortSignal.abort();
    out.staticAborted = s2.aborted;
    out.staticReasonName = s2.reason && s2.reason.name;
    var s3 = AbortSignal.abort('custom');
    out.staticReason = s3.reason;
    var any = AbortSignal.any([new AbortController().signal, s3]);
    out.anyAborted = any.aborted && any.reason === 'custom';
    var timed = AbortSignal.timeout(15);
    await new Promise(function (resolve) {
      timed.addEventListener('abort', function () {
        out.timeoutAborted = timed.aborted;
        out.timeoutReasonName = timed.reason && timed.reason.name;
        resolve();
      });
    });
    out.controllerSandbox = c.constructor.constructor('return this')() === globalThis;
    out.signalSandbox = sig.constructor.constructor('return this')() === globalThis;
  `);
  assert.equal(out.preAborted, false);
  assert.equal(out.reasonBefore, true);
  assert.equal(out.aborted, true);
  assert.equal(out.reason, 'why');
  assert.equal(out.events, 'a:abort');
  assert.equal(out.onceCount, 1);
  assert.equal(out.onabortCalled, true);
  assert.equal(out.late, false);
  assert.equal(out.throwReason, 'why');
  assert.equal(out.staticAborted, true);
  assert.equal(out.staticReasonName, 'AbortError');
  assert.equal(out.staticReason, 'custom');
  assert.equal(out.anyAborted, true);
  assert.equal(out.timeoutAborted, true);
  assert.equal(out.timeoutReasonName, 'TimeoutError');
  assert.equal(out.controllerSandbox, true);
  assert.equal(out.signalSandbox, true);
});

test('P1-1 AbortSignal 桥接 lx.request：取消、已中止不发请求、成功清理监听', { timeout: 10000 }, async () => {
  resetAll();
  const name = 'R9 abort request';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', async function () {
    var out = {};
    var c = new AbortController();
    var sig = c.signal;
    await new Promise(function (resolve) {
      lx.request(${JSON.stringify(CANCEL_URL)}, { method: 'GET', timeout: 5000, signal: sig }, function (err, resp, body) {
        out.cancelErrName = err && err.name;
        out.cancelErrCode = err && err.code;
        out.cancelResp = resp === null || resp === undefined;
        out.cancelBody = body;
        out.cancelAborted = sig.aborted;
        out.cancelListeners = sig._listeners.length;
        resolve();
      });
      setTimeout(function () { c.abort(new Error('cancel-now')); }, 20);
    });
    var c2 = new AbortController(); c2.abort();
    await new Promise(function (resolve) {
      lx.request(${JSON.stringify(ABORTED_URL)}, { method: 'GET', signal: c2.signal }, function (err, resp, body) {
        out.preErrName = err && err.name;
        out.preErrCode = err && err.code;
        out.preRespNull = resp === null || resp === undefined;
        out.preBody = body;
        resolve();
      });
    });
    var c3 = new AbortController();
    await new Promise(function (resolve) {
      lx.request(${JSON.stringify(OK_URL)}, { method: 'GET', signal: c3.signal }, function (err, resp) {
        out.okErr = err ? String(err) : '';
        out.okStatus = resp && resp.statusCode;
        out.okListeners = c3.signal._listeners.length;
        resolve();
      });
    });
    globalThis.__r9Obs.out = out;
    return ${JSON.stringify(GOOD_URL)};
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  try {
    await importSource(name, script);
    const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
    const hit = await entry.request('tx', 'flac', makeInfo('R9B'), { deadline: Date.now() + 3000 });
    assert.equal(hit.url, GOOD_URL);
    assert.ok(await waitFor(() => globalThis.__r9Obs.out));
    const out = globalThis.__r9Obs.out;
    assert.equal(out.cancelErrName, 'AbortError');
    assert.equal(out.cancelErrCode, 'ABORT_ERR');
    assert.equal(out.cancelResp, true);
    assert.equal(out.cancelBody, '');
    assert.equal(out.cancelAborted, true);
    assert.equal(out.cancelListeners, 0);
    assert.equal(out.preErrName, 'AbortError');
    assert.equal(out.preErrCode, 'ABORT_ERR');
    assert.equal(out.preRespNull, true);
    assert.equal(out.preBody, '');
    assert.equal(out.okErr, '');
    assert.equal(out.okStatus, 200);
    assert.equal(out.okListeners, 0);
    assert.equal(fetchLog.filter((u) => u === CANCEL_URL).length, 1);
    assert.equal(fetchLog.filter((u) => u === ABORTED_URL).length, 0);
    assert.equal(fetchLog.filter((u) => u === OK_URL).length, 1);
  } finally {
    /* cleanup handled by next reset */
  }
});

test('P1-1 structuredClone 类型/循环/ArrayBuffer/TypedArray/DataCloneError 与 sandbox realm', { timeout: 10000 }, async () => {
  const out = await runScript('R9 structured clone', `
    var obj = { a: 1, b: [1, 2], d: new Date(123456), r: /ab+c/gi, m: new Map([['k', { v: 7 }]]), s: new Set([3, 4]) };
    obj.self = obj;
    var cl = structuredClone(obj);
    out.notSame = cl !== obj;
    out.self = cl.self === cl;
    out.a = cl.a;
    out.b = cl.b.join(',');
    out.date = cl.d instanceof Date && cl.d.getTime() === 123456;
    out.regex = cl.r instanceof RegExp && cl.r.source === 'ab+c' && cl.r.flags === 'gi';
    out.map = cl.m instanceof Map && cl.m.get('k').v === 7;
    out.set = cl.s instanceof Set && cl.s.has(4);
    var buf = new ArrayBuffer(4);
    new Uint8Array(buf).set([1, 2, 3, 4]);
    var view = new Uint16Array(buf, 0, 2);
    var clBuf = structuredClone(buf);
    out.buf = clBuf instanceof ArrayBuffer && clBuf !== buf && Array.from(new Uint8Array(clBuf)).join(',') === '1,2,3,4';
    var clView = structuredClone(view);
    out.view = clView instanceof Uint16Array && clView.buffer !== buf && clView.length === 2 && clView[0] === 513 && clView[1] === 1027;
    var clDv = structuredClone(new DataView(buf, 1, 2));
    out.dv = clDv instanceof DataView && clDv.byteLength === 2 && clDv.getUint8(0) === 2 && clDv.getUint8(1) === 3;
    var errs = {};
    try { structuredClone(function () {}); } catch (e) { errs.fn = e.name; }
    try { structuredClone(Symbol('x')); } catch (e) { errs.symbol = e.name; }
    try { structuredClone(Promise.resolve(1)); } catch (e) { errs.promise = e.name; }
    try { structuredClone({ fn: function () {} }); } catch (e) { errs.nested = e.name; }
    out.errs = errs;
    out.sandbox = cl.constructor.constructor('return this')() === globalThis && clBuf.constructor.constructor('return this')() === globalThis && clView.constructor.constructor('return this')() === globalThis;
  `);
  assert.equal(out.notSame, true);
  assert.equal(out.self, true);
  assert.equal(out.a, 1);
  assert.equal(out.b, '1,2');
  assert.equal(out.date, true);
  assert.equal(out.regex, true);
  assert.equal(out.map, true);
  assert.equal(out.set, true);
  assert.equal(out.buf, true);
  assert.equal(out.view, true);
  assert.equal(out.dv, true);
  assert.deepEqual(out.errs, { fn: 'DataCloneError', symbol: 'DataCloneError', promise: 'DataCloneError', nested: 'DataCloneError' });
  assert.equal(out.sandbox, true);
});

test('P1-1 performance.now 与 crypto.getRandomValues/randomUUID/额度与类型校验', { timeout: 10000 }, async () => {
  const out = await runScript('R9 perf crypto', `
    var a = performance.now();
    var b = performance.now();
    out.perfType = typeof a;
    out.perfFinite = Number.isFinite(a) && Number.isFinite(b) && b >= a;
    out.timeOriginType = typeof performance.timeOrigin;
    var arr = new Uint8Array(24);
    var same = crypto.getRandomValues(arr) === arr;
    out.same = same;
    out.arrLen = arr.length;
    out.arrU8 = arr instanceof Uint8Array;
    out.anyRandom = false; for (var i = 0; i < arr.length; i++) if (arr[i] !== 0) out.anyRandom = true;
    var ints = new Int32Array(8);
    out.intsSame = crypto.getRandomValues(ints) === ints && ints.length === 8;
    var maxOk = true; try { crypto.getRandomValues(new Uint8Array(65536)); } catch (e) { maxOk = false; }
    out.maxOk = maxOk;
    try { crypto.getRandomValues(new Uint8Array(65537)); } catch (e) { out.quotaErr = e.name; }
    try { crypto.getRandomValues(new Float64Array(2)); } catch (e) { out.floatErr = e instanceof TypeError; }
    try { crypto.getRandomValues(new DataView(new ArrayBuffer(4))); } catch (e) { out.dvErr = e instanceof TypeError; }
    try { crypto.getRandomValues([1, 2, 3]); } catch (e) { out.typeErr = e instanceof TypeError; }
    var id = crypto.randomUUID();
    var id2 = crypto.randomUUID();
    out.uuid = id;
    out.uuidValid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
    out.uuidDiff = id !== id2;
    out.subtleType = typeof crypto.subtle;
    out.sandbox = crypto.constructor.constructor('return this')() === globalThis && performance.constructor.constructor('return this')() === globalThis && crypto.getRandomValues.constructor.constructor('return this')() === globalThis;
  `);
  assert.equal(out.perfType, 'number');
  assert.equal(out.perfFinite, true);
  assert.equal(out.timeOriginType, 'number');
  assert.equal(out.same, true);
  assert.equal(out.arrLen, 24);
  assert.equal(out.arrU8, true);
  assert.equal(out.anyRandom, true);
  assert.equal(out.intsSame, true);
  assert.equal(out.maxOk, true);
  assert.equal(out.quotaErr, 'QuotaExceededError');
  assert.equal(out.floatErr, true);
  assert.equal(out.dvErr, true);
  assert.equal(out.typeErr, true);
  assert.equal(out.uuidValid, true);
  assert.equal(out.uuidDiff, true);
  assert.equal(out.subtleType, 'undefined');
  assert.equal(out.sandbox, true);
});

test('P1-1 Buffer polyfill：from/alloc/allocUnsafe/concat/isBuffer/toString/slice/equals/copy/fill', { timeout: 10000 }, async () => {
  const out = await runScript('R9 buffer', `
    var b = Buffer.from('hello');
    out.utf8 = b.toString('utf8');
    out.len = b.length;
    out.isBuffer = Buffer.isBuffer(b) && !Buffer.isBuffer(new Uint8Array(2));
    out.u8 = b instanceof Uint8Array;
    out.b64enc = b.toString('base64');
    out.b64dec = Buffer.from('aGVsbG8=', 'base64').toString();
    out.hex = Buffer.from('00ff10', 'hex').toString('hex');
    out.bin = Buffer.from(String.fromCharCode(0, 66, 255), 'binary').toString('hex');
    out.allocNum = Array.from(Buffer.alloc(4, 7)).join(',');
    out.allocStr = Buffer.alloc(3, 'x', 'utf8').toString();
    out.unsafeLen = Buffer.allocUnsafe(5).length;
    out.concat = Buffer.concat([Buffer.from('ab'), Buffer.from([99, 100])]).toString();
    out.concatLen = Buffer.concat([Buffer.from('ab'), Buffer.from('cde')], 4).toString();
    var arr = Buffer.from([1, 2, 3, 4]);
    out.arr = Array.from(arr).join(',');
    var ab = new ArrayBuffer(3);
    new Uint8Array(ab).set([9, 8, 7]);
    var fromAb = Buffer.from(ab);
    out.fromAb = Array.from(fromAb).join(',');
    out.abShares = fromAb.buffer === ab;
    var view = new Uint8Array(ab, 1, 2);
    out.fromView = Array.from(Buffer.from(view)).join(',');
    var sl = arr.slice(1, 3);
    out.slice = Array.from(sl).join(',');
    out.sliceShares = sl.buffer === arr.buffer && sl.byteOffset === arr.byteOffset + 1;
    out.equals = arr.equals(Buffer.from([1, 2, 3, 4])) && !arr.equals(Buffer.from([1, 2, 3]));
    out.equalsOther = arr.equals(new Uint8Array([1, 2, 3, 4]));
    var target = Buffer.alloc(4);
    out.copyCount = arr.copy(target, 1, 1, 3);
    out.copyVal = Array.from(target).join(',');
    var fillBuf = Buffer.alloc(4);
    out.fillRet = fillBuf.fill(5) === fillBuf;
    out.fillVal = Array.from(fillBuf).join(',');
    out.sandbox = b.constructor.constructor('return this')() === globalThis && Buffer.constructor('return this')() === globalThis && sl.constructor.constructor('return this')() === globalThis;
  `);
  assert.equal(out.utf8, 'hello');
  assert.equal(out.len, 5);
  assert.equal(out.isBuffer, true);
  assert.equal(out.u8, true);
  assert.equal(out.b64enc, 'aGVsbG8=');
  assert.equal(out.b64dec, 'hello');
  assert.equal(out.hex, '00ff10');
  assert.equal(out.bin, '0042ff');
  assert.equal(out.allocNum, '7,7,7,7');
  assert.equal(out.allocStr, 'xxx');
  assert.equal(out.unsafeLen, 5);
  assert.equal(out.concat, 'abcd');
  assert.equal(out.concatLen, 'abcd');
  assert.equal(out.arr, '1,2,3,4');
  assert.equal(out.fromAb, '9,8,7');
  assert.equal(out.abShares, true);
  assert.equal(out.fromView, '8,7');
  assert.equal(out.slice, '2,3');
  assert.equal(out.sliceShares, true);
  assert.equal(out.equals, true);
  assert.equal(out.equalsOther, true);
  assert.equal(out.copyCount, 2);
  assert.equal(out.copyVal, '0,2,3,0');
  assert.equal(out.fillRet, true);
  assert.equal(out.fillVal, '5,5,5,5');
  assert.equal(out.sandbox, true);
});

test('P1-1 新全局构造器/原型不逃逸且旧代请求仍 REQUEST_ABANDONED、oldFetched=0', { timeout: 12000 }, async () => {
  resetAll();
  const name = 'R9 isolation';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', async function () {
    if (globalThis.__r9Phase === 'old') {
      await new Promise(function (resolve) { setTimeout(resolve, 40); });
      var roots = [];
      function cap(label, fn) {
        try { roots.push({ label: label, root: fn() }); }
        catch (e) { roots.push({ label: label, root: null, error: String(e && e.message || e) }); }
      }
      cap('obj', function () { return ({}).constructor.constructor('return this')(); });
      cap('url', function () { return new URL('https://a.test/x').constructor.constructor('return this')(); });
      cap('sp', function () { return new URLSearchParams('a=1').constructor.constructor('return this')(); });
      cap('enc', function () { return new TextEncoder().constructor.constructor('return this')(); });
      cap('dec', function () { return new TextDecoder().constructor.constructor('return this')(); });
      cap('ac', function () { return new AbortController().constructor.constructor('return this')(); });
      cap('as', function () { return AbortSignal.abort().constructor.constructor('return this')(); });
      cap('clone', function () { return structuredClone({}).constructor.constructor('return this')(); });
      cap('buf', function () { return Buffer.from('x').constructor.constructor('return this')(); });
      cap('bufProto', function () { return Buffer.prototype.constructor.constructor('return this')(); });
      cap('crypto', function () { return crypto.constructor.constructor('return this')(); });
      cap('perf', function () { return performance.constructor.constructor('return this')(); });
      cap('atob', function () { return atob.constructor('return this')(); });
      var out = {
        sandboxAll: true, hostFetchSeen: false, codes: [], labels: [],
        bridge: typeof globalThis.__lxHostBridgeR8, fetch: typeof fetch, process: typeof process, require: typeof require,
        xhr: typeof XMLHttpRequest, moduleType: typeof module,
      };
      for (var i = 0; i < roots.length; i++) {
        var item = roots[i];
        out.labels.push(item.label);
        if (!item.root) { out.codes.push('NO_ROOT:' + item.label + ':' + item.error); continue; }
        if (item.root !== globalThis) out.sandboxAll = false;
        if (typeof item.root.fetch === 'function') out.hostFetchSeen = true;
        item.root.__r9Escaped = 1;
        var reqLx = item.root.lx || lx;
        await new Promise(function (resolve) {
          reqLx.request(${JSON.stringify(OLD_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
            out.codes.push(item.label + ':' + (err ? (err.code || err.name || '') : 'OK'));
            resolve();
          });
        });
      }
      out.used = {
        b64: btoa('old'),
        url: new URL('/p', 'https://a.test').href,
        text: new TextDecoder().decode(new TextEncoder().encode('旧')),
        buf: Buffer.from('old').toString('base64'),
        clone: structuredClone({ x: 1 }).x,
        uuidLen: crypto.randomUUID().length,
        nowType: typeof performance.now(),
      };
      globalThis.__r9Obs.old = out;
      return ${JSON.stringify(GOOD_URL)};
    }
    var newRoot = ({}).constructor.constructor('return this')();
    var out = {};
    out.b64 = btoa('new');
    out.url = new URL('/n', 'https://b.test').href;
    out.text = new TextDecoder().decode(new TextEncoder().encode('新'));
    out.hex = Buffer.from('new').toString('hex');
    out.uuidLen = crypto.randomUUID().length;
    out.nowType = typeof performance.now();
    await new Promise(function (resolve) {
      newRoot.lx.request(${JSON.stringify(NEW_URL)}, { method: 'GET', timeout: 1000 }, function (err) {
        out.code = err ? (err.code || err.name || '') : '';
        out.after = btoa('new2');
        resolve();
      });
    });
    globalThis.__r9Obs.new = out;
    return ${JSON.stringify(GOOD_URL)};
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  await importSource(name, script);
  const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
  globalThis.host.__console = false;
  const c1 = new AbortController();
  globalThis.__r9Phase = 'old';
  const oldPromise = entry.request('tx', 'flac', makeInfo('R9OLD'), {
    signal: c1.signal, abandonRequestsOnAbort: true, abortReleasesSlot: true, deadline: Date.now() + 3000,
  }).catch((e) => e);
  await sleep(12);
  c1.abort(new Error('旧 job 放弃'));
  await oldPromise;
  globalThis.__r9Phase = 'new';
  const newHit = await entry.request('tx', 'flac', makeInfo('R9NEW'), { deadline: Date.now() + 3000 });
  assert.equal(newHit.url, GOOD_URL);
  assert.ok(await waitFor(() => globalThis.__r9Obs.old));
  assert.ok(await waitFor(() => globalThis.__r9Obs.new));
  const old = globalThis.__r9Obs.old;
  const fresh = globalThis.__r9Obs.new;
  assert.equal(old.sandboxAll, true, '所有新全局构造器链必须留在旧代 sandbox 全局');
  assert.equal(old.hostFetchSeen, false);
  assert.equal(old.bridge, 'undefined');
  assert.equal(old.fetch, 'undefined');
  assert.equal(old.process, 'undefined');
  assert.equal(old.require, 'undefined');
  assert.equal(old.xhr, 'undefined');
  assert.equal(old.moduleType, 'undefined');
  assert.equal(old.labels.length, 13);
  assert.equal(old.codes.length, 13);
  for (const code of old.codes) assert.ok(code.endsWith(':REQUEST_ABANDONED'), '旧代新全局构造器链请求应被拒: ' + code);
  assert.equal(globalThis.__r9Escaped, undefined, 'constructor 链不得写入真实宿主全局');
  assert.equal(old.used.b64, btoa('old'));
  assert.equal(old.used.url, 'https://a.test/p');
  assert.equal(old.used.text, '旧');
  assert.equal(old.used.buf, 'b2xk');
  assert.equal(old.used.clone, 1);
  assert.equal(old.used.uuidLen, 36);
  assert.equal(old.used.nowType, 'number');
  assert.equal(fresh.code, '');
  assert.equal(fresh.b64, btoa('new'));
  assert.equal(fresh.url, 'https://b.test/n');
  assert.equal(fresh.text, '新');
  assert.equal(fresh.hex, Buffer.from('new').toString('hex'));
  assert.equal(fresh.uuidLen, 36);
  assert.equal(fresh.nowType, 'number');
  assert.equal(fresh.after, btoa('new2'));
  assert.equal(fetchLog.filter((u) => u === OLD_URL).length, 0, 'oldFetched 必须为 0');
  assert.equal(fetchLog.filter((u) => u === NEW_URL).length, 1, 'newFetched 必须为 1');
});

test('P1-1 标准全局边界补充：encodeInto/Decoder 视图/表单编码/Buffer 多编码与 URL 非法 base', { timeout: 10000 }, async () => {
  const out = await runScript('R9 global edges', `
    var enc = new TextEncoder();
    var dest = new Uint8Array(3);
    var res1 = enc.encodeInto('A你', dest);
    out.encInto = { written: res1.written, bytes: Array.from(dest).join(',') };
    var dest2 = new Uint8Array(3);
    var res2 = enc.encodeInto('abc', dest2);
    out.encIntoFull = { read: res2.read, written: res2.written, text: new TextDecoder().decode(dest2) };
    var lone = enc.encode(String.fromCharCode(0xd800));
    out.loneSurrogate = Array.from(lone).join(',');
    var dv = new DataView(new Uint8Array([65, 66, 67]).buffer, 1, 1);
    out.decView = new TextDecoder('utf8').decode(dv);
    out.decLabels = new TextDecoder('utf-8').encoding + '|' + new TextDecoder('unicode-1-1-utf-8').encoding;
    var sp = new URLSearchParams('?a=%E4%BD%A0+%E5%A5%BD&b=100%25');
    out.decoded = sp.get('a') + '|' + sp.get('b');
    out.form = new URLSearchParams([["a b", "~!*'()"]]).toString();
    var emptyBase = false; try { new URL('https://a.test/x', ''); } catch (e) { emptyBase = e instanceof TypeError; }
    out.emptyBase = emptyBase;
    var badBase = false; try { new URL('/x', 'not a base'); } catch (e) { badBase = e instanceof TypeError; }
    out.badBase = badBase;
    out.uniHex = Buffer.from('你好').toString('hex');
    out.uniBack = Buffer.from('e4bda0e5a5bd', 'hex').toString();
    out.sub = Buffer.from('hello', 'utf8').toString('utf8', 1, 3);
    out.subHex = Buffer.from([1, 2, 3]).toString('hex', 1, 3);
    out.viewHex = Buffer.from(new Uint8Array([1, 2])).toString('hex');
    out.coerceArr = Buffer.from([256, -1, 1.9]).toString('hex');
    out.emptyConcat = Buffer.concat([]).length;
    out.emptyAlloc = Buffer.alloc(0).length;
    var badEnc = false; try { Buffer.from('x', 'nope'); } catch (e) { badEnc = e instanceof TypeError; }
    out.badEnc = badEnc;
    var badHex = false; try { Buffer.from('zz', 'hex'); } catch (e) { badHex = e instanceof TypeError; }
    out.badHex = badHex;
    out.sandbox = sp.constructor.constructor('return this')() === globalThis && enc.constructor.constructor('return this')() === globalThis && Buffer.from('x').constructor.constructor('return this')() === globalThis;
  `);
  assert.deepEqual(out.encInto, { written: 3, bytes: '65,228,189' });
  assert.deepEqual(out.encIntoFull, { read: 3, written: 3, text: 'abc' });
  assert.equal(out.loneSurrogate, '239,191,189');
  assert.equal(out.decView, 'B');
  assert.equal(out.decLabels, 'utf-8|utf-8');
  assert.equal(out.decoded, '你 好|100%');
  assert.equal(out.form, "a+b=%7E%21*%27%28%29");
  assert.equal(out.emptyBase, true);
  assert.equal(out.badBase, true);
  assert.equal(out.uniHex, 'e4bda0e5a5bd');
  assert.equal(out.uniBack, '你好');
  assert.equal(out.sub, 'el');
  assert.equal(out.subHex, '0203');
  assert.equal(out.viewHex, '0102');
  assert.equal(out.coerceArr, '00ff01');
  assert.equal(out.emptyConcat, 0);
  assert.equal(out.emptyAlloc, 0);
  assert.equal(out.badEnc, true);
  assert.equal(out.badHex, true);
  assert.equal(out.sandbox, true);
});
