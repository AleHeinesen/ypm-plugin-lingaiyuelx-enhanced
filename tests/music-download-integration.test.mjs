// 下载功能集成：宿主右键菜单、9 个 locale 键一致、控制台 UI 静态约束。
// index.js 导入后会启动轮询定时器，测试结束需强制退出。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
let failed = false;

const warnings = [];
const storage = new Map();
const spawned = [];
let fetchMode = 'online';
const fetchLog = [];

globalThis.fetch = async (url, options = {}) => {
  const href = String(url);
  fetchLog.push({ url: href, options });
  if (href.endsWith('/api/status')) {
    if (fetchMode === 'offline') throw new Error('console offline');
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }
  if (href.endsWith('/api/download')) {
    if (fetchMode === 'error') {
      return { ok: false, status: 400, json: async () => ({ error: '仅支持网易云与 QQ 音乐' }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }
  if (href.endsWith('/api/provider')) return { ok: true, status: 200, json: async () => ({ activeProvider: 'netease' }) };
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
  platform: process.platform,
  t: (message) => message,
  setting: () => '',
  storage: {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
    remove: (key) => storage.delete(key),
  },
  files: {
    readText: () => '',
    write: () => {},
  },
  ui: { toast: () => {} },
  spawn: (script, args) => {
    spawned.push({ script, args });
    return { pid: 12345, kill() {} };
  },
};

const originalWarn = console.warn;
console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };

let trackMenu;
let menuAction;
try {
  ({ trackMenu, menuAction } = await import('../index.js'));
  await new Promise((resolve) => setTimeout(resolve, 30));
} catch (e) {
  console.error('导入 index.js 失败：', e);
  process.exit(1);
}
warnings.length = 0;

async function runCase(name, fn) {
  test(name, async () => {
    try {
      warnings.length = 0;
      fetchLog.length = 0;
      await fn();
    } catch (e) {
      failed = true;
      throw e;
    }
  });
}

await runCase('trackMenu 仅为有效网易云/QQ 曲目添加下载歌曲', () => {
  const menuItems = (track) => {
    const result = trackMenu({ track });
    return (Array.isArray(result) ? result : (result?.items || [])).map((item) => item.id);
  };
  assert.ok(menuItems({ id: 'netease:123456' }).includes('download-song'));
  assert.ok(menuItems({ id: 'netease:' + '1'.repeat(32) }).includes('download-song'));
  assert.ok(!menuItems({ id: 'netease:' + '1'.repeat(33) }).includes('download-song'), '超长网易云 ID 不应展示下载菜单');
  assert.ok(menuItems({ id: 'qq:abc_123-XYZ' }).includes('download-song'));
  assert.ok(!menuItems({ id: 'kugou:123456' }).includes('download-song'));
  assert.ok(!menuItems({ id: 'netease:abc' }).includes('download-song'));
  assert.ok(!menuItems({ id: 'qq:bad id' }).includes('download-song'));
  assert.ok(!menuItems({}).includes('download-song'));
});

await runCase('menuAction 下载：校验来源、POST 到控制台并返回 toast', async () => {
  fetchMode = 'online';
  const bad = await menuAction({ id: 'download-song', track: { id: 'kugou:123' } });
  assert.equal(bad.toast, '仅支持下载网易云与 QQ 音乐歌曲');
  assert.equal(fetchLog.filter((x) => x.url.endsWith('/api/download')).length, 0);

  const ok = await menuAction({ id: 'download-song', track: { id: 'qq:abc123' } });
  assert.equal(ok.toast, '已加入下载队列，请在控制台查看进度');
  const post = fetchLog.find((x) => x.url.endsWith('/api/download') && x.options && x.options.method === 'POST');
  assert.ok(post, '应 POST /api/download');
  assert.equal(post.url, 'http://127.0.0.1:47800/api/download');
  assert.deepEqual(JSON.parse(post.options.body), { source: 'qq', trackId: 'abc123' });
  assert.equal(post.options.headers['Content-Type'], 'application/json');

  fetchMode = 'error';
  const failedResult = await menuAction({ id: 'download-song', track: { id: 'netease:123' } });
  assert.equal(failedResult.toast, '仅支持网易云与 QQ 音乐');
  fetchMode = 'online';
});

await runCase('控制台离线：尝试拉起并给出 Node.js / 允许运行本机程序指引', async () => {
  fetchMode = 'offline';
  spawned.length = 0;
  const result = await menuAction({ id: 'download-song', track: { id: 'netease:123' } });
  assert.match(result.toast, /控制台未运行/);
  assert.match(result.toast, /Node\.js 18\+/);
  assert.match(result.toast, /允许运行本机程序/);
  assert.match(result.toast, /http:\/\/127\.0\.0\.1:47800/);
  assert.ok(spawned.length >= 1, '应尝试通过 host.spawn 拉起控制台');
  fetchMode = 'online';
});

test('9 个 locale 键集合一致且包含下载所需文案', () => {
  const dir = path.join(root, 'locales');
  const files = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  assert.equal(files.length, 9);
  const maps = files.map((name) => JSON.parse(readFileSync(path.join(dir, name), 'utf8')));
  const baseKeys = Object.keys(maps[0]).sort();
  assert.equal(baseKeys.length, 321, '9 个 locale 应保留 PR #35 的 312 个 key 并追加 7 个下载 key 与 2 个音频探测 key');
  for (const [index, map] of maps.entries()) {
    assert.deepEqual(Object.keys(map).sort(), baseKeys, files[index] + ' 键集合应与 ' + files[0] + ' 一致');
  }
  const required = [
    '下载歌曲',
    '已加入下载队列，请在控制台查看进度',
    '仅支持下载网易云与 QQ 音乐歌曲',
    '控制台未运行，请确认已安装 Node.js 18+，并在插件菜单开启「允许运行本机程序」，然后重新加载插件；也可手动访问 {url}',
    '加入下载队列失败',
    '请先登录网易云音乐后再下载',
    '请先登录 QQ 音乐后再下载',
  ];
  for (const [index, map] of maps.entries()) {
    for (const key of required) assert.ok(Object.hasOwn(map, key), files[index] + ' 缺少 ' + key);
  }
});

test('控制台 UI 含音乐下载面板、操作接口与合规提示', () => {
  const html = readFileSync(path.join(root, 'console', 'index.html'), 'utf8');
  assert.ok(html.includes('data-page="downloads"'));
  assert.ok(html.includes('音乐下载'));
  assert.ok(html.includes('仅用于下载你拥有合法权利或平台已授权的内容；VIP/付费/试听曲目不会绕过限制，请勿传播或用于商业用途'));
  for (const apiPath of ['/api/downloads', '/api/download-dir', '/api/download/cancel', '/api/download/retry', '/api/download/clear']) {
    assert.ok(html.includes(apiPath), 'UI 应调用 ' + apiPath);
  }
  assert.ok(html.includes('download-dir-input'));
  assert.ok(html.includes('downloads-list'));
  assert.ok(html.includes('.ypm-part'));
  assert.ok(html.includes('下载前需先登录对应平台账号'));
});

after(() => {
  console.warn = originalWarn;
  setImmediate(() => process.exit(failed ? 1 : 0));
});
