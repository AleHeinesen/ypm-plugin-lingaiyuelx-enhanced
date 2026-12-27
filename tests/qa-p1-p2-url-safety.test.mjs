// QA P2-1 回归：统一 URL 安全校验、DNS/重定向目标检查与流式 4MB 体积上限。
import test from 'node:test';
import assert from 'node:assert/strict';

const files = new Map();
globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-p2-url',
  platform: process.platform,
  t: (m) => String(m),
  setting: () => '',
  storage: { get: () => undefined, set: () => {}, remove: () => {} },
  files: { readText: (name) => files.get(name) ?? '', write: (name, text) => files.set(name, text) },
  crypto: { md5: (t) => 'md5:' + String(t).length, aesEcbEncrypt: () => '00' },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
const originalFetch = globalThis.fetch;

const {
  validateRemoteUrlStatic, validateRemoteUrl, downloadRemoteText,
  setUrlDnsResolverForTest, resetUrlDnsResolverForTest, isPrivateAddress,
} = await import('../shared/url-safety.js');
const luoxue = await import('../shared/luoxue.js');
const { normalizeCustomRepo } = await import('../console/sources.mjs');

const VALID_SOURCE = `/* @name qa-url-valid */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function () { return Promise.resolve('https://cdn.example.test/qa.flac'); });
  lx.send('inited', { status: true, sources: { wy: { name: 'qa', qualitys: ['320k'] } } });
})();`;

function streamResponse(chunks, { status = 200, headers = {}, url = '' } = {}) {
  let cancelled = false;
  let index = 0;
  let textCalls = 0;
  const normalizedHeaders = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: normalizedHeaders,
    body: {
      cancel() { cancelled = true; },
      getReader() {
        return {
          async read() {
            if (cancelled || index >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: chunks[index++] };
          },
          async cancel() { cancelled = true; },
          releaseLock() {},
        };
      },
    },
    async text() { textCalls++; return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8'); },
    get cancelled() { return cancelled; },
    get textCalls() { return textCalls; },
  };
}

const publicDns = async () => ['93.184.216.34'];

test('P2-1 URL 静态校验：仅 https，拒绝本机/私网/链路本地/保留地址与凭据', () => {
  assert.equal(validateRemoteUrlStatic('https://example.com/a.js').hostname, 'example.com');
  assert.equal(validateRemoteUrlStatic('https://[2606:4700:4700::1111]/a.js').hostname, '2606:4700:4700::1111');
  const bad = [
    'http://example.com/a.js', 'ftp://example.com/a.js', 'file:///etc/passwd',
    'https://user:pass@example.com/a.js', 'https://localhost/a.js', 'https://x.localhost/a.js',
    'https://127.0.0.1/a.js', 'https://10.1.2.3/a.js', 'https://172.16.0.1/a.js', 'https://192.168.1.1/a.js',
    'https://169.254.169.254/latest/meta-data', 'https://100.64.0.1/a.js', 'https://198.18.0.1/a.js',
    'https://[::1]/a.js', 'https://[fc00::1]/a.js', 'https://[fe80::1]/a.js',
    'https://[::ffff:127.0.0.1]/a.js', 'https://[64:ff9b::7f00:1]/a.js', 'https://[2001:db8::1]/a.js',
  ];
  for (const url of bad) {
    assert.throws(() => validateRemoteUrlStatic(url), (err) => err && err.code === 'UNSAFE_URL', url + ' 应被拒绝');
  }
  assert.equal(isPrivateAddress('127.0.0.1'), true);
  assert.equal(isPrivateAddress('93.184.216.34'), false);
  assert.equal(isPrivateAddress('2606:4700:4700::1111'), false);
});

test('P2-1 DNS 解析结果校验：任一解析地址为本机/私网即拒绝，失败 fail-closed', async () => {
  const ok = await validateRemoteUrl('https://safe.example/a.js', { resolveHost: async () => ['93.184.216.34', '2606:4700:4700::1111'] });
  assert.equal(ok.hostname, 'safe.example');
  await assert.rejects(
    validateRemoteUrl('https://rebind.example/a.js', { resolveHost: async () => ['93.184.216.34', '10.0.0.7'] }),
    (err) => err && err.code === 'UNSAFE_URL' && /内网|本机|保留/.test(err.message),
  );
  await assert.rejects(
    validateRemoteUrl('https://empty.example/a.js', { resolveHost: async () => [] }),
    (err) => err && err.code === 'UNSAFE_URL' && /解析失败/.test(err.message),
  );
  await assert.rejects(
    validateRemoteUrl('https://fail.example/a.js', { resolveHost: async () => { throw new Error('DNS down'); } }),
    /DNS down|解析/,
  );
});

