// 在 Node 里模拟 YesPlayMusic 插件的 host 全局对象。
// 这样 Web 控制台能直接复用插件自己的 provider 代码，不必重写登录/加密逻辑。
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * @param {object} opts
 * @param {string} opts.dataDir  与插件共用的数据目录（plugin-data/multisource）
 * @param {string} opts.pluginDir 插件目录（为了 spawn 时能解析 bin/ 相对路径）
 * @param {() => Record<string,string>} opts.getSettings 读取当前设置项
 * @param {(p:{qr?:string,text?:string}) => void} opts.onPrompt 登录二维码回调
 */
export function installHost({ dataDir, pluginDir, getSettings, onPrompt, onLog }) {
  const storageFile = path.join(dataDir, 'storage.json');
  let store = new Map();
  let lastText = null;

  const loadDisk = (reportError = false) => {
    let text;
    try {
      text = readFileSync(storageFile, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        store = new Map();
        lastText = null;
      } else if (reportError) {
        onLog?.('读取 storage.json 失败: ' + e.message);
      }
      return;
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (text === lastText) return;
    try {
      const parsed = JSON.parse(text);
      store = new Map(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.entries(parsed) : []);
      lastText = text;
    } catch (e) {
      if (reportError) onLog?.('storage.json 解析失败，按空处理: ' + e.message);
    }
  };

  const writeNow = () => {
    mkdirSync(dataDir, { recursive: true });
    const text = JSON.stringify(Object.fromEntries(store));
    writeFileSync(storageFile, text, 'utf8');
    lastText = text;
  };
  loadDisk(true);

  const getValue = (key) => {
    loadDisk();
    return store.get(key);
  };
  const setValue = (key, value) => {
    loadDisk();
    store.set(key, value);
    writeNow();
  };
  const removeValue = (key) => {
    loadDisk();
    store.delete(key);
    writeNow();
  };
  const flushNow = () => {
    loadDisk();
    writeNow();
  };

  const children = new Set();
  const filesRoot = path.join(dataDir, 'files');
  const cacheDir = path.join(dataDir, 'cache');
  const cacheLogsDir = path.join(cacheDir, 'logs');

  function safeTarget(root, prefix, name) {
    const raw = String(name ?? '');
    const parts = raw.split(/[\\/]/);
    if (!raw || raw.includes(':') || path.isAbsolute(raw) ||
      parts.some((part) => !part || part === '.' || part === '..')) {
      throw new Error(prefix + ': invalid name: ' + raw);
    }
    return path.join(root, ...parts);
  }

  function fileTarget(name) {
    return safeTarget(filesRoot, 'files', name);
  }

  function cacheTarget(name) {
    return safeTarget(cacheDir, 'cache', name);
  }

  function localDay(d = new Date()) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  function pruneOldDailyLogs(dir, retentionDays = 3) {
    if (!existsSync(dir)) return;
    const now = new Date();
    const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - retentionDays).getTime();
    try {
      for (const name of readdirSync(dir)) {
        const m = /-(\d{4})-(\d{2})-(\d{2})\.log$/.exec(name);
        if (!m) continue;
        const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
        if (ts < cutoff) {
          try { unlinkSync(path.join(dir, name)); } catch (_) { /* 忽略 */ }
        }
      }
    } catch (_) { /* 忽略 */ }
  }

  function appendDailyLog(name, text) {
    if (!text) return;
    const base = String(name || '').replace(/\.log$/i, '');
    if (!base || /[\\/:]/.test(base) || base === '.' || base === '..') {
      throw new Error('cache: invalid log name: ' + name);
    }
    mkdirSync(cacheLogsDir, { recursive: true });
    const file = path.join(cacheLogsDir, base + '.log');
    const today = localDay();
    try {
      if (existsSync(file)) {
        const st = statSync(file);
        if (st.size > 0) {
          const modDay = localDay(st.mtime);
          if (modDay !== today) {
            const archive = path.join(cacheLogsDir, `${base}-${modDay}.log`);
            if (existsSync(archive)) {
              appendFileSync(archive, readFileSync(file));
              unlinkSync(file);
            } else {
              renameSync(file, archive);
            }
            pruneOldDailyLogs(cacheLogsDir, 3);
          }
        }
      }
    } catch (_) { /* 忽略轮转异常 */ }
    appendFileSync(file, String(text), 'utf8');
  }

  const cache = {
    invalidate() {},
    write(name, data) {
      const file = cacheTarget(name);
      mkdirSync(path.dirname(file), { recursive: true });
      const temp = file + '.' + process.pid + '.tmp';
      writeFileSync(temp, toBytes(data));
      renameSync(temp, file);
      return pathToFileURL(file).href;
    },
    read(name) {
      const file = cacheTarget(name);
      if (!existsSync(file)) return null;
      return new Uint8Array(readFileSync(file));
    },
    readText(name) {
      const file = cacheTarget(name);
      if (!existsSync(file)) return null;
      return readFileSync(file, 'utf8');
    },
    remove(name) {
      const file = cacheTarget(name);
      try { unlinkSync(file); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
    },
    clear() {
      if (!existsSync(cacheDir)) return;
      for (const entry of readdirSync(cacheDir)) {
        try { rmSync(path.join(cacheDir, entry), { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
      }
    },
    appendLog: appendDailyLog,
  };
  pruneOldDailyLogs(cacheLogsDir, 3);

  function toBytes(data) {
    if (typeof data === 'string') return Buffer.from(data, 'utf8');
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    throw new TypeError('files: data must be a string or bytes');
  }

  const files = {
    write(name, data) {
      const file = fileTarget(name);
      mkdirSync(path.dirname(file), { recursive: true });
      const temp = file + '.' + process.pid + '.tmp';
      writeFileSync(temp, toBytes(data));
      renameSync(temp, file);
      return pathToFileURL(file).href;
    },
    read(name) {
      const file = fileTarget(name);
      if (!existsSync(file)) return null;
      return new Uint8Array(readFileSync(file));
    },
    readText(name) {
      const file = fileTarget(name);
      if (!existsSync(file)) return null;
      return readFileSync(file, 'utf8');
    },
    url(name) {
      const file = fileTarget(name);
      return existsSync(file) ? pathToFileURL(file).href : null;
    },
    remove(name) {
      const file = fileTarget(name);
      try { unlinkSync(file); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
    },
  };

  globalThis.host = {
    __console: true,
    platform: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux',
    arch: process.arch === 'x64' ? 'amd64' : process.arch,
    dir: pluginDir,
    dataDir,
    cacheDir,
    setting: (key) => getSettings()?.[key] ?? '',
    t: (message) => message,
    language: () => 'zh-CN',
    storage: {
      get: getValue,
      set: setValue,
      remove: removeValue,
    },
    cache,
    files,
    crypto: {
      md5: (t) => crypto.createHash('md5').update(String(t), 'utf8').digest('hex'),
      aesEcbEncrypt: (key, text) => {
        const c = crypto.createCipheriv('aes-128-ecb', Buffer.from(key, 'utf8'), null);
        c.setAutoPadding(true);
        return Buffer.concat([c.update(String(text), 'utf8'), c.final()]).toString('hex');
      },
    },
    signInPrompt: (value = {}) => onPrompt?.(value),
    openURL: (url) => onLog?.('openURL: ' + url),

    /**
     * QQ 扫码靠这个原生程序走 MQTT。插件的用法是：
     *   spawn(相对路径, [路径参数]) → 对象 { write(text), readLine(): Promise<string|null>, wait(), errorOutput(), kill() }
     * 这里把 child_process 桥接成同样的形状。
     */
    spawn(command, args = []) {
      const resolved = path.isAbsolute(command) ? command : path.join(pluginDir, command);
      if (!existsSync(resolved)) throw new Error('找不到程序: ' + resolved);
      const child = spawn(resolved, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      children.add(child);
      let buffer = '';
      let stderr = '';
      const waiters = [];
      let closed = false;
      let exitCode = null;

      const pump = () => {
        while (waiters.length) {
          const at = buffer.indexOf('\n');
          if (at < 0) break;
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          waiters.shift()(line);
        }
        if (closed) while (waiters.length) waiters.shift()(null);
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { buffer += chunk; pump(); });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', (e) => { stderr += String(e && e.message); closed = true; pump(); });
      child.on('close', (code) => { closed = true; exitCode = code; pump(); });

      return {
        pid: child.pid,
        write: (text) => { try { child.stdin.write(text); } catch { /* 进程已退出 */ } },
        closeStdin: () => { try { child.stdin.end(); } catch { /* 已关闭 */ } },
        readLine: () => new Promise((resolve) => { waiters.push(resolve); pump(); }),
        wait: () => new Promise((resolve) => {
          if (closed) return resolve(exitCode ?? -1);
          child.on('close', (code) => resolve(code ?? -1));
        }),
        errorOutput: () => stderr,
        kill: () => { try { child.kill(); } catch { /* 已结束 */ } },
      };
    },
  };

  return {
    files,
    cache,
    cacheDir,
    storage: {
      get: getValue,
      set: setValue,
      remove: removeValue,
      dump: () => { loadDisk(); return Object.fromEntries(store); },
      keys: () => { loadDisk(); return [...store.keys()]; },
      flush: flushNow,
    },
    killAll: () => { for (const c of children) { try { c.kill(); } catch { /* 已结束 */ } } },
  };
}
