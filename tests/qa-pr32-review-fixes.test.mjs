// PR #32 评审回归：探针日志真实写入路径脱敏、URL 流式/DSN 重绑定加固、空 body 状态变更强制 JSON Content-Type。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { downloadRemoteText } from '../shared/url-safety.js';

const root = path.resolve(import.meta.dirname, '..');

function rawRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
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
        finish({ status: res.statusCode, text, json });
      });
    });
    req.on('error', (err) => finish({ status: 0, error: err, text: '', json: null }));
    if (body != null) req.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    else req.end();
  });
}

async function startConsole() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'lx-pr32-console-'));
  const logDir = mkdtempSync(path.join(tmpdir(), 'lx-pr32-probe-'));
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
  return { port, cleanup };
}

test('PR32 P1 评审回归：真实 console.warn/log 带时间戳写入探针日志时完整脱敏', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lx-pr32-log-'));
  try {
    const probeLog = path.join(dir, 'probe.log');
    const moduleUrl = pathToFileURL(path.join(root, 'console', 'probe-log.mjs')).href;
    const script = `import { createProbeLogger } from ${JSON.stringify(moduleUrl)};
const { log } = createProbeLogger(process.env.YPM_PROBE_LOG);
console.warn('Authorization: Bearer SECRET_BEARER_XYZ');
console.warn('Cookie: MUSIC_U=SECRET_MUSIC; __csrf=SECRET_CSRF; qqmusic_key=SECRET_QKEY');
console.warn('Set-Cookie: sid=SECRET_SID; Path=/; HttpOnly');
console.log('raw MUSIC_U=SECRET_RAW_MUSIC; __csrf=SECRET_RAW_CSRF; skey=SECRET_SKEY; p_skey=SECRET_PSKEY; uin=SECRET_UIN; psrf_qqunionid=SECRET_UNION; wxuin=SECRET_WXUIN');
log('普通诊断：播放成功 Authorization: Bearer SECRET_LOG_BEARER');
`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, YPM_PROBE_LOG: probeLog },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const text = readFileSync(probeLog, 'utf8');
    assert.match(text, /^\d{2}:\d{2}:\d{2} \[warn\] /m, '写入行应保留时间戳与级别');
    for (const secret of [
      'SECRET_BEARER_XYZ', 'SECRET_MUSIC', 'SECRET_CSRF', 'SECRET_QKEY', 'SECRET_SID',
      'SECRET_RAW_MUSIC', 'SECRET_RAW_CSRF', 'SECRET_SKEY', 'SECRET_PSKEY', 'SECRET_UIN',
      'SECRET_UNION', 'SECRET_WXUIN', 'SECRET_LOG_BEARER',
    ]) {
      assert.ok(!text.includes(secret), '探针日志不得泄漏 ' + secret);
    }
    assert.ok(text.includes('普通诊断：播放成功'), '非敏感诊断文本应保留');
    assert.ok(text.includes('[REDACTED]'), '应出现脱敏占位符');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR32 P2-1 评审回归：无 getReader 拒绝下载，请求后二次 DNS 校验拦截重绑定', async () => {
  const publicDns = async () => ['93.184.216.34'];

  let textCalls = 0;
  await assert.rejects(
    downloadRemoteText('https://safe.example/no-reader.js', {
      maxBytes: 8,
      resolveHost: publicDns,
      fetchImpl: async () => ({
        ok: true, status: 200, headers: new Map(), url: 'https://safe.example/no-reader.js',
        async text() { textCalls++; return 'small'; },
      }),
    }),
    (err) => err && (err.code === 'UNSUPPORTED_STREAM' || /不支持流式读取|无法保证下载体积上限/.test(err.message)),
  );
  assert.equal(textCalls, 0, '无 getReader 时不得回退 response.text()');

  let lookups = 0;
  let bodyRead = false;
  const streamBody = {
    getReader() {
      let done = false;
      return {
        async read() {
          if (done) return { done: true, value: undefined };
          done = true;
          return { done: false, value: new TextEncoder().encode('ok') };
        },
        async cancel() {},
        releaseLock() {},
      };
    },
    async cancel() {},
  };
  await assert.rejects(
    downloadRemoteText('https://rebind.example/rebound.js', {
      resolveHost: async () => {
        lookups++;
        return lookups === 1 ? ['93.184.216.34'] : ['10.0.0.7'];
      },
      fetchImpl: async () => {
        const originalGetReader = streamBody.getReader.bind(streamBody);
        const resp = {
          ok: true, status: 200, headers: new Map(), url: 'https://rebind.example/rebound.js',
          body: {
            getReader() { bodyRead = true; return originalGetReader(); },
            async cancel() {},
          },
        };
        return resp;
      },
    }),
    (err) => err && err.code === 'UNSAFE_URL' && /解析到本机|内网|保留/.test(err.message),
  );
  assert.ok(lookups >= 2, '请求完成前后至少校验两次 DNS');
  assert.equal(bodyRead, false, '二次解析为私网时不得读取响应体');
});

test('PR32 P2-2 评审回归：空 body 的 POST/PATCH 无 JSON Content-Type 一律 415', { timeout: 30000 }, async (t) => {
  const srv = await startConsole();
  t.after(srv.cleanup);
  const host = '127.0.0.1:' + srv.port;
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const noType = await rawRequest(srv.port, { method, path: '/api/settings', headers: { Host: host } });
    assert.equal(noType.status, 415, `${method} 空 body 缺少 Content-Type 应 415`);
    const textPlain = await rawRequest(srv.port, { method, path: '/api/settings', headers: { Host: host, 'Content-Type': 'text/plain' } });
    assert.equal(textPlain.status, 415, `${method} 空 body text/plain 应 415`);
  }
  const ok = await rawRequest(srv.port, {
    method: 'POST', path: '/api/settings',
    headers: { Host: host, 'Content-Type': 'application/json; charset=utf-8' },
  });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json && ok.json.ok, true);
});
