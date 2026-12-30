// PR #40 追加：停止后继续评测（断点续测）回归测试
// 全程离线 mock + 临时文件，禁止外网、禁止触碰真实插件数据目录与前台 GUI。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  createSourceManager,
  setEvaluationTimeoutsForTest,
  setRetryBudgetForTest,
  trimEvaluationJobForSnapshot,
} from '../console/sources.mjs';

const root = path.resolve(import.meta.dirname, '..');
const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] || '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 离线 mock 音频探测：按请求 URL 中的档位标记返回可量化/低码率结果，禁止真实 fetch
// 先重设测试超时与重试预算，避免各用例跨模块共享状态
setEvaluationTimeoutsForTest({ stepMs: 3000, roundMs: 20000, probeUrl: null });
setRetryBudgetForTest(0);

const mockProbe = (url, context = {}) => {
  const q = String(context.quality || '');
  const lower = /64k/.test(url);
  const actualType = lower ? '128k' : q;
  const actualLabel = lower ? '128k' : q;
  return {
    ok: true, status: 'ok', httpStatus: 206, contentType: 'audio/mpeg', host: 'mock.local',
    requestUrl: url, finalUrl: url, totalBytes: 32768, audioSeconds: 180,
    actualType, actualLabel, qualitySatisfied: !lower, qualityReason: lower ? '实际 128k，低于请求档位' : '',
  };
};
const urlFor = (source, quality) => 'http://mock.local/' + encodeURIComponent(source) + '-' + quality + (source === 'A' && quality === '320k' ? '-64k' : '') + '.mp3';

function makeFiles(initial = {}) {
  const map = new Map(Object.entries(initial));
  const evalWrites = [];
  return {
    map,
    evalWrites,
    readText: (name) => (map.has(name) ? map.get(name) : ''),
    write(name, text) {
      map.set(name, String(text));
      if (name === 'luoxue/evaluation.json') evalWrites.push({ at: Date.now(), text: String(text) });
    },
  };
}

function makeTrack(title = '续测样曲', key = 'resume-track', platform = 'wy') {
  return {
    key, provider: platform === 'tx' ? 'qq' : 'netease', id: key, platform,
    title, artist: 'Tester', album: '', durationSec: 180,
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

function makeManager(files, entries, hooks = {}) {
  return createSourceManager({
    getApi: async () => ({
      getLoadedSourcesForHealth: async () => {
        if (hooks.onLoad) await hooks.onLoad();
        return entries;
      },
      listSources: () => entries,
      listSourceBackends: (name) => ({
        name: name || (entries[0] && entries[0].name),
        backends: (hooks.backends && hooks.backends[name]) || [{ key: 'b1' }, { key: 'b2' }],
      }),
      probeAudioUrl: mockProbe,
    }),
    files,
    log: () => {},
    getSettings: () => ({}),
  });
}

const baseOpts = () => ({
  platform: 'wy',
  qualities: ['128k', '320k'],
  sources: ['A', 'B'],
});

async function waitUntil(fn, timeoutMs = 5000) {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('等待条件超时');
    await sleep(10);
  }
}

function loadFrontendHelpers() {
  const names = [
    'evalScopeSignature', 'evalPendingResumeSteps', 'evalResumeAvailability',
    'renderEvalControls', 'renderEvaluationNow',
  ];
  const stubs = {
    CORE_QUALITIES: ['128k', '320k', 'flac'],
    evalState: {},
    $: () => null,
    ico: () => '',
    esc: (v) => String(v ?? ''),
    lxQualityLabel: (q) => q,
    fmtElapsed: (v) => String(v),
    fmtMs: (v) => String(v),
    lxBackendTag: () => '',
    evalVerdictInfo: () => ({ cls: '', label: '' }),
    evalCellView: () => ({}),
    shouldDeferEvalRender: () => false,
    withScrollPreserved: (fn) => fn(),
    toast: () => {},
    evalSelectionKey: (name, platform) => String(platform || '') + ':' + String(name || ''),
    evalSourceEntries: () => [],
  };
  const body = names.map((name) => {
    const start = script.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, '缺少前端函数 ' + name);
    // 跳过形参列表（含默认参数里的 {}），从函数体左花括号开始
    let open = -1;
    let parenDepth = 0;
    for (let i = script.indexOf('(', start); i < script.length; i++) {
      if (script[i] === '(') parenDepth++;
      else if (script[i] === ')') {
        parenDepth--;
        if (parenDepth === 0) { open = script.indexOf('{', i + 1); break; }
      }
    }
    assert.notEqual(open, -1, '无法定位函数体 ' + name);
    let depth = 0, seenOpen = false;
    let inSingle = false, inDouble = false, inTemplate = false, inLineComment = false, inBlockComment = false;
    for (let i = open; i < script.length; i++) {
      const ch = script[i], next = script[i + 1];
      if (inLineComment) { if (ch === '\n') inLineComment = false; continue; }
      if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; i++; } continue; }
      if (inSingle) { if (ch === '\\') i++; else if (ch === '\'') inSingle = false; continue; }
      if (inDouble) { if (ch === '\\') i++; else if (ch === '"') inDouble = false; continue; }
      if (inTemplate) { if (ch === '\\') i++; else if (ch === '`') inTemplate = false; continue; }
      if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
      if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
      if (ch === '\'') { inSingle = true; continue; }
      if (ch === '"') { inDouble = true; continue; }
      if (ch === '`') { inTemplate = true; continue; }
      if (ch === '{') { seenOpen = true; depth++; }
      else if (seenOpen && ch === '}') {
        depth--;
        if (depth === 0) return script.slice(start, i + 1);
      }
    }
    throw new Error('无法提取函数 ' + name);
  }).join('\n');
  const loaded = new Function(...Object.keys(stubs), body + '\nreturn {' + names.join(',') + '};')(
    ...Object.values(stubs),
  );
  const sigA = loaded.evalScopeSignature({ track: { key: 'A' }, platform: 'wy', qualities: ['128k'], sources: ['S'], backends: {} });
  const sigB = loaded.evalScopeSignature({ track: { key: 'B' }, platform: 'wy', qualities: ['128k'], sources: ['S'], backends: {} });
  assert.notEqual(sigA, sigB, '测试提取器必须加载真实函数体');
  return loaded;
}

