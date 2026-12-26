// PR #28 第十次复审 P2×8 收口回归（全离线 mock，无真实网络）
import test from 'node:test';
import assert from 'node:assert/strict';
import { getNodeCrypto, setNodeCryptoForTest } from '../shared/realm-context.js';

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
const GOOD_URL = 'https://cdn.pr28-r10.test/audio.flac';
const CANCEL_URL = 'https://api.pr28-r10.test/cancel';
const ABORTED_URL = 'https://api.pr28-r10.test/pre-aborted';
const SLOW_URL = 'https://api.r10.test/slow';
const OK_URL = 'https://api.pr28-r10.test/ok';
let fetchImpl = async (url) => jsonRes({ error: 'unexpected ' + url }, 500);

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-pr28-r10',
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
  if (text === SLOW_URL) {
    return await new Promise((resolve) => setTimeout(() => resolve(jsonRes({ ok: true, slow: true })), 80));
  }
  if (text === ABORTED_URL) {
    return jsonRes({ shouldNotHappen: true });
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
  globalThis.__r10Obs = { out: null };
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
    globalThis.__r10Obs.out = out;
    return ${JSON.stringify(GOOD_URL)};
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
}

async function runScript(name, body) {
  resetAll();
  await importSource(name, handlerScript(name, body));
  const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
  const hit = await entry.request('tx', 'flac', makeInfo('R10'), { deadline: Date.now() + 4000 });
  assert.equal(hit.url, GOOD_URL);
  assert.ok(await waitFor(() => globalThis.__r10Obs && globalThis.__r10Obs.out), '脚本应上报结果');
  const out = globalThis.__r10Obs.out;
  assert.equal(out.unexpected, undefined, '脚本不应有未捕获异常: ' + out.unexpected);
  return out;
}

test('P2-1 TextEncoder.encodeInto 按完整 UTF-8 字符写入并返回准确 read/written', { timeout: 10000 }, async () => {
  const out = await runScript('R10 encodeInto', `
    var enc = new TextEncoder();
    function res(input, cap) {
      var d = new Uint8Array(cap);
      var r = enc.encodeInto(input, d);
      return { read: r.read, written: r.written, bytes: Array.from(d).join(',') };
    }
    out.c1 = res('你', 2);
    out.c2 = res('A你', 3);
    out.c3 = res('😀', 3);
    out.c4 = res('😀', 4);
    out.c5 = res(String.fromCharCode(0xD800), 3);
    out.c6 = res(String.fromCharCode(0xD800), 2);
    out.c7 = res('A😀B', 6);
    var bad = false; try { enc.encodeInto('a', []); } catch (e) { bad = e instanceof TypeError; }
    out.badDest = bad;
    out.sandbox = enc.constructor.constructor('return this')() === globalThis;
  `);
  assert.deepEqual(out.c1, { read: 0, written: 0, bytes: '0,0' });
  assert.deepEqual(out.c2, { read: 1, written: 1, bytes: '65,0,0' });
  assert.deepEqual(out.c3, { read: 0, written: 0, bytes: '0,0,0' });
  assert.deepEqual(out.c4, { read: 2, written: 4, bytes: '240,159,152,128' });
  assert.deepEqual(out.c5, { read: 1, written: 3, bytes: '239,191,189' });
  assert.deepEqual(out.c6, { read: 0, written: 0, bytes: '0,0' });
  assert.deepEqual(out.c7, { read: 4, written: 6, bytes: '65,240,159,152,128,66' });
  assert.equal(out.badDest, true);
  assert.equal(out.sandbox, true);
});

