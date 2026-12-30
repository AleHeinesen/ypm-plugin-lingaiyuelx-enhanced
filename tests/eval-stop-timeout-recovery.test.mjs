// 「停止评测后仍卡在评测状态，重载插件也无效」回归测试
// 覆盖：单步挂起时点停止立即中断且不再写入该步/后续步骤；重启对账残留 running；
// 单步与整轮硬超时兜底；评测控制区文案一致性。全程本地 mock，不访问外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  createSourceManager,
  setSourceTimeoutForTest,
  setRetryBudgetForTest,
  setEvaluationTimeoutsForTest,
} from '../console/sources.mjs';

const root = path.resolve(import.meta.dirname, '..');
const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');

function makeFiles(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    readText: (name) => map.get(name) || '',
    write: (name, text) => map.set(name, text),
  };
}

function makeApi(entry) {
  return {
    getLoadedSourcesForHealth: async () => [entry],
    listSources: () => [entry],
    listSourceBackends: () => ({ name: entry.name, backends: [] }),
  };
}

function makeTrack() {
  return {
    key: 'stuck-track',
    provider: 'netease',
    id: 'stuck-1',
    platform: 'wy',
    title: 'Never Thought',
    artist: 'Toni Romiti',
    album: '',
    durationSec: 180,
    musicInfo: { id: 'stuck-1', name: 'Never Thought', artist: 'Toni Romiti' },
  };
}

function makeEntry(name, requestImpl) {
  return {
    name,
    infoName: name,
    hash: 'hash-' + name,
    sources: ['wy'],
    qualities: { wy: ['128k', '320k', 'flac'] },
    multiBackend: false,
    dynamicMultiBackend: false,
    backendCount: 1,
    backendStatus: () => ({ observedCount: 1, totalCount: 1, dynamicMultiBackend: false, abandonedFailures: 0, backendCount: 1 }),
    async request(source, quality, info, options = {}) {
      if (requestImpl) return requestImpl(source, quality, info, options);
      throw new Error('mock request 未实现');
    },
  };
}

function makeManager(entry, files = makeFiles()) {
  return createSourceManager({
    getApi: async () => makeApi(entry),
    files,
    log: () => {},
    getSettings: () => ({}),
  });
}

async function waitUntil(fn, timeoutMs = 2000) {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function resetTestLimits() {
  setSourceTimeoutForTest();
  setRetryBudgetForTest();
  setEvaluationTimeoutsForTest();
}

test('停止评测：单步挂起时中断当前取址请求，立即复位状态且不写入该步或后续结果', async () => {
  const calls = [];
  let receivedSignal = null;
  const entry = makeEntry('挂起模拟源', (_source, quality, _info, options) => {
    calls.push({ quality, signal: options.signal || null });
    receivedSignal = options.signal || null;
    // 模拟源脚本卡死：永不 resolve，也不响应 signal
    return new Promise(() => {});
  });
  const files = makeFiles();
  const manager = makeManager(entry, files);
  setSourceTimeoutForTest(10000);
  setRetryBudgetForTest(4000);
  setEvaluationTimeoutsForTest({ stepMs: 5000, roundMs: 30000 });
  try {
    const started = await manager.startEvaluation({
      track: makeTrack(),
      platform: 'wy',
      qualities: ['128k', 'flac'],
      sources: [entry.name],
    });
    assert.equal(started.started, true);
    const jobId = started.job.id;
    await waitUntil(() => {
      const job = manager.getLastEvaluation();
      return job && job.current && job.current.quality === '128k';
    });

    const cancelled = manager.cancelEvaluation(jobId);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.stopping, false, '停止请求应直接完成，不再要求等待当前请求结束');
    assert.equal(cancelled.job.status, 'cancelled');
    assert.equal(cancelled.job.cancelRequested, true);
    assert.equal(cancelled.job.current, null);
    assert.ok(receivedSignal && receivedSignal.aborted, '进行中的取址请求必须收到中断信号');

    const saved = JSON.parse(files.map.get('luoxue/evaluation.json'));
    assert.equal(saved.status, 'cancelled', '停止时应立即落盘复位，不能残留 running');
    assert.equal(saved.id, jobId);

    // 等待超过一次正常步进间隔，确认挂起的 runStep 迟到也不会写结果或继续下一步
    await new Promise((resolve) => setTimeout(resolve, 250));
    const after = manager.getEvaluation(jobId);
    assert.equal(after.status, 'cancelled');
    assert.equal(after.completedSteps, 0, '被中断的单步不得计入完成步数');
    assert.equal(after.results[0].cells['128k'], undefined, '被中断的单步不得写入结果');
    assert.equal(after.results[0].cells.flac, undefined, '不得继续执行后续步骤');
    assert.equal(files.map.has('luoxue/health.json'), false, '被中断的单步不得写入路由表');
    assert.equal(calls.length, 1, '不得发起新一步的取址请求');
  } finally {
    resetTestLimits();
  }
});