test('断点续测 1：手动停止后续测只请求未完成格子，已测成功/失败格全部跳过', async () => {
  const counts = new Map();
  const firstStop = { requested: false, gate: null, release: null, allowRetry: false };
  const gate = new Promise((resolve) => { firstStop.gate = resolve; });
  const gateReleased = new Promise((resolve) => { firstStop.release = resolve; });
  const entry = (name) => makeEntry(name, async (source, quality) => {
    counts.set(name + ':' + quality, (counts.get(name + ':' + quality) || 0) + 1);
    if (name === 'B' && quality === '320k' && !firstStop.requested && !firstStop.allowRetry) {
      firstStop.requested = true;
      await gate;
      firstStop.release();
    }
    // A:128k 达标，A:320k 低码率失败（incapable/不可用格），两者都应视为已完成
    return urlFor(name, quality);
  });
  const entries = [entry('A'), entry('B')];
  const files = makeFiles();
  setEvaluationTimeoutsForTest({ stepMs: 3000, roundMs: 20000, probeUrl: mockProbe });
  const manager = makeManager(files, entries);
  const track = makeTrack();
  const started = await manager.startEvaluation({ track, ...baseOpts() });
  assert.equal(started.started, true);
  // 等 A 的两格（含失败格）与 B:128k 全部落盘，再让 B:320k 在途挂起
  await waitUntil(() => {
    const snap = manager.getEvaluation(started.job.id);
    return snap.completedSteps === 3 && firstStop.requested;
  });
  const stopped = manager.cancelEvaluation(started.job.id);
  assert.equal(stopped.cancelled, true);
  firstStop.gate();
  await gateReleased;
  firstStop.allowRetry = true;
  const before = manager.getEvaluation(started.job.id);
  assert.equal(before.status, 'cancelled');
  const cellsBefore = before.results.flatMap((item) => Object.keys(item.cells || {}).map((q) => item.name + ':' + q));
  assert.ok(cellsBefore.includes('A:320k'), '失败格应已落盘');
  assert.ok(!cellsBefore.includes('B:320k'), '取消中断的在途格不应落盘');
  assert.equal(before.completedSteps, cellsBefore.length);

  const resumed = await manager.startEvaluation({ track, ...baseOpts(), resume: true, resumeId: before.id });
  assert.equal(resumed.started, true);
  assert.equal(resumed.job.id, before.id, '续测沿用原任务 id');
  assert.equal(resumed.job.completedSteps, before.completedSteps, '续测进度不倒退');
  await waitUntil(() => manager.getEvaluation(before.id).status === 'done');
  const final = manager.getEvaluation(before.id);
  assert.equal(final.status, 'done');
  assert.equal(final.completedSteps, final.totalSteps);
  assert.equal(final.totalSteps, 4);
  for (const key of ['A:128k', 'A:320k', 'B:128k']) assert.equal(counts.get(key), 1, key + ' 应只测一次');
  assert.equal(counts.get('B:320k'), 2, 'B:320k 首次在途被 abort 未落盘，续测须重测一次');
  const persisted = JSON.parse(files.map.get('luoxue/evaluation.json'));
  assert.equal(persisted.status, 'done');
  assert.equal(persisted.completedSteps, 4);
  assert.deepEqual(persisted.sources, ['A', 'B']);
});

