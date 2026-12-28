// 音乐下载管理器离线测试：队列/并发/取消/重试/进度、文件名与路径、目录校验、原子写盘、
// 魔数/Content-Type/大小上限、私网/重定向拒绝、试听/VIP 拒绝、非支持来源拒绝。
// 运行：node --test tests/music-download-manager.test.mjs
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createDownloadManager,
  defaultDownloadDir,
  validateDownloadDirInput,
  ensureDownloadDir,
  cleanupPartFiles,
  mapFsError,
  sanitizeFilenamePart,
  isWindowsReservedName,
  truncateUtf8,
  buildFilenameBase,
  resolveOutputPath,
  detectAudioFormat,
  normalizeAudioFormat,
  validateDownloadRequest,
  isOfficialCdnHost,
  MAX_DOWNLOAD_BYTES,
} from '../console/download-manager.mjs';

const ROOT = await fs.mkdtemp(path.join(os.tmpdir(), 'ypm-dl-test-'));
const dirs = [];
async function tempDir(name = 'case') {
  const dir = path.join(ROOT, name + '-' + Math.random().toString(16).slice(2));
  await fs.mkdir(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}
after(async () => {
  await fs.rm(ROOT, { recursive: true, force: true });
});

const FLAC = Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(48, 1)]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(48, 2)]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(predicate, label = 'condition', timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  throw new Error('timeout waiting for ' + label);
}

function makeResponse(bytes, { status = 200, headers = {}, url = '' } = {}) {
  const chunks = Array.isArray(bytes) ? bytes : [bytes];
  let index = 0;
  const reader = {
    async read() {
      if (index < chunks.length) return { done: false, value: chunks[index++] };
      return { done: true, value: undefined };
    },
    async cancel() {},
    releaseLock() {},
  };
  const h = new Headers({ 'content-type': 'audio/flac', ...headers });
  return { ok: status >= 200 && status < 300, status, url, headers: h, body: { getReader: () => reader } };
}

function makeManager(dir, overrides = {}) {
  const logs = [];
  const manager = createDownloadManager({
    getSettings: () => ({ downloadDir: dir, quality: 'high' }),
    resolveDetail: async () => ({ title: '测试歌曲', artist: '测试歌手' }),
    resolveOfficial: async () => ({
      url: 'https://m10.music.126.net/2026/abc.flac',
      type: 'flac',
      quality: 'high',
      bitRate: 1411200,
    }),
    fetchImpl: async () => makeResponse(FLAC),
    resolveHost: async () => ['93.184.216.34'],
    retryDelayMs: 1,
    logger: { info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)), debug: () => {} },
    ...overrides,
  });
  return { manager, logs };
}

async function waitIdle(manager) {
  await manager.waitForIdle();
}

test('默认下载目录指向 ~/Music/YesPlayMusic，目录与文件名工具拒绝危险输入', () => {
  assert.equal(defaultDownloadDir(), path.resolve(path.join(os.homedir(), 'Music', 'YesPlayMusic')));
  assert.equal(MAX_DOWNLOAD_BYTES, 512 * 1024 * 1024);
  assert.throws(() => validateDownloadDirInput('relative/path'), (e) => e.code === 'invalid_dir');
  assert.throws(() => validateDownloadDirInput(''), (e) => e.code === 'invalid_dir');
  assert.throws(() => validateDownloadDirInput('C:\\'), (e) => e.code === 'invalid_dir');
  assert.throws(() => validateDownloadDirInput(path.join(ROOT, 'a\0b')), (e) => e.code === 'invalid_dir');
  assert.equal(validateDownloadDirInput(path.join(ROOT, 'x')), path.resolve(ROOT, 'x'));

  assert.equal(sanitizeFilenamePart('a/b:c*d?e"f<g>h|i.j. '), 'a_b_c_d_e_f_g_h_i.j');
  assert.equal(isWindowsReservedName('CON'), true);
  assert.equal(isWindowsReservedName('con.txt'), true);
  assert.equal(isWindowsReservedName('COM1'), true);
  assert.equal(isWindowsReservedName('COM0'), false);
  assert.equal(sanitizeFilenamePart('CON'), '_CON');
  assert.equal(buildFilenameBase({ title: 'CON', artist: 'A/B', trackId: '1' }), 'A_B - _CON');
  assert.ok(Buffer.byteLength(truncateUtf8('中'.repeat(100), 180), 'utf8') <= 180);
  assert.ok(Buffer.byteLength(buildFilenameBase({ title: '长'.repeat(200), artist: '歌手', trackId: '1' }), 'utf8') <= 180);
  assert.equal(buildFilenameBase({ title: '', artist: '', trackId: 'abc/def' }), 'track-abc_def');

  assert.throws(() => resolveOutputPath(ROOT, '../escape.mp3'), (e) => e.code === 'invalid_filename');
  assert.throws(() => resolveOutputPath(ROOT, 'sub/file.mp3'), (e) => e.code === 'invalid_filename');
  assert.throws(() => resolveOutputPath(ROOT, '..'), (e) => e.code === 'invalid_filename');
  assert.equal(resolveOutputPath(ROOT, 'ok.flac'), path.join(path.resolve(ROOT), 'ok.flac'));
});

