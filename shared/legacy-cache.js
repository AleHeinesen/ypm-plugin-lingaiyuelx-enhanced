// Only these generated files were ever cache entries under host.files.
// Keep imports, subscriptions, account data and unknown files intact.
const oldFiles = [
  'luoxue/runtime-route-stats.json', 'luoxue/route-learning.json',
  'luoxue/evaluation.json', 'luoxue/health.json', 'luoxue/auto-maintenance.json',
  'notice-memory.json', 'logs/diagnostics.log',
  'logs/open-terminal-logs.sh', 'logs/open-terminal-logs.ps1',
];

export function clearLegacyCaches(api) {
  if (typeof api?.files?.remove !== 'function') return;
  let failure;
  for (const name of oldFiles) {
    try { api.files.remove(name); } catch (err) { failure ??= err; }
  }
  if (failure) throw failure;
}

export function migrateLegacyCaches(api) {
  if (!api?.cache?.write || !api?.files?.readText || !api.files.remove) return;
  for (const name of oldFiles) {
    try {
      const data = api.files.readText(name);
      if (data == null) continue;
      // Obsolete statistics and launcher scripts are not user imports.
      if (name === 'logs/diagnostics.log') {
        if (typeof api.cache.appendLog !== 'function') continue;
        if (data) api.cache.appendLog('diagnostics', data);
      } else if (!name.startsWith('logs/') && name !== 'luoxue/runtime-route-stats.json') {
        const target = name.replace(/^luoxue\//, '');
        if (data && !api.cache.readText(target)) api.cache.write(target, data);
      }
      api.files.remove(name);
    } catch (_) { /* Leave the original in place if migration fails. */ }
  }
}