test('断点续测 2：被 abort 且未落 item.cells 的在途格在续测时重测', async () => {
  const calls = [];
  let entered;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let block = true;
  const entry = makeEntry('卡住源', async (source, quality) => {
    calls.push(quality);
    if (block) {
      entered();
      await gate;
    }
    return urlFor('卡住源', quality);
  });
  const files = makeFiles();
  setEvaluationTimeoutsForTest({ stepMs: 3000, roundMs: 20000, probeUrl: mockProbe });
  const manager = makeManager(files, [entry]);
  const track = makeTrack();
  const opts = { ...baseOpts(), sources: ['卡住源'] };
  const started = await manager.startEvaluation({ track, ...opts });
  await waitUntil(() => enteredPromise);
  manager.cancelEvaluation(started.job.id);
  block = false;
  release();
  await waitUntil(() => manager.getEvaluation(started.job.id).status === 'cancelled');
  const before = manager.getEvaluation(started.job.id);
  assert.equal(before.completedSteps, 0);
  assert.deepEqual(before.results[0].cells, {});
  assert.equal(calls.length, 1);

  const resumed = await manager.startEvaluation({ track, ...opts, resume: true, resumeId: before.id });
  assert.equal(resumed.started, true);
  await waitUntil(() => manager.getEvaluation(before.id).status === 'done');
  const final = manager.getEvaluation(before.id);
  assert.equal(final.completedSteps, 2);
  assert.equal(final.totalSteps, 2);
  assert.equal(calls.length, 3, '在途格与后续未落格都应重测（共 1 + 2 次）');
  assert.equal(final.results[0].cells['128k'].state, 'ok');
  assert.equal(final.results[0].cells['320k'].state, 'ok');
});

test('断点续测 3：续测中再次停止 → 再次继续，累计已完成 cells 并最终 done', async () => {
  const counts = new Map();
  let stop2 = false;
  let entered2;
  const gate2Entered = new Promise((resolve) => { entered2 = resolve; });
  let release2;
  const gate2 = new Promise((resolve) => { release2 = resolve; });
  let gate2Released;
  const gate2Done = new Promise((resolve) => { gate2Released = resolve; });
  let block1 = true;
  const entry = makeEntry('多次停止源', async (source, quality) => {
    counts.set(quality, (counts.get(quality) || 0) + 1);
    if (block1 && quality === '320k' && !stop2) {
      stop2 = true;
      entered2();
      await gate2;
      gate2Released();
    }
    return urlFor('多次停止源', quality);
  });
  const files = makeFiles();
  setEvaluationTimeoutsForTest({ stepMs: 3000, roundMs: 20000, probeUrl: mockProbe });
  const manager = makeManager(files, [entry]);
  const track = makeTrack();
  const opts = { ...baseOpts(), qualities: ['128k', '320k', 'flac'], sources: ['多次停止源'] };
  const first = await manager.startEvaluation({ track, ...opts });
  await waitUntil(() => gate2Entered);
  manager.cancelEvaluation(first.job.id);
  release2();
  await gate2Done;
  block1 = false;
  await waitUntil(() => manager.getEvaluation(first.job.id).status === 'cancelled');
  const s1 = manager.getEvaluation(first.job.id);
  assert.equal(s1.completedSteps, 1);
  assert.equal(s1.totalSteps, 3);

  // 第一次继续：重测 320k 并推进到 flac 前被第二次停止打断
  let stop3 = false;
  let entered3;
  const gate3Entered = new Promise((resolve) => { entered3 = resolve; });
  let release3;
  const gate3 = new Promise((resolve) => { release3 = resolve; });
  let gate3Released;
  const gate3Done = new Promise((resolve) => { gate3Released = resolve; });
  let block2 = true;
  entry.request = async (source, quality) => {
    counts.set(quality, (counts.get(quality) || 0) + 1);
    if (block2 && quality === 'flac' && !stop3) {
      stop3 = true;
      entered3();
      await gate3;
      gate3Released();
    }
    return urlFor('多次停止源', quality);
  };
  const r1 = await manager.startEvaluation({ track, ...opts, resume: true, resumeId: s1.id });
  assert.equal(r1.started, true);
  await waitUntil(() => gate3Entered);
  manager.cancelEvaluation(s1.id);
  release3();
  await gate3Done;
  block2 = false;
  await waitUntil(() => manager.getEvaluation(s1.id).status === 'cancelled');
  const s2 = manager.getEvaluation(s1.id);
  assert.equal(s2.completedSteps, 2, '累计保留前两次已落格');
  assert.equal(s2.totalSteps, 3);

  const r2 = await manager.startEvaluation({ track, ...opts, resume: true, resumeId: s1.id });
  assert.equal(r2.started, true);
  await waitUntil(() => manager.getEvaluation(s1.id).status === 'done');
  const final = manager.getEvaluation(s1.id);
  assert.equal(final.status, 'done');
  assert.equal(final.completedSteps, 3);
  assert.equal(final.totalSteps, 3);
  assert.equal(counts.get('128k'), 1, '128k 已完成格不重测');
  assert.equal(counts.get('320k'), 2, '320k 第一次在途失败，第二次完成');
  assert.equal(counts.get('flac'), 2, 'flac 第二次在途失败，第三次完成');
});