test('音频格式检测与请求参数严格校验', () => {
  assert.equal(detectAudioFormat(Buffer.from('fLaC1234567890abcdef')), 'flac');
  assert.equal(detectAudioFormat(Buffer.from('ID3' + 'x'.repeat(20))), 'mp3');
  assert.equal(detectAudioFormat(Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), 'mp3');
  assert.equal(detectAudioFormat(Buffer.from('OggS1234567890abcdef')), 'ogg');
  assert.equal(detectAudioFormat(Buffer.from('\0\0\0\x18ftypM4A 1234567890')), 'm4a');
  assert.equal(detectAudioFormat(Buffer.from('RIFF\0\0\0\0WAVEfmt 1234')), 'wav');
  assert.equal(detectAudioFormat(PNG), '');
  assert.equal(detectAudioFormat(Buffer.from('<html>403 Forbidden</html>')), '');
  assert.equal(normalizeAudioFormat('audio/mpeg; charset=binary'), 'mp3');
  assert.equal(normalizeAudioFormat('audio/flac'), 'flac');

  assert.deepEqual(validateDownloadRequest({ source: 'netease', trackId: '123', quality: 'high' }), {
    source: 'netease', trackId: '123', quality: 'high',
  });
  assert.equal(validateDownloadRequest({ source: 'qq', trackId: 'mid_abc-1' }).source, 'qq');
  assert.throws(() => validateDownloadRequest({ source: 'kugou', trackId: '1' }), (e) => e.code === 'unsupported_source' && e.status === 400);
  assert.throws(() => validateDownloadRequest({ source: 'shuimei', trackId: '1' }), (e) => e.code === 'unsupported_source');
  assert.throws(() => validateDownloadRequest({ source: 'netease', trackId: 'abc' }), (e) => e.code === 'invalid_track');
  assert.throws(() => validateDownloadRequest({ source: 'qq', trackId: 'a/b' }), (e) => e.code === 'invalid_track');
  assert.throws(() => validateDownloadRequest({ source: 'netease', trackId: '1', quality: 'bogus' }), (e) => e.code === 'invalid_quality');
  assert.throws(() => validateDownloadRequest({ source: 'netease', trackId: '1', url: 'https://evil.test/a' }), (e) => e.code === 'invalid_request');
  assert.throws(() => validateDownloadRequest({ source: 'netease', trackId: '1', dir: 'relative' }), (e) => e.code === 'invalid_request' && e.status === 400);
  assert.throws(() => validateDownloadRequest({ source: 'netease', trackId: '1', dir: ROOT }), (e) => e.code === 'invalid_request' && e.status === 400);
  assert.throws(() => validateDownloadRequest(null), (e) => e.code === 'invalid_request');

  assert.equal(isOfficialCdnHost('netease', 'm10.music.126.net'), true);
  assert.equal(isOfficialCdnHost('netease', 'music.126.net'), true);
  assert.equal(isOfficialCdnHost('netease', 'evilmusic.126.net'), false);
  assert.equal(isOfficialCdnHost('qq', 'isure.stream.qqmusic.qq.com'), true);
  assert.equal(isOfficialCdnHost('qq', 'aqqmusic.tc.qq.com'), true);
  assert.equal(isOfficialCdnHost('qq', 'evilqqmusic.qq.com'), false);
  assert.equal(isOfficialCdnHost('kugou', 'music.126.net'), false);
});