test('P2-2 URLSearchParams UTF-8/孤立代理/非法百分号编解码', { timeout: 10000 }, async () => {
  const out = await runScript('R10 search params', `
    out.lone = new URLSearchParams({ a: String.fromCharCode(0xD800) }).toString();
    out.loneKey = new URLSearchParams([[String.fromCharCode(0xDC00), 'x']]).toString();
    out.trunc = new URLSearchParams('a=%E4%BD').get('a');
    out.trunc2 = new URLSearchParams('a=%E0%A4').get('a');
    out.mixed = new URLSearchParams('a=x%41%zz').get('a');
    out.plus = new URLSearchParams('a=hello+world%2Bok').get('a');
    out.unicode = new URLSearchParams({ k: '你😀' }).toString();
    out.back = new URLSearchParams(out.unicode).get('k');
    out.special = new URLSearchParams([["a b", "~!*'()"]]).toString();
    var sp = new URLSearchParams();
    sp.append(String.fromCharCode(0xD800), 'v');
    out.appendLone = sp.toString();
    out.sandbox = sp.constructor.constructor('return this')() === globalThis;
  `);
  assert.equal(out.lone, 'a=%EF%BF%BD');
  assert.equal(out.loneKey, '%EF%BF%BD=x');
  assert.equal(out.trunc, '\uFFFD');
  assert.equal(out.trunc2, '\uFFFD');
  assert.equal(out.mixed, 'xA%zz');
  assert.equal(out.plus, 'hello world+ok');
  assert.equal(out.unicode, 'k=%E4%BD%A0%F0%9F%98%80');
  assert.equal(out.back, '你😀');
  assert.equal(out.special, "a+b=%7E%21*%27%28%29");
  assert.equal(out.appendLone, '%EF%BF%BD=v');
  assert.equal(out.sandbox, true);
});

test('P2-3 URL setter 规范化与 searchParams 同步', { timeout: 10000 }, async () => {
  const out = await runScript('R10 url setters', `
    var u = new URL('https://user:pass@example.com:8080/path?x=1#h');
    u.protocol = 'HTTP';
    out.protocol = u.protocol + '|' + u.href;
    u.protocol = 'bogus';
    out.badProtocol = u.protocol + '|' + u.href;
    u.host = 'Example.COM:9090';
    out.host = u.host + '|' + u.href;
    u.port = '443';
    out.port443 = u.port + '|' + u.href;
    u.port = '99999';
    out.portBad = u.port + '|' + u.href;
    u.port = '8443';
    out.port8443 = u.port + '|' + u.href;
    u.hostname = '例子.测试';
    out.idn = u.hostname + '|' + u.port + '|' + u.href;
    u.pathname = 'a b';
    out.pathname = u.pathname + '|' + u.href;
    u.pathname = '';
    out.pathnameEmpty = u.pathname + '|' + u.href;
    u.search = 'a=1 b';
    out.search = u.search + '|' + u.href;
    out.spGet = u.searchParams.get('a');
    u.searchParams.set('a', '9');
    out.spSync = u.search + '|' + u.href;
    u.search = '';
    out.searchEmpty = u.search + '|' + u.href;
    u.hash = 'a b';
    out.hash = u.hash + '|' + u.href;
    u.hash = '';
    out.hashEmpty = u.hash + '|' + u.href;
    u.username = 'u s'; u.password = 'p@ss';
    out.auth = u.username + '|' + u.password + '|' + u.href;
    var before = u.href;
    u.host = ''; u.hostname = ''; u.port = '99999';
    out.ignored = u.href === before;
    var bad = false; try { u.href = 'not a url'; } catch (e) { bad = e instanceof TypeError; }
    out.badHref = bad;
    var w = new URL('http://example.org:80/p');
    out.defaultPort = w.port + '|' + w.href;
    var v = new URL('https://example.org:8080/p');
    v.protocol = 'http:';
    out.protoPort = v.protocol + '|' + v.port + '|' + v.href;
    out.sandbox = u.constructor.constructor('return this')() === globalThis && u.searchParams.constructor.constructor('return this')() === globalThis;
  `);
  assert.equal(out.protocol, 'http:|http://user:pass@example.com:8080/path?x=1#h');
  assert.equal(out.badProtocol, 'http:|http://user:pass@example.com:8080/path?x=1#h');
  assert.equal(out.host, 'example.com:9090|http://user:pass@example.com:9090/path?x=1#h');
  assert.equal(out.port443, '443|http://user:pass@example.com:443/path?x=1#h');
  assert.equal(out.portBad, '443|http://user:pass@example.com:443/path?x=1#h');
  assert.equal(out.port8443, '8443|http://user:pass@example.com:8443/path?x=1#h');
  assert.equal(out.idn, 'xn--fsqu00a.xn--0zwm56d|8443|http://user:pass@xn--fsqu00a.xn--0zwm56d:8443/path?x=1#h');
  assert.equal(out.pathname, '/a%20b|http://user:pass@xn--fsqu00a.xn--0zwm56d:8443/a%20b?x=1#h');
  assert.equal(out.pathnameEmpty, '/|http://user:pass@xn--fsqu00a.xn--0zwm56d:8443/?x=1#h');
  assert.equal(out.search, '?a=1%20b|http://user:pass@xn--fsqu00a.xn--0zwm56d:8443/?a=1%20b#h');
  assert.equal(out.spGet, '1 b');
  assert.equal(out.spSync, '?a=9|http://user:pass@xn--fsqu00a.xn--0zwm56d:8443/?a=9#h');
  assert.equal(out.searchEmpty, '|http://user:pass@xn--fsqu00a.xn--0zwm56d:8443/#h');
  assert.equal(out.hash, '#a%20b|http://user:pass@xn--fsqu00a.xn--0zwm56d:8443/#a%20b');
  assert.equal(out.hashEmpty, '|http://user:pass@xn--fsqu00a.xn--0zwm56d:8443/');
  assert.equal(out.auth, 'u%20s|p%40ss|http://u%20s:p%40ss@xn--fsqu00a.xn--0zwm56d:8443/');
  assert.equal(out.ignored, true);
  assert.equal(out.badHref, true);
  assert.equal(out.defaultPort, '|http://example.org/p');
  assert.equal(out.protoPort, 'http:|8080|http://example.org:8080/p');
  assert.equal(out.sandbox, true);
});