test('断点续测 4：歌曲/平台/音质/音源/后端范围变更均被后端拒绝，前端纯函数置灰并提示', async () => {
  const entry = makeEntry('范围源', (source, quality) => urlFor('范围源', quality));
  const files = makeFiles();
  const manager = makeManager(files, [entry]);
  const track = makeTrack();
  const opts = { ...baseOpts(), sources: ['范围源'], backends: { '范围源': ['b1'] } };
  const first = await manager.startEvaluation({ track, ...opts });
  await waitUntil(() => manager.getEvaluation(first.job.id).completedSteps >= 1);
  manager.cancelEvaluation(first.job.id);
  await waitUntil(() => manager.getEvaluation(first.job.id).status === 'cancelled');
  const saved = manager.getEvaluation(first.job.id);
  assert.equal(saved.status, 'cancelled');
  assert.equal(saved.completedSteps, 1);
  const savedSnap = JSON.parse(files.map.get('luoxue/evaluation.json'));
  assert.deepEqual(savedSnap.sources, ['范围源']);
  assert.deepEqual(savedSnap.backends, { '范围源': ['b1'] });

  const variants = [
    ['歌曲', { track: makeTrack('另一首歌', 'other-track'), ...opts }],
    ['平台', { track: makeTrack('续测样曲', 'resume-track', 'tx'), platform: 'tx', qualities: ['128k', '320k'], sources: ['范围源'], backends: { '范围源': ['b1'] } }],
    ['音质档位', { track, ...opts, qualities: ['128k', '320k', 'flac'] }],
    ['音源范围', { track, ...opts, sources: [] }],
    ['后端范围', { track, ...opts, backends: { '范围源': ['b2'] } }],
  ];
  for (const [label, input] of variants) {
    const result = await manager.startEvaluation({ ...input, resume: true, resumeId: saved.id });
    assert.equal(result.started, false, label + ' 变更不应启动续测');
    assert.equal(result.resumeRejected, true, label + ' 应被范围校验拒绝');
    assert.match(result.error, /评测范围已变更|请开始新一轮评测/);
  }
  const job = manager.getEvaluation(saved.id);
  assert.equal(job.status, 'cancelled', '被拒绝后续测不得改写已停止快照');
  assert.equal(job.completedSteps, 1);

  // 前端纯函数：范围一致可续测，变更任一维度即置灰并给出明确提示
  const f = loadFrontendHelpers();
  const baseState = {
    resumable: saved,
    selectedTrack: saved.track,
    platform: 'wy',
    qualities: new Set(saved.qualities),
    selectedSources: new Set(saved.sources),
  };
  const currentScope = (state = baseState) => ({
    track: state.selectedTrack, platform: state.platform,
    qualities: [...state.qualities], sources: [...state.selectedSources],
    backends: { '范围源': ['b1'] },
  });
  const opt = { sourceEntries: () => [{ name: '范围源' }], currentScope: (state) => currentScope(state) };
  const mismatchOpt = { sourceEntries: opt.sourceEntries, currentScope: (state) => ({ ...currentScope(state), backends: { '范围源': ['b2'] } }) };
  assert.equal(f.evalResumeAvailability(baseState, opt).canResume, true);
  assert.equal(f.evalResumeAvailability(baseState, opt).remaining, 1);
  const otherTrackState = { ...baseState, selectedTrack: makeTrack('另一首歌', 'other-track') };
  const otherResult = f.evalResumeAvailability(otherTrackState, opt);
  assert.equal(otherResult.canResume, false, '歌曲变更应置灰：' + JSON.stringify(otherResult) + ' wanted=' + JSON.stringify(currentScope(otherTrackState)) + ' saved=' + JSON.stringify(f.evalScopeSignature(baseState.resumable)));
  assert.match(f.evalResumeAvailability({ ...baseState, selectedTrack: makeTrack('另一首歌', 'other-track') }, opt).reason, /评测范围已变更/);
  const txState = { ...baseState, platform: 'tx' };
  const txResult = f.evalResumeAvailability(txState, opt);
  assert.equal(txResult.canResume, false, '平台变更应置灰：' + JSON.stringify(txResult) + ' wanted=' + JSON.stringify(currentScope(txState)) + ' saved=' + JSON.stringify(f.evalScopeSignature(baseState.resumable)));
  assert.equal(f.evalResumeAvailability({ ...baseState, qualities: new Set(['128k']) }, opt).canResume, false);
  assert.equal(f.evalResumeAvailability({ ...baseState, selectedSources: new Set() }, opt).canResume, false);
  assert.equal(f.evalResumeAvailability(baseState, mismatchOpt).canResume, false);
  assert.match(f.evalResumeAvailability(baseState, mismatchOpt).reason, /评测范围已变更/);
});