test('目录不存在可创建，文件占位/相对路径报错，只清理本插件 .ypm-part 残留', async () => {
  const base = await tempDir('dir');
  const created = path.join(base, 'new', 'nested');
  assert.equal(await ensureDownloadDir(created), path.resolve(created));
  assert.equal((await fs.stat(created)).isDirectory(), true);

  const filePath = path.join(base, 'a-file');
  await fs.writeFile(filePath, 'x');
  await assert.rejects(() => ensureDownloadDir(filePath), (e) => e.code === 'dir_unwritable');
  await assert.rejects(() => ensureDownloadDir('relative/dir'), (e) => e.code === 'invalid_dir');

  await fs.writeFile(path.join(created, 'a.flac.part'), 'other-program');
  await fs.writeFile(path.join(created, 'firefox.part'), 'other-program');
  await fs.writeFile(path.join(created, 'stale.flac.ypm-part'), 'partial');
  await fs.writeFile(path.join(created, 'keep.flac'), 'done');
  assert.equal(await cleanupPartFiles(created), 1);
  assert.deepEqual((await fs.readdir(created)).sort(), ['a.flac.part', 'firefox.part', 'keep.flac']);

  assert.match(mapFsError({ code: 'ENOSPC' }).message, /磁盘空间不足/);
  assert.match(mapFsError({ code: 'EACCES' }).message, /权限/);
});

test('队列并发上限 2、FIFO、去重与最终落盘', async () => {
  const dir = await tempDir('concurrency');
  const releases = [];
  let active = 0;
  let maxActive = 0;
  const completionOrder = [];
  let fetchIndex = 0;
  const { manager } = makeManager(dir, {
    resolveDetail: async ({ trackId }) => ({ title: '歌曲' + trackId, artist: '歌手' }),
    resolveOfficial: async ({ trackId, quality }) => {
      assert.equal(quality, 'high');
      return { url: `https://m10.music.126.net/${trackId}.flac`, type: 'flac', quality: 'lossless' };
    },
    fetchImpl: async (url, options) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const myIndex = fetchIndex++;
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(options.signal.reason || new Error('aborted'));
        if (options.signal?.aborted) return onAbort();
        options.signal?.addEventListener('abort', onAbort, { once: true });
        releases.push(() => resolve());
      });
      active -= 1;
      completionOrder.push(myIndex);
      return makeResponse(FLAC, { url });
    },
  });

  const first = await manager.enqueue({ source: 'netease', trackId: '101' });
  assert.equal(first.duplicate, false);
  assert.ok(['queued', 'resolving'].includes(first.job.status));
  const dup = await manager.enqueue({ source: 'netease', trackId: '101' });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.job.id, first.job.id);
  const second = await manager.enqueue({ source: 'netease', trackId: '102' });
  const third = await manager.enqueue({ source: 'netease', trackId: '103' });

  await waitUntil(() => releases.length === 2, 'two active downloads');
  assert.equal(maxActive, 2);
  assert.equal(manager.state().active, 2);
  assert.equal(manager.state().queued, 1);
  assert.equal(manager.get(second.job.id).status, 'downloading');
  assert.equal(manager.get(third.job.id).status, 'queued');

  const donePromise = manager.waitForIdle();
  while (true) {
    if (releases.length) releases.shift()();
    if (manager.state().active === 0 && manager.state().queued === 0) break;
    await sleep(5);
  }
  await donePromise;
  assert.equal(maxActive, 2);
  assert.deepEqual(completionOrder, [0, 1, 2]);
  for (const id of [first.job.id, second.job.id, third.job.id]) {
    const job = manager.get(id);
    assert.equal(job.status, 'done');
    assert.equal(job.quality, 'lossless');
    assert.equal(job.format, 'flac');
    assert.equal(job.percent, 100);
    const filePath = path.join(dir, job.fileName);
    assert.deepEqual(await fs.readFile(filePath), FLAC);
  }
  assert.equal((await fs.readdir(dir)).filter((n) => n.endsWith('.ypm-part')).length, 0);
});

