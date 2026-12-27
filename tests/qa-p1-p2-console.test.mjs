// QA P1-2/P2-4 回归：控制台本地 HTTP 防护、设置白名单、请求体上限与探针日志脱敏/轮转。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { redactSensitiveText, createProbeLogWriter, appendBoundedLogLine } from '../console/probe-log.mjs';

const root = path.resolve(import.meta.dirname, '..');

function rawRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null, chunkedChunks = null } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* not json */ }
        finish({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', (err) => finish({ status: 0, error: err, text: '', json: null }));
    if (Array.isArray(chunkedChunks)) {
      for (const chunk of chunkedChunks) req.write(chunk);
      req.end();
    } else if (body != null) {
      req.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    } else {
      req.end();
    }
  });
}

async function startConsole() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'lx-p1p2-console-'));
  const logDir = mkdtempSync(path.join(tmpdir(), 'lx-p1p2-probe-'));
  const probeLog = path.join(logDir, 'probe.log');
  const port = 20000 + Math.floor(Math.random() * 30000);
  const child = spawn(process.execPath, [
    path.join(root, 'console', 'server.mjs'),
    '--plugin-dir', root,
    '--data-dir', dataDir,
  ], {
    env: { ...process.env, PORT: String(port), YPM_PROBE_LOG: probeLog },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let exited = false;
  const exitPromise = new Promise((resolve) => {
    child.on('exit', () => { exited = true; resolve(); });
  });
  const cleanup = async () => {
    if (!exited) {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      if (process.platform === 'win32') {
        try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) { /* ignore */ }
      }
      await Promise.race([exitPromise, new Promise((resolve) => setTimeout(resolve, 500))]);
    }
    try { rmSync(dataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    try { rmSync(logDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  };
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('控制台启动超时：' + output.slice(0, 500))), 8000);
    const onData = (chunk) => {
      output += chunk.toString();
      if (output.includes('管理控制台已启动')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
  return { port, base: 'http://127.0.0.1:' + port, dataDir, probeLog, cleanup };
}

test('P1-2 控制台 HTTP：Host/Origin/Referer/Sec-Fetch-Site、Content-Type、body 上限与 settings 白名单', { timeout: 30000 }, async (t) => {
  const srv = await startConsole();
  t.after(srv.cleanup);
  const { port, dataDir, probeLog } = srv;
  const settingsFile = path.join(dataDir, 'settings.json');
  const readSettings = () => JSON.parse(readFileSync(settingsFile, 'utf8'));
  const jsonHeaders = { 'Content-Type': 'application/json; charset=utf-8' };

  // 合法 Host + Origin + Referer + JSON：保存设置成功
  const okRes = await rawRequest(port, {
    method: 'POST', path: '/api/settings',
    headers: {
      Host: '127.0.0.1:' + port,
      Origin: 'http://127.0.0.1:' + port,
      Referer: 'http://127.0.0.1:' + port + '/settings',
      ...jsonHeaders,
    },
    body: { fallback: 'false', hideLyricTranslation: true, sourceName: 'qa-source', quality: 'lossless' },
  });
  assert.equal(okRes.status, 200, okRes.text);
  assert.equal(okRes.json.ok, true);
  assert.equal(readSettings().fallback, 'false');
  assert.equal(readSettings().hideLyricTranslation, true);
  assert.equal(readSettings().sourceName, 'qa-source');

  // localhost Host/Origin 同样合法；空 body 状态变更也必须带 JSON Content-Type
  const localhostRes = await rawRequest(port, {
    method: 'GET', path: '/api/status',
    headers: { Host: 'localhost:' + port, Origin: 'http://localhost:' + port },
  });
  assert.equal(localhostRes.status, 200, localhostRes.text);
  const emptyNoTypeRes = await rawRequest(port, { method: 'POST', path: '/api/settings', headers: { Host: '127.0.0.1:' + port } });
  assert.equal(emptyNoTypeRes.status, 415, '空 body POST 缺少 Content-Type 应 415');
  const emptyTextRes = await rawRequest(port, { method: 'POST', path: '/api/settings', headers: { Host: '127.0.0.1:' + port, 'Content-Type': 'text/plain' } });
  assert.equal(emptyTextRes.status, 415, '空 body text/plain POST 应 415');
  const emptyJsonRes = await rawRequest(port, { method: 'POST', path: '/api/settings', headers: { Host: '127.0.0.1:' + port, 'Content-Type': 'application/json' } });
  assert.equal(emptyJsonRes.status, 200, emptyJsonRes.text);
  assert.equal(readSettings().fallback, 'false', '被拒绝的空 body POST 不得修改设置');

  // 非法 Host / Origin / Referer / 跨站 Sec-Fetch-Site 全部 403
  for (const [label, headers] of [
    ['非法 Host', { Host: 'evil.example:' + port }],
    ['非法 Origin', { Host: '127.0.0.1:' + port, Origin: 'http://evil.example' }],
    ['null Origin', { Host: '127.0.0.1:' + port, Origin: 'null' }],
    ['非法 Referer', { Host: '127.0.0.1:' + port, Referer: 'http://evil.example/attack' }],
    ['跨站 Sec-Fetch-Site', { Host: '127.0.0.1:' + port, 'Sec-Fetch-Site': 'cross-site' }],
  ]) {
    const res = await rawRequest(port, { method: 'POST', path: '/api/settings', headers: { ...headers, ...jsonHeaders }, body: { fallback: 'true' } });
    assert.equal(res.status, 403, label + ' 应返回 403');
  }
  assert.equal(readSettings().fallback, 'false', '被拒绝的跨站请求不得修改设置');

  // text/plain 状态变更拒绝（415），不产生 CSRF 效果
  const csrfSettings = await rawRequest(port, {
    method: 'POST', path: '/api/settings',
    headers: { Host: '127.0.0.1:' + port, 'Content-Type': 'text/plain' },
    body: JSON.stringify({ fallback: 'true' }),
  });
  assert.equal(csrfSettings.status, 415, csrfSettings.text);
  assert.equal(readSettings().fallback, 'false');
  const csrfRemove = await rawRequest(port, {
    method: 'POST', path: '/api/sources/remove',
    headers: { Host: '127.0.0.1:' + port, 'Content-Type': 'text/plain' },
    body: JSON.stringify({ name: 'any' }),
  });
  assert.equal(csrfRemove.status, 415, csrfRemove.text);

  // 非法 JSON / 数组 / 未知字段 / 非法类型 400
  for (const [label, body, code] of [
    ['非法 JSON', '{bad json', 400],
    ['数组 body', '[]', 400],
    ['未知字段', JSON.stringify({ evilField: 1 }), 400],
    ['非法枚举', JSON.stringify({ sourceMode: 'auto;process' }), 400],
    ['非法布尔', JSON.stringify({ fallback: 'yes' }), 400],
    ['非法 sourceName 类型', JSON.stringify({ sourceName: 123 }), 400],
  ]) {
    const res = await rawRequest(port, {
      method: 'POST', path: '/api/settings',
      headers: { Host: '127.0.0.1:' + port, 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(res.status, code, label + ' 状态码：' + res.text);
  }
  assert.equal(readSettings().fallback, 'false', '非法 settings 不得覆盖现有设置');

  // 超大 body：Content-Length 与流式 chunked 均应 413，且服务保持可用
  const bigBody = JSON.stringify({ sourceName: 'x'.repeat(1024 * 1024 + 64) });
  const bigRes = await rawRequest(port, {
    method: 'POST', path: '/api/settings',
    headers: { Host: '127.0.0.1:' + port, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(bigBody)) },
    body: bigBody,
  });
  assert.equal(bigRes.status, 413, 'Content-Length 超限应 413');
  const chunk = Buffer.alloc(128 * 1024, 0x61);
  const chunkedRes = await rawRequest(port, {
    method: 'POST', path: '/api/settings',
    headers: { Host: '127.0.0.1:' + port, 'Content-Type': 'application/json' },
    chunkedChunks: [chunk, chunk, chunk, chunk, chunk, chunk, chunk, chunk, chunk],
  });
  assert.equal(chunkedRes.status, 413, '流式 body 超限应 413');
  const afterRes = await rawRequest(port, { method: 'GET', path: '/api/status', headers: { Host: '127.0.0.1:' + port } });
  assert.equal(afterRes.status, 200, '413 后控制台仍应正常响应');
  assert.ok(existsSync(probeLog), 'YPM_PROBE_LOG 注入路径应写入探针日志');
  assert.ok(statSync(probeLog).size <= 2 * 1024 * 1024, '探针日志应有界');
});

test('P2-4 探针日志脱敏与轮转：敏感字段隐藏、保留诊断信息、超过上限保留最新', () => {
  const jsonLine = JSON.stringify({
    song: '晴天', cookie: 'MUSIC_U=SECRET_COOKIE', token: 'SECRET_TOKEN',
    vkey: 'SECRET_VKEY', guid: 'SECRET_GUID', sign: 'SECRET_SIGN',
    encryptUin: 'SECRET_UIN', password: 'SECRET_PASSWORD', secret: 'SECRET_VALUE',
  });
  const redactedJson = redactSensitiveText('probe ' + jsonLine);
  for (const secret of ['SECRET_COOKIE', 'SECRET_TOKEN', 'SECRET_VKEY', 'SECRET_GUID', 'SECRET_SIGN', 'SECRET_UIN', 'SECRET_PASSWORD', 'SECRET_VALUE']) {
    assert.ok(!redactedJson.includes(secret), '不应泄漏 ' + secret);
  }
  assert.ok(redactedJson.includes('晴天'), '普通诊断字段应保留');
  assert.ok(redactedJson.includes('[REDACTED]'));

  const query = redactSensitiveText('GET https://api.example/x?song=keep&cookie=abc&token=def&vkey=ghi&guid=jkl&sign=mno&encryptUin=pqr&password=stu&secret=vwx');
  for (const secret of ['abc', 'def', 'ghi', 'jkl', 'mno', 'pqr', 'stu', 'vwx']) {
    assert.ok(!new RegExp('=' + secret + '(?:&|$)').test(query), 'query 参数不应泄漏 ' + secret);
  }
  assert.ok(query.includes('song=keep'));
  const headers = redactSensitiveText('Cookie: MUSIC_U=abc; __csrf=def\nAuthorization: Bearer xyz\nSet-Cookie: sid=123\n状态：播放失败');
  assert.ok(!/\babc\b|\bdef\b|\bxyz\b|\b123\b/.test(headers), 'Header 凭据应整体隐藏');
  assert.ok(headers.includes('状态：播放失败'));

  // 带时间戳前缀的真实写入形态：Authorization/Cookie/Set-Cookie 整行隐藏，raw cookie 键值也隐藏
  const timestamped = redactSensitiveText([
    '12:00:00 [warn] Authorization: Bearer SECRET_BEARER',
    '12:00:00 [warn] Cookie: MUSIC_U=SECRET_MUSIC; __csrf=SECRET_CSRF; qqmusic_key=SECRET_QKEY',
    '12:00:00 [warn] Set-Cookie: sid=SECRET_SID; Path=/; HttpOnly',
    '12:00:00 [warn] 诊断 raw MUSIC_U=SECRET_RAW_MUSIC; __csrf=SECRET_RAW_CSRF; qqmusic_key=SECRET_RAW_QKEY; uin=SECRET_RAW_UIN; skey=SECRET_RAW_SKEY; p_skey=SECRET_RAW_PSKEY; psrf_qqunionid=SECRET_RAW_UNION; wxuin=SECRET_RAW_WXUIN',
    '12:00:00 [warn] token: Bearer SECRET_SCHEME_TOKEN',
  ].join('\n'));
  for (const secret of [
    'SECRET_BEARER', 'SECRET_MUSIC', 'SECRET_CSRF', 'SECRET_QKEY', 'SECRET_SID',
    'SECRET_RAW_MUSIC', 'SECRET_RAW_CSRF', 'SECRET_RAW_QKEY', 'SECRET_RAW_UIN', 'SECRET_RAW_SKEY',
    'SECRET_RAW_PSKEY', 'SECRET_RAW_UNION', 'SECRET_RAW_WXUIN', 'SECRET_SCHEME_TOKEN',
  ]) {
    assert.ok(!timestamped.includes(secret), '带时间戳日志不应泄漏 ' + secret);
  }
  assert.ok(timestamped.includes('诊断 raw'), '非敏感文本应保留');

  const dir = mkdtempSync(path.join(tmpdir(), 'lx-p1p2-log-'));
  try {
    const file = path.join(dir, 'probe.log');
    const write = createProbeLogWriter(file, { maxBytes: 220 });
    for (let i = 0; i < 12; i++) {
      write(`line-${i} token=SECRET_${i} payload=${'p'.repeat(50)}\n`);
    }
    const active = readFileSync(file, 'utf8');
    const rotated = readFileSync(file + '.1', 'utf8');
    assert.ok(statSync(file).size <= 220, '当前日志不超过上限');
    assert.ok(statSync(file + '.1').size <= 220, '轮转日志不超过上限');
    assert.ok(active.includes('line-11'), '当前日志保留最新记录');
    assert.ok(rotated.includes('line-'), '轮转文件保留上一段记录');
    assert.ok(!active.includes('SECRET_') && !rotated.includes('SECRET_'), '落盘内容必须已脱敏');

    const hugeFile = path.join(dir, 'huge.log');
    appendBoundedLogLine(hugeFile, 'huge ' + 'x'.repeat(2000), { maxBytes: 120 });
    assert.ok(statSync(hugeFile).size <= 120, '单行超限会被截断到上限');
    const huge = readFileSync(hugeFile, 'utf8');
    assert.ok(huge.includes('x'), '保留诊断内容');

    // 真实 console.warn/log（带时间戳）写入 YPM_PROBE_LOG 的集成回归
    const probeLog = path.join(dir, 'ypm-probe-integration.log');
    const moduleUrl = pathToFileURL(path.join(root, 'console', 'probe-log.mjs')).href;
    const script = `import { createProbeLogger } from ${JSON.stringify(moduleUrl)};
const { log } = createProbeLogger(process.env.YPM_PROBE_LOG);
console.warn('Authorization: Bearer SECRET_BEARER');
console.warn('Cookie: MUSIC_U=SECRET_HEADER_COOKIE; __csrf=SECRET_HEADER_CSRF');
console.warn('Set-Cookie: sid=SECRET_HEADER_SID; Path=/; HttpOnly');
console.log('raw MUSIC_U=SECRET_RAW1; __csrf=SECRET_RAW2; qqmusic_key=SECRET_RAW3; uin=SECRET_RAW4; skey=SECRET_RAW5; p_skey=SECRET_RAW6; psrf_qqunionid=SECRET_RAW7; wxuin=SECRET_RAW8');
log('状态：保留普通诊断 Authorization: Bearer SECRET_LOG_BEARER; Cookie: MUSIC_U=SECRET_LOG_COOKIE; __csrf=SECRET_LOG_CSRF');
`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, YPM_PROBE_LOG: probeLog },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const integrated = readFileSync(probeLog, 'utf8');
    assert.match(integrated, /^\d{2}:\d{2}:\d{2} \[warn\] /m, '日志应带真实时间戳与级别');
    for (const secret of [
      'SECRET_BEARER', 'SECRET_HEADER_COOKIE', 'SECRET_HEADER_CSRF', 'SECRET_HEADER_SID',
      'SECRET_RAW1', 'SECRET_RAW2', 'SECRET_RAW3', 'SECRET_RAW4', 'SECRET_RAW5', 'SECRET_RAW6', 'SECRET_RAW7', 'SECRET_RAW8',
      'SECRET_LOG_BEARER', 'SECRET_LOG_COOKIE', 'SECRET_LOG_CSRF',
    ]) {
      assert.ok(!integrated.includes(secret), '真实探针日志不应泄漏 ' + secret);
    }
    assert.ok(integrated.includes('状态：保留普通诊断'), '非敏感诊断文本应保留');
    assert.ok(integrated.includes('[REDACTED]'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
