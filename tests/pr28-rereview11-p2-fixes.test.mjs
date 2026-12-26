// PR #28 第十一次复审残留 P2×3 回归（全离线 mock，无真实网络）
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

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
const GOOD_URL = 'https://cdn.pr28-r11.test/audio.flac';

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-pr28-r11',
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

globalThis.fetch = async (url) => {
  const text = String(url);
  fetchLog.push(text);
  if (text.startsWith(GOOD_URL)) return audioRes();
  return {
    ok: true,
    status: 200,
    headers: { forEach() {}, get() { return 'application/json'; } },
    async text() { return JSON.stringify({ ok: true }); },
    async arrayBuffer() { return new TextEncoder().encode('{}').buffer; },
  };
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
  globalThis.__r11Obs = { out: null };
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
    globalThis.__r11Obs.out = out;
    return ${JSON.stringify(GOOD_URL)};
  });
  lx.send('inited', { status: true, sources: { tx: { name: 'tx', qualitys: ['flac'] } } });
})();`;
}

async function runScript(name, body) {
  resetAll();
  await importSource(name, handlerScript(name, body));
  const entry = (await luoxue.getLoadedSources()).find((item) => item.name === name);
  const hit = await entry.request('tx', 'flac', makeInfo('R11'), { deadline: Date.now() + 4000 });
  assert.equal(hit.url, GOOD_URL);
  assert.ok(await waitFor(() => globalThis.__r11Obs && globalThis.__r11Obs.out), '脚本应上报结果');
  const out = globalThis.__r11Obs.out;
  assert.equal(out.unexpected, undefined, '脚本不应有未捕获异常: ' + out.unexpected);
  return out;
}

test('P2-4 Buffer.toString 负索引/越界/NaN/Infinity 与 Node 一致', { timeout: 10000 }, async () => {
  const out = await runScript('R11 buffer tostring1', `
    var b = Buffer.from('abcde');
    function t(s, e) { return e === undefined ? b.toString('utf8', s) : b.toString('utf8', s, e); }
    out.m = {
      none: b.toString('utf8'),
      neg1: t(-1),
      zeroNeg1: t(0, -1),
      neg2Neg1: t(-2, -1),
      neg100_2: t(-100, 2),
      one_100: t(1, 100),
      four_2: t(4, 2),
      nan_3: t(NaN, 3),
      two_nan: t(2, NaN),
      inf: t(Infinity),
      zero_inf: t(0, Infinity),
      neginf: t(-Infinity),
      zero_neginf: t(0, -Infinity),
      float: t(1.9, 3.9),
      negFloat: t(-1.2, 3),
      nullNull: b.toString('utf8', null, null),
      zeroZero: t(0, 0),
      fiveFive: t(5, 5),
      outOut: t(100, 200),
    };
    out.emptyNeg = Buffer.alloc(0).toString('utf8', -1);
  `);
  assert.deepEqual(out.m, {
    none: 'abcde',
    neg1: 'abcde',
    zeroNeg1: '',
    neg2Neg1: '',
    neg100_2: 'ab',
    one_100: 'bcde',
    four_2: '',
    nan_3: 'abc',
    two_nan: '',
    inf: '',
    zero_inf: 'abcde',
    neginf: 'abcde',
    zero_neginf: '',
    float: 'bc',
    negFloat: 'abc',
    nullNull: '',
    zeroZero: '',
    fiveFive: '',
    outOut: '',
  });
  assert.equal(out.emptyNeg, '');
});

test('P2-4 Buffer.toString 类型转换与 Symbol 抛 TypeError', { timeout: 10000 }, async () => {
  const out = await runScript('R11 buffer tostring2', `
    var b = Buffer.from('abcde');
    out.str = b.toString('utf8', '1', '3');
    out.bool = b.toString('utf8', true, 3);
    out.obj = b.toString('utf8', { valueOf: function () { return 2; } }, 5);
    var symErr = '';
    try { b.toString('utf8', Symbol('x')); } catch (e) { symErr = e instanceof TypeError ? 'TypeError' : e.name; }
    out.symErr = symErr;
    var symEnd = '';
    try { b.toString('utf8', 0, Symbol('y')); } catch (e) { symEnd = e instanceof TypeError ? 'TypeError' : e.name; }
    out.symEnd = symEnd;
    out.hex = b.toString('hex', -5, 2);
    out.b64 = b.toString('base64', -1);
    out.bin = b.toString('binary', 0, -1);
    out.hexInf = b.toString('hex', Infinity);
  `);
  assert.equal(out.str, 'bc');
  assert.equal(out.bool, 'bc');
  assert.equal(out.obj, 'cde');
  assert.equal(out.symErr, 'TypeError');
  assert.equal(out.symEnd, 'TypeError');
  assert.equal(out.hex, '6162');
  assert.equal(out.b64, 'YWJjZGU=');
  assert.equal(out.bin, '');
  assert.equal(out.hexInf, '');
});

test('P2-4 Buffer.copy 负值 RangeError 与越界/返回字节数对齐 Node', { timeout: 10000 }, async () => {
  const out = await runScript('R11 buffer copy1', `
    var src = Buffer.from([1, 2, 3, 4]);
    function cp(args, targetLen) {
      var t = Buffer.alloc(targetLen === undefined ? 4 : targetLen);
      try {
        var n = src.copy.apply(src, [t].concat(args));
        return 'ok:' + n + '|' + Array.from(t).join(',');
      } catch (e) {
        return e.name + ':' + e.code;
      }
    }
    out.negTarget = cp([-1, 0, 1]);
    out.negTarget100 = cp([-100, 0, 1]);
    out.negSource = cp([0, -1, 2]);
    out.negSourceNested = cp([1, -1, 2]);
    out.negEnd = cp([0, 0, -1]);
    out.negEndNested = cp([1, 0, -1]);
    out.sourceHigh = cp([0, 10, 1]);
    out.sourceHigh2 = cp([0, 100, 2]);
    out.sourceHighNested = cp([1, 100, 2]);
    out.sourceStartEqLen = cp([0, 4, 4]);
    out.sourceStartEqLenDefaultEnd = cp([0, 4]);
    out.normal = cp([0, 0, 2]);
    out.t1 = cp([1, 0, 2]);
    out.t10 = cp([10, 0, 1]);
    out.t100 = cp([100, 0, 2]);
    out.endHigh = cp([0, 0, 100]);
    out.endHighTarget10 = cp([0, 0, 100], 10);
    out.startGtEnd = cp([0, 3, 1]);
    out.t2source13 = cp([2, 1, 3]);
  `);
  assert.equal(out.negTarget, 'RangeError:ERR_OUT_OF_RANGE');
  assert.equal(out.negTarget100, 'RangeError:ERR_OUT_OF_RANGE');
  assert.equal(out.negSource, 'RangeError:ERR_OUT_OF_RANGE');
  assert.equal(out.negSourceNested, 'RangeError:ERR_OUT_OF_RANGE');
  assert.equal(out.negEnd, 'RangeError:ERR_OUT_OF_RANGE');
  assert.equal(out.negEndNested, 'RangeError:ERR_OUT_OF_RANGE');
  assert.equal(out.sourceHigh, 'RangeError:ERR_OUT_OF_RANGE');
  assert.equal(out.sourceHigh2, 'RangeError:ERR_OUT_OF_RANGE');
  assert.equal(out.sourceHighNested, 'RangeError:ERR_OUT_OF_RANGE');
  assert.equal(out.sourceStartEqLen, 'ok:0|0,0,0,0');
  assert.equal(out.sourceStartEqLenDefaultEnd, 'ok:0|0,0,0,0');
  assert.equal(out.normal, 'ok:2|1,2,0,0');
  assert.equal(out.t1, 'ok:2|0,1,2,0');
  assert.equal(out.t10, 'ok:0|0,0,0,0');
  assert.equal(out.t100, 'ok:0|0,0,0,0');
  assert.equal(out.endHigh, 'ok:4|1,2,3,4');
  assert.equal(out.endHighTarget10, 'ok:4|1,2,3,4,0,0,0,0,0,0');
  assert.equal(out.startGtEnd, 'ok:0|0,0,0,0');
  assert.equal(out.t2source13, 'ok:2|0,0,2,3');
});

test('P2-4 Buffer.copy 浮点/NaN/Infinity/null/字符串 coercion 对齐 Node', { timeout: 10000 }, async () => {
  const out = await runScript('R11 buffer copy2', `
    var src = Buffer.from([1, 2, 3, 4]);
    function cp(args) {
      var t = Buffer.alloc(4);
      try {
        var n = src.copy.apply(src, [t].concat(args));
        return n + '|' + Array.from(t).join(',');
      } catch (e) {
        return e.name + ':' + e.code;
      }
    }
    out.t15 = cp([1.5, 0, 2]);
    out.s15 = cp([0, 1.5, 3]);
    out.e15 = cp([0, 1, 3.5]);
    out.tNaN = cp([NaN, 0, 2]);
    out.sNaN = cp([0, NaN, 2]);
    out.eNaN = cp([0, 1, NaN]);
    out.tInf = cp([Infinity, 0, 2]);
    out.sInf = cp([0, Infinity, 2]);
    out.eInf = cp([0, 1, Infinity]);
    out.tNull = cp([null, 0, 2]);
    out.sNull = cp([0, null, 2]);
    out.eNull = cp([0, 1, null]);
    out.undef = cp([undefined, undefined, undefined]);
    out.tStr = cp(['1', 0, 2]);
    out.sStr = cp([0, '1', '3']);
    out.tNegZero = cp([-0, 1, 3]);
  `);
  assert.equal(out.t15, '2|0,1,2,0');
  assert.equal(out.s15, '2|2,3,0,0');
  assert.equal(out.e15, '2|2,3,0,0');
  assert.equal(out.tNaN, '2|1,2,0,0');
  assert.equal(out.sNaN, '2|1,2,0,0');
  assert.equal(out.eNaN, '0|0,0,0,0');
  assert.equal(out.tInf, '2|1,2,0,0');
  assert.equal(out.sInf, '2|1,2,0,0');
  assert.equal(out.eInf, '0|0,0,0,0');
  assert.equal(out.tNull, '2|1,2,0,0');
  assert.equal(out.sNull, '2|1,2,0,0');
  assert.equal(out.eNull, '0|0,0,0,0');
  assert.equal(out.undef, '4|1,2,3,4');
  assert.equal(out.tStr, '2|0,1,2,0');
  assert.equal(out.sStr, '2|2,3,0,0');
  assert.equal(out.tNegZero, '2|2,3,0,0');
});

test('P2-4 Buffer.fill 负/非整数/超界抛 RangeError、非数字端 TypeError', { timeout: 10000 }, async () => {
  const out = await runScript('R11 buffer fill1', `
    function rf(fn) {
      var b = Buffer.alloc(4);
      try { var r = fn(b); return 'ok:' + (r === b ? 'same' : 'other') + '|' + Array.from(b).join(','); }
      catch (e) { return e.name + ':' + e.code; }
    }
    out.neg = rf(function (b) { return b.fill(7, -1); });
    out.neg2endNeg1 = rf(function (b) { return b.fill(7, -2, -1); });
    out.zeroEndNeg1 = rf(function (b) { return b.fill(7, 0, -1); });
    out.neg10 = rf(function (b) { return b.fill(7, -10); });
    out.endTooHigh = rf(function (b) { return b.fill(7, 0, 100); });
    out.endTooHigh2 = rf(function (b) { return b.fill(7, 2, 100); });
    out.offsetFloat = rf(function (b) { return b.fill(7, 1.5); });
    out.offsetNegFloat = rf(function (b) { return b.fill(7, -0.5); });
    out.offsetNaN = rf(function (b) { return b.fill(7, NaN); });
    out.offsetInf = rf(function (b) { return b.fill(7, Infinity); });
    out.endNaN = rf(function (b) { return b.fill(7, 0, NaN); });
    out.endInf = rf(function (b) { return b.fill(7, 0, Infinity); });
    out.endFloat = rf(function (b) { return b.fill(7, 0, 4.5); });
    out.offsetNull = rf(function (b) { return b.fill(7, null); });
    out.offsetStr = rf(function (b) { return b.fill(7, '1'); });
    out.endStr = rf(function (b) { return b.fill(7, 0, '4'); });
    out.endNull = rf(function (b) { return b.fill(7, 0, null); });
  `);
  for (const k of ['neg', 'neg2endNeg1', 'zeroEndNeg1', 'neg10', 'endTooHigh', 'endTooHigh2', 'offsetFloat', 'offsetNegFloat', 'offsetNaN', 'offsetInf', 'endNaN', 'endInf', 'endFloat']) {
    assert.equal(out[k], 'RangeError:ERR_OUT_OF_RANGE', k);
  }
  for (const k of ['offsetNull', 'offsetStr', 'endStr', 'endNull']) {
    assert.equal(out[k], 'TypeError:ERR_INVALID_ARG_TYPE', k);
  }
});

test('P2-4 Buffer.fill 合法区间/offset 超长 no-op/undefined offset 行为对齐 Node', { timeout: 10000 }, async () => {
  const out = await runScript('R11 buffer fill2', `
    function rf(fn) {
      var b = Buffer.alloc(4);
      try { var r = fn(b); return (r === b ? 'same' : 'other') + '|' + Array.from(b).join(','); }
      catch (e) { return e.name + ':' + e.code; }
    }
    out.offset100 = rf(function (b) { return b.fill(7, 100); });
    out.offset5 = rf(function (b) { return b.fill(7, 5); });
    out.offset4 = rf(function (b) { return b.fill(7, 4); });
    out.offset3end1 = rf(function (b) { return b.fill(7, 3, 1); });
    out.offset2end2 = rf(function (b) { return b.fill(7, 2, 2); });
    out.offset2end4 = rf(function (b) { return b.fill(7, 2, 4); });
    out.offset4end4 = rf(function (b) { return b.fill(7, 4, 4); });
    out.offset1 = rf(function (b) { return b.fill(7, 1); });
    out.offset0end2 = rf(function (b) { return b.fill(7, 0, 2); });
    out.offset0end0 = rf(function (b) { return b.fill(7, 0, 0); });
    out.undefEnd2 = rf(function (b) { return b.fill(7, undefined, 2); });
    out.undefEnd2Str = rf(function (b) { return b.fill('a', undefined, 2); });
    out.negZero = rf(function (b) { return b.fill(7, -0); });
    out.encodingSecondArg = rf(function (b) { return b.fill('a', 'utf8'); });
  `);
  assert.equal(out.offset100, 'same|0,0,0,0');
  assert.equal(out.offset5, 'same|0,0,0,0');
  assert.equal(out.offset4, 'same|0,0,0,0');
  assert.equal(out.offset3end1, 'same|0,0,0,0');
  assert.equal(out.offset2end2, 'same|0,0,0,0');
  assert.equal(out.offset2end4, 'same|0,0,7,7');
  assert.equal(out.offset4end4, 'same|0,0,0,0');
  assert.equal(out.offset1, 'same|0,7,7,7');
  assert.equal(out.offset0end2, 'same|7,7,0,0');
  assert.equal(out.offset0end0, 'same|0,0,0,0');
  assert.equal(out.undefEnd2, 'same|7,7,7,7');
  assert.equal(out.undefEnd2Str, 'same|97,97,97,97');
  assert.equal(out.negZero, 'same|7,7,7,7');
  assert.equal(out.encodingSecondArg, 'same|97,97,97,97');
});

test('P2-4 Buffer.slice 负索引/越界矩阵对齐 Node 且返回 Buffer 视图', { timeout: 10000 }, async () => {
  const out = await runScript('R11 buffer slice', `
    var b = Buffer.from([1, 2, 3, 4]);
    function sl(args) {
      var r = b.slice.apply(b, args);
      return Buffer.isBuffer(r) + '|' + Array.from(r).join(',') + '|' + (r.buffer === b.buffer);
    }
    out.neg1 = sl([-1]);
    out.neg2neg1 = sl([-2, -1]);
    out.oneNeg1 = sl([1, -1]);
    out.neg100_2 = sl([-100, 2]);
    out.zero_100 = sl([0, 100]);
    out.four_2 = sl([4, 2]);
    out.neg2_100 = sl([-2, 100]);
    out.none = sl([]);
    out.one = sl([1]);
    out.nan_2 = sl([NaN, 2]);
    out.neg2_neg100 = sl([-2, -100]);
    out.sandbox = b.slice(1).constructor.constructor('return this')() === globalThis;
  `);
  assert.equal(out.neg1, 'true|4|true');
  assert.equal(out.neg2neg1, 'true|3|true');
  assert.equal(out.oneNeg1, 'true|2,3|true');
  assert.equal(out.neg100_2, 'true|1,2|true');
  assert.equal(out.zero_100, 'true|1,2,3,4|true');
  assert.equal(out.four_2, 'true||true');
  assert.equal(out.neg2_100, 'true|3,4|true');
  assert.equal(out.none, 'true|1,2,3,4|true');
  assert.equal(out.one, 'true|2,3,4|true');
  assert.equal(out.nan_2, 'true|1,2|true');
  assert.equal(out.neg2_neg100, 'true||true');
  assert.equal(out.sandbox, true);
});

test('P2-8 TextDecoder 非流式 decode 每次重置并剥离 BOM（ignoreBOM 除外）', { timeout: 10000 }, async () => {
  const out = await runScript('R11 decoder bom reset', `
    var d = new TextDecoder();
    out.d1 = d.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]));
    out.d2 = d.decode(new Uint8Array([0xef, 0xbb, 0xbf]));
    out.d3 = d.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x42]));
    out.d4 = d.decode(new Uint8Array([0xef, 0xbb, 0xbf]));
    var k = new TextDecoder('utf-8', { ignoreBOM: true });
    out.k1 = k.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]));
    out.k2 = k.decode(new Uint8Array([0xef, 0xbb, 0xbf]));
    out.k3 = k.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x42]));
    var p = new TextDecoder();
    out.p1 = p.decode(new Uint8Array([0x41]));
    out.p2 = p.decode(new Uint8Array([0x42]));
    out.p3 = p.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x43]));
    out.p4 = p.decode(new Uint8Array([0xef, 0xbb, 0xbf]));
  `);
  assert.equal(out.d1, 'A');
  assert.equal(out.d2, '');
  assert.equal(out.d3, 'B');
  assert.equal(out.d4, '');
  assert.equal(out.k1, '\uFEFFA');
  assert.equal(out.k2, '\uFEFF');
  assert.equal(out.k3, '\uFEFFB');
  assert.equal(out.p1, 'A');
  assert.equal(out.p2, 'B');
  assert.equal(out.p3, 'C');
  assert.equal(out.p4, '');
});

test('P2-8 TextDecoder 流式 BOM 分块/结束重置/flush 与 ignoreBOM 协同', { timeout: 10000 }, async () => {
  const out = await runScript('R11 decoder stream bom', `
    var enc = new TextEncoder();
    var d = new TextDecoder();
    out.s1 = d.decode(new Uint8Array([0xef, 0xbb]), { stream: true });
    out.s2 = d.decode(new Uint8Array([0xbf, 0x41]), { stream: true });
    out.s3 = d.decode();
    out.s4 = d.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x42]));
    out.s5 = d.decode(new Uint8Array([0xef, 0xbb, 0xbf]));
    var d2 = new TextDecoder();
    out.e1 = d2.decode(new Uint8Array([0xef, 0xbb]), { stream: true });
    out.e2 = d2.decode(new Uint8Array([0xbf, 0x41]), { stream: false });
    out.e3 = d2.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x43]));
    var d3 = new TextDecoder();
    out.c1 = d3.decode(new Uint8Array([0xe4, 0xbd]), { stream: true });
    out.c2 = d3.decode();
    out.c3 = d3.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x44]));
    var k = new TextDecoder('utf-8', { ignoreBOM: true });
    out.k1 = k.decode(new Uint8Array([0xef, 0xbb]), { stream: true });
    out.k2 = k.decode(new Uint8Array([0xbf, 0x41]), { stream: true });
    out.k3 = k.decode();
    out.k4 = k.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x42]));
    var r = new TextDecoder();
    out.r1 = r.decode(undefined, { stream: true });
    var ch = enc.encode('你😀');
    out.r2 = r.decode(ch.slice(0, 2), { stream: true });
    out.r3 = r.decode(ch.slice(2), { stream: true });
    out.r4 = r.decode(new Uint8Array([]), { stream: false });
    out.r5 = r.decode();
    out.r6 = r.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x45]));
  `);
  assert.equal(out.s1, '');
  assert.equal(out.s2, 'A');
  assert.equal(out.s3, '');
  assert.equal(out.s4, 'B');
  assert.equal(out.s5, '');
  assert.equal(out.e1, '');
  assert.equal(out.e2, 'A');
  assert.equal(out.e3, 'C');
  assert.equal(out.c1, '');
  assert.equal(out.c2, '\uFFFD');
  assert.equal(out.c3, 'D');
  assert.equal(out.k1, '');
  assert.equal(out.k2, '\uFEFFA');
  assert.equal(out.k3, '');
  assert.equal(out.k4, '\uFEFFB');
  assert.equal(out.r1, '');
  assert.equal(out.r2, '');
  assert.equal(out.r3, '你😀');
  assert.equal(out.r4, '');
  assert.equal(out.r5, '');
  assert.equal(out.r6, 'E');
});

test('P2-8 TextDecoder 仅支持 UTF-8 标签并明确抛 RangeError，文档注明', { timeout: 10000 }, async () => {
  const out = await runScript('R11 decoder labels', `
    var labels = ['latin1', 'windows-1252', 'utf-16le', 'utf-16be', 'gbk', 'gb18030', 'shift_jis', 'iso-8859-1', 'not-a-label', ''];
    var results = {};
    for (var i = 0; i < labels.length; i++) {
      var key = labels[i] === '' ? 'empty' : labels[i];
      try { new TextDecoder(labels[i]); results[key] = 'OK'; } catch (e) { results[key] = e.name; }
    }
    out.rejected = results;
    var accepted = {};
    ['utf8', 'utf-8', 'UTF-8', ' utf8 ', 'unicode-1-1-utf-8'].forEach(function (label) {
      try { accepted[label] = new TextDecoder(label).encoding; } catch (e) { accepted[label] = 'ERR:' + e.name; }
    });
    out.accepted = accepted;
    out.unknownIsRangeError = results.gbk === 'RangeError' && results.latin1 === 'RangeError' && results['utf-16le'] === 'RangeError';
  `);
  for (const label of ['latin1', 'windows-1252', 'utf-16le', 'utf-16be', 'gbk', 'gb18030', 'shift_jis', 'iso-8859-1', 'not-a-label', 'empty']) {
    assert.equal(out.rejected[label], 'RangeError', label);
  }
  for (const label of ['utf8', 'utf-8', 'UTF-8', ' utf8 ', 'unicode-1-1-utf-8']) {
    assert.equal(out.accepted[label], 'utf-8', label);
  }
  assert.equal(out.unknownIsRangeError, true);
  const docs = readFileSync(new URL('../docs/luoxue-generation-isolation.md', import.meta.url), 'utf8');
  assert.ok(docs.includes('仅支持 UTF-8 标签'), '文档应注明 TextDecoder 仅支持 UTF-8 标签');
});

test('P2-3 URL.search setter 保持 searchParams 引用并双向同步', { timeout: 10000 }, async () => {
  const out = await runScript('R11 url search ref', `
    var u = new URL('https://a.test/p?x=1#h');
    var sp = u.searchParams;
    out.same0 = u.searchParams === sp;
    u.search = '?y=2';
    out.same1 = u.searchParams === sp;
    out.getY = sp.get('y');
    out.getX = sp.get('x');
    out.href1 = u.href;
    out.search1 = u.search;
    sp.set('z', '3');
    out.same2 = u.searchParams === sp;
    out.getZ = sp.get('z');
    out.afterHref = u.href;
    out.afterSearch = u.search;
    u.search = '';
    out.emptyList = sp.toString();
    out.emptyGet = sp.get('y') === null;
    out.emptyHref = u.href;
    sp.append('k', 'v');
    out.reappendHref = u.href;
    out.reappendSearch = u.search;
    out.same3 = u.searchParams === sp;
    out.sandbox = sp.constructor.constructor('return this')() === globalThis;
  `);
  assert.equal(out.same0, true);
  assert.equal(out.same1, true);
  assert.equal(out.getY, '2');
  assert.equal(out.getX, null);
  assert.equal(out.href1, 'https://a.test/p?y=2#h');
  assert.equal(out.search1, '?y=2');
  assert.equal(out.same2, true);
  assert.equal(out.getZ, '3');
  assert.equal(out.afterHref, 'https://a.test/p?y=2&z=3#h');
  assert.equal(out.afterSearch, '?y=2&z=3');
  assert.equal(out.emptyList, '');
  assert.equal(out.emptyGet, true);
  assert.equal(out.emptyHref, 'https://a.test/p#h');
  assert.equal(out.reappendHref, 'https://a.test/p?k=v#h');
  assert.equal(out.reappendSearch, '?k=v');
  assert.equal(out.same3, true);
  assert.equal(out.sandbox, true);
});

test('P2-3 URL.href setter 保持 searchParams 引用并同步内容', { timeout: 10000 }, async () => {
  const out = await runScript('R11 url href ref', `
    var u = new URL('https://a.test/p?x=1#h');
    var sp = u.searchParams;
    u.href = 'https://b.test/q?y=2#z';
    out.same1 = u.searchParams === sp;
    out.y = sp.get('y');
    out.x = sp.get('x');
    out.href1 = u.href;
    sp.set('w', '4');
    out.same2 = u.searchParams === sp;
    out.afterHref = u.href;
    out.afterW = sp.get('w');
    u.href = 'https://b.test/q?m=5';
    out.same3 = u.searchParams === sp;
    out.m = sp.get('m');
    out.hasY = sp.has('y');
    out.href2 = u.href;
    sp.delete('m');
    sp.append('n', '6');
    out.finalHref = u.href;
  `);
  assert.equal(out.same1, true);
  assert.equal(out.y, '2');
  assert.equal(out.x, null);
  assert.equal(out.href1, 'https://b.test/q?y=2#z');
  assert.equal(out.same2, true);
  assert.equal(out.afterHref, 'https://b.test/q?y=2&w=4#z');
  assert.equal(out.afterW, '4');
  assert.equal(out.same3, true);
  assert.equal(out.m, '5');
  assert.equal(out.hasY, false);
  assert.equal(out.href2, 'https://b.test/q?m=5');
  assert.equal(out.finalHref, 'https://b.test/q?n=6');
});

test('P2-3 URL setter 对 Symbol 抛 TypeError 且不修改状态', { timeout: 10000 }, async () => {
  const out = await runScript('R11 url symbol setters', `
    var u = new URL('https://a.test/p?x=1#h');
    var sp = u.searchParams;
    var before = u.href;
    var props = ['href', 'search', 'port', 'protocol', 'host', 'hostname', 'pathname', 'hash', 'username', 'password'];
    var errs = {};
    for (var i = 0; i < props.length; i++) {
      var p = props[i];
      try { u[p] = Symbol('r11'); errs[p] = 'NO_THROW'; }
      catch (e) { errs[p] = e instanceof TypeError ? 'TypeError' : e.name; }
    }
    out.errs = errs;
    out.unchanged = u.href === before;
    out.sameSp = u.searchParams === sp && sp.get('x') === '1';
    u.port = '443';
    out.port443 = u.port + '|' + u.href;
    u.search = '?y=2';
    out.afterSearch = u.search + '|' + sp.get('y') + '|' + (u.searchParams === sp);
  `);
  for (const p of ['href', 'search', 'port', 'protocol', 'host', 'hostname', 'pathname', 'hash', 'username', 'password']) {
    assert.equal(out.errs[p], 'TypeError', p);
  }
  assert.equal(out.unchanged, true);
  assert.equal(out.sameSp, true);
  assert.equal(out.port443, '|https://a.test/p?x=1#h');
  assert.equal(out.afterSearch, '?y=2|2|true');
});