test('P2-4 Buffer toString/copy/fill 越界与负索引对齐 Node 语义', { timeout: 10000 }, async () => {
  const out = await runScript('R10 buffer bounds', `
    var b = Buffer.from('abcdef');
    out.full = b.toString('utf8', 0, 100);
    out.neg = b.toString('utf8', -2);
    out.startGt = b.toString('utf8', 4, 2);
    out.negStart = b.toString('utf8', -100, 2);
    out.negEnd = b.toString('utf8', 0, -2);
    out.bothOut = b.toString('utf8', 100, 200);
    out.nanStart = b.toString('utf8', NaN, 3);
    out.nanEnd = b.toString('utf8', 2, NaN);
    var h = Buffer.from([1, 2, 3]);
    out.hexNeg = h.toString('hex', -1);
    out.hexBeyond = h.toString('hex', 10, 20);
    var t = Buffer.alloc(4);
    var copyErr = '';
    try { Buffer.from([1, 2, 3, 4]).copy(t, -1, 1, 3); } catch (e) { copyErr = e.name + ':' + e.code; }
    out.copyNeg = copyErr;
    var fillErr = '';
    try { Buffer.alloc(4).fill(7, -2); } catch (e) { fillErr = e.name + ':' + e.code; }
    out.fillNeg = fillErr;
    var fillEndErr = '';
    try { Buffer.alloc(4).fill(7, 0, 100); } catch (e) { fillEndErr = e.name + ':' + e.code; }
    out.fillBeyond = fillEndErr;
  `);
  assert.equal(out.full, 'abcdef');
  assert.equal(out.neg, 'abcdef');
  assert.equal(out.startGt, '');
  assert.equal(out.negStart, 'ab');
  assert.equal(out.negEnd, '');
  assert.equal(out.bothOut, '');
  assert.equal(out.nanStart, 'abc');
  assert.equal(out.nanEnd, '');
  assert.equal(out.hexNeg, '010203');
  assert.equal(out.hexBeyond, '');
  assert.equal(out.copyNeg, 'RangeError:ERR_OUT_OF_RANGE');
  assert.equal(out.fillNeg, 'RangeError:ERR_OUT_OF_RANGE');
  assert.equal(out.fillBeyond, 'RangeError:ERR_OUT_OF_RANGE');
});

