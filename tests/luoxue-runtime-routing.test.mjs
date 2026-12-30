import assert from 'node:assert/strict';
import test from 'node:test';

const storage = new Map();
const files = new Map();

globalThis.host = {
  __console: false,
  dir: '/tmp/fake-plugin',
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
    remove: (name) => files.delete(name),
  },
  cache: { invalidate: () => {} },
  crypto: { md5: (text) => 'md5:' + String(text).length },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

// Mock MP3 320kbps probe response for fast URL validation.
// Frame header: 0xFF 0xFB 0xE0 0x00 => MPEG1 Layer III, 320kbps, 44.1kHz.
const fakeMp3 = new Uint8Array(4096);
fakeMp3[0] = 0xff;
fakeMp3[1] = 0xfb;
fakeMp3[2] = 0xe0;
fakeMp3[3] = 0x00;
for (let pos = 1044; pos + 4 <= fakeMp3.length; pos += 1044) fakeMp3.copyWithin(pos, 0, 4);

globalThis.fetch = async (url) => {
  if (String(url).startsWith('https://cdn.example/fast-320.mp3')) {
    return {
      ok: true,
      status: 206,
      headers: {
        get: (k) => {
          const key = String(k).toLowerCase();
          if (key === 'content-type') return 'audio/mpeg';
          if (key === 'content-range') return 'bytes 0-4095/8840000';
          return null;
        },
      },
      arrayBuffer: async () => fakeMp3.buffer,
    };
  }
  throw new Error('Unexpected fetch: ' + url);
};

const luoxue = await import('../shared/luoxue.js');

function makeScript(name, body) {
  return `// @name ${name}\n// @version 1.0.0\n` +
    `globalThis.lx.on(globalThis.lx.EVENT_NAMES.request, ({ action, source, info }) => {\n${body}\n});\n` +
    `globalThis.lx.send(globalThis.lx.EVENT_NAMES.inited, { sources: { tx: { type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] } } });`;
}

test('isHardRuntimeError distinguishes transport/TLS/DNS/5xx failures from per-song misses', () => {
  assert.equal(luoxue.isHardRuntimeError('tls: failed to verify certificate: x509: certificate has expired'), true);
  assert.equal(luoxue.isHardRuntimeError('dial tcp: lookup yy.zddyr.top: no such host'), true);
  assert.equal(luoxue.isHardRuntimeError('connect ECONNREFUSED 127.0.0.1:9999'), true);
  assert.equal(luoxue.isHardRuntimeError('upstream HTTP 503'), true);
  assert.equal(luoxue.isHardRuntimeError('音源取址超时'), true);
  assert.equal(luoxue.isHardRuntimeError('未找到可播放链接：qq-vkeys: vkeys 接口无可用链接'), false);
  assert.equal(luoxue.isHardRuntimeError('音频只有 25 秒（歌曲约 221 秒），是试听或截断片段'), false);
});

test('sliding pool launches 5th source immediately, persists learned winners permanently without time expiry, and clears on clearRuntimeRouteCache', async () => {
  storage.clear();
  files.clear();
  luoxue.resetRuntimeRouteStats();

  // 5 sources (> pool concurrency 4):
  // #1 hangs 600ms, #2 fails fast with TLS expired cert, #3 fails fast with DNS no such host,
  // #4 fails fast with soft per-song miss, #5 wins immediately once a slot opens.
  files.set('luoxue/scripts.json', JSON.stringify({
    order: ['SlowHang', 'TlsDead', 'DnsDead', 'SoftMiss', 'FastFifth'],
    scripts: [
      { name: 'SlowHang', source: makeScript('SlowHang', `return new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), 600));`), enabled: true, importedAt: 1 },
      { name: 'TlsDead', source: makeScript('TlsDead', `return Promise.reject(new Error('tls: failed to verify certificate: x509: certificate has expired'));`), enabled: true, importedAt: 2 },
      { name: 'DnsDead', source: makeScript('DnsDead', `return Promise.reject(new Error('dial tcp: lookup yy.zddyr.top: no such host'));`), enabled: true, importedAt: 3 },
      { name: 'SoftMiss', source: makeScript('SoftMiss', `return Promise.reject(new Error('vkeys 接口无可用链接'));`), enabled: true, importedAt: 4 },
      { name: 'FastFifth', source: makeScript('FastFifth', `return Promise.resolve('https://cdn.example/fast-320.mp3');`), enabled: true, importedAt: 5 },
    ],
  }));

  const t0 = Date.now();
  const hit = await luoxue.resolveUrlWithId({
    musicInfo: { id: '001qAPtO0UmP4c', songmid: '001qAPtO0UmP4c', name: 'Tea Funk', duration: 221 },
    source: 'tx',
    quality: '320k',
    mode: 'high',
    deadline: Date.now() + 8000,
  });
  const elapsed = Date.now() - t0;

  assert.ok(hit, 'expected sliding pool to hit 5th source immediately');
  assert.equal(hit.from, 'FastFifth');
  assert.ok(elapsed < 300, `expected sliding pool to bypass 600ms SlowHang (<300ms), took ${elapsed}ms`);
  assert.ok(files.has('luoxue/route-learning.json'), 'expected route learning to persist in luoxue/route-learning.json');

  // Simulate full plugin restart immediately: cooled hard errors stay cooled, FastFifth pinned #1.
  luoxue.reloadRuntimeRouteStatsForTest();
  const entries = [
    { script: { name: 'SlowHang' }, type: '320k' },
    { script: { name: 'TlsDead' }, type: '320k' },
    { script: { name: 'DnsDead' }, type: '320k' },
    { script: { name: 'SoftMiss' }, type: '320k' },
    { script: { name: 'FastFifth' }, type: '320k' },
  ];

  const immediate = luoxue.prioritizeRuntimeEntries(entries, 'tx', '320k', {
    playerRuntime: true,
    trackId: '001qAPtO0UmP4c',
  });
  assert.equal(immediate.hasRecentWinner, true);
  assert.equal(immediate.active[0].script.name, 'FastFifth');
  assert.deepEqual(immediate.cooled.map((e) => e.script.name).sort(), ['DnsDead', 'TlsDead']);
  assert.ok(immediate.active.some((e) => e.script.name === 'SoftMiss'));

  // Simulate 30 days later after another restart: short cooldowns have expired so recovered
  // sources can be retried, while FastFifth remains permanently learned at #1 (no time expiry).
  luoxue.reloadRuntimeRouteStatsForTest();
  const thirtyDaysLater = Date.now() + 30 * 24 * 60 * 60 * 1000;
  const later = luoxue.prioritizeRuntimeEntries(entries, 'tx', '320k', {
    playerRuntime: true,
    trackId: '001qAPtO0UmP4c',
    now: thirtyDaysLater,
  });
  assert.equal(later.hasRecentWinner, true);
  assert.equal(later.active[0].script.name, 'FastFifth');
  assert.equal(later.cooled.length, 0);

  // Manual cache clear resets both memory and disk file cleanly.
  luoxue.clearRuntimeRouteCache();
  assert.equal(files.has('luoxue/route-learning.json'), false);
  luoxue.reloadRuntimeRouteStatsForTest();
  const afterClear = luoxue.prioritizeRuntimeEntries(entries, 'tx', '320k', {
    playerRuntime: true,
    trackId: '001qAPtO0UmP4c',
  });
  assert.equal(afterClear.hasRecentWinner, false);
  assert.equal(afterClear.active[0].script.name, 'SlowHang');
});
