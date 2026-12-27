// QA P2-2 回归：手动 URL 导入的内置仓库同源副本带 custom 标记，内置模式不加载；旧 scripts.json 保持兼容。
import test from 'node:test';
import assert from 'node:assert/strict';

const files = new Map();
const settings = { sourceMode: 'auto', sourceName: '', fallback: 'true' };
globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-p2-builtin',
  platform: process.platform,
  t: (m) => String(m),
  setting: (name) => (Object.prototype.hasOwnProperty.call(settings, name) ? settings[name] : ''),
  storage: { get: () => undefined, set: () => {}, remove: () => {} },
  files: { readText: (name) => files.get(name) ?? '', write: (name, text) => files.set(name, text) },
  crypto: { md5: (t) => 'md5:' + String(t).length, aesEcbEncrypt: () => '00' },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};
const originalFetch = globalThis.fetch;

const {
  importFromUrl, clearScripts, builtinRepoIdOfScript, getLoadedSources, listBuiltinSourceRepos,
} = await import('../shared/luoxue.js');
const { setUrlDnsResolverForTest, resetUrlDnsResolverForTest } = await import('../shared/url-safety.js');

const BUILTIN_URL = 'https://raw.githubusercontent.com/hebijunge/musicfree-plugins/master/qa-manual.js';
const VALID_SOURCE = `/* @name qa-manual-copy */
(function () {
  var lx = globalThis.lx;
  lx.on('request', function () { return Promise.resolve('https://cdn.example.test/qa.flac'); });
  lx.send('inited', { status: true, sources: { wy: { name: 'qa', qualitys: ['320k'] } } });
})();`;

function streamResponse(text) {
  const bytes = new TextEncoder().encode(text);
  let sent = false;
  return {
    ok: true,
    status: 200,
    url: BUILTIN_URL,
    headers: new Map([['content-type', 'application/javascript']]),
    body: {
      getReader() {
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
          async cancel() {},
          releaseLock() {},
        };
      },
      async cancel() {},
    },
    async text() { return text; },
  };
}

test('P2-2 手动 importFromUrl 的内置仓库同源副本不归入 builtin:*，auto/manual 仍可用，旧条目兼容', async (t) => {
  t.after(() => {
    resetUrlDnsResolverForTest();
    globalThis.fetch = originalFetch;
    clearScripts();
  });
  assert.ok(listBuiltinSourceRepos().some((r) => r.id === 'hebijunge/musicfree-plugins'));

  // 显式 custom 标记会阻断 origin 回退；缺少 subscription 的旧条目仍按 origin 归类
  assert.equal(builtinRepoIdOfScript({ origin: BUILTIN_URL }), 'hebijunge/musicfree-plugins');
  assert.equal(builtinRepoIdOfScript({ origin: BUILTIN_URL, originKind: 'custom' }), '');
  assert.equal(builtinRepoIdOfScript({ origin: BUILTIN_URL, subscription: null }), '');

  setUrlDnsResolverForTest(async () => ['93.184.216.34']);
  globalThis.fetch = async () => streamResponse(VALID_SOURCE);
  settings.sourceMode = 'auto';
  const info = await importFromUrl('qa-manual-copy', BUILTIN_URL);
  assert.equal(info.name, 'qa-manual-copy');
  const saved = JSON.parse(files.get('luoxue/scripts.json'));
  const savedItem = saved.scripts.find((s) => s.name === 'qa-manual-copy');
  assert.ok(savedItem, '导入后应持久化');
  assert.equal(savedItem.originKind, 'custom');
  assert.equal(savedItem.origin, BUILTIN_URL);

  // 切换为播放器运行时（非控制台），才能验证 builtin 模式实际加载过滤；
  // 导入阶段保持 console 模式以避免触发播放器后台自动维护访问网络。
  globalThis.host.__console = false;

  // builtin 模式只加载真正的内置仓库条目（旧条目无 originKind 可回退 origin）
  const legacy = { name: 'legacy-builtin', source: VALID_SOURCE, origin: BUILTIN_URL };
  const currentSaved = JSON.parse(files.get('luoxue/scripts.json'));
  files.set('luoxue/scripts.json', JSON.stringify({ ...currentSaved, scripts: [...currentSaved.scripts, legacy], order: [...(currentSaved.order || []), 'legacy-builtin'] }));
  settings.sourceMode = 'builtin:hebijunge/musicfree-plugins';
  const builtinLoaded = await getLoadedSources();
  const builtinNames = builtinLoaded.map((s) => s.name);
  assert.ok(!builtinNames.includes('qa-manual-copy'), 'builtin 模式不得加载手动导入副本');
  assert.ok(builtinNames.includes('legacy-builtin'), '旧 scripts.json 条目保留 origin 回退兼容');

  // manual 模式仍可指定并加载手动副本
  settings.sourceMode = 'manual';
  settings.sourceName = 'qa-manual-copy';
  const manualLoaded = await getLoadedSources();
  assert.ok(manualLoaded.some((s) => s.name === 'qa-manual-copy'), 'manual 模式仍可使用手动导入副本');

  // auto 模式也可用
  settings.sourceMode = 'auto';
  settings.sourceName = '';
  const autoLoaded = await getLoadedSources();
  assert.ok(autoLoaded.some((s) => s.name === 'qa-manual-copy'), 'auto 模式仍可使用手动导入副本');
});