test('P2-5 structuredClone 防 __proto__ 污染、保留 Error 与 Buffer', { timeout: 10000 }, async () => {
  const out = await runScript('R10 structured clone safety', `
    var parsed = JSON.parse('{"__proto__":{"polluted":true},"a":1}');
    var cl = structuredClone(parsed);
    out.hasOwnProto = Object.prototype.hasOwnProperty.call(cl, '__proto__');
    out.protoSafe = Object.getPrototypeOf(cl) === Object.prototype && cl.polluted === undefined;
    out.ownProtoValue = Object.getOwnPropertyDescriptor(cl, '__proto__').value.polluted;
    out.globalProtoSafe = ({}).polluted === undefined && Object.prototype.polluted === undefined;
    var e = new Error('boom');
    e.name = 'CustomError'; e.code = 'E1'; e.extra = { n: 2 }; e.cause = new Error('root');
    var ce = structuredClone(e);
    out.err = {
      isErr: ce instanceof Error, name: ce.name, message: ce.message, code: ce.code,
      extra: ce.extra && ce.extra.n, cause: ce.cause && ce.cause.message, stackType: typeof ce.stack,
    };
    var te = structuredClone(new TypeError('bad'));
    out.typeErr = te.name + '|' + te.message;
    var buf = Buffer.from([1, 2, 3]);
    var cb = structuredClone(buf);
    out.buf = {
      isBuf: Buffer.isBuffer(cb), bytes: Array.from(cb).join(','), diff: cb !== buf,
      sandbox: cb.constructor.constructor('return this')() === globalThis,
    };
    var cyc = {}; cyc.self = cyc;
    var cc = structuredClone(cyc);
    out.cycle = cc.self === cc;
    out.sandbox = cl.constructor.constructor('return this')() === globalThis && ce.constructor.constructor('return this')() === globalThis;
  `);
  assert.equal(({}).polluted, undefined);
  assert.equal(out.hasOwnProto, true);
  assert.equal(out.protoSafe, true);
  assert.equal(out.ownProtoValue, true);
  assert.equal(out.globalProtoSafe, true);
  assert.equal(out.err.isErr, true);
  assert.equal(out.err.name, 'CustomError');
  assert.equal(out.err.message, 'boom');
  assert.equal(out.err.code, 'E1');
  assert.equal(out.err.extra, 2);
  assert.equal(out.err.cause, 'root');
  assert.equal(out.err.stackType, 'string');
  assert.equal(out.typeErr, 'TypeError|bad');
  assert.deepEqual(out.buf, { isBuf: true, bytes: '1,2,3', diff: true, sandbox: true });
  assert.equal(out.cycle, true);
  assert.equal(out.sandbox, true);
});

test('P2-6 lx.request 取消回调异步派发且不重入 signal abort 监听', { timeout: 10000 }, async () => {
  const out = await runScript('R10 abort reentrancy', `
    var c = new AbortController();
    var order = [];
    await new Promise(function (resolve) {
      lx.request(${JSON.stringify(CANCEL_URL)}, { method: 'GET', timeout: 5000, signal: c.signal }, function (err, resp, body) {
        order.push('callback:' + err.name + ':' + err.code + ':' + err.message);
        out.callbackSawAfter = out.afterAbort === true;
        out.respNull = resp === null || resp === undefined;
        out.bodyEmpty = body === '';
        resolve();
      });
      c.signal.addEventListener('abort', function () { order.push('listener2'); });
      order.push('before');
      c.abort(new Error('custom cancel'));
      out.afterAbort = true;
      order.push('after');
    });
    out.order = order.join(',');
    out.listeners = c.signal._listeners.length;
  `);
  assert.equal(out.order, 'before,listener2,after,callback:AbortError:ABORT_ERR:custom cancel');
  assert.equal(out.callbackSawAfter, true);
  assert.equal(out.respNull, true);
  assert.equal(out.bodyEmpty, true);
  assert.equal(out.listeners, 0);
  assert.equal(fetchLog.filter((u) => u === CANCEL_URL).length, 1);
});

