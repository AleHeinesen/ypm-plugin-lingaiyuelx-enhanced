// 社区改动第二轮吸纳回归测试（项 1）：网易云登录态竞态
// api() Set-Cookie 写回保护 / account() 期间切号不误杀 / signIn() 扫码 cookie 链
// 运行：node --test tests/community-absorb-r2-login.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { credGet, credSet } from '../shared/credential-store.js';
import * as accounts from '../shared/accounts.js';
import { api, session, verify } from '../providers/netease/client.js';
import { account, signIn } from '../providers/netease/api.js';

const storage = new Map();
const files = new Map();
const prompts = [];

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin-r2',
  platform: process.platform,
  t: (message) => String(message),
  setting: () => '',
  storage: {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
    remove: (key) => storage.delete(key),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, text),
  },
  crypto: {
    md5: (text) => 'md5:' + String(text).length,
    aesEcbEncrypt: (_key, text) => Buffer.from(text, 'utf8').toString('base64url'),
  },
  ui: { toast: () => {} },
  signInPrompt: (value) => prompts.push(value),
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

function jsonResponse(body, setCookies = []) {
  return {
    ok: true,
    status: 200,
    headers: { getSetCookie: () => setCookies.slice(), forEach: () => {} },
    json: async () => body,
  };
}

let handler = async () => jsonResponse({ code: 200 });
let lastCall = null;

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  if (u.includes('y.qq.com')) {
    let body = {};
    try { body = JSON.parse(options.body || '{}'); } catch (_) { /* ignore */ }
    const call = { url: u, path: 'qq:' + (body.req_0?.method || ''), data: body, headers: options.headers || {} };
    lastCall = call;
    return handler(call);
  }
  const params = new URLSearchParams(options.body || '').get('params') || '';
  let path = '';
  let data = {};
  try {
    const decoded = Buffer.from(params, 'base64url').toString('utf8');
    const parts = decoded.split('-36cd479b6b5-');
    path = parts[0].replace(/^\/eapi\//, '/api/');
    data = JSON.parse(parts[1] || '{}');
  } catch (_) { /* 非 eapi 请求 */ }
  const call = { url: String(url), path, data, headers: options.headers || {} };
  lastCall = call;
  return handler(call);
};

function reset() {
  storage.clear();
  files.clear();
  prompts.length = 0;
  lastCall = null;
  handler = async () => jsonResponse({ code: 200 });
  files.set('credentials.json', JSON.stringify({ 'p:netease:sessionEpoch': 1 }));
}