test('重载/重新初始化：落盘残留 running 且无活跃任务时自动对账复位为已停止', () => {
  const staleJob = {
    id: 'eval-stale-from-previous-process',
    status: 'running',
    cancelRequested: false,
    createdAt: Date.now() - 59 * 60 * 1000,
    startedAt: Date.now() - 59 * 60 * 1000,
    updatedAt: Date.now() - 59 * 60 * 1000,
    finishedAt: 0,
    platform: 'wy',
    qualities: ['flac'],
    track: { key: 'sample:wy:0', title: 'Never Thought', artist: 'Toni Romiti', platform: 'wy' },
    totalSteps: 20,
    completedSteps: 10,
    current: { source: '杰翔聚合音源', quality: 'flac', index: 11, total: 20 },
    results: [{ name: '杰翔聚合音源', cells: {}, summary: {} }],
    summary: { okCells: 1, testedCells: 20 },
  };
  const files = makeFiles({ 'luoxue/evaluation.json': JSON.stringify(staleJob) });
  const entry = makeEntry('杰翔聚合音源', async () => ({ url: 'https://cdn.example.test/a.flac', type: 'flac' }));
  const manager = makeManager(entry, files);

  const latest = manager.getLastEvaluation();
  assert.equal(latest.status, 'cancelled', '重启后不得恢复为「评测中」');
  assert.equal(latest.current, null);
  assert.ok(latest.cancelReason && latest.cancelReason.includes('重启'), '应说明自动复位原因');
  const saved = JSON.parse(files.map.get('luoxue/evaluation.json'));
  assert.equal(saved.status, 'cancelled', '对账结果必须写回落盘，避免下次重载又卡住');
  assert.equal(saved.id, staleJob.id);
  assert.equal(manager.getEvaluation(staleJob.id).status, 'cancelled');
  assert.equal(manager.cancelEvaluation(staleJob.id).ok, true, '停止残留任务应为幂等成功');
  assert.equal(manager.getLastEvaluation().status, 'cancelled');
});

test('单步硬超时：取址永久挂起会被中断并记录超时格，评测继续推进而不卡死', async () => {
  let calls = 0;
  const makeHanging = (name) => makeEntry(name, () => {
    calls++;
    return new Promise(() => {});
  });
  const entries = [makeHanging('挂起超时源A'), makeHanging('挂起超时源B')];
  const files = makeFiles();
  const manager = createSourceManager({
    getApi: async () => ({ getLoadedSourcesForHealth: async () => entries, listSources: () => entries }),
    files,
    log: () => {},
    getSettings: () => ({}),
  });
  setSourceTimeoutForTest(10000);
  setRetryBudgetForTest(4000);
  setEvaluationTimeoutsForTest({ stepMs: 150, roundMs: 5000 });
  try {
    const started = await manager.startEvaluation({
      track: makeTrack(),
      platform: 'wy',
      qualities: ['128k'],
      sources: entries.map((item) => item.name),
    });
    assert.equal(started.started, true);
    const job = await waitUntil(() => {
      const cur = manager.getLastEvaluation();
      return cur && cur.status !== 'running' ? cur : null;
    }, 4000);
    assert.equal(job.status, 'done', '单步硬超时后应完成本轮而不是一直停在评测中');
    assert.equal(job.completedSteps, 2);
    assert.equal(calls, 2, '前一步挂起被放弃后，下一步仍应正常发起取址');
    for (const item of job.results) {
      assert.equal(item.cells['128k'].state, 'timeout');
      assert.match(item.cells['128k'].reason, /评测单步超时/);
    }
    const health = JSON.parse(files.map.get('luoxue/health.json'));
    assert.equal(health.sources[entries[0].name].routes.wy.qualities['128k'].state, 'timeout');
  } finally {
    resetTestLimits();
  }
});