test('取消排队/下载中任务会中止请求并清理 .part；手动重试可恢复', async () => {
  const dir = await tempDir('cancel');
  let block = true;
  let attempts = 0;
  const { manager } = makeManager(dir, {
    maxRetries: 0,
    resolveOfficial: async ({ trackId }) => {
      attempts += 1;
      return { url: `https://m10.music.126.net/${trackId}.flac`, type: 'flac' };
    },
    fetchImpl: async (url, options) => {
      if (block) {
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(options.signal.reason || new Error('aborted'));
          if (options.signal?.aborted) return onAbort();
          options.signal?.addEventListener('abort', onAbort, { once: true });
          if (manager._testRelease) manager._testRelease = null;
        });
      }
      return makeResponse(FLAC, { url });
    },
  });

  // 用 fetch 同步返回前的可取消等待：先让第一个任务进入 fetch，再取消它。
  const first = await manager.enqueue({ source: 'netease', trackId: '201' });
  const second = await manager.enqueue({ source: 'netease', trackId: '202' });
  // concurrency=2，两者都进入 fetch 等待；取消 queued 需要一个第三任务。
  const third = await manager.enqueue({ source: 'netease', trackId: '203' });
  await waitUntil(() => manager.get(first.job.id).status === 'downloading', 'first downloading');
  const cancelledQueued = await manager.cancel(third.job.id);
  assert.equal(cancelledQueued.status, 'cancelled');
  assert.equal(cancelledQueued.reason, 'cancelled');
  const cancelledActive = await manager.cancel(first.job.id);
  assert.equal(cancelledActive.status, 'cancelled');
  assert.equal(cancelledActive.errorCode, 'cancelled');
  block = false;
  await manager.cancel(second.job.id);
  await waitIdle(manager);
  assert.equal(attempts, 2, '被取消的 queued 任务不应取址/下载');
  assert.equal((await fs.readdir(dir)).filter((n) => n.endsWith('.ypm-part')).length, 0);

  // 失败后手动重试
  const dir2 = await tempDir('retry-manual');
  let failFirst = true;
  const { manager: m2 } = makeManager(dir2, {
    resolveOfficial: async () => ({ url: 'https://m10.music.126.net/x.flac', type: 'flac' }),
    fetchImpl: async (url) => {
      if (failFirst) {
        failFirst = false;
        return makeResponse('', { status: 403 });
      }
      return makeResponse(FLAC, { url });
    },
  });
  const failed = await m2.enqueue({ source: 'netease', trackId: '301' });
  const failedJob = await m2.waitForJob(failed.job.id);
  assert.equal(failedJob.status, 'failed');
  assert.equal(failedJob.attempts, 1, '403 不应重试');
  assert.equal(failedJob.reason, 'http');
  const retried = await m2.retry(failed.job.id);
  assert.ok(['queued', 'resolving'].includes(retried.status));
  const doneJob = await m2.waitForJob(failed.job.id);
  assert.equal(doneJob.status, 'done');
  assert.equal(doneJob.retries, 0);
  assert.equal((await fs.readdir(dir2)).filter((n) => n.endsWith('.ypm-part')).length, 0);
});