test('P2-6 预中止保留自定义 reason 且回调异步、不发请求', { timeout: 10000 }, async () => {
  const out = await runScript('R10 pre-abort reason', `
    var c = new AbortController();
    var reason = new Error('pre-custom');
    reason.name = 'CustomAbort';
    reason.code = 'E_PRE';
    c.abort(reason);
    var order = [];
    await new Promise(function (resolve) {
      lx.request(${JSON.stringify(ABORTED_URL)}, { method: 'GET', signal: c.signal }, function (err, resp, body) {
        order.push('callback:' + err.name + ':' + err.code + ':' + err.message);
        out.cbSawAfter = out.afterCall === true;
        out.respNull = resp === null || resp === undefined;
        out.bodyEmpty = body === '';
        resolve();
      });
      out.afterCall = true;
      order.push('afterCall');
    });
    out.error = order.join(',');
    out.listeners = c.signal._listeners.length;
    var c2 = new AbortController();
    c2.abort('string reason');
    await new Promise(function (resolve) {
      lx.request(${JSON.stringify(ABORTED_URL)}, { method: 'GET', signal: c2.signal }, function (err) {
        out.strError = err.name + '|' + err.code + '|' + err.message;
        resolve();
      });
    });
  `);
  assert.equal(out.error, 'afterCall,callback:CustomAbort:E_PRE:pre-custom');
  assert.equal(out.cbSawAfter, true);
  assert.equal(out.respNull, true);
  assert.equal(out.bodyEmpty, true);
  assert.equal(out.listeners, 0);
  assert.equal(out.strError, 'AbortError|ABORT_ERR|string reason');
  assert.equal(fetchLog.filter((u) => u === ABORTED_URL).length, 0);
});

