// PR #40 代码评审与安全检查回归测试（P1-1～P1-4、P2-1～P2-3、安全 P2 #1/#2）
// 全程本地 mock，不访问外网、不操作真实播放器窗口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  createSourceManager,
  setSourceTimeoutForTest,
  setRetryBudgetForTest,
  setEvaluationTimeoutsForTest,
  trimEvaluationCellForSnapshot,
  trimEvaluationJobForSnapshot,
  healthCellForStorage,
} from '../console/sources.mjs';

const root = path.resolve(import.meta.dirname, '..');
const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeFiles(initial = {}) {
  const map = new Map(Object.entries(initial));
  const healthWrites = [];
  const evalWrites = [];
  return {
    map,
    healthWrites,
    evalWrites,
    readText: (name) => (map.has(name) ? map.get(name) : ''),
    write(name, text) {
      map.set(name, String(text));
      const entry = { at: Date.now(), text: String(text) };
      if (name === 'luoxue/health.json') healthWrites.push(entry);
      if (name === 'luoxue/evaluation.json') evalWrites.push(entry);
    },
  };
}

function makeTrack(title = '测试歌曲', key = 'k-' + title) {
  return {
    key, provider: 'netease', id: key, platform: 'wy', title, artist: 'Tester', album: '', durationSec: 180,
    musicInfo: { id: key, name: title, artist: 'Tester' },
  };
}

function makeEntry(name, requestImpl, extra = {}) {
  return {
    name, infoName: name, hash: 'hash-' + name, sources: ['wy'],
    qualities: { wy: ['128k', '320k', 'flac'] },
    multiBackend: false, dynamicMultiBackend: false, backendCount: 1,
    backendStatus: () => ({ observedCount: 1, totalCount: 1, dynamicMultiBackend: false, abandonedFailures: 0, backendCount: 1 }),
    async request(source, quality, info, options = {}) {
      return requestImpl ? requestImpl(source, quality, info, options) : {};
    },
    ...extra,
  };
}

function makeManager(apiImpl, files = makeFiles()) {
  return createSourceManager({
    getApi: apiImpl,
    files,
    log: () => {},
    getSettings: () => ({}),
  });
}

function apiOf(entries, hooks = {}) {
  return async () => ({
    getLoadedSourcesForHealth: async () => {
      if (hooks.onLoad) await hooks.onLoad();
      return entries;
    },
    listSources: () => entries,
    listSourceBackends: () => ({ name: entries[0] && entries[0].name, backends: [] }),
  });
}

async function waitUntil(fn, timeoutMs = 4000) {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('等待条件超时');
    await sleep(10);
  }
}

function resetLimits() {
  setSourceTimeoutForTest();
  setRetryBudgetForTest();
  setEvaluationTimeoutsForTest();
}

test('P1-1：取消后 applyEvaluationCell 的迟到恢复不得覆盖新任务 health，cells 与 completedSteps 一致', async () => {
  let entryRequested = false;
  let gateUsed = false;
  let releaseGate;
  let gateEntered;
  const entered = new Promise((resolve) => { gateEntered = resolve; });
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const entry = makeEntry('迟到写入源', () => ({}));
  const origRequest = entry.request;
  entry.request = async (...args) => { entryRequested = true; return origRequest(...args); };
  const files = makeFiles();
  const manager = makeManager(apiOf([entry], {
    onLoad: async () => {
      if (entryRequested && !gateUsed) {
        gateUsed = true;
        gateEntered();
        await gate;
      }
    },
  }), files);
  setSourceTimeoutForTest(5000);
  setEvaluationTimeoutsForTest({ stepMs: 5000, roundMs: 20000 });
  try {
    const r1 = await manager.startEvaluation({
      track: makeTrack('OLD_TRACK'), platform: 'wy', qualities: ['128k'], sources: [entry.name],
    });
    await entered;
    const cancelAt = Date.now();
    const cancelRes = manager.cancelEvaluation(r1.job.id);
    assert.equal(cancelRes.job.status, 'cancelled');
    assert.equal(cancelRes.job.completedSteps, 0, '取消快照不得计入未完成步骤');
    assert.deepEqual(Object.keys(cancelRes.job.results[0].cells), [], '取消快照不得包含未完成的 cell');

    const r2 = await manager.startEvaluation({
      track: makeTrack('NEW_TRACK'), platform: 'wy', qualities: ['128k'], sources: [entry.name],
    });
    await waitUntil(() => manager.getEvaluation(r2.job.id)?.status !== 'running', 5000);
    const beforeRelease = JSON.parse(files.map.get('luoxue/health.json'));
    assert.equal(beforeRelease.sources[entry.name].routes.wy.qualities['128k'].testSong, 'NEW_TRACK');

    releaseGate();
    await sleep(120);
    const afterRelease = JSON.parse(files.map.get('luoxue/health.json'));
    assert.equal(afterRelease.sources[entry.name].routes.wy.qualities['128k'].testSong, 'NEW_TRACK', '旧任务迟到的写入不得覆盖新任务');
    const lateSongs = files.healthWrites.filter((w) => w.at > cancelAt + 1)
      .map((w) => JSON.parse(w.text).sources[entry.name].routes.wy.qualities['128k'].testSong);
    assert.ok(lateSongs.length >= 1 && lateSongs.every((song) => song === 'NEW_TRACK'), '取消后只允许新任务写 health');
  } finally {
    resetLimits();
  }
});

