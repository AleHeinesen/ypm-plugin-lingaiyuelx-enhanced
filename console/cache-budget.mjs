import { closeSync, ftruncateSync, lstatSync, openSync, readFileSync, readdirSync, readSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';

function limitFor(dataDir) {
  let prefs = {};
  const parent = path.dirname(dataDir);
  if (path.basename(parent) === 'plugin-data') {
    try { prefs = JSON.parse(readFileSync(path.join(parent, '..', 'prefs.json'), 'utf8')); } catch (_) {}
  }
  const local = prefs?.pluginCacheLimits?.[path.basename(dataDir)];
  const global = prefs?.cacheLimitBytes;
  const cap = (v, fallback) => v === 0 ? Infinity : Number.isSafeInteger(v) && v > 0 ? v : fallback;
  return Math.min(cap(local, 200 * 1024 ** 2), cap(global, 5 * 1024 ** 3));
}

// Keep a bounded buffer even when the active log is hundreds of MB.
function dropPrefix(file, size, drop) {
  const fd = openSync(file, 'r+');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let offset = 0;
    while (offset < size - drop) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - drop - offset), drop + offset);
      if (!n) throw Error('log changed while trimming');
      let written = 0;
      while (written < n) written += writeSync(fd, buffer, written, n - written, offset + written);
      offset += n;
    }
    ftruncateSync(fd, offset);
  } finally { closeSync(fd); }
}

// The host reconciles all sources. An independent console also has to enforce
// its own share immediately, even when the player isn't running.
export function trimCache(dataDir) {
  const limit = limitFor(dataDir);
  const root = path.join(dataDir, 'cache');
  const logs = path.join(root, 'logs');
  const entries = [];
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3).getTime();
  let bytes = 0;
  function scan(dir) {
    let items;
    try { items = readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const item of items) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) { scan(file); continue; }
      if (!item.isFile()) continue;
      try {
        const st = lstatSync(file);
        if (!st.isFile()) continue;
        const log = dir === logs && item.name.endsWith('.log');
        const date = log && /-(\d{4})-(\d\d)-(\d\d)\.log$/.exec(item.name);
        const age = date ? new Date(+date[1], +date[2] - 1, +date[3]).getTime() : st.mtimeMs;
        if (log && age < cutoff) { unlinkSync(file); continue; }
        bytes += st.size;
        if (item.name.endsWith('.tmp') && now - st.mtime < 60000) continue;
        entries.push({ file, st, age, rank: !log ? 0 : (date || age < today) ? 1 : 2 });
      } catch (_) { /* Concurrent host rotation or cleanup. */ }
    }
  }
  scan(root);
  if (bytes <= limit) return;
  entries.sort((a, b) => a.rank - b.rank || a.age - b.age);
  const target = Math.floor(limit * 0.9);
  for (const { file, st, rank } of entries) {
    if (bytes <= target || (rank && bytes <= limit)) break;
    try {
      const current = lstatSync(file);
      if (current.ino !== st.ino || current.size !== st.size || current.mtimeMs !== st.mtimeMs) continue;
      const drop = rank === 2 ? Math.min(st.size, bytes - target, bytes - limit + Math.floor(st.size / 10)) : st.size;
      if (rank === 2) dropPrefix(file, st.size, drop);
      else unlinkSync(file);
      bytes -= drop;
    } catch (_) { /* Retry on the next write. */ }
  }
}