test('P2-1 downloadRemoteText：流式体积上限即时中止，重定向逐跳校验目标', async () => {
  // 流式超限：不应调用 response.text()，应 cancel reader
  let overResp;
  await assert.rejects(
    downloadRemoteText('https://safe.example/big.js', {
      maxBytes: 8,
      resolveHost: publicDns,
      fetchImpl: async () => {
        overResp = streamResponse([new Uint8Array(6), new Uint8Array(6)]);
        return overResp;
      },
    }),
    /内容过大/,
  );
  assert.equal(overResp.cancelled, true, '超限应取消 reader');
  assert.equal(overResp.textCalls, 0, '流式下载不应调用 response.text()');

  // Content-Length 预检超限
  let lengthResp;
  await assert.rejects(
    downloadRemoteText('https://safe.example/length.js', {
      maxBytes: 16,
      resolveHost: publicDns,
      fetchImpl: async () => {
        lengthResp = streamResponse([], { headers: { 'content-length': '999' } });
        return lengthResp;
      },
    }),
    /内容过大/,
  );
  assert.equal(lengthResp.cancelled, true);

  // 重定向到私网：第二跳不应被请求
  const seen = [];
  await assert.rejects(
    downloadRemoteText('https://safe.example/redir.js', {
      resolveHost: publicDns,
      fetchImpl: async (url) => {
        seen.push(url);
        return streamResponse([], { status: 302, headers: { location: 'https://127.0.0.1/secret.js' } });
      },
    }),
    (err) => err && err.code === 'UNSAFE_URL',
  );
  assert.deepEqual(seen, ['https://safe.example/redir.js']);

  // 合法的公网重定向应跟随并返回最终地址
  const hops = [];
  const result = await downloadRemoteText('https://safe.example/a.js', {
    resolveHost: async (host) => (host === 'safe.example' ? ['93.184.216.34'] : ['2606:4700:4700::1111']),
    fetchImpl: async (url) => {
      hops.push(url);
      if (hops.length === 1) return streamResponse([], { status: 302, headers: { location: 'https://safe2.example/b.js' } });
      return streamResponse([new TextEncoder().encode('console.log(1);')], { url });
    },
  });
  assert.equal(result.finalUrl, 'https://safe2.example/b.js');
  assert.equal(result.text, 'console.log(1);');
  assert.equal(hops.length, 2);

  // 重定向循环/过多
  let loopCount = 0;
  await assert.rejects(
    downloadRemoteText('https://safe.example/loop.js', {
      maxRedirects: 2,
      resolveHost: publicDns,
      fetchImpl: async (url) => {
        loopCount++;
        return streamResponse([], { status: 302, headers: { location: 'https://safe.example/loop.js?x=' + loopCount } });
      },
    }),
    /重定向次数过多/,
  );

  // 最终 response.url 指向本机同样拒绝
  await assert.rejects(
    downloadRemoteText('https://safe.example/final.js', {
      resolveHost: publicDns,
      fetchImpl: async () => streamResponse([new TextEncoder().encode('ok')], { url: 'https://127.0.0.1/final.js' }),
    }),
    (err) => err && err.code === 'UNSAFE_URL',
  );

  // 无 getReader 的宿主必须拒绝，不能回退 response.text() 全量读取后判超限
  let noReaderTextCalls = 0;
  await assert.rejects(
    downloadRemoteText('https://safe.example/no-stream.js', {
      maxBytes: 8,
      resolveHost: publicDns,
      fetchImpl: async () => ({
        ok: true, status: 200, headers: new Map(), url: 'https://safe.example/no-stream.js',
        async text() { noReaderTextCalls++; return 'small'; },
      }),
    }),
    (err) => err && /不支持流式读取|无法保证下载体积上限/.test(err.message),
  );
  assert.equal(noReaderTextCalls, 0, '无流式读取时不得调用 response.text()');

  // DNS rebinding：请求后二次解析结果变为私网，应在读取响应体前拒绝
  let rebindLookups = 0;
  let rebindBodyRead = false;
  await assert.rejects(
    downloadRemoteText('https://rebind.example/rebound.js', {
      resolveHost: async () => {
        rebindLookups++;
        return rebindLookups === 1 ? ['93.184.216.34'] : ['10.0.0.7'];
      },
      fetchImpl: async () => {
        const resp = streamResponse([new TextEncoder().encode('ok')]);
        const originalGetReader = resp.body.getReader.bind(resp.body);
        resp.body.getReader = () => { rebindBodyRead = true; return originalGetReader(); };
        return resp;
      },
    }),
    (err) => err && err.code === 'UNSAFE_URL' && /解析到本机|内网|保留/.test(err.message),
  );
  assert.ok(rebindLookups >= 2, '请求后应二次解析 DNS 校验');
  assert.equal(rebindBodyRead, false, '二次校验失败时不得读取响应体');
});