test('流式进度、原子写盘与同名文件去重', async () => {
  const dir = await tempDir('stream');
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  const { manager } = makeManager(dir, {
    resolveOfficial: async () => ({ url: 'https://m10.music.126.net/stream.flac', type: 'flac' }),
    resolveDetail: async () => ({ title: '同名歌曲', artist: '同名歌手' }),
    fetchImpl: async (url) => {
      const chunks = [FLAC.subarray(0, 16), FLAC.subarray(16)];
      let i = 0;
      return {
        ok: true,
        status: 200,
        url,
        headers: new Headers({ 'content-type': 'audio/flac', 'content-length': String(FLAC.length) }),
        body: {
          getReader: () => ({
            async read() {
              if (i === 1) await secondGate;
              if (i < chunks.length) return { done: false, value: chunks[i++] };
              return { done: true };
            },
            async cancel() {},
            releaseLock() {},
          }),
        },
      };
    },
  });
  const { job } = await manager.enqueue({ source: 'netease', trackId: '401' });
  await waitUntil(() => {
    const cur = manager.get(job.id);
    return cur.status === 'downloading' && cur.bytes >= 16;
  }, 'partial progress');
  const partial = manager.get(job.id);
  assert.equal(partial.total, FLAC.length);
  assert.ok(partial.percent > 0 && partial.percent < 100);
  assert.equal((await fs.readdir(dir)).filter((n) => n.endsWith('.ypm-part')).length, 1);
  releaseSecond();
  const done = await manager.waitForJob(job.id);
  assert.equal(done.status, 'done');
  assert.equal(done.bytes, FLAC.length);
  assert.equal(done.percent, 100);
  assert.equal(done.fileName, '同名歌手 - 同名歌曲.flac');
  assert.deepEqual(await fs.readFile(path.join(dir, done.fileName)), FLAC);

  // 同名第二个文件自动 (1)
  const { manager: m2 } = makeManager(dir, {
    resolveDetail: async () => ({ title: '同名歌曲', artist: '同名歌手' }),
    resolveOfficial: async () => ({ url: 'https://m10.music.126.net/stream2.flac', type: 'flac' }),
  });
  const second = await m2.enqueue({ source: 'netease', trackId: '402' });
  const done2 = await m2.waitForJob(second.job.id);
  assert.equal(done2.status, 'done');
  assert.equal(done2.fileName, '同名歌手 - 同名歌曲 (1).flac');
  assert.equal((await fs.readdir(dir)).filter((n) => n.endsWith('.ypm-part')).length, 0);
});

