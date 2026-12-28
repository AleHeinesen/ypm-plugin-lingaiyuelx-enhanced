// 跨平台「打开终端窗口运行指定命令」。
//
// 控制台把 shared/terminal-command.js 生成的结构化 argv（与播放页右键
// 「复制终端命令」同源）交给这里，在各平台原生终端窗口中启动。
// Windows 用隐藏的 PowerShell 启动器调用 Start-Process 打开可见 PowerShell 窗口；
// 子进程参数通过环境变量 JSON 传入，由启动器按 Windows 规则转义，不经过 cmd 层，
// 也不把 dataDir/scriptPath 拼进可展开的命令字符串。
import { spawn } from 'node:child_process';

export const LOG_TERMINAL_TITLE = '小林的音源扩展 · 终端日志';

// 固定启动器脚本：不包含任何用户路径。路径经 YPM_TERMINAL_ARGS 环境变量传入，
// ConvertFrom-Json 后逐个参数按 Windows 命令行规则引用，再交给 Start-Process。
// Start-Process 不带 -NoNewWindow 时会创建新的可见控制台窗口，PowerShell 5.1 / 7 均支持。
const WIN_LAUNCHER = [
  "$ErrorActionPreference = 'Stop'",
  'function Quote-WinArg([string]$s) {',
  "  if ($s.Length -eq 0) { return '\"\"' }",
  "  if ($s -notmatch '[\\s\"]') { return $s }",
  "  $out = '\"'",
  '  $bs = 0',
  '  foreach ($ch in $s.ToCharArray()) {',
  "    if ($ch -eq '\\') { $bs++; continue }",
  "    if ($ch -eq '\"') { $out += ('\\' * ($bs * 2 + 1)) + '\"'; $bs = 0; continue }",
  "    if ($bs -gt 0) { $out += ('\\' * $bs); $bs = 0 }",
  '    $out += $ch',
  '  }',
  "  if ($bs -gt 0) { $out += ('\\' * ($bs * 2)) }",
  "  return $out + '\"'",
  '}',
  '$exe = $env:YPM_TERMINAL_EXE',
  '$childArgs = $env:YPM_TERMINAL_ARGS | ConvertFrom-Json',
  "$argLine = (($childArgs | ForEach-Object { Quote-WinArg ([string]$_) }) -join ' ')",
  'Start-Process -FilePath $exe -ArgumentList $argLine -WindowStyle Normal',
].join('\n');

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
    // 不把 dataDir 交给 cmd 层，也不把 scriptPath 拼进 PowerShell 命令字符串：
    // 固定启动器只从环境变量读取候选 exe 与 JSON 参数数组，再调用 Start-Process
    // 打开可见的 PowerShell 窗口；启动器自身隐藏运行，等待其退出码判断是否成功。
    const shellPrefix = /(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(argv[0] || '');
    const shellArgs = shellPrefix ? argv.slice(1) : argv;
    const plans = [
      { via: 'PowerShell', exe: 'powershell.exe' },
      { via: 'PowerShell (pwsh)', exe: 'pwsh.exe' },
    ].map(({ via, exe }) => ({
      via,
      cmd: exe,
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_LAUNCHER],
      env: {
        YPM_TERMINAL_EXE: exe,
        YPM_TERMINAL_ARGS: JSON.stringify(shellArgs),
      },
      waitForExit: true,
      ...baseCwd,
    }));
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
  const exitTimeoutMs = Number.isFinite(options.exitTimeoutMs) ? options.exitTimeoutMs : 5000;
  const defaultCwd = options.cwd || '';

  for (const attempt of attempts) {
    const waitForExit = Boolean(attempt.waitForExit);
    const started = await new Promise((resolve) => {
      let settled = false;
      let child;
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(result);
      };
      const spawnOptions = {
        // Windows 启动器必须带控制台运行（否则 PowerShell 5.1 会静默退出且不执行），
        // 但它自身保持隐藏；真正的可见窗口由启动器里的 Start-Process 创建。
        detached: !waitForExit,
        stdio: 'ignore',
        windowsHide: waitForExit,
        cwd: attempt.cwd || defaultCwd || undefined,
      };
      if (attempt.env) spawnOptions.env = { ...process.env, ...attempt.env };
      try {
        child = spawnImpl(attempt.cmd, attempt.args, spawnOptions);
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
      if (waitForExit) {
        // 启动器只有成功调用 Start-Process 才会退出 0；不能拿 spawn 事件当成功。
        child.once('exit', (code, signal) => {
          if (code === 0) {
            finish({ ok: true });
          } else {
            finish({ ok: false, error: '启动器退出码 ' + (code === null ? (signal || 'unknown') : code) });
          }
        });
        timer = setTimeout(() => {
          if (settled) return;
          try { if (typeof child.kill === 'function') child.kill(); } catch (_) { /* ignore */ }
          finish({ ok: false, error: '启动超时' });
        }, exitTimeoutMs);
      } else {
        child.once('spawn', () => {
          if (settled) return;
          finish({ ok: true });
          if (typeof child.unref === 'function') child.unref();
        });
        // 兜底：个别平台不给 spawn 事件，等待 1 秒仍无报错就当已启动
        timer = setTimeout(() => {
          if (settled) return;
          finish({ ok: true });
          if (typeof child.unref === 'function') child.unref();
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
    });

    if (started.ok) {
      return { ok: true, attempt, tried: attempts.map((a) => a.via), failures };
    }
    failures.push(attempt.via + ': ' + started.error);
  }

  return { ok: false, tried: attempts.map((a) => a.via), failures };
}