test('P1-2：单步硬超时中断本步请求并保留 pending 占位，不产生同源重叠/BUSY 误判/allowlist 残留', async () => {
  let calls = 0;
  let firstSignal = null;
  let allowlist = null;
  const entry = makeEntry('挂起且限源', (_source, _quality, _info, options) => {
    calls++;
    if (!firstSignal) firstSignal = options.signal || null;
    return new Promise(() => {});
  }, {
    acquireBackendAllowlist: () => {
      if (allowlist) {
        throw Object.assign(new Error('该音源正在使用临时 allowlist，拒绝重叠调用'), { code: 'BACKEND_ALLOWLIST_BUSY' });
      }
      allowlist = ['backendA'];
      return 'token-1';
    },
    releaseBackendAllowlist: () => { allowlist = null; },
    retireBackendAllowlist: () => { allowlist = null; },
  });
  const files = makeFiles();
  const manager = makeManager(apiOf([entry]), files);
  setSourceTimeoutForTest(8000);
  setRetryBudgetForTest(4000);
  setEvaluationTimeoutsForTest({ stepMs: 120, roundMs: 8000 });
  try {
    const started = await manager.startEvaluation({
      track: makeTrack('P12'), platform: 'wy', qualities: ['128k', 'flac'], sources: [entry.name],
    });
    assert.equal(started.started, true);
    const job = await waitUntil(() => {
      const cur = manager.getLastEvaluation();
      return cur && cur.status !== 'running' ? cur : null;
    }, 5000);
    assert.equal(job.status, 'done');
    assert.equal(calls, 1, '前一步请求未 settle 前不得对同一音源并发发起新请求');
    assert.ok(firstSignal && firstSignal.aborted, '单步硬超时必须中断本步 AbortSignal');
    assert.equal(job.completedSteps, 2);
    for (const cell of Object.values(job.results[0].cells)) {
      assert.equal(cell.state, 'timeout');
      assert.equal(cell.status, 'timeout', '不得把超时/取消误记成 evaluation_error');
      assert.doesNotMatch(cell.reason || '', /allowlist|BACKEND_ALLOWLIST_BUSY/);
    }
    assert.equal(allowlist, null, '评测结束不得残留 allowlist');
  } finally {
    resetLimits();
  }
});