test('试听/VIP/非官方域名/私网/重定向/错误页面/超大/格式不匹配均明确失败且不写文件', async () => {
  const dir = await tempDir('reject');

  // 试听字段与试听 URL 不落盘
  for (const result of [
    { url: 'https://m10.music.126.net/t.flac', trial: true },
    { url: 'https://m10.music.126.net/RS02abc.flac', quality: 'high' },
    { url: 'https://m10.music.126.net/a.flac?fromtag=preview', quality: 'high' },
  ]) {
    const { manager } = makeManager(dir, { resolveOfficial: async () => result, maxRetries: 0 });
    const { job } = await manager.enqueue({ source: 'netease', trackId: '501' });
    const done = await manager.waitForJob(job.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.reason, 'trial');
    assert.equal(done.errorCode, 'trial');
  }

  // 会员/付费/地区不可用
  {
    const { manager } = makeManager(dir, {
      resolveOfficial: async () => { throw Object.assign(new Error('此歌曲需要会员、单独购买，或当前地区无版权'), { code: 'unavailable' }); },
    });
    const { job } = await manager.enqueue({ source: 'netease', trackId: '502' });
    const done = await manager.waitForJob(job.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.reason, 'entitlement');
    assert.equal(done.attempts, 1);
  }

  // 非官方域名、私网 DNS、重定向到非官方域名/私网/循环
  {
    let fetched = false;
    const { manager } = makeManager(dir, {
      resolveOfficial: async () => ({ url: 'https://evil.example.com/a.flac', type: 'flac' }),
      fetchImpl: async () => { fetched = true; return makeResponse(FLAC); },
      maxRetries: 0,
    });
    const { job } = await manager.enqueue({ source: 'netease', trackId: '503' });
    const done = await manager.waitForJob(job.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.reason, 'security');
    assert.equal(done.errorCode, 'blocked_host');
    assert.equal(fetched, false);
  }
  {
    let fetched = false;
    const { manager } = makeManager(dir, {
      resolveOfficial: async () => ({ url: 'https://m10.music.126.net/p.flac', type: 'flac' }),
      resolveHost: async () => ['127.0.0.1'],
      fetchImpl: async () => { fetched = true; return makeResponse(FLAC); },
      maxRetries: 0,
    });
    const { job } = await manager.enqueue({ source: 'netease', trackId: '504' });
    const done = await manager.waitForJob(job.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.reason, 'security');
    assert.equal(done.errorCode, 'unsafe_url');
    assert.equal(fetched, false);
  }
  {
    let fetches = 0;
    const { manager } = makeManager(dir, {
      resolveOfficial: async () => ({ url: 'https://m10.music.126.net/r.flac', type: 'flac' }),
      fetchImpl: async () => {
        fetches += 1;
        return { ok: false, status: 302, headers: new Headers({ location: 'https://evil.example.com/a.flac' }), body: null };
      },
      maxRetries: 0,
    });
    const { job } = await manager.enqueue({ source: 'netease', trackId: '505' });
    const done = await manager.waitForJob(job.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.reason, 'security');
    assert.equal(fetches, 1);
  }
  {
    const { manager } = makeManager(dir, {
      resolveOfficial: async () => ({ url: 'http://m10.music.126.net/insecure.flac', type: 'flac' }),
      maxRetries: 0,
    });
    const { job } = await manager.enqueue({ source: 'netease', trackId: '506' });
    const done = await manager.waitForJob(job.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.reason, 'security');
  }

  // HTML/JSON 错误页面与魔数不符
  for (const [headers, bytes, expected] of [
    [{ 'content-type': 'text/html' }, Buffer.from('<html>403</html>'), 'invalid_content_type'],
    [{ 'content-type': 'application/json' }, Buffer.from('{"code":403}'), 'invalid_content_type'],
    [{ 'content-type': 'application/octet-stream' }, Buffer.from('<html>oops</html>'), 'invalid_content'],
    [{ 'content-type': 'audio/mpeg' }, PNG, 'invalid_content'],
    [{ 'content-type': 'audio/flac' }, MP3, 'invalid_content'],
  ]) {
    const { manager } = makeManager(dir, {
      resolveOfficial: async () => ({
        url: 'https://m10.music.126.net/err.flac',
        type: headers['content-type'] === 'audio/mpeg' ? 'mp3' : 'flac',
      }),
      fetchImpl: async (url) => makeResponse(bytes, { url, headers }),
      maxRetries: 0,
    });
    const { job } = await manager.enqueue({ source: 'netease', trackId: '507' });
    const done = await manager.waitForJob(job.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.errorCode, expected);
    assert.equal(done.reason, 'content');
  }

  // 大小上限：Content-Length 与流式累计
  {
    const { manager } = makeManager(dir, {
      maxBytes: 32,
      maxRetries: 0,
      resolveOfficial: async () => ({ url: 'https://m10.music.126.net/big.flac', type: 'flac' }),
      fetchImpl: async (url) => makeResponse(FLAC, { url, headers: { 'content-length': '999' } }),
    });
    const { job } = await manager.enqueue({ source: 'netease', trackId: '508' });
    const done = await manager.waitForJob(job.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.errorCode, 'too_large');
    assert.equal(done.reason, 'size');
  }
  {
    const big = Buffer.concat([FLAC, Buffer.alloc(64, 3)]);
    const { manager } = makeManager(dir, {
      maxBytes: 32,
      maxRetries: 0,
      resolveOfficial: async () => ({ url: 'https://m10.music.126.net/big2.flac', type: 'flac' }),
      fetchImpl: async (url) => makeResponse([big.subarray(0, 40), big.subarray(40)], { url }),
    });
    const { job } = await manager.enqueue({ source: 'netease', trackId: '509' });
    const done = await manager.waitForJob(job.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.errorCode, 'too_large');
  }

  assert.deepEqual(await fs.readdir(dir), []);
});