test('单步取址超时：音源取址超时文案仍按 timeout 落格并继续下一步', async () => {
  let calls = 0;
  const entry = makeEntry('取址超时源', async () => {
    calls++;
    throw new Error('音源取址超时');
  });
  const files = makeFiles();
  const manager = makeManager(entry, files);
  setSourceTimeoutForTest(60);
  setRetryBudgetForTest(20);
  setEvaluationTimeoutsForTest({ stepMs: 2000, roundMs: 10000 });
  try {
    const started = await manager.startEvaluation({
      track: makeTrack(),
      platform: 'wy',
      qualities: ['128k', 'flac'],
      sources: [entry.name],
    });
    assert.equal(started.started, true);
    const job = await waitUntil(() => {
      const cur = manager.getLastEvaluation();
      return cur && cur.status !== 'running' ? cur : null;
    }, 4000);
    assert.equal(job.status, 'done');
    assert.equal(calls, 2, '两步都应尝试且不被卡住');
    assert.equal(job.results[0].cells['128k'].state, 'timeout');
    assert.equal(job.results[0].cells.flac.state, 'timeout');
  } finally {
    resetTestLimits();
  }
});

test('整轮硬超时：多步持续挂起时达到整轮上限自动停止，不再无限推进', async () => {
  const entries = ['整轮挂起源A', '整轮挂起源B', '整轮挂起源C'].map((name) =>
    makeEntry(name, () => new Promise(() => {})));
  const files = makeFiles();
  const manager = createSourceManager({
    getApi: async () => ({ getLoadedSourcesForHealth: async () => entries, listSources: () => entries }),
    files,
    log: () => {},
    getSettings: () => ({}),
  });
  setSourceTimeoutForTest(10000);
  setRetryBudgetForTest(4000);
  setEvaluationTimeoutsForTest({ stepMs: 60, roundMs: 150 });
  try {
    const started = await manager.startEvaluation({
      track: makeTrack(),
      platform: 'wy',
      qualities: ['128k'],
      sources: entries.map((item) => item.name),
    });
    assert.equal(started.started, true);
    const job = await waitUntil(() => {
      const cur = manager.getLastEvaluation();
      return cur && cur.status !== 'running' ? cur : null;
    }, 3000);
    assert.equal(job.status, 'cancelled');
    assert.match(job.cancelReason || '', /整轮时限/);
    assert.ok(job.completedSteps < 3, '整轮超时后不应继续跑完后续步骤');
    const saved = JSON.parse(files.map.get('luoxue/evaluation.json'));
    assert.equal(saved.status, 'cancelled');
  } finally {
    resetTestLimits();
  }
});

test('UI 状态一致性：评测中/停止中不显示「请先选择评测歌曲」，停止后清理轮询', () => {
  const runningBranch = 'if (running) estimate.textContent =';
  const noTrackBranch = "else if (!evalState.selectedTrack) estimate.textContent = '请先选择评测歌曲。';";
  const runningAt = html.indexOf(runningBranch);
  const noTrackAt = html.indexOf(noTrackBranch);
  assert.ok(runningAt > 0 && noTrackAt > runningAt, 'running 分支必须先于无歌曲提示，避免二者并存');
  assert.match(html, /function stopEvalPoll\(\) \{[\s\S]*?evalState\.pollGen\+\+;[\s\S]*?clearTimeout\(evalState\.pollTimer\);/,
    '停止或切换任务时应递增轮询代次并停止状态轮询');
  assert.match(html, /if \(!data\.job \|\| data\.job\.status !== 'running'\) stopEvalPoll\(\);/,
    '取消返回非 running 时应立即停止轮询');
  assert.match(html, /const gen = evalState\.pollGen;/, '轮询应绑定代次，避免晚到响应覆盖新任务');
  assert.match(html, /单步硬超时约 30 秒/, '前端文案应与单步硬超时常量一致');
});