test('P1-3：超时 catch 的 applyCell 期间被取消后不再递增 completedSteps、不再重写落盘与 health', async () => {
  let loadCalls = 0;
  let releaseGate;
  let gateEntered;
  const entered = new Promise((resolve) => { gateEntered = resolve; });
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const entry = makeEntry('超时取消源', () => new Promise(() => {}));
  const files = makeFiles();
  const manager = makeManager(apiOf([entry], {
    onLoad: async () => {
      loadCalls++;
      if (loadCalls === 2) {
        gateEntered();
        await gate;
      }
    },
  }), files);
  setSourceTimeoutForTest(8000);
  setRetryBudgetForTest(4000);
  setEvaluationTimeoutsForTest({ stepMs: 80, roundMs: 8000 });
  try {
    const started = await manager.startEvaluation({
      track: makeTrack('P13'), platform: 'wy', qualities: ['128k'], sources: [entry.name],
    });
    await entered;
    const cancelAt = Date.now();
    const cancelRes = manager.cancelEvaluation(started.job.id);
    assert.equal(cancelRes.job.status, 'cancelled');
    assert.equal(cancelRes.job.completedSteps, 0);
    releaseGate();
    await sleep(1150); // 覆盖延迟落盘 1s 防抖窗口
    assert.equal(manager.getEvaluation(started.job.id).completedSteps, 0, '取消后不得再递增 completedSteps');
    assert.equal(files.evalWrites.filter((w) => w.at > cancelAt + 1).length, 0, '取消后不得重写 evaluation.json');
    assert.equal(files.healthWrites.filter((w) => w.at > cancelAt + 1).length, 0, '取消后不得写入 health.json');
  } finally {
    resetLimits();
  }
});

test('P1-4：并发 startEvaluation 同步占位，第二个请求被拒绝且无不可取消的孤儿任务', async () => {
  let gateCalls = 0;
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let calls = 0;
  const entry = makeEntry('并发源', (_s, _q, info) => {
    calls++;
    return sleep(30).then(() => ({ song: info.name }));
  });
  const files = makeFiles();
  const manager = makeManager(apiOf([entry], {
    onLoad: async () => {
      if (gateCalls < 1) { gateCalls++; await gate; }
    },
  }), files);
  setSourceTimeoutForTest(5000);
  setEvaluationTimeoutsForTest({ stepMs: 5000, roundMs: 20000 });
  try {
    const p1 = manager.startEvaluation({
      track: makeTrack('SONG_ONE'), platform: 'wy', qualities: ['128k', 'flac'], sources: [entry.name],
    });
    const p2 = manager.startEvaluation({
      track: makeTrack('SONG_TWO'), platform: 'wy', qualities: ['128k'], sources: [entry.name],
    });
    assert.equal(gateCalls, 0, '第二个 start 必须在第一个 await 之前就被拦截，不得进入加载阶段');
    releaseGate();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.started, true);
    assert.equal(r2.started, false);
    assert.equal(r2.busy, true);
    assert.equal(r2.job.id, r1.job.id);
    assert.ok(manager.getEvaluation(r1.job.id), '活跃任务必须可通过 id 查询');
    await sleep(60);
    const cancelRes = manager.cancelEvaluation(r1.job.id);
    assert.equal(cancelRes.ok, true);
    const callsAtCancel = calls;
    const writesAtCancel = files.healthWrites.length;
    await sleep(600);
    assert.equal(calls, callsAtCancel, '取消后不得有孤儿任务继续请求');
    assert.equal(files.healthWrites.length, writesAtCancel, '取消后不得有孤儿任务继续写 health');
  } finally {
    resetLimits();
  }
});

test('P2-1：requestSource 与步级 relay 监听器在正常完成后全部移除', async () => {
  const NativeAC = globalThis.AbortController;
  const controllers = [];
  globalThis.AbortController = class extends NativeAC {
    constructor() { super(); controllers.push(this); }
  };
  const warnings = [];
  const onWarn = (w) => warnings.push(w.name + ': ' + w.message);
  process.on('warning', onWarn);
  const entries = [0, 1, 2, 3].map((i) => makeEntry('监听器源' + i, () => ({})));
  const manager = makeManager(apiOf(entries));
  setSourceTimeoutForTest(2000);
  setEvaluationTimeoutsForTest({ stepMs: 5000, roundMs: 60000 });
  try {
    const started = await manager.startEvaluation({
      track: makeTrack('LEAK'), platform: 'wy', qualities: ['128k', '320k', 'flac'], sources: entries.map((e) => e.name),
    });
    await waitUntil(() => manager.getEvaluation(started.job.id)?.status !== 'running', 6000);
    const maxListeners = Math.max(0, ...controllers.map((c) => getEventListeners(c.signal, 'abort').length));
    assert.ok(maxListeners <= 2, '单步/取址结束后不应累积 abort 监听器，实际最大 ' + maxListeners);
    assert.equal(warnings.length, 0, '不应出现 MaxListenersExceededWarning');
  } finally {
    globalThis.AbortController = NativeAC;
    process.off('warning', onWarn);
    resetLimits();
  }
});

