import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

function rawRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve) => {
    const payload = body === null ? null : (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        ...(payload !== null ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', (error) => resolve({ status: 0, headers: {}, text: String(error), json: null }));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function mockProvider(source) {
  const host = source === 'netease' ? 'm10.music.126.net' : 'isure.stream.qqmusic.qq.com';
  return `export async function account() { return null; }\n`
    + `export function accounts_() { return []; }\n`
    + `export async function detail(id) { return { title: '测试歌曲' + id, artist: '测试歌手', duration: 180 }; }\n`
    + `export async function stream({ id, quality }) {\n`
    + `  if (String(id).startsWith('9')) return new Promise(() => {});\n`
    + `  if (quality === 'standard') {\n`
    + `    const e = new Error('此歌曲需要会员、单独购买，或当前地区无版权；不会以试听片段代替完整歌曲');\n`
    + `    e.code = 'unavailable';\n`
    + `    throw e;\n`
    + `  }\n`
    + `  return { url: 'https://${host}/RS02' + id + '.mp3', type: 'mp3', quality: 'high', bitRate: 320000 };\n`
    + `}\n`
    + `export async function search() { return { tracks: [], total: 0 }; }\n`
    + `export async function trackMenu() { return []; }\n`
    + `export async function menuAction() { return { type: 'toast', message: 'ok' }; }\n`;
}

function preparePlugin(tmpRoot) {
  const pluginDir = path.join(tmpRoot, 'plugin');
  mkdirSync(pluginDir, { recursive: true });
  for (const name of ['console', 'shared', 'providers', 'locales']) {
    cpSync(path.join(root, name), path.join(pluginDir, name), { recursive: true });
  }
  for (const name of ['plugin.json', 'index.js']) {
    cpSync(path.join(root, name), path.join(pluginDir, name));
  }
  writeFileSync(path.join(pluginDir, 'providers', 'netease', 'api.js'), mockProvider('netease'));
  writeFileSync(path.join(pluginDir, 'providers', 'qq', 'api.js'), mockProvider('qq'));
  return pluginDir;
}

async function startConsole(t, { downloadDir } = {}) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'ypm-dl-console-'));
  const dataDir = path.join(tmpRoot, 'data');
  const dlDir = downloadDir || path.join(tmpRoot, 'music');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(dlDir, { recursive: true });
  writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ downloadDir: dlDir }));
  const pluginDir = preparePlugin(tmpRoot);
  const port = 20000 + Math.floor(Math.random() * 30000);
  const child = spawn(process.execPath, [
    path.join(pluginDir, 'console', 'server.mjs'),
    '--plugin-dir', pluginDir,
    '--data-dir', dataDir,
  ], {
    cwd: tmpRoot,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  const deadline = Date.now() + 10000;
  while (!output.includes('管理控制台已启动')) {
    if (child.exitCode !== null) throw new Error('控制台提前退出：' + output);
    if (Date.now() > deadline) throw new Error('控制台启动超时：' + output);
    await new Promise((r) => setTimeout(r, 30));
  }
  t.after(async () => {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    }
    await new Promise((r) => setTimeout(r, 250));
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { port, dataDir, dlDir, tmpRoot, pluginDir };
}

function jsonHeaders(port, extra = {}) {
  const base = `http://127.0.0.1:${port}`;
  return {
    Host: `127.0.0.1:${port}`,
    Origin: base,
    Referer: base + '/',
    'Content-Type': 'application/json',
    ...extra,
  };
}

test('下载路由：Host/Origin/跨站/Content-Type/1MB 体上限防护', async (t) => {
  const srv = await startConsole(t);
  const base = `http://127.0.0.1:${srv.port}`;

  const badHost = await rawRequest(srv.port, { path: '/api/downloads', headers: { Host: 'evil.example' } });
  assert.equal(badHost.status, 403);
  const badOrigin = await rawRequest(srv.port, { path: '/api/download-dir', headers: { Host: `127.0.0.1:${srv.port}`, Origin: 'http://evil.example' } });
  assert.equal(badOrigin.status, 403);
  const crossSite = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download', headers: jsonHeaders(srv.port, { 'Sec-Fetch-Site': 'cross-site' }),
    body: { source: 'netease', trackId: '1' },
  });
  assert.equal(crossSite.status, 403);
  const plain = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download', headers: jsonHeaders(srv.port, { 'Content-Type': 'text/plain' }),
    body: JSON.stringify({ source: 'netease', trackId: '1' }),
  });
  assert.equal(plain.status, 415);
  const badReferer = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download/clear', headers: jsonHeaders(srv.port, { Referer: 'http://evil.example/x' }),
    body: {},
  });
  assert.equal(badReferer.status, 403);

  const huge = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download', headers: jsonHeaders(srv.port),
    body: { source: 'netease', trackId: '1', pad: 'x'.repeat(1024 * 1024 + 128) },
  });
  assert.equal(huge.status, 413);
  const after = await rawRequest(srv.port, { path: '/api/downloads', headers: { Host: `127.0.0.1:${srv.port}` } });
  assert.equal(after.status, 200);
  assert.equal(after.json.ok, true);
  assert.ok(Array.isArray(after.json.jobs));
  assert.equal(base, `http://127.0.0.1:${srv.port}`);
});