test('断点续测 5：重启对账 cancelled 快照可直接续测，旧快照缺范围字段安全拒绝', async () => {
  const calls = [];
  const entries = [makeEntry('重启源', async (source, quality) => {
    calls.push(quality);
    return { ok: true, usable: true, state: 'ok', status: 'ok', attempts: [], elapsedMs: 1, checkedAt: Date.now() };
  })];
  const track = makeTrack();
  const opts = { ...baseOpts(), sources: ['重启源'] };
  // 模拟上次进程留下的 running 快照 + 旧格式缺范围字段的 cancelled 快照
  const legacy = {
    id: 'eval-legacy-cancelled', status: 'cancelled', cancelRequested: true,
    createdAt: Date.now() - 10000, startedAt: Date.now() - 10000, finishedAt: Date.now() - 5000,
    platform: 'wy', qualities: ['128k', '320k'],
    track: { key: track.key, provider: 'netease', id: track.key, platform: 'wy', title: track.title, artist: 'Tester' },
    totalSteps: 2, completedSteps: 0, current: null,
    results: [{ name: '重启源', sources: ['wy'], selectedBackends: ['b1'], cells: {} }],
    summary: {},
  };
  const files = makeFiles({
    'luoxue/evaluation.json': JSON.stringify({
      ...legacy, id: 'eval-stale-running', status: 'running', cancelRequested: false, finishedAt: 0,
    }),
  });
  setEvaluationTimeoutsForTest({ stepMs: 3000, roundMs: 20000, probeUrl: mockProbe });
  const manager = makeManager(files, entries);
  // 启动对账把残留 running 复位为 cancelled，且补齐 sources/backends 范围字段
  const reconciled = manager.getLastEvaluation();
  assert.equal(reconciled.status, 'cancelled');
  assert.match(reconciled.cancelReason || '', /重启/);
  assert.deepEqual(reconciled.sources, ['重启源']);
  assert.deepEqual(reconciled.backends, { '重启源': ['b1'] }, '对账从 selectedBackends 可靠反推后端范围');
  assert.equal(calls.length, 0, '仅重载/对账不应产生任何取址请求');
  const first = await manager.startEvaluation({ track, ...opts, resume: true, resumeId: reconciled.id, backends: { '重启源': ['b1'] } });
  assert.equal(first.started, true);
  await waitUntil(() => manager.getEvaluation(reconciled.id).status === 'done');
  assert.equal(manager.getEvaluation(reconciled.id).completedSteps, 2);
  assert.deepEqual(calls, ['128k', '320k']);

  // 旧快照缺 sources/backends：绝不静默错跑，明确拒绝
  const files2 = makeFiles({ 'luoxue/evaluation.json': JSON.stringify(legacy) });
  const manager2 = makeManager(files2, entries);
  const rejected = await manager2.startEvaluation({ track, ...opts, resume: true });
  assert.equal(rejected.started, false);
  assert.equal(rejected.resumeRejected, true);
  assert.match(rejected.error, /缺少后端范围信息|缺少完整范围信息|请开始新一轮评测/);
  assert.equal(calls.length, 2, '拒绝路径不得发起新请求');
  const fresh = await manager2.startEvaluation({ track, ...opts });
  assert.equal(fresh.started, true);
  await waitUntil(() => manager2.getEvaluation(fresh.job.id).status === 'done');
  assert.equal(calls.length, 4);
});

test('断点续测 6：并发「继续/开始」混合点击只产生一个活跃任务，停止再立即继续无孤儿写盘', async () => {
  const calls = [];
  let entered;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const entry = makeEntry('并发源', async (source, quality) => {
    calls.push(quality);
    entered();
    await gate;
    return { ok: true, usable: true, state: 'ok', status: 'ok', attempts: [], elapsedMs: 1, checkedAt: Date.now() };
  });
  const files = makeFiles();
  setEvaluationTimeoutsForTest({ stepMs: 3000, roundMs: 20000, probeUrl: mockProbe });
  const manager = makeManager(files, [entry]);
  const track = makeTrack();
  const opts = { ...baseOpts(), sources: ['并发源'] };
  const first = await manager.startEvaluation({ track, ...opts });
  await waitUntil(() => enteredPromise);
  manager.cancelEvaluation(first.job.id);
  release();
  await waitUntil(() => manager.getEvaluation(first.job.id).status === 'cancelled');
  const saved = manager.getEvaluation(first.job.id);

  // 同一 tick 内同时触发「继续评测」× 2 与「重新评测」× 1
  const launch = () => manager.startEvaluation({ track, ...opts, resume: true, resumeId: saved.id });
  const fresh = () => manager.startEvaluation({ track, ...opts });
  const [a, b, c] = await Promise.all([launch(), launch(), fresh()]);
  const started = [a, b, c].filter((r) => r.started);
  assert.equal(started.length, 1, '只能有一个活跃任务');
  const activeId = started[0].job.id;
  assert.ok([a, b, c].every((r) => !r.started || r.job.id === activeId));
  assert.ok([a, b, c].every((r) => r.started || r.busy === true), '其余请求应被忙守卫拒绝');

  manager.cancelEvaluation(activeId);
  const again = await manager.startEvaluation({ track, ...opts, resume: true, resumeId: activeId });
  assert.equal(again.started, true);
  assert.equal(again.job.id, activeId);
  await waitUntil(() => manager.getEvaluation(activeId).status === 'done');
  const final = manager.getEvaluation(activeId);
  assert.equal(final.completedSteps, 2);
  assert.equal(final.totalSteps, 2);
  const persisted = JSON.parse(files.map.get('luoxue/evaluation.json'));
  assert.equal(persisted.id, activeId);
  assert.equal(persisted.status, 'done');
  assert.equal(persisted.completedSteps, 2);
});