test('P2-2：前端轮询代次守卫与文案与当前实现一致', () => {
  assert.match(html, /function stopEvalPoll\(\) \{[\s\S]*?evalState\.pollGen\+\+;/);
  assert.match(html, /const gen = evalState\.pollGen;/);
  assert.match(html, /if \(gen !== evalState\.pollGen\) return;/);
  assert.match(html, /job\.id !== evalState\.pollJobId/);
  assert.match(html, /单步硬超时约 30 秒/);
  assert.match(html, /正在停止评测，当前步骤已中断/);
  assert.doesNotMatch(html, /单步最长约 8 秒/);
});

test('安全 P2 #1：畸形 evaluation.json 不导致初始化崩溃，且快照裁剪跳过 __proto__ 等危险键', () => {
  const base = {
    id: 'eval-bad', status: 'cancelled', createdAt: 1, startedAt: 1, updatedAt: 1, finishedAt: 1,
    platform: 'wy', qualities: ['128k'], track: { title: 'T' }, totalSteps: 1, completedSteps: 0,
    results: [{ name: 'S', cells: {} }], summary: {},
  };
  const cases = [
    { ...base, results: {} },
    { ...base, results: [null] },
    { ...base, qualities: {} },
    JSON.parse('{"__proto__":{"polluted":true},"id":"eval-bad","status":"running","results":[],"qualities":["128k"]}'),
    [1, 2, 3],
  ];
  for (const raw of cases) {
    const files = makeFiles({ 'luoxue/evaluation.json': JSON.stringify(raw) });
    const manager = makeManager(apiOf([]), files);
    assert.doesNotThrow(() => manager.getLastEvaluation(), '畸形 evaluation.json 不得抛异常');
    const latest = manager.getLastEvaluation();
    assert.ok(!latest || latest.status !== 'running', '畸形 running 数据不得恢复为评测中');
    assert.equal({}.polluted, undefined, '不得污染 Object.prototype');
  }
  const job = { ...base, results: [{ name: 'S', cells: {} }] };
  Object.defineProperty(job, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true });
  Object.defineProperty(job.results[0].cells, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true });
  const snapshot = trimEvaluationJobForSnapshot(job);
  assert.equal(Object.getPrototypeOf(snapshot), Object.prototype);
  assert.equal(Object.getPrototypeOf(snapshot.results[0].cells), Object.prototype);
  assert.equal(snapshot.polluted, undefined);
});

test('安全 P2 #2：URL/预览/错误文本中的 vkey/token 在快照与落盘前脱敏', () => {
  const secretUrl = 'https://cdn.example.test/play?vkey=TESTSECRET123&token=SECRETTOKEN456';
  const cell = {
    ok: false, state: 'unverified', status: 'evaluation_error', reason: '失败 ' + secretUrl,
    error: '失败 ' + secretUrl, requestUrl: secretUrl, finalUrl: secretUrl, url: secretUrl,
    responsePreview: 'body ' + secretUrl,
    attempts: [{
      state: 'unverified',
      backends: [{ requestUrl: secretUrl, finalUrl: secretUrl, url: secretUrl, responsePreview: 'x ' + secretUrl, error: 'e ' + secretUrl }],
    }],
  };
  for (const result of [trimEvaluationCellForSnapshot(cell), healthCellForStorage(cell)]) {
    const text = JSON.stringify(result);
    assert.doesNotMatch(text, /TESTSECRET123|SECRETTOKEN456/, '脱敏后不得保留明文凭据');
    assert.match(text, /vkey=\*\*\*/, '应保留字段名便于排障');
  }
  const job = {
    id: 'eval-secret', status: 'done', results: [{ name: 'S', cells: { '128k': cell } }], qualities: ['128k'],
  };
  assert.doesNotMatch(JSON.stringify(trimEvaluationJobForSnapshot(job)), /TESTSECRET123|SECRETTOKEN456/);
});