test('下载目录读取/校验/持久化，不覆盖其它设置', async (t) => {
  const srv = await startConsole(t);
  const headers = jsonHeaders(srv.port);
  const getDir = await rawRequest(srv.port, { path: '/api/download-dir', headers });
  assert.equal(getDir.status, 200);
  assert.equal(getDir.json.downloadDir, srv.dlDir);
  assert.ok(path.isAbsolute(getDir.json.defaultDir));
  assert.ok(getDir.json.defaultDir.endsWith(path.join('Music', 'YesPlayMusic')));

  for (const body of [
    { dir: 'relative/path' },
    { dir: '' },
    { dir: 123 },
    { dir: srv.dlDir, extra: 1 },
    { dir: srv.dlDir, downloadDir: srv.dlDir },
    {},
  ]) {
    const res = await rawRequest(srv.port, { method: 'POST', path: '/api/download-dir', headers, body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const badSettings = await rawRequest(srv.port, {
    method: 'POST', path: '/api/settings', headers, body: { downloadDir: 'not-absolute' },
  });
  assert.equal(badSettings.status, 400);
  const unknownSettings = await rawRequest(srv.port, {
    method: 'POST', path: '/api/settings', headers, body: { downloadDir: srv.dlDir, evil: 1 },
  });
  assert.equal(unknownSettings.status, 400);

  const newDir = path.join(srv.tmpRoot, 'new-music');
  const saved = await rawRequest(srv.port, { method: 'POST', path: '/api/download-dir', headers, body: { dir: newDir } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.downloadDir, path.resolve(newDir));
  const getAfter = await rawRequest(srv.port, { path: '/api/download-dir', headers });
  assert.equal(getAfter.json.downloadDir, path.resolve(newDir));
  const stored = JSON.parse(readFileSync(path.join(srv.dataDir, 'settings.json'), 'utf8'));
  assert.equal(stored.downloadDir, path.resolve(newDir));
  assert.equal(stored.quality, undefined, '不应写入未提供的设置');

  const settingsSave = await rawRequest(srv.port, {
    method: 'POST', path: '/api/settings', headers, body: { downloadDir: newDir, fallback: false },
  });
  assert.equal(settingsSave.status, 200);
  assert.equal(settingsSave.json.settings.fallback, false);
  assert.equal(settingsSave.json.settings.downloadDir, path.resolve(newDir));

  const unchanged = await rawRequest(srv.port, { method: 'POST', path: '/api/settings', headers, body: { fallback: true } });
  assert.equal(unchanged.status, 200);
  assert.equal(unchanged.json.settings.downloadDir, path.resolve(newDir));
});

test('下载任务创建/查询/取消/重试/清空与严格输入校验', async (t) => {
  const srv = await startConsole(t);
  const headers = jsonHeaders(srv.port);

  for (const body of [
    { source: 'shuimei', trackId: '1' },
    { source: 'netease', trackId: 'abc' },
    { source: 'qq', trackId: '../x' },
    { source: 'netease', trackId: '1', quality: 'ultra' },
    { source: 'netease', trackId: '1', dir: 'relative' },
    { source: 'netease', trackId: '1', dir: srv.dlDir },
    { source: 'netease', trackId: '1', evil: true },
    [],
  ]) {
    const res = await rawRequest(srv.port, { method: 'POST', path: '/api/download', headers, body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const badJson = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download', headers, body: '{bad json',
  });
  assert.equal(badJson.status, 400);

  const created = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download', headers, body: { source: 'netease', trackId: '999999' },
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.ok, true);
  assert.equal(created.json.duplicate, false);
  assert.ok(created.json.job && created.json.job.id);
  assert.equal(created.json.source, 'netease');
  assert.equal(created.json.trackId, '999999');
  const id = created.json.job.id;
  const dup = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download', headers, body: { source: 'netease', trackId: '999999' },
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
  assert.equal(dup.json.job.id, id);

  const listed = await rawRequest(srv.port, { path: '/api/downloads', headers });
  assert.equal(listed.status, 200);
  assert.ok(listed.json.jobs.some((j) => j.id === id));
  assert.equal(listed.json.downloadDir, srv.dlDir);

  const one = await rawRequest(srv.port, { path: '/api/download?id=' + encodeURIComponent(id), headers });
  assert.equal(one.status, 200);
  assert.equal(one.json.job.id, id);
  const onePath = await rawRequest(srv.port, { path: '/api/download/' + encodeURIComponent(id), headers });
  assert.equal(onePath.status, 200);
  assert.equal(onePath.json.job.id, id);
  const missingId = await rawRequest(srv.port, { path: '/api/download', headers });
  assert.equal(missingId.status, 400);
  const unknown = await rawRequest(srv.port, { path: '/api/download?id=nope', headers });
  assert.equal(unknown.status, 404);

  const pending = created;
  const pendingJob = await rawRequest(srv.port, { path: '/api/download/' + pending.json.job.id, headers });
  assert.ok(['queued', 'resolving'].includes(pendingJob.json.job.status));

  const badCancel = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download/cancel', headers, body: { id: '../evil' },
  });
  assert.equal(badCancel.status, 400);
  const unknownCancel = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download/cancel', headers, body: { id: 'doesnotexist' },
  });
  assert.equal(unknownCancel.status, 404);
  const cancelled = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download/cancel', headers, body: { id: pending.json.job.id },
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.job.status, 'cancelled');

  const cancelledPath = await rawRequest(srv.port, {
    method: 'POST', path: `/api/download/${pending.json.job.id}/cancel`, headers, body: {},
  });
  assert.equal(cancelledPath.status, 200);
  assert.equal(cancelledPath.json.job.status, 'cancelled');

  const retried = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download/retry', headers, body: { id: pending.json.job.id },
  });
  assert.equal(retried.status, 200);
  assert.ok(['queued', 'resolving'].includes(retried.json.job.status));
  await rawRequest(srv.port, {
    method: 'POST', path: '/api/download/cancel', headers, body: { id: pending.json.job.id },
  });

  // 试听地址会明确失败、不写文件，可再次重试后清空
  const trialJob = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download', headers, body: { source: 'netease', trackId: '1002' },
  });
  assert.equal(trialJob.status, 200);
  let finalJob = null;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const res = await rawRequest(srv.port, { path: '/api/download/' + trialJob.json.job.id, headers });
    finalJob = res.json.job;
    if (finalJob.status === 'failed' || finalJob.status === 'done') break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(finalJob && finalJob.status, 'failed');
  assert.equal(finalJob.reason, 'trial');
  const retryFailed = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download/retry', headers, body: { id: finalJob.id },
  });
  assert.equal(retryFailed.status, 200);
  const waitAgain = Date.now() + 4000;
  while (Date.now() < waitAgain) {
    const res = await rawRequest(srv.port, { path: '/api/download/' + finalJob.id, headers });
    if (res.json.job.status === 'failed' || res.json.job.status === 'cancelled') break;
    await new Promise((r) => setTimeout(r, 40));
  }

  const wrongMethod = await rawRequest(srv.port, { path: '/api/download/cancel', headers });
  assert.equal(wrongMethod.status, 405);
  const badClear = await rawRequest(srv.port, { method: 'POST', path: '/api/download/clear', headers, body: [] });
  assert.equal(badClear.status, 400);
  const unknownClear = await rawRequest(srv.port, { method: 'POST', path: '/api/download/clear', headers, body: { foo: 1 } });
  assert.equal(unknownClear.status, 400);
  assert.match(String(unknownClear.json && unknownClear.json.error), /未知请求字段/);
  const cleared = await rawRequest(srv.port, { method: 'POST', path: '/api/download/clear', headers, body: {} });
  assert.equal(cleared.status, 200);
  assert.ok(cleared.json.cleared >= 1);
  assert.equal(cleared.json.jobs.length, 0);

  const badDir = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download-dir', headers,
    body: { dir: path.join(srv.tmpRoot, 'x'.repeat(260)) },
  });
  assert.ok([400, 500].includes(badDir.status));
});


test('队列上限 50：第 51 个未完成任务返回 429 且不执行目录写探测', async (t) => {
  const srv = await startConsole(t);
  const headers = jsonHeaders(srv.port);
  for (let i = 0; i < 50; i += 1) {
    const res = await rawRequest(srv.port, {
      method: 'POST', path: '/api/download', headers, body: { source: 'netease', trackId: String(910000 + i) },
    });
    assert.equal(res.status, 200, 'create ' + i + ': ' + res.text);
  }
  const overflow = await rawRequest(srv.port, {
    method: 'POST', path: '/api/download', headers, body: { source: 'netease', trackId: '910050' },
  });
  assert.equal(overflow.status, 429);
  assert.match(overflow.json.error, /队列已满/);
  const state = await rawRequest(srv.port, { path: '/api/downloads', headers });
  assert.equal(state.status, 200);
  assert.equal(state.json.jobs.filter((j) => !['done', 'failed', 'cancelled'].includes(j.status)).length, 50);
});