test('P2-6 排队中 abort 立即取消、释放队列且不触发第二次 fetch', { timeout: 12000 }, async () => {
  resetAll();
  const name = 'R10 queued cancel';
  const script = `/* @name ${name} */
(function () {
  var lx = globalThis.lx;
  lx.on('request', async function () {
    var out = {};
    var c2 = new AbortController();
    var order = [];
    await new Promise(function (resolveAll) {
      var finished = 0;
      function check() { if (finished === 2) resolveAll(); }
      lx.request(${JSON.stringify(SLOW_URL)}, { method: 'GET', timeout: 5000 }, function (err, resp, body) {
        finished++;
        out.c1 = err ? ('err:' + err.message) : ('ok:' + resp.statusCode + ':' + body);
        order.push('first');
        check();
      });
      lx.request(${JSON.stringify(SLOW_URL)}, { method: 'GET', timeout: 5000, signal: c2.signal }, function (err, resp, body) {
        finished++;
        out.c2 = err ? ('err:' + err.name + ':' + err.code + ':' + err.message) : 'ok';
        out.c2RespNull = resp === null || resp === undefined;
        out.c2Body = body;
        out.c2Listeners = c2.signal._listeners.length;
        order.push('second');
        check();
      });
      setTimeout(function () { c2.abort(new Error('queued cancel')); order.push('abortedSecond'); }, 10);
    });
    out.order = order.join(',');
    globalThis.__r10Obs.out = out;
    return ${JSON.stringify(GOOD_URL)};
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
  await importSource(name, script);
  luoxue.setSourceBackendPolicy(name, 'api.r10.test/slow', { maxConcurrent: 1 });
  const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
  const hit = await entry.request('tx', 'flac', makeInfo('R10Q'), { deadline: Date.now() + 4000 });
  assert.equal(hit.url, GOOD_URL);
  assert.ok(await waitFor(() => globalThis.__r10Obs && globalThis.__r10Obs.out));
  const out = globalThis.__r10Obs.out;
  assert.equal(out.c2, 'err:AbortError:ABORT_ERR:queued cancel');
  assert.equal(out.c2RespNull, true);
  assert.equal(out.c2Body, '');
  assert.equal(out.c2Listeners, 0);
  assert.ok(out.c1.startsWith('ok:200:'), out.c1);
  assert.equal(out.order, 'abortedSecond,second,first');
  assert.equal(fetchLog.filter((u) => u === SLOW_URL).length, 1);
});

test('P2-7 安全随机源通过 node:crypto Provider 桥接（randomBytes/randomUUID）', { timeout: 10000 }, async () => {
  const originalProvider = getNodeCrypto();
  const calls = { bytes: 0, uuid: 0 };
  const fake = {
    randomBytes(n) {
      calls.bytes++;
      const a = new Uint8Array(n);
      for (let i = 0; i < n; i++) a[i] = (0x10 + i) & 255;
      return a;
    },
    randomUUID() {
      calls.uuid++;
      return '11111111-2222-4333-8444-555555555555';
    },
  };
  setNodeCryptoForTest(fake);
  try {
    const out = await runScript('R10 crypto provider', `
      var arr = new Uint8Array(6);
      var same = crypto.getRandomValues(arr) === arr;
      out.bytes = Array.from(arr).join(',');
      out.same = same;
      out.uuid = crypto.randomUUID();
      out.sandbox = crypto.constructor.constructor('return this')() === globalThis;
    `);
    assert.equal(out.bytes, '16,17,18,19,20,21');
    assert.equal(out.same, true);
    assert.equal(out.uuid, '11111111-2222-4333-8444-555555555555');
    assert.equal(out.sandbox, true);
    assert.equal(calls.bytes, 1);
    assert.equal(calls.uuid, 1);
  } finally {
    setNodeCryptoForTest(originalProvider);
  }
});

test('P2-7 无 randomUUID 的 Provider 用安全随机字节派生 RFC4122 v4', { timeout: 10000 }, async () => {
  const originalProvider = getNodeCrypto();
  setNodeCryptoForTest({
    randomBytes(n) { return new Uint8Array(n).fill(0xab); },
    randomUUID: null,
  });
  try {
    const out = await runScript('R10 crypto bytes uuid', `
      var arr = new Uint8Array(4);
      crypto.getRandomValues(arr);
      out.bytes = Array.from(arr).join(',');
      out.uuid1 = crypto.randomUUID();
      out.uuid2 = crypto.randomUUID();
      out.looksV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(out.uuid1);
    `);
    assert.equal(out.bytes, '171,171,171,171');
    assert.equal(out.uuid1, 'abababab-abab-4bab-abab-abababababab');
    assert.equal(out.uuid2, 'abababab-abab-4bab-abab-abababababab');
    assert.equal(out.looksV4, true);
  } finally {
    setNodeCryptoForTest(originalProvider);
  }
});

test('P2-7 无安全随机源时 crypto 明确抛 sandbox NotSupportedError，不伪随机', { timeout: 10000 }, async () => {
  const originalProvider = getNodeCrypto();
  setNodeCryptoForTest(null);
  try {
    const out = await runScript('R10 crypto unavailable', `
      var arr = new Uint8Array(4);
      var e1 = null; try { crypto.getRandomValues(arr); } catch (e) { e1 = e; }
      var e2 = null; try { crypto.randomUUID(); } catch (e) { e2 = e; }
      out.get = [e1 instanceof Error, e1 && e1.name, e1 && e1.message, Array.from(arr).join(',')].join('|');
      out.uuid = [e2 instanceof Error, e2 && e2.name, e2 && e2.message].join('|');
      out.sandbox = e1 && e1.constructor.constructor('return this')() === globalThis;
    `);
    assert.equal(out.get, 'true|NotSupportedError|A secure random source is unavailable|0,0,0,0');
    assert.equal(out.uuid, 'true|NotSupportedError|A secure random source is unavailable');
    assert.equal(out.sandbox, true);
  } finally {
    setNodeCryptoForTest(originalProvider);
  }
});

test('P2-8 TextDecoder {stream:true} 分块汉字/emoji/BOM 暂存与 flush', { timeout: 10000 }, async () => {
  const out = await runScript('R10 decoder stream', `
    var enc = new TextEncoder();
    var dec = new TextDecoder();
    var b = enc.encode('你😀A');
    out.p1 = dec.decode(b.slice(0, 2), { stream: true });
    out.p2 = dec.decode(b.slice(2, 4), { stream: true });
    out.p3 = dec.decode(b.slice(4, 7), { stream: true });
    out.p4 = dec.decode(b.slice(7), { stream: true });
    out.final = dec.decode();
    var d2 = new TextDecoder();
    var b2 = enc.encode('你好');
    out.c1 = d2.decode(b2.slice(0, 4), { stream: true });
    out.c2 = d2.decode(b2.slice(4), { stream: true });
    out.c3 = d2.decode();
    var bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x41]);
    var d3 = new TextDecoder();
    out.b1 = d3.decode(bomBytes.slice(0, 2), { stream: true });
    out.b2 = d3.decode(bomBytes.slice(2), { stream: true });
    out.b3 = d3.decode();
    var d4 = new TextDecoder('utf-8', { ignoreBOM: true });
    out.k1 = d4.decode(bomBytes.slice(0, 2), { stream: true });
    out.k2 = d4.decode(bomBytes.slice(2), { stream: true });
    out.k3 = d4.decode();
    out.sandbox = dec.constructor.constructor('return this')() === globalThis;
  `);
  assert.equal(out.p1, '');
  assert.equal(out.p2, '你');
  assert.equal(out.p3, '😀');
  assert.equal(out.p4, 'A');
  assert.equal(out.final, '');
  assert.equal(out.c1, '你');
  assert.equal(out.c2, '好');
  assert.equal(out.c3, '');
  assert.equal(out.b1, '');
  assert.equal(out.b2, 'A');
  assert.equal(out.b3, '');
  assert.equal(out.k1, '');
  assert.equal(out.k2, '\uFEFFA');
  assert.equal(out.k3, '');
  assert.equal(out.sandbox, true);
});

test('P2-8 TextDecoder 截断只产生单个 U+FFFD、flush/错误清理与未知 label', { timeout: 10000 }, async () => {
  const out = await runScript('R10 decoder errors', `
    function cp(s) { return Array.from(s).map(function (c) { return c.codePointAt(0).toString(16); }).join(','); }
    function one(arr) { return cp(new TextDecoder().decode(new Uint8Array(arr))); }
    out.trunc2 = one([0xe4, 0xbd]);
    out.trunc3 = one([0xf0, 0x9f, 0x98]);
    out.badCont = one([0xe4, 0xbd, 0x41]);
    out.badSecond = one([0xe4, 0x41]);
    out.overlong = one([0xc0, 0x80]);
    var d = new TextDecoder();
    out.s1 = d.decode(new Uint8Array([0xe4, 0xbd]), { stream: true });
    out.flush = cp(d.decode());
    var d2 = new TextDecoder();
    out.t1 = d2.decode(new Uint8Array([0xe4, 0xbd]), { stream: true });
    out.t2 = d2.decode(new Uint8Array([0xa0]), { stream: false });
    out.t3 = cp(d2.decode(new Uint8Array([0xe4, 0xbd]), { stream: false }));
    var fatalStreamFlag = false;
    var d3 = new TextDecoder('utf-8', { fatal: true });
    var partial = '';
    try { partial = d3.decode(new Uint8Array([0xe4, 0xbd]), { stream: true }); } catch (e) { fatalStreamFlag = true; }
    var fatalFinal = false;
    try { d3.decode(); } catch (e) { fatalFinal = e instanceof TypeError; }
    out.fatalStreamFlag = fatalStreamFlag;
    out.fatalPartial = partial;
    out.fatalFinal = fatalFinal;
    out.afterFatal = d3.decode(new Uint8Array([0x41]));
    var d4 = new TextDecoder();
    var nonFatal = false;
    try { d4.decode(new Uint8Array([0xe4, 0xbd, 0x41])); } catch (e) { nonFatal = true; }
    out.nonFatal = nonFatal;
    out.afterNonFatal = d4.decode(new Uint8Array([0x41]));
    var labels = {};
    try { new TextDecoder('latin1'); } catch (e) { labels.latin1 = e.name; }
    try { new TextDecoder('gbk'); } catch (e) { labels.gbk = e.name; }
    try { new TextDecoder('not-a-label'); } catch (e) { labels.bad = e.name; }
    out.labels = labels;
  `);
  assert.equal(out.trunc2, 'fffd');
  assert.equal(out.trunc3, 'fffd');
  assert.equal(out.badCont, 'fffd,41');
  assert.equal(out.badSecond, 'fffd,41');
  assert.equal(out.overlong, 'fffd,fffd');
  assert.equal(out.s1, '');
  assert.equal(out.flush, 'fffd');
  assert.equal(out.t1, '');
  assert.equal(out.t2, '你');
  assert.equal(out.t3, 'fffd');
  assert.equal(out.fatalStreamFlag, false);
  assert.equal(out.fatalPartial, '');
  assert.equal(out.fatalFinal, true);
  assert.equal(out.afterFatal, 'A');
  assert.equal(out.nonFatal, false);
  assert.equal(out.afterNonFatal, 'A');
  assert.deepEqual(out.labels, { latin1: 'RangeError', gbk: 'RangeError', bad: 'RangeError' });
});
