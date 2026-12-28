// 跨平台「打开终端窗口运行指定命令」。
//
// 控制台把 shared/terminal-command.js 生成的结构化 argv（与播放页右键
// 「复制终端命令」同源）交给这里，在各平台原生终端窗口中启动。
// Windows 直接 spawn PowerShell 并传参数数组，不经过 cmd 层或 PowerShell 命令字符串拼接。
import { spawn } from 'node:child_process';

export const LOG_TERMINAL_TITLE = '小林的音源扩展 · 终端日志';

function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function appleScriptString(value) {
  return '"' + String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n') + '"';
}

function normalizeOptions(options) {
  const opts = options || {};
  const argv = (Array.isArray(opts.argv) ? opts.argv : []).map(String);
  if (!argv.length) throw new Error('缺少要运行的命令');
  return {
    argv,
    title: String(opts.title || LOG_TERMINAL_TITLE),
    cwd: opts.cwd ? String(opts.cwd) : '',
  };
}

/**
 * 返回首选终端启动方案以及依次尝试的 fallback。
 * @param {'win32'|'darwin'|'linux'} platform
 * @param {{argv: string[], title?: string, cwd?: string}} options
 * @returns {{via: string, cmd: string, args: string[], cwd?: string, fallbacks?: {via: string, cmd: string, args: string[], cwd?: string}[]}}
 */
export function planTerminalWindow(platform, options) {
  const { argv, title, cwd } = normalizeOptions(options);
  const baseCwd = cwd ? { cwd } : {};

  if (platform === 'win32') {
    // 不从 cmd 层拼接命令行：直接 spawn powershell.exe / pwsh.exe，
    // 把 dataDir 中的 %VAR%、&、引号等作为独立 argv 传入。
    const shellPrefix = /(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(argv[0] || '');
    const shellArgs = shellPrefix ? argv.slice(1) : argv;
    const plans = [
      { via: 'PowerShell', cmd: 'powershell.exe', args: [...shellArgs], ...baseCwd },
      { via: 'PowerShell (pwsh)', cmd: 'pwsh.exe', args: [...shellArgs], ...baseCwd },
    ];
    return { ...plans[0], fallbacks: plans.slice(1) };
  }

  const shellCommand = 'exec ' + argv.map(shQuote).join(' ');

  if (platform === 'darwin') {
    const terminalScript = [
      'tell application "Terminal"',
      '  activate',
      '  do script ' + appleScriptString(shellCommand),
      'end tell',
    ].join('\n');
    const itermScript = [
      'tell application "iTerm"',
      '  activate',
      '  create window with default profile command ' + appleScriptString(shellCommand),
      'end tell',
    ].join('\n');
    return {
      via: 'Terminal.app',
      cmd: 'osascript',
      args: ['-e', terminalScript],
      ...baseCwd,
      fallbacks: [
        { via: 'iTerm2', cmd: 'osascript', args: ['-e', itermScript], ...baseCwd },
      ],
    };
  }

  // Linux / 其他类 Unix：常见终端依次尝试，缺哪个（ENOENT）就换下一个。
  const terminals = [
    ['x-terminal-emulator', ['-e', ...argv]],
    ['gnome-terminal', ['--', ...argv]],
    ['kgx', ['--', ...argv]],
    ['konsole', ['-e', ...argv]],
    ['xfce4-terminal', ['-x', ...argv]],
    ['kitty', ['--title', title, ...argv]],
    ['alacritty', ['-e', ...argv]],
    ['wezterm', ['start', '--', ...argv]],
    ['foot', [...argv]],
    ['terminator', ['-x', ...argv]],
    ['xterm', ['-e', ...argv]],
    ['urxvt', ['-e', ...argv]],
  ];
  const plans = terminals.map(([cmd, args]) => ({ via: cmd, cmd, args, ...baseCwd }));
  return { ...plans[0], fallbacks: plans.slice(1) };
}

export function terminalPlanCandidates(plan) {
  if (!plan) return [];
  return [plan, ...(Array.isArray(plan.fallbacks) ? plan.fallbacks : [])];
}

/**
 * 依次启动终端计划，返回首个成功候选或全部失败信息。
 * 允许注入 spawnImpl 便于测试，不真正弹出终端窗口。
 * @param {{via: string, cmd: string, args: string[], cwd?: string, fallbacks?: object[]}} plan
 * @param {{cwd?: string, timeoutMs?: number, spawnImpl?: Function}} [options]
 */
export async function launchTerminalPlan(plan, options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const attempts = terminalPlanCandidates(plan);
  const failures = [];
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 1000;
  const defaultCwd = options.cwd || '';

  for (const attempt of attempts) {
    const started = await new Promise((resolve) => {
      let settled = false;
      let child;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      try {
        child = spawnImpl(attempt.cmd, attempt.args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
          cwd: attempt.cwd || defaultCwd || undefined,
        });
      } catch (e) {
        finish({ ok: false, error: e && e.message ? e.message : String(e) });
        return;
      }
      if (!child || typeof child.once !== 'function') {
        finish({ ok: true });
        return;
      }
      child.once('error', (e) => {
        finish({ ok: false, error: e && e.message ? e.message : String(e) });
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        if (typeof child.unref === 'function') child.unref();
        resolve({ ok: true });
      });
      // 兜底：个别平台不给 spawn 事件，等待 1 秒仍无报错就当已启动
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (typeof child.unref === 'function') child.unref();
        resolve({ ok: true });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });

    if (started.ok) {
      return { ok: true, attempt, tried: attempts.map((a) => a.via), failures };
    }
    failures.push(attempt.via + ': ' + started.error);
  }

  return { ok: false, tried: attempts.map((a) => a.via), failures };
}