function seedSession(cookies, accountInfo = null, epoch = 1) {
  const state = { 'p:netease:sessionEpoch': epoch, 'p:netease:cookies': cookies };
  if (accountInfo) state['p:netease:account'] = accountInfo;
  files.set('credentials.json', JSON.stringify(state));
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// ---------- 项 1a：api() Set-Cookie 写回保护 ----------

test('api(): in-flight 期间同账号会话被更新时，迟到 Set-Cookie 不覆盖当前会话', async () => {
  reset();
  seedSession({ MUSIC_U: 'old-token', __csrf: 'old-csrf' });
  const gate = deferred();
  handler = async () => gate.promise;
  const pending = api('/api/test', {}, { withCookies: true });
  // 发出时携带旧会话，挂起期间同账号 verify 更新了 cookie（epoch 不变）
  assert.equal(lastCall.data.header.MUSIC_U, 'old-token');
  credSet('p:netease:cookies', { MUSIC_U: 'new-token', __csrf: 'new-csrf' });
  gate.resolve(jsonResponse({ code: 200, ok: 1 }, ['MUSIC_U=stale-token; Path=/', 'NMTID=late; Path=/']));
  const result = await pending;
  const current = session();
  assert.equal(current.MUSIC_U, 'new-token');
  assert.equal(current.__csrf, 'new-csrf');
  assert.equal(current.NMTID, undefined);
  // withCookies 仍按本轮响应返回快照合并结果
  assert.equal(result.cookies.MUSIC_U, 'stale-token');
  assert.equal(result.cookies.NMTID, 'late');
});

test('api(): in-flight 期间 epoch 变化时不写回 Set-Cookie', async () => {
  reset();
  seedSession({ MUSIC_U: 'token-a', __csrf: 'csrf-a' }, { id: '1' }, 1);
  const gate = deferred();
  handler = async () => gate.promise;
  const pending = api('/api/test', {});
  credSet('p:netease:sessionEpoch', 2);
  credSet('p:netease:cookies', { MUSIC_U: 'token-b', __csrf: 'csrf-b' });
  gate.resolve(jsonResponse({ code: 200 }, ['NMTID=late; Path=/']));
  await pending;
  const current = session();
  assert.equal(current.MUSIC_U, 'token-b');
  assert.equal(current.__csrf, 'csrf-b');
  assert.equal(current.NMTID, undefined);
});

test('api(): 正常同会话 Set-Cookie 合并写回，persist:false 不写回', async () => {
  reset();
  seedSession({ MUSIC_U: 'token-a', __csrf: 'csrf-a' });
  handler = async () => jsonResponse({ code: 200 }, ['NMTID=abc; Path=/', 'MUSIC_U=refreshed; Path=/']);
  await api('/api/test', {});
  let current = session();
  assert.equal(current.MUSIC_U, 'refreshed');
  assert.equal(current.__csrf, 'csrf-a');
  assert.equal(current.NMTID, 'abc');

  reset();
  seedSession({ MUSIC_U: 'token-a', __csrf: 'csrf-a' });
  handler = async () => jsonResponse({ code: 200 }, ['NMTID=should-not-save; Path=/']);
  await api('/api/test', {}, { persist: false });
  current = session();
  assert.equal(current.NMTID, undefined);
  assert.equal(current.MUSIC_U, 'token-a');
});

test('verify(): 写入前 session 的 MUSIC_U/__csrf 已变化时跳过写回，避免覆盖新会话', async () => {
  for (const next of [
    { MUSIC_U: 'old-token', __csrf: 'new-csrf' },
    { MUSIC_U: 'new-token', __csrf: 'old-csrf' },
  ]) {
    reset();
    seedSession({ MUSIC_U: 'old-token', __csrf: 'old-csrf' }, { id: '100', name: 'A' }, 1);
    const gate = deferred();
    handler = async () => gate.promise;
    const pending = verify();
    credSet('p:netease:cookies', next);
    gate.resolve(jsonResponse({ code: 200, profile: { userId: 100, nickname: 'A', avatarUrl: '' } }, [
      'MUSIC_U=stale; Path=/', '__csrf=stale-csrf; Path=/', 'NMTID=late; Path=/',
    ]));
    await pending;
    const current = session();
    assert.equal(current.MUSIC_U, next.MUSIC_U);
    assert.equal(current.__csrf, next.__csrf);
    assert.equal(current.NMTID, undefined);
  }
});

test('verify(): 会话未变化时正常写回更新后的 cookies', async () => {
  reset();
  seedSession({ MUSIC_U: 'old-token', __csrf: 'old-csrf' }, { id: '100', name: 'A' }, 1);
  handler = async () => jsonResponse({ code: 200, profile: { userId: 100, nickname: 'A', avatarUrl: '' } }, [
    'MUSIC_U=new-token; Path=/', '__csrf=new-csrf; Path=/', 'NMTID=ok; Path=/',
  ]);
  const result = await verify();
  assert.equal(result.id, '100');
  const current = session();
  assert.equal(current.MUSIC_U, 'new-token');
  assert.equal(current.__csrf, 'new-csrf');
  assert.equal(current.NMTID, 'ok');
});

// ---------- 项 1b：account() 期间切号/新登录不误杀新会话 ----------

test('account(): verify 挂起期间切到 B 账号，迟到的 301 不清掉 B 账号会话', async () => {
  reset();
  const now = Date.now();
  files.set('credentials.json', JSON.stringify({
    'p:core:accounts:netease': [
      { id: '100', name: 'A', updatedAt: now, credential: { cookies: { MUSIC_U: 'token-a' }, account: { id: '100', name: 'A' } } },
      { id: '200', name: 'B', updatedAt: now + 1, credential: { cookies: { MUSIC_U: 'token-b' }, account: { id: '200', name: 'B' } } },
    ],
    'p:core:active:netease': '100',
    'p:netease:sessionEpoch': 1,
    'p:netease:cookies': { MUSIC_U: 'token-a' },
    'p:netease:account': { id: '100', name: 'A' },
  }));
  const gate = deferred();
  handler = async () => gate.promise;
  const pending = account();
  // 请求挂起期间切到 B 账号（切号会递增 epoch 并替换当前会话）
  accounts.setActive('netease', '200');
  credSet('p:netease:sessionEpoch', 2);
  credSet('p:netease:cookies', { MUSIC_U: 'token-b' });
  credSet('p:netease:account', { id: '200', name: 'B' });
  gate.resolve(jsonResponse({ code: 301, msg: '需要登录' }));
  const result = await pending;
  assert.equal(credGet('p:netease:sessionEpoch'), 2);
  assert.equal(credGet('p:netease:cookies')?.MUSIC_U, 'token-b');
  assert.equal(accounts.current('netease')?.id, '200');
  assert.equal(accounts.current('netease')?.invalid, undefined);
  assert.equal(result?.id, '200');
});

test('account(): verify 挂起期间完成新登录（MUSIC_U/账号变化但 epoch 未变）也不误杀', async () => {
  reset();
  seedSession({ MUSIC_U: 'token-a' }, { id: '100', name: 'A' }, 1);
  accounts.upsert('netease', { id: '100', name: 'A', credential: { cookies: { MUSIC_U: 'token-a' }, account: { id: '100', name: 'A' } } });
  const gate = deferred();
  handler = async () => gate.promise;
  const pending = account();
  credSet('p:netease:cookies', { MUSIC_U: 'token-new' });
  credSet('p:netease:account', { id: '300', name: '新登录' });
  accounts.upsert('netease', { id: '300', name: '新登录', credential: { cookies: { MUSIC_U: 'token-new' }, account: { id: '300', name: '新登录' } } });
  gate.resolve(jsonResponse({ code: 301, msg: '需要登录' }));
  const result = await pending;
  assert.equal(credGet('p:netease:cookies')?.MUSIC_U, 'token-new');
  assert.equal(accounts.current('netease')?.id, '300');
  assert.equal(accounts.current('netease')?.invalid, undefined);
  assert.equal(result?.id, '300');
});

test('account(): verify 挂起期间仅 __csrf 变化也不误杀新会话', async () => {
  reset();
  seedSession({ MUSIC_U: 'token-a', __csrf: 'csrf-a' }, { id: '100', name: 'A' }, 1);
  accounts.upsert('netease', { id: '100', name: 'A', credential: { cookies: { MUSIC_U: 'token-a', __csrf: 'csrf-a' }, account: { id: '100', name: 'A' } } });
  const gate = deferred();
  handler = async () => gate.promise;
  const pending = account();
  credSet('p:netease:cookies', { MUSIC_U: 'token-a', __csrf: 'csrf-b' });
  gate.resolve(jsonResponse({ code: 301, msg: '需要登录' }));
  const result = await pending;
  assert.equal(credGet('p:netease:cookies')?.__csrf, 'csrf-b');
  assert.equal(accounts.current('netease')?.id, '100');
  assert.equal(accounts.current('netease')?.invalid, undefined);
  assert.equal(result?.id, '100');
});

test('account(): 会话未变化且服务端 301 时仍标记失效并清理会话', async () => {
  reset();
  seedSession({ MUSIC_U: 'token-a' }, { id: '100', name: 'A' }, 1);
  accounts.upsert('netease', { id: '100', name: 'A', credential: { cookies: { MUSIC_U: 'token-a' }, account: { id: '100', name: 'A' } } });
  handler = async () => jsonResponse({ code: 301, msg: '需要登录' });
  const result = await account();
  assert.equal(result, null);
  assert.equal(credGet('p:netease:cookies'), undefined);
  assert.equal(credGet('p:netease:account'), undefined);
  assert.equal(accounts.current('netease')?.invalid, true);
  assert.equal(credGet('p:netease:sessionEpoch'), 2);
});

// ---------- 项 1c：扫码登录 cookie 链跨轮次携带 ----------

test('signIn(): qrCookies 从 unikey 跨轮次携带到最终 verify，并保存最终 cookies', async () => {
  reset();
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, 0, ...args);
  const seen = [];
  handler = async (call) => {
    if (call.path === '/api/login/qrcode/unikey') {
      return jsonResponse({ code: 200, unikey: 'QR-KEY' }, ['NMTID=xxx; Path=/']);
    }
    if (call.path === '/api/login/qrcode/client/login') {
      const cookieHeader = call.headers.Cookie || '';
      seen.push({ path: call.path, header: call.data.header, cookieHeader });
      const round = seen.filter((x) => x.path === call.path).length;
      if (round === 1) return jsonResponse({ code: 801 }, ['A=1; Path=/']);
      return jsonResponse({ code: 803 }, ['MUSIC_U=token-new; Path=/', '__csrf=csrf-new; Path=/']);
    }
    if (call.path === '/api/w/nuser/account/get') {
      seen.push({ path: call.path, header: call.data.header, cookieHeader: call.headers.Cookie || '' });
      return jsonResponse({ code: 200, profile: { userId: 999, nickname: '新号', avatarUrl: '' } }, ['NMTID=final; Path=/']);
    }
    throw new Error('未预期接口 ' + call.path);
  };
  try {
    const result = await signIn();
    assert.equal(result.id, '999');
    const polls = seen.filter((x) => x.path === '/api/login/qrcode/client/login');
    assert.equal(polls.length, 2);
    assert.equal(polls[0].header.NMTID, 'xxx');
    assert.match(polls[0].cookieHeader, /NMTID=xxx/);
    assert.equal(polls[1].header.NMTID, 'xxx');
    assert.equal(polls[1].header.A, '1');
    assert.match(polls[1].cookieHeader, /A=1/);
    const verifyCall = seen.find((x) => x.path === '/api/w/nuser/account/get');
    assert.equal(verifyCall.header.NMTID, 'xxx');
    assert.equal(verifyCall.header.A, '1');
    assert.equal(verifyCall.header.MUSIC_U, 'token-new');
    assert.equal(verifyCall.header.__csrf, 'csrf-new');
    assert.match(verifyCall.cookieHeader, /NMTID=xxx/);
    assert.match(verifyCall.cookieHeader, /A=1/);
    assert.match(verifyCall.cookieHeader, /MUSIC_U=token-new/);
    const saved = accounts.list('netease').find((a) => a.id === '999');
    assert.ok(saved, '登录成功后应写入账号列表');
    assert.equal(saved.credential.cookies.MUSIC_U, 'token-new');
    assert.equal(saved.credential.cookies.__csrf, 'csrf-new');
    assert.equal(saved.credential.cookies.NMTID, 'final');
    assert.equal(saved.credential.cookies.A, '1');
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});
