import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { installHost } from '../console/host-shim.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'plugin-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'plugin-data', 'multisource');
  mkdirSync(path.join(dataDir, 'cache', 'logs'), { recursive: true });
  const prefs = (local, global) => writeFileSync(path.join(root, 'prefs.json'),
    JSON.stringify({ pluginCacheLimits: { multisource: local }, cacheLimitBytes: global }));
  const start = () => installHost({ dataDir, pluginDir: root, getSettings: () => ({}) });
  return { dataDir, prefs, start };
}

test('standalone console honors both limits and keeps the latest log tail', t => {
  const { prefs, start } = fixture(t);
  prefs(1000, 5000);
  const { cache } = start();
  cache.appendLog('probe', 'x'.repeat(1024) + 'last');
  let value = cache.readText('logs/probe.log');
  assert.ok(value.length <= 1000 && value.endsWith('last'));
  prefs(0, 500);
  cache.appendLog('probe', 'new');
  value = cache.readText('logs/probe.log');
  assert.ok(value.length <= 500 && value.endsWith('new'));
});

test('idle logs expire and new console lines omit private URL parameters', t => {
  const { dataDir, start } = fixture(t);
  const stale = path.join(dataDir, 'cache/logs/idle.log');
  writeFileSync(stale, 'old');
  utimesSync(stale, 1, 1);
  const { cache } = start();
  cache.appendLog('probe', 'https://example.invalid/a?token=private');
  assert.doesNotMatch(cache.readText('logs/probe.log'), /private/);
  assert.equal(existsSync(stale), false);
});

test('clear removes only legacy cache files and cancels pending log flush', async t => {
  const { start } = fixture(t);
  const { files, cache } = start();
  const original = console;
  t.after(() => { globalThis.console = original; });
  host.__console = false;
  const diag = await import('../shared/diag-log.js');
  for (const name of ['luoxue/runtime-route-stats.json', 'luoxue/evaluation.json', 'luoxue/health.json', 'luoxue/scripts.json', 'credentials.json']) {
    files.write(name, '{}');
  }
  diag.markDiagnostic('loaded', 'stale marker');
  assert.equal(typeof diag.clearDiagnosticBuffer, 'function');
  diag.clearDiagnosticBuffer();
  const { clearLegacyCaches } = await import('../shared/legacy-cache.js');
  clearLegacyCaches(host);
  cache.clear();
  await new Promise(resolve => setTimeout(resolve, 330));
  assert.equal(cache.readText('logs/diagnostics.log'), null);
  assert.equal(files.readText('luoxue/runtime-route-stats.json'), null);
  assert.equal(files.readText('luoxue/evaluation.json'), null);
  assert.equal(files.readText('luoxue/health.json'), null);
  assert.equal(files.readText('luoxue/scripts.json'), '{}');
  assert.equal(files.readText('credentials.json'), '{}');
});

test('a failed legacy migration leaves the old file for a later retry', async () => {
  const { migrateLegacyCaches } = await import('../shared/legacy-cache.js');
  const old = new Map([['logs/diagnostics.log', 'old log'], ['luoxue/health.json', '{}']]);
  const files = { readText: key => old.get(key), remove: key => old.delete(key) };
  const cache = { readText: () => null, write() { throw Error('unavailable'); } };
  migrateLegacyCaches({ files, cache });
  assert.equal(old.size, 2);
});

test('console masks music credentials and header values', t => {
  const { start } = fixture(t);
  const { cache } = start();
  cache.appendLog('probe', 'MUSIC_U=private\n{"authorization":"Bearer private"}');
  assert.doesNotMatch(cache.readText('logs/probe.log'), /private/);
});

test('a maintenance task started before clear cannot restore its old state', async t => {
  const { start } = fixture(t);
  const { cache } = start();
  host.__console = false;
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; host.__console = true; });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  globalThis.fetch = async () => { await pending; throw Error('offline'); };
  const source = await import('../shared/luoxue.js');
  source.kickAutoMaintenance();
  assert.ok(cache.readText('auto-maintenance.json'));
  source.cancelAutoMaintenance();
  cache.clear();
  release();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(cache.readText('auto-maintenance.json'), null);
});

test('official identities survive a reload and obey eviction, expiry and clear', async t => {
  const { start, prefs } = fixture(t);
  prefs(300000, 1000000);
  start();
  const a = await import('../shared/official-match.js?first');
  const b = await import('../shared/official-match.js?restart');
  const key = 'v4:netease>qq:123';
  const now = Date.now();
  const restore = Date.now;
  t.after(() => { Date.now = restore; });
  Date.now = () => now;
  assert.equal(typeof a.officialCache, 'function');
  const first = a.officialCache('account-A');
  first.put(key, 'mid', 'preferred');
  const second = b.officialCache('account-A');
  assert.equal(second.get(key).targetId, 'mid');
  assert.equal(b.officialCache('account-B').get(key), null);
  assert.equal(second.get('v4:qq>netease:123'), null);
  Date.now = () => now + 8 * 86400000;
  assert.equal(second.get(key), null);
  second.put(key, 'refreshed');
  assert.equal(second.get(key).targetId, 'refreshed');
  b.clearOfficialCache();
  second.put(key, 'late');
  assert.equal(b.officialCache('account-A').get(key), null);
  const resumed = b.officialCache('account-A');
  resumed.put(key, 'third');
  host.cache.clear();
  assert.equal(resumed.get(key), null);
  prefs(10, 20);
  resumed.put(key, 'over-quota');
  assert.equal(resumed.get(key), null);
});

test('corrupt identity files can be repopulated by a successful search', async t => {
  const { start } = fixture(t);
  const { cache } = start();
  const { officialCache } = await import('../shared/official-match.js');
  const store = officialCache('account-A');
  cache.write('matching/official-v4.json', '{broken');
  assert.equal(store.get('key'), null);
  store.put('key', 'fresh');
  assert.equal(store.get('key')?.targetId, 'fresh');
});

test('official matching checks editions even with an older host', async t => {
  const { start } = fixture(t);
  start();
  const { rankOfficialCandidates } = await import('../shared/official-match.js');
  const detail = { title: 'Winter', artist: 'Nova', duration: 180, year: 2015 };
  const rows = ['a', 'b'].map(id => ({
    id, name: 'Winter', artists: [{name: 'Nova'}], duration: 180000, album: {id, name: 'Rain'},
  }));
  for (const bridge of [undefined, (_, tracks) => tracks.map(({id}) => ({id, confident:true,score:100}))]) {
    host.matchTracks = bridge;
    assert.deepEqual(rankOfficialCandidates(detail, rows), []);
    rows[0].year = 2015;
    rows[1].year = 2020;
    assert.deepEqual(rankOfficialCandidates(detail, rows).map(r => r.id), ['a']);
    delete rows[0].year;
    delete rows[1].year;
  }
});