test('网络/5xx 有限重试，403 等不重试', async () => {
  const dir = await tempDir('network-retry');
  let fetches = 0;
  let resolves = 0;
  const { manager } = makeManager(dir, {
    resolveOfficial: async () => {
      resolves += 1;
      return { url: 'https://m10.music.126.net/retry.flac', type: 'flac' };
    },
    fetchImpl: async (url) => {
      fetches += 1;
      if (fetches === 1) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      if (fetches === 2) return makeResponse('', { status: 503 });
      return makeResponse(FLAC, { url });
    },
  });
  const { job } = await manager.enqueue({ source: 'netease', trackId: '601' });
  const done = await manager.waitForJob(job.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.attempts, 2);
  assert.equal(done.retries, 1);
  assert.equal(fetches, 2);
  assert.equal(resolves, 2);
  assert.equal(done.errorCode, 'http_503');
  assert.equal(done.reason, 'http');
  assert.equal((await fs.readdir(dir)).filter((n) => n.endsWith('.ypm-part')).length, 0);
});

test('磁盘空间不足映射为 filesystem 明确错误', async () => {
  const dir = await tempDir('enospc');
  const failOpenFs = {
    stat: fs.stat.bind(fs),
    mkdir: fs.mkdir.bind(fs),
    writeFile: fs.writeFile.bind(fs),
    unlink: fs.unlink.bind(fs),
    readdir: fs.readdir.bind(fs),
    rename: fs.rename.bind(fs),
    open: async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); },
  };
  const { manager } = makeManager(dir, { fs: failOpenFs, maxRetries: 0 });
  const { job } = await manager.enqueue({ source: 'netease', trackId: '701' });
  const done = await manager.waitForJob(job.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.errorCode, 'no_space');
  assert.equal(done.reason, 'filesystem');
  assert.match(done.error, /磁盘空间不足/);
});

test('启动清理残留 .ypm-part 且保留无关 .part，日志不含签名 URL', async () => {
  const dir = await tempDir('startup');
  await fs.writeFile(path.join(dir, 'stale.flac.ypm-part'), 'x');
  await fs.writeFile(path.join(dir, 'firefox.part'), 'keep');
  const { manager, logs } = makeManager(dir, {
    resolveOfficial: async () => ({ url: 'https://m10.music.126.net/a.flac?sign=TOP_SECRET_TOKEN', type: 'flac' }),
    fetchImpl: async (url) => makeResponse(FLAC, { url }),
  });
  const removed = await manager.init();
  assert.equal(removed, 1);
  assert.deepEqual(await fs.readdir(dir), ['firefox.part']);
  const { job } = await manager.enqueue({ source: 'netease', trackId: '801' });
  const done = await manager.waitForJob(job.id);
  assert.equal(done.status, 'done');
  assert.equal(logs.some((line) => line.includes('TOP_SECRET_TOKEN')), false, '日志不应记录签名 URL');
});

test('未完成任务数达到上限时拒绝新任务（429），不执行目录写探测', async () => {
  const dir = await tempDir('queue-limit');
  let probes = 0;
  const fsOps = {
    stat: fs.stat.bind(fs),
    mkdir: fs.mkdir.bind(fs),
    realpath: fs.realpath.bind(fs),
    readdir: fs.readdir.bind(fs),
    unlink: fs.unlink.bind(fs),
    rename: fs.rename.bind(fs),
    open: fs.open.bind(fs),
    link: fs.link.bind(fs),
    writeFile: async (...args) => { probes += 1; return fs.writeFile(...args); },
  };
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { manager } = makeManager(dir, {
    fs: fsOps,
    maxPendingTasks: 1,
    resolveOfficial: async () => {
      await gate;
      return { url: 'https://m10.music.126.net/limit.flac', type: 'flac' };
    },
  });
  const first = await manager.enqueue({ source: 'netease', trackId: '901' });
  assert.equal(first.duplicate, false);
  const probesAfterFirst = probes;
  await assert.rejects(
    () => manager.enqueue({ source: 'netease', trackId: '902' }),
    (e) => e.code === 'queue_full' && e.status === 429 && /队列已满/.test(e.message),
  );
  assert.equal(probes, probesAfterFirst, '队列满时不得再写目录探测文件');
  release();
  await manager.waitForIdle();
});