test('断点续测 7：全部完成或 done 状态不能启动续测，快照排除运行时句柄并保留范围字段', async () => {
  const entry = makeEntry('完成源', () => ({ ok: true, usable: true, state: 'ok', status: 'ok', attempts: [], elapsedMs: 1, checkedAt: Date.now() }));
  const files = makeFiles();
  const manager = makeManager(files, [entry]);
  const track = makeTrack();
  const opts = { ...baseOpts(), sources: ['完成源'] };
  const first = await manager.startEvaluation({ track, ...opts });
  await waitUntil(() => manager.getEvaluation(first.job.id).status === 'done');
  const done = manager.getEvaluation(first.job.id);
  assert.equal(done.completedSteps, done.totalSteps);
  assert.equal(manager.getResumableEvaluation(done.id), null);
  const rejected = await manager.startEvaluation({ track, ...opts, resume: true, resumeId: done.id });
  assert.equal(rejected.started, false);
  assert.equal(rejected.resumeRejected, true);

  // 快照序列化不携带 AbortController/AbortSignal，但保留范围与已完成 cells
  const snap = trimEvaluationJobForSnapshot({
    ...done, abortController: { signal: {} }, signal: { aborted: false },
  });
  assert.equal(Object.prototype.hasOwnProperty.call(snap, 'abortController'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(snap, 'signal'), false);
  assert.deepEqual(snap.sources, ['完成源']);
  assert.deepEqual(snap.backends, {});
  assert.equal(snap.results.length, 1);
  assert.equal(Object.keys(snap.results[0].cells).length, 2);
  assert.deepEqual(files.evalWrites.length >= 1, true);
});

test('P1：续测启动快照总分母即完整格数，启动期取消落盘分母一致且不跑任何步骤', async () => {
  const calls = [];
  let gateBlock = false;
  let gateRelease = null;
  let apiGate = null;
  const armGate = () => {
    gateBlock = true;
    apiGate = new Promise((resolve) => { gateRelease = resolve; });
  };
  const releaseGate = () => {
    gateBlock = false;
    if (gateRelease) gateRelease();
    gateRelease = null;
  };
  const files = makeFiles();
  const entry = makeEntry('分母源', async (source, quality) => {
    calls.push(quality);
    return urlFor('分母源', quality);
  });
  const entries = [entry];
  const api = {
    getLoadedSourcesForHealth: async () => entries,
    listSources: () => entries,
    listSourceBackends: () => ({ name: '分母源', backends: [{ key: 'b1' }] }),
    probeAudioUrl: mockProbe,
  };
  setEvaluationTimeoutsForTest({ stepMs: 3000, roundMs: 20000, probeUrl: mockProbe });
  const manager = createSourceManager({
    getApi: async () => {
      if (gateBlock) await apiGate;
      return api;
    },
    files,
    log: () => {},
    getSettings: () => ({}),
  });
  const track = makeTrack();
  const opts = { ...baseOpts(), qualities: ['128k', '320k', 'flac'], sources: ['分母源'] };
  const first = await manager.startEvaluation({ track, ...opts });
  await waitUntil(() => manager.getEvaluation(first.job.id).completedSteps === 2);
  manager.cancelEvaluation(first.job.id);
  await waitUntil(() => manager.getEvaluation(first.job.id).status === 'cancelled');
  // 等原 run 收尾，避免残留定时器干扰后续续测启动窗口
  await sleep(40);
  const before = manager.getEvaluation(first.job.id);
  assert.equal(before.status, 'cancelled');
  assert.equal(before.totalSteps, 3);
  assert.equal(before.completedSteps, 2);

  // 第一段：正常续测启动立即返回时 totalSteps 必须是完整分母 3，而不是已完成数 2
  const resumed = await manager.startEvaluation({ track, ...opts, resume: true, resumeId: before.id });
  assert.equal(resumed.started, true, resumed.error || '正常续测应启动');
  assert.equal(resumed.job.totalSteps, 3, '启动快照分母必须为完整总格数');
  assert.equal(resumed.job.completedSteps, 2, '启动快照分子为已落盘格数');
  assert.equal(manager.getEvaluation(before.id).totalSteps, 3, '轮询快照分母不跳变');
  manager.cancelEvaluation(resumed.job.id);
  await waitUntil(() => manager.getEvaluation(before.id).status === 'cancelled');
  await sleep(40);
  calls.length = 0;

  // 第二段：getApi 尚未 resolve 的启动窗口立即点停止，不得卡死、不得进入 run
  armGate();
  const pendingResume = manager.startEvaluation({ track, ...opts, resume: true, resumeId: before.id });
  await sleep(0);
  const mid = manager.getEvaluation(before.id);
  assert.equal(mid.status, 'running');
  assert.equal(mid.totalSteps, 3, '等待 getApi 期间快照分母已是完整总格数');
  assert.equal(mid.completedSteps, 2);
  const stopped = manager.cancelEvaluation(before.id);
  assert.equal(stopped.cancelled, true);
  assert.equal(stopped.job.totalSteps, 3, '启动期取消落盘分母必须是完整总格数');
  assert.equal(stopped.job.status, 'cancelled');
  const persisted = JSON.parse(files.map.get('luoxue/evaluation.json'));
  assert.equal(persisted.totalSteps, 3, '落盘文件分母必须是完整总格数');
  assert.equal(persisted.completedSteps, 2);
  assert.equal(persisted.status, 'cancelled');
  releaseGate();
  const settled = await Promise.race([
    pendingResume,
    sleep(3000).then(() => { throw new Error('取消后 getApi 放行仍超时未返回'); }),
  ]);
  assert.equal(settled.started, false, '启动期取消后 startEvaluation 必须提前返回');
  assert.equal(settled.cancelled, true);
  await sleep(50);
  assert.equal(calls.length, 0, '启动期已取消的任务不得继续执行任何格');
  assert.equal(manager.getEvaluation(before.id).totalSteps, 3, 'run 启动后分母也不得跳变');
  assert.equal(manager.getEvaluation(before.id).status, 'cancelled');
  setEvaluationTimeoutsForTest({ stepMs: 3000, roundMs: 20000, probeUrl: null });
});

test('P2-1：backends 键顺序与数组顺序不影响范围签名，不同后端集合仍拒绝续测', async () => {
  const f = loadFrontendHelpers();
  const a = { x: ['b2', 'b1'], y: ['b3'] };
  const b = { y: ['b3'], x: ['b1', 'b2'] };
  assert.equal(f.evalScopeSignature({ track: { key: 'k' }, platform: 'wy', qualities: ['128k'], sources: ['x', 'y'], backends: a }),
    f.evalScopeSignature({ track: { key: 'k' }, platform: 'wy', qualities: ['128k'], sources: ['y', 'x'], backends: b }),
    '前端签名对 backends 键顺序与数组顺序不敏感');
  assert.notEqual(f.evalScopeSignature({ track: { key: 'k' }, platform: 'wy', qualities: ['128k'], sources: ['x', 'y'], backends: a }),
    f.evalScopeSignature({ track: { key: 'k' }, platform: 'wy', qualities: ['128k'], sources: ['x', 'y'], backends: { x: ['b2'], y: ['b3'] } }));

  // 后端校验：相同范围仅 backends 键顺序/数组顺序不同时续测通过；不同后端集合拒绝
  const track = makeTrack();
  const legacy = {
    id: 'eval-order-subset', status: 'cancelled', cancelRequested: true,
    createdAt: Date.now() - 10000, startedAt: Date.now() - 10000, finishedAt: Date.now() - 5000,
    platform: 'wy', qualities: ['128k'], sources: ['顺序源'],
    track: { key: track.key, provider: 'netease', id: track.key, platform: 'wy', title: track.title, artist: 'Tester' },
    totalSteps: 1, completedSteps: 0, current: null,
    backends: { '顺序源': ['b2', 'b1'] },
    results: [{ name: '顺序源', sources: ['wy'], cells: {} }],
    summary: {},
  };
  const opts = { ...baseOpts(), qualities: ['128k'], sources: ['顺序源'] };
  const files = makeFiles({ 'luoxue/evaluation.json': JSON.stringify(legacy) });
  const manager = makeManager(files, [makeEntry('顺序源', async (source, quality) => urlFor('顺序源', quality))]);
  const ok = await manager.startEvaluation({ track, ...opts, backends: { '顺序源': ['b1', 'b2'] }, resume: true, resumeId: legacy.id });
  assert.equal(ok.started, true, '相同后端集合不同顺序应通过服务端校验');
  await waitUntil(() => manager.getEvaluation(legacy.id).status === 'done');

  const legacy2 = { ...legacy, id: 'eval-order-mismatch', results: [{ name: '顺序源', sources: ['wy'], cells: {} }] };
  const files2 = makeFiles({ 'luoxue/evaluation.json': JSON.stringify(legacy2) });
  const manager2 = makeManager(files2, [makeEntry('顺序源', async (source, quality) => urlFor('顺序源', quality))]);
  const rejected = await manager2.startEvaluation({ track, ...opts, backends: { '顺序源': ['b2'] }, resume: true, resumeId: legacy2.id });
  assert.equal(rejected.started, false);
  assert.equal(rejected.resumeRejected, true, '不同后端集合仍须拒绝');
});

test('P2-2：旧快照无顶层 backends 时按 selectedBackends 可靠反推并只用子集，缺失则拒绝不静默放宽', async () => {
  const requests = [];
  const allowlists = [];
  const entry = makeEntry('旧源', async (source, quality) => {
    requests.push(quality);
    return urlFor('旧源', quality);
  }, {
    multiBackend: true, dynamicMultiBackend: true, backendCount: 3,
    backendStatus: () => ({ observedCount: 3, totalCount: 3, dynamicMultiBackend: true, abandonedFailures: 0, backendCount: 3 }),
    setBackendAllowlist: (selected) => { allowlists.push([...selected]); },
  });
  const track = makeTrack();
  const opts = { ...baseOpts(), qualities: ['128k'], sources: ['旧源'], backends: { '旧源': ['b1'] } };
  // 旧格式 cancelled 快照：没有顶层 backends，只有 results[].selectedBackends 限定了子集 b1
  const legacy = {
    id: 'eval-legacy-subset', status: 'cancelled', cancelRequested: true,
    createdAt: Date.now() - 10000, startedAt: Date.now() - 10000, finishedAt: Date.now() - 5000,
    platform: 'wy', qualities: ['128k'], sources: ['旧源'],
    track: { key: track.key, provider: 'netease', id: track.key, platform: 'wy', title: track.title, artist: 'Tester' },
    totalSteps: 1, completedSteps: 0, current: null,
    results: [{ name: '旧源', sources: ['wy'], selectedBackends: ['b1'], cells: {} }],
    summary: {},
  };
  assert.equal(Object.prototype.hasOwnProperty.call(legacy, 'backends'), false);
  const files = makeFiles({ 'luoxue/evaluation.json': JSON.stringify(legacy) });
  setEvaluationTimeoutsForTest({ stepMs: 3000, roundMs: 20000, probeUrl: mockProbe });
  const manager = makeManager(files, [entry]);
  const loaded = manager.getLastEvaluation();
  assert.deepEqual(loaded.backends, { '旧源': ['b1'] }, '旧快照缺顶层 backends 时按 selectedBackends 可靠反推');
  const resumed = await manager.startEvaluation({ track, ...opts, resume: true, resumeId: legacy.id });
  assert.equal(resumed.started, true, resumed.error || '反推子集应允许续测');
  assert.deepEqual(resumed.job.backends, { '旧源': ['b1'] });
  await waitUntil(() => manager.getEvaluation(legacy.id).status === 'done');
  const resumedJob = manager.getEvaluation(legacy.id);
  assert.deepEqual(resumedJob.backends, { '旧源': ['b1'] }, '续测使用反推的受限后端子集 b1');
  assert.deepEqual(resumedJob.results[0].selectedBackends, ['b1'], '不触碰其它后端');
  assert.deepEqual(allowlists, [['b1']], '后端 allowlist 仅按反推子集 b1 设置');
  assert.deepEqual(requests, ['128k']);
  const persisted = JSON.parse(files.map.get('luoxue/evaluation.json'));
  assert.deepEqual(persisted.backends, { '旧源': ['b1'] });

  // 显式 backends:{}（明确不限后端）与缺字段 undefined 必须区分：显式 {} 仍可续测
  const explicit = {
    ...legacy,
    id: 'eval-explicit-all',
    backends: {},
    results: [{ name: '旧源', sources: ['wy'], cells: {} }],
  };
  const filesExplicit = makeFiles({ 'luoxue/evaluation.json': JSON.stringify(explicit) });
  const managerExplicit = makeManager(filesExplicit, [makeEntry('旧源', async (source, quality) => urlFor('旧源', quality))]);
  const explicitOpts = { ...baseOpts(), qualities: ['128k'], sources: ['旧源'] };
  const all = await managerExplicit.startEvaluation({ track, ...explicitOpts, resume: true, resumeId: explicit.id });
  assert.equal(all.started, true, all.error || '显式 backends:{} 不应被当成缺失拒绝');
  await waitUntil(() => managerExplicit.getEvaluation(explicit.id).status === 'done');

  // 连 selectedBackends 也缺失的旧快照：明确拒绝，不补 {} 放宽
  const legacyNoBackends = {
    ...legacy, id: 'eval-legacy-no-backends',
    results: [{ name: '旧源', sources: ['wy'], cells: {} }],
  };
  assert.equal(Object.prototype.hasOwnProperty.call(legacyNoBackends, 'backends'), false);
  const files3 = makeFiles({ 'luoxue/evaluation.json': JSON.stringify(legacyNoBackends) });
  const calls3 = [];
  const manager3 = makeManager(files3, [makeEntry('旧源', async (source, quality) => { calls3.push(quality); return urlFor('旧源', quality); })]);
  const rejected = await manager3.startEvaluation({ track, ...opts, resume: true, resumeId: legacyNoBackends.id });
  assert.equal(rejected.started, false);
  assert.equal(rejected.resumeRejected, true);
  assert.match(rejected.error, /缺少后端范围信息|请开始新一轮评测/);
  assert.equal(calls3.length, 0);
  const raw3 = JSON.parse(files3.map.get('luoxue/evaluation.json'));
  assert.equal(raw3.backends, undefined, '不得把缺失 backends 补成 {} 静默放宽');
  setEvaluationTimeoutsForTest({ stepMs: 3000, roundMs: 20000, probeUrl: null });
});

test('P2-3：范围已变更或不可续测时主按钮文案保持「开始评测」', () => {
  const htmlText = readFileSync(new URL('../console/index.html', import.meta.url), 'utf8');
  const scriptText = htmlText.match(/<script>([\s\S]*?)<\/script>/)?.[1] || '';
  assert.match(scriptText, /startBtn\.textContent\s*=.*resumeInfo\.canResume\s*\?\s*'重新开始评测'\s*:\s*'开始评测'/,
    '主按钮文案仅在可续测时显示「重新开始评测」');
});