test('P2-1 importFromUrl 与 console normalizeCustomRepo 复用安全校验', async (t) => {
  t.after(() => {
    resetUrlDnsResolverForTest();
    globalThis.fetch = originalFetch;
    luoxue.clearScripts();
  });
  const bytes = (text) => new TextEncoder().encode(text);

  // 协议、私网字面量、DNS 私网、超限
  await assert.rejects(luoxue.importFromUrl('qa-http', 'http://scripts.example.test/a.js'), (err) => err && err.code === 'setup' && /https/.test(err.message));
  await assert.rejects(luoxue.importFromUrl('qa-private', 'https://127.0.0.1/a.js'), (err) => err && err.code === 'setup' && /本机|内网|保留/.test(err.message));

  setUrlDnsResolverForTest(async () => ['10.0.0.5']);
  globalThis.fetch = async () => streamResponse([bytes(VALID_SOURCE)]);
  await assert.rejects(luoxue.importFromUrl('qa-dns-private', 'https://scripts.example.test/a.js'), (err) => err && err.code === 'setup' && /内网|本机|保留/.test(err.message));

  setUrlDnsResolverForTest(publicDns);
  let overTextCalls = 0;
  let overCancelled = false;
  globalThis.fetch = async () => {
    const resp = streamResponse([bytes('/* ' + 'x'.repeat(4 * 1024 * 1024 + 16) + ' */')]);
    const originalGetReader = resp.body.getReader.bind(resp.body);
    resp.body.getReader = () => {
      const reader = originalGetReader();
      const originalCancel = reader.cancel.bind(reader);
      reader.cancel = async () => { overCancelled = true; return originalCancel(); };
      return reader;
    };
    const originalText = resp.text;
    resp.text = async () => { overTextCalls++; return originalText(); };
    return resp;
  };
  await assert.rejects(luoxue.importFromUrl('qa-too-big', 'https://scripts.example.test/big.js'), (err) => err && err.code === 'failed' && /内容过大/.test(err.message));
  assert.equal(overCancelled, true);
  assert.equal(overTextCalls, 0);

  // 合法 https 脚本仍可导入
  globalThis.fetch = async () => streamResponse([bytes(VALID_SOURCE)]);
  const info = await luoxue.importFromUrl('qa-url-valid', 'https://scripts.example.test/valid.js');
  assert.equal(info.name, 'qa-url-valid');
  assert.ok(luoxue.listScripts().some((s) => s.name === 'qa-url-valid'));

  // 控制台自定义仓库/直链地址同样强制 https 与静态私网检查
  assert.throws(() => normalizeCustomRepo({ url: 'http://scripts.example.test/a.js' }), /https/);
  assert.throws(() => normalizeCustomRepo({ url: 'https://127.0.0.1/a.js' }), /https|本机|内网|保留/);
  const repo = normalizeCustomRepo({ url: 'https://github.com/hebijunge/musicfree-plugins' });
  assert.ok(repo && repo.id);
  const direct = normalizeCustomRepo({ url: 'https://scripts.example.test/custom.js' });
  assert.equal(direct.directUrl, 'https://scripts.example.test/custom.js');
});