test('下载目录拒绝符号链接/联接点，最终发布不覆盖已存在文件或符号链接', async () => {
  const base = await tempDir('symlink');
  const realTarget = path.join(base, 'real-target');
  await fs.mkdir(realTarget);
  const linkDir = path.join(base, 'linked-dir');
  let dirLinkSupported = false;
  try {
    await fs.symlink(realTarget, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    dirLinkSupported = true;
  } catch { /* Windows 无权限时跳过符号链接目录断言 */ }
  if (dirLinkSupported) {
    await assert.rejects(() => ensureDownloadDir(linkDir), (e) => e.code === 'dir_unwritable');
  }

  for (const useLink of [true, false]) {
    const dir = await tempDir(useLink ? 'publish-link' : 'publish-file');
    const victim = path.join(base, 'victim-' + useLink + '.flac');
    await fs.writeFile(victim, 'VICTIM-CONTENT');
    const existing = path.join(dir, '测试歌手 - 测试歌曲.flac');
    let linked = false;
    if (useLink) {
      try { await fs.symlink(victim, existing); linked = true; } catch { /* 无权限时按普通文件验证 */ }
    }
    if (!linked) await fs.writeFile(existing, 'EXISTING-CONTENT');
    const { manager } = makeManager(dir, { maxRetries: 0 });
    const { job } = await manager.enqueue({ source: 'netease', trackId: useLink ? '771' : '772' });
    const done = await manager.waitForJob(job.id);
    assert.equal(done.status, 'done');
    assert.equal(done.fileName, '测试歌手 - 测试歌曲 (1).flac');
    assert.equal(await fs.readFile(victim, 'utf8'), 'VICTIM-CONTENT');
    assert.deepEqual(await fs.readFile(path.join(dir, done.fileName)), FLAC);
    if (linked) {
      assert.equal((await fs.lstat(existing)).isSymbolicLink(), true, '符号链接目标不得被替换');
      assert.equal(await fs.readFile(existing, 'utf8'), 'VICTIM-CONTENT');
    } else {
      assert.equal(await fs.readFile(existing, 'utf8'), 'EXISTING-CONTENT');
    }
  }
});

test('文件系统不支持硬链接（EPERM/EINVAL/EXDEV）时回退到 wx 占位 + rename 发布', async () => {
  for (const [index, code] of ['EPERM', 'EINVAL', 'EXDEV'].entries()) {
    const dir = await tempDir('link-fallback-' + code);
    const fsOps = {
      stat: fs.stat.bind(fs),
      mkdir: fs.mkdir.bind(fs),
      realpath: fs.realpath.bind(fs),
      readdir: fs.readdir.bind(fs),
      unlink: fs.unlink.bind(fs),
      rename: fs.rename.bind(fs),
      open: fs.open.bind(fs),
      writeFile: fs.writeFile.bind(fs),
      link: async () => {
        const err = new Error('hard link not supported');
        err.code = code;
        throw err;
      },
    };
    const { manager } = makeManager(dir, { maxRetries: 0, fs: fsOps });
    const { job } = await manager.enqueue({ source: 'netease', trackId: String(781 + index) });
    const done = await manager.waitForJob(job.id);
    assert.equal(done.status, 'done', code + ' 应回退成功');
    assert.deepEqual(await fs.readFile(path.join(dir, done.fileName)), FLAC);
    const names = await fs.readdir(dir);
    assert.ok(names.includes(done.fileName));
    assert.equal(names.some((name) => name.endsWith('.ypm-part')), false, '发布后不应残留 .ypm-part');
  }
});
