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

test('player runtime races sources, cools hard TLS/503/timeout errors immediately, and persists stats across restarts', async () => {
  storage.clear();
  files.clear();
  luoxue.resetRuntimeRouteStats({ clearDisk: true });

  const slowTimeoutScript = makeScript('SlowHang', `
    return new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 400));
  `);
  const tlsExpiredScript = makeScript('TlsDead', `
    return new Promise((_, reject) => setTimeout(() => reject(new Error('tls: x509: certificate has expired')), 200));
  `);
  const fastWinnerScript = makeScript('FastWinner', `
    return Promise.resolve('https://cdn.example/fast-320.mp3');
  `);

  files.set('luoxue/scripts.json', JSON.stringify({
    order: ['SlowHang', 'TlsDead', 'FastWinner'],
    scripts: [
      { name: 'SlowHang', source: slowTimeoutScript, enabled: true, importedAt: 1 },
      { name: 'TlsDead', source: tlsExpiredScript, enabled: true, importedAt: 2 },
      { name: 'FastWinner', source: fastWinnerScript, enabled: true, importedAt: 3 },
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

  assert.ok(hit, 'expected concurrent wave to hit FastWinner');
  assert.equal(hit.from, 'FastWinner');
  assert.ok(elapsed < 280, `expected fast concurrent hit (<280ms), took ${elapsed}ms`);

  // Wait for losing wave members to finish settling and persist their failures.
  await new Promise((r) => setTimeout(r, 450));

  assert.ok(files.get('luoxue/runtime-route-stats.json'), 'expected runtime route stats to be persisted to disk');

  // Simulate an app restart: wipe in-memory map but keep disk file intact.
  luoxue.resetRuntimeRouteStats({ clearDisk: false });

  // Even days later (after cooldowns expire), FastWinner remains promoted with no TTL wipe.
  const entries = [
    { script: { name: 'SlowHang' }, type: '320k' },
    { script: { name: 'TlsDead' }, type: '320k' },
    { script: { name: 'FastWinner' }, type: '320k' },
  ];
  const immediate = luoxue.prioritizeRuntimeEntries(entries, 'tx', '320k', { playerRuntime: true });
  assert.equal(immediate.hasRecentWinner, true);
  assert.equal(immediate.active[0].script.name, 'FastWinner');
  assert.deepEqual(immediate.cooled.map((e) => e.script.name).sort(), ['SlowHang', 'TlsDead']);

  const daysLater = luoxue.prioritizeRuntimeEntries(entries, 'tx', '320k', {
    playerRuntime: true,
    now: Date.now() + 7 * 24 * 60 * 60 * 1000,
  });
  assert.equal(daysLater.hasRecentWinner, true);
  assert.equal(daysLater.active[0].script.name, 'FastWinner');
  assert.equal(daysLater.cooled.length, 0);
});

test('prioritizeRuntimeEntries preserves original order when no persisted stats exist', () => {
  files.clear();
  luoxue.resetRuntimeRouteStats({ clearDisk: true });
  const res = luoxue.prioritizeRuntimeEntries(
    [
      { script: { name: 'A' }, type: '320k' },
      { script: { name: 'B' }, type: '320k' },
    ],
    'tx',
    '320k',
    { playerRuntime: true },
  );
  assert.deepEqual(res.active.map((e) => e.script.name), ['A', 'B']);
  assert.equal(res.cooled.length, 0);
});
