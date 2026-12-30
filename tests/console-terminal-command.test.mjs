// 控制台「终端查看」与播放页右键「复制终端命令」统一终端命令的回归测试。
// 覆盖三平台命令/脚本路径一致、路径安全引用、路由无终端时的复制兜底、前端与 locale 文案。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TERMINAL_CMD_URL = pathToFileURL(path.join(ROOT, 'shared', 'terminal-command.js')).href;
const LOGCMD_URL = pathToFileURL(path.join(ROOT, 'console', 'logcmd.mjs')).href;

const stubHost = {
  platform: 'win32',
  dataDir: '',
  writes: [],
  files: {
    write(name, data) {
      stubHost.writes.push({ name, data: String(data) });
      return pathToFileURL(path.join(tmpdir(), 'ypm-stub-files', name)).href;
    },
  },
};
globalThis.host = stubHost;
const terminalCommand = await import(TERMINAL_CMD_URL);

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

test('buildTerminalLogCommand 与纯函数在 Windows/Linux/macOS 下生成同一命令且安全引用路径', (t) => {
  const cases = [
    {
      hostPlatform: 'windows',
      platform: 'win32',
      dataDir: 'C:\\Users\\测试 用户\\AppData\\Roaming\\YesPlayMusic-go\\plugin-data\\multisource',
      scriptName: 'logs/open-terminal-logs.ps1',
      scriptPath: 'C:\\Users\\测试 用户\\AppData\\Roaming\\YesPlayMusic-go\\plugin-data\\multisource\\files\\logs\\open-terminal-logs.ps1',
      argv: ['powershell.exe', '-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File'],
      commandPrefix: 'powershell.exe -NoLogo -NoExit -ExecutionPolicy Bypass -File ',
    },
    {
      hostPlatform: 'linux',
      platform: 'linux',
      dataDir: '/home/测试 用户/.config/YesPlayMusic-go/plugin-data/multisource',
      scriptName: 'logs/open-terminal-logs.sh',
      scriptPath: '/home/测试 用户/.config/YesPlayMusic-go/plugin-data/multisource/files/logs/open-terminal-logs.sh',
      argv: ['sh'],
      commandPrefix: 'sh ',
    },
    {
      hostPlatform: 'macos',
      platform: 'darwin',
      dataDir: '/Users/测试 用户/Library/Application Support/YesPlayMusic-go/plugin-data/multisource',
      scriptName: 'logs/open-terminal-logs.sh',
      scriptPath: '/Users/测试 用户/Library/Application Support/YesPlayMusic-go/plugin-data/multisource/files/logs/open-terminal-logs.sh',
      argv: ['sh'],
      commandPrefix: 'sh ',
    },
  ];

  for (const item of cases) {
    stubHost.platform = item.hostPlatform;
    stubHost.dataDir = item.dataDir;
    stubHost.writes.length = 0;

    const result = terminalCommand.buildTerminalLogCommand();
    assert.equal(result.ok, true, item.platform + ' 应生成命令');
    assert.equal(result.platform, item.platform);
    assert.equal(result.scriptName, item.scriptName);
    assert.equal(result.scriptPath, item.scriptPath);
    assert.equal(result.command, item.commandPrefix + (item.platform === 'win32'
      ? psQuote(item.scriptPath)
      : shQuote(item.scriptPath)));
    assert.deepEqual(result.argv, [...item.argv, item.scriptPath]);

    const spec = terminalCommand.buildTerminalLogSpec(item.platform, item.scriptPath);
    assert.equal(spec.ok, true);
    assert.equal(spec.command, result.command, '右键与路由共用 spec 的 command');
    assert.equal(spec.scriptPath, result.scriptPath, '右键与路由共用 spec 的 scriptPath');
    assert.deepEqual(spec.argv, result.argv);

    assert.equal(stubHost.writes.length, 1);
    assert.equal(stubHost.writes[0].name, item.scriptName);
    assert.match(stubHost.writes[0].data, /diagnostics\.log/);
    assert.doesNotMatch(stubHost.writes[0].data, /app\.log/);
  }

  // Unix 单引号路径：不能提前闭合引号造成命令注入。
  const unixDir = "/tmp/ypm 'quoted' $(touch pwned); data";
  stubHost.platform = 'linux';
  stubHost.dataDir = unixDir;
  const unixResult = terminalCommand.buildTerminalLogCommand();
  assert.equal(unixResult.ok, true);
  const unixScript = unixDir + '/files/logs/open-terminal-logs.sh';
  assert.equal(unixResult.command, 'sh ' + shQuote(unixScript));
  assert.ok(unixResult.command.includes("'\\''"));
  assert.equal(unixResult.argv[1], unixScript);

  // Windows 路径含 PowerShell 元字符：单引号字面量，$() / %VAR% / & / 反引号 / 引号均按字面量传入。
  const marker = path.join(tmpdir(), 'ypm-ps-inject-' + process.pid + '.txt');
  try { rmSync(marker, { force: true }); } catch (_) { /* ignore */ }
  const markerPs = path.win32.normalize(marker).replace(/'/g, "''");
  const winDir = 'C:\\tmp\\it\'s "quoted" $([System.IO.File]::WriteAllText(\'' + markerPs + '\',\'pwned\')) %FOO% & calc `tick\\data dir';
  stubHost.platform = 'win32';
  stubHost.dataDir = winDir;
  stubHost.writes.length = 0;
  const winResult = terminalCommand.buildTerminalLogCommand();
  assert.equal(winResult.ok, true);
  const winScript = winDir + '\\files\\logs\\open-terminal-logs.ps1';
  const winDiag = winDir + '\\files\\logs\\diagnostics.log';
  assert.equal(winResult.scriptPath, winScript);
  assert.equal(winResult.command,
    'powershell.exe -NoLogo -NoExit -ExecutionPolicy Bypass -File ' + psQuote(winScript));
  assert.equal(winResult.argv.at(-1), winScript);
  assert.ok(winResult.command.includes("-File '"), 'Windows 命令应使用 PowerShell 单引号字面量');
  assert.ok(!winResult.command.includes('-File "'), 'Windows 命令不应使用可展开的双引号');
  assert.ok(stubHost.writes[0].data.includes('$diag = ' + psQuote(winDiag)), '脚本内诊断日志路径也应安全引用');

  // 非交互 PowerShell 实际求值：路径作为单个字面量传入，且不会执行 $() 子表达式。
  const psProbe = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()',
  ], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (psProbe.error || psProbe.status !== 0) {
    t.diagnostic('当前环境无法运行 powershell.exe，跳过实际 PowerShell 求值：' +
      (psProbe.error ? psProbe.error.message : psProbe.stderr));
  } else {
    try {
      const prefix = 'powershell.exe -NoLogo -NoExit -ExecutionPolicy Bypass -File ';
      const spec = terminalCommand.buildTerminalLogSpec('win32', winScript);
      assert.ok(spec.command.startsWith(prefix));
      const quotedArg = spec.command.slice(prefix.length);
      const evalResult = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        '& { param($p) [System.Console]::Out.Write($p) } ' + quotedArg,
      ], { encoding: 'utf8', timeout: 15000, windowsHide: true });
      assert.equal(evalResult.status, 0, evalResult.stderr || (evalResult.error && evalResult.error.message) || 'powershell 求值失败');
      assert.equal(evalResult.stdout, winScript, 'PowerShell 应把路径原样作为单个参数传入');
      assert.equal(existsSync(marker), false, 'PowerShell 不应执行路径中的 $() 子表达式');
    } finally {
      try { rmSync(marker, { force: true }); } catch (_) { /* ignore */ }
    }
  }

  assert.equal(terminalCommand.buildTerminalLogSpec('freebsd', '/tmp/x').ok, false);
  assert.equal(terminalCommand.buildTerminalLogSpec('linux', '').error, '无法确定终端脚本路径');
});

test('logcmd 原生终端计划运行 shared/terminal-command.js 生成的同一条命令与脚本', async () => {
  const { planTerminalWindow } = await import(LOGCMD_URL);

  const winSpec = terminalCommand.buildTerminalLogSpec('win32', 'C:\\data dir\\files\\logs\\open-terminal-logs.ps1');
  const winPlan = planTerminalWindow('win32', { argv: winSpec.argv, cwd: tmpdir() });
  assert.equal(winPlan.cmd, 'powershell.exe');
  assert.deepEqual(winPlan.args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
  assert.match(winPlan.args[5], /Start-Process -FilePath \$exe -ArgumentList \$argLine -WindowStyle Normal/);
  assert.match(winPlan.args[5], /YPM_TERMINAL_ARGS/);
  assert.equal(winPlan.waitForExit, true);
  assert.equal(winPlan.env.YPM_TERMINAL_EXE, 'powershell.exe');
  assert.deepEqual(JSON.parse(winPlan.env.YPM_TERMINAL_ARGS), ['-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', winSpec.scriptPath]);
  assert.ok(!winPlan.args.join(' ').includes(winSpec.scriptPath), '脚本路径不能拼进启动器命令行');
  assert.equal(winPlan.fallbacks.length, 1);
  assert.equal(winPlan.fallbacks[0].cmd, 'pwsh.exe');
  assert.deepEqual(winPlan.fallbacks[0].args, winPlan.args);
  assert.equal(winPlan.fallbacks[0].env.YPM_TERMINAL_EXE, 'pwsh.exe');
  assert.deepEqual(JSON.parse(winPlan.fallbacks[0].env.YPM_TERMINAL_ARGS), JSON.parse(winPlan.env.YPM_TERMINAL_ARGS));
  assert.doesNotMatch(JSON.stringify(winPlan), /cmd\.exe|"start"/);

  const linuxSpec = terminalCommand.buildTerminalLogSpec('linux', '/home/a b/files/logs/open-terminal-logs.sh');
  const linuxPlan = planTerminalWindow('linux', { argv: linuxSpec.argv, cwd: tmpdir() });
  assert.deepEqual(linuxPlan.args.slice(-2), ['sh', linuxSpec.scriptPath]);

  const macSpec = terminalCommand.buildTerminalLogSpec('darwin', '/Users/a b/files/logs/open-terminal-logs.sh');
  const macPlan = planTerminalWindow('darwin', { argv: macSpec.argv, cwd: tmpdir() });
  assert.equal(macPlan.cmd, 'osascript');
  assert.ok(macPlan.args.at(-1).includes('exec ' + shQuote('sh') + ' ' + shQuote(macSpec.scriptPath)));
});

function fakeChild(outcome) {
  const child = new EventEmitter();
  child.unref = () => {};
  child.kill = () => { child.killed = true; };
  queueMicrotask(() => {
    if (outcome === 'error') {
      child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
      return;
    }
    child.emit('spawn');
    if (outcome === 'exit0') child.emit('exit', 0, null);
    if (outcome === 'exit1') child.emit('exit', 1, null);
    if (outcome === 'signal') child.emit('exit', null, 'SIGTERM');
  });
  return child;
}

test('logcmd Windows 通过隐藏启动器打开可见 PowerShell，退出码失败回退 pwsh，全部失败返回手动命令', async () => {
  const { planTerminalWindow, launchTerminalPlan } = await import(LOGCMD_URL);
  const scriptPath = "C:\\data $() %FOO% & 'q'\\files\\logs\\open-terminal-logs.ps1";
  const spec = terminalCommand.buildTerminalLogSpec('win32', scriptPath);
  const plan = planTerminalWindow('win32', { argv: spec.argv, cwd: tmpdir() });
  assert.equal(plan.cmd, 'powershell.exe');
  assert.equal(plan.fallbacks[0].cmd, 'pwsh.exe');
  const childArgs = ['-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', scriptPath];

  // 首选 powershell.exe 启动器退出码非 0，应回退 pwsh.exe 并成功（退出 0）。
  const calls = [];
  const launched = await launchTerminalPlan(plan, {
    cwd: tmpdir(),
    exitTimeoutMs: 100,
    spawnImpl: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return fakeChild(calls.length === 1 ? 'exit1' : 'exit0');
    },
  });
  assert.equal(launched.ok, true);
  assert.equal(launched.attempt.via, 'PowerShell (pwsh)');
  assert.deepEqual(launched.tried, ['PowerShell', 'PowerShell (pwsh)']);
  assert.equal(launched.failures.length, 1);
  assert.match(launched.failures[0], /启动器退出码 1/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, 'powershell.exe');
  assert.equal(calls[1].cmd, 'pwsh.exe');
  for (const call of calls) {
    assert.deepEqual(call.args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
    assert.match(call.args[5], /Start-Process -FilePath \$exe -ArgumentList \$argLine -WindowStyle Normal/);
    assert.equal(call.opts.detached, false);
    assert.equal(call.opts.stdio, 'ignore');
    assert.equal(call.opts.windowsHide, true);
    assert.equal(call.opts.cwd, tmpdir());
    assert.equal(call.opts.env.YPM_TERMINAL_EXE, call.cmd);
    assert.deepEqual(JSON.parse(call.opts.env.YPM_TERMINAL_ARGS), childArgs);
    assert.ok(!call.args.join(' ').includes(scriptPath), '路径只经环境变量传入，不能拼进命令文本');
    assert.ok(call.cmd !== 'cmd.exe' && call.cmd !== 'cmd');
  }

  // 首选 ENOENT、回退退出码非 0：全部失败，路由据此回传与右键相同的 command。
  const failedCalls = [];
  const failed = await launchTerminalPlan(plan, {
    cwd: tmpdir(),
    exitTimeoutMs: 100,
    spawnImpl: (cmd, args, opts) => {
      failedCalls.push({ cmd, args, opts });
      return fakeChild(failedCalls.length === 1 ? 'error' : 'exit1');
    },
  });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.tried, ['PowerShell', 'PowerShell (pwsh)']);
  assert.equal(failed.failures.length, 2);
  assert.match(failed.failures[1], /启动器退出码 1/);
  assert.equal(failedCalls.length, 2);
  assert.ok(failedCalls.every((call) => call.cmd !== 'cmd.exe' && call.cmd !== 'cmd'));

  // 启动器一直不退出：超时算失败并 kill，再回退下一个候选。
  const timeoutCalls = [];
  const timeoutChild = fakeChild('spawn');
  const timedOut = await launchTerminalPlan(plan, {
    cwd: tmpdir(),
    exitTimeoutMs: 20,
    spawnImpl: (cmd, args, opts) => {
      timeoutCalls.push({ cmd, args, opts });
      return timeoutCalls.length === 1 ? timeoutChild : fakeChild('exit0');
    },
  });
  assert.equal(timedOut.ok, true);
  assert.equal(timedOut.attempt.via, 'PowerShell (pwsh)');
  assert.equal(timeoutChild.killed, true);
  assert.match(timedOut.failures[0], /启动超时/);
});

test('Windows 隐藏进程：启动器参数转义后真实执行脚本写入 marker（不弹可见窗口）', { timeout: 20000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅在 Windows 运行隐藏 PowerShell 进程测试');
    return;
  }
  const probeExe = ['powershell.exe', 'pwsh.exe'].find((exe) => {
    const probe = spawnSync(exe, [
      '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()',
    ], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    return !probe.error && probe.status === 0;
  });
  if (!probeExe) {
    t.skip('当前环境没有可用的 powershell.exe 或 pwsh.exe');
    return;
  }

  const { planTerminalWindow } = await import(LOGCMD_URL);
  const base = mkdtempSync(path.join(tmpdir(), 'ypm hidden launch '));
  const dir = path.join(base, "ypm $(Write-Output PWNED) %FOO% & 'q' `tick");
  mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'open-terminal-logs.ps1');
  const marker = path.join(base, 'marker.txt');
  const psLiteral = (value) => "'" + String(value).replace(/'/g, "''") + "'";
  writeFileSync(script, [
    "$ErrorActionPreference = 'Stop'",
    '[System.IO.File]::WriteAllText(' + psLiteral(marker) + ', $PSCommandPath)',
    'Stop-Process -Id $PID -Force',
    '',
  ].join('\r\n'), 'utf8');
  t.after(() => {
    try { rmSync(base, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  });

  const spec = terminalCommand.buildTerminalLogSpec('win32', script);
  const plan = planTerminalWindow('win32', { argv: [probeExe, ...spec.argv.slice(1)], cwd: tmpdir() });
  // 自动化测试禁止弹出可见终端窗口：保留同一启动器参数转义与子进程 -File 调用，
  // 仅把可见窗口启动行替换成 -NoNewWindow -Wait，并以 windowsHide:true 隐藏运行。
  const visibleLine = 'Start-Process -FilePath $exe -ArgumentList $argLine -WindowStyle Normal';
  const hiddenLine = 'Start-Process -FilePath $exe -ArgumentList $argLine -NoNewWindow -Wait';
  assert.ok(plan.args[5].includes(visibleLine), '产品启动器应使用可见窗口启动行');
  const hiddenLauncher = plan.args[5].replace(visibleLine, hiddenLine);
  assert.ok(hiddenLauncher.includes(hiddenLine));
  const result = spawnSync(probeExe, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', hiddenLauncher,
  ], {
    env: { ...process.env, ...plan.env, YPM_TERMINAL_EXE: probeExe },
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || (result.error && result.error.message) || '隐藏启动器失败');
  assert.equal(existsSync(marker), true, '隐藏 PowerShell 进程应执行脚本并写入 marker');
  assert.equal(readFileSync(marker, 'utf8'), realpathSync.native(script), '脚本收到的路径应与原始字面量路径一致');
});

test('控制台 /api/debug/logs 无可用终端时返回与右键菜单一致的 command/scriptPath', { timeout: 20000 }, async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'ypm terminal route '));
  const port = 20000 + Math.floor(Math.random() * 30000);

  stubHost.platform = process.platform;
  stubHost.dataDir = dataDir;
  stubHost.cache = stubHost.files;
  const expected = terminalCommand.buildTerminalLogCommand();
  delete stubHost.cache;
  assert.equal(expected.ok, true);

  const env = { ...process.env, PORT: String(port) };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') delete env[key];
  }
  env.PATH = '';

  const child = spawn(process.execPath, [
    path.join(ROOT, 'console', 'server.mjs'),
    '--plugin-dir', ROOT,
    '--data-dir', dataDir,
  ], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let exited = false;
  const exitPromise = new Promise((resolve) => {
    child.on('exit', () => { exited = true; resolve(); });
  });
  const cleanup = async () => {
    if (!exited) {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      if (process.platform === 'win32') {
        try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) { /* ignore */ }
      }
      await Promise.race([
        exitPromise,
        new Promise((resolve) => setTimeout(resolve, 500)),
      ]);
    }
    try { rmSync(dataDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  };
  t.after(cleanup);

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('控制台启动超时：' + output.slice(0, 500))), 8000);
    const onData = (chunk) => {
      output += chunk.toString();
      if (output.includes('管理控制台已启动')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
  });

  const base = 'http://127.0.0.1:' + port;
  for (const route of ['/api/debug/logs', '/api/debug/terminal']) {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(res.status, 500, route + ' 无可用终端应返回 500');
    const json = await res.json();
    assert.equal(json.ok, false);
    assert.equal(json.command, expected.command, route + ' command 应与右键一致');
    assert.equal(json.scriptPath, expected.scriptPath, route + ' scriptPath 应与右键一致');
    assert.ok(json.error.includes(expected.command), '错误提示应包含同一条命令');
    assert.ok(Array.isArray(json.tried) && json.tried.length >= 1, '应报告尝试过的终端');
    assert.ok(Array.isArray(json.failures) && json.failures.length >= 1);
    assert.doesNotMatch(JSON.stringify(json), /logtail/);
  }

  assert.equal(existsSync(expected.scriptPath), true, '路由应写入与右键相同的脚本');
  const script = readFileSync(expected.scriptPath, 'utf8');
  assert.match(script, /diagnostics\.log/);
  assert.doesNotMatch(script, /app\.log/);
});

test('控制台与右键共用终端命令，前端保留复制兜底且 9 个 locale 文案一致', () => {
  const serverSrc = readFileSync(path.join(ROOT, 'console', 'server.mjs'), 'utf8');
  assert.match(serverSrc, /import \{ buildTerminalLogCommand \} from '\.\.\/shared\/terminal-command\.js';/);
  assert.match(serverSrc, /import \{ launchTerminalPlan, planTerminalWindow \} from '\.\/logcmd\.mjs';/);
  assert.match(serverSrc, /const terminal = buildTerminalLogCommand\(\);/);
  assert.match(serverSrc, /argv: terminal\.argv/);
  assert.match(serverSrc, /await launchTerminalPlan\(plan, \{ cwd: ensurePluginTmpDir\(\) \}\)/);
  assert.match(serverSrc, /command: terminal\.command/);
  assert.doesNotMatch(serverSrc, /logtail|LOGTAIL_SCRIPT|manualCommand|HOST_LOG_FILE|node:child_process|\bspawn\(/);
  assert.equal(existsSync(path.join(ROOT, 'console', 'logtail.mjs')), false, '旧 logtail.mjs 应已删除');

  const logcmdSrc = readFileSync(path.join(ROOT, 'console', 'logcmd.mjs'), 'utf8');
  assert.doesNotMatch(logcmdSrc, /logtail|manualCommand|winQuote|cmd\.exe/);
  assert.match(logcmdSrc, /export async function launchTerminalPlan/);
  assert.match(logcmdSrc, /Start-Process -FilePath \$exe -ArgumentList \$argLine -WindowStyle Normal/);
  assert.match(logcmdSrc, /YPM_TERMINAL_ARGS/);
  assert.match(logcmdSrc, /waitForExit: true/);
  assert.match(logcmdSrc, /exe: 'powershell\.exe'/);
  assert.match(logcmdSrc, /exe: 'pwsh\.exe'/);

  const html = readFileSync(path.join(ROOT, 'console', 'index.html'), 'utf8');
  assert.match(html, /终端窗口只跟踪插件诊断日志（diagnostics\.log）/);
  assert.doesNotMatch(html, /宿主日志|mygo|artwork|app\.log|logtail/);
  assert.match(html, /api\('\/api\/debug\/logs', \{ method: 'POST'/);
  assert.match(html, /const command = err && err\.data && err\.data\.command;/);
  assert.match(html, /copyPlainText\(command\)/);
  assert.match(html, /没有找到可用终端，已复制手动命令/);
  assert.match(html, /Windows 请粘贴到 PowerShell 运行/);
  assert.match(html, /\$\('#btn-logs'\)\?\.addEventListener\('click', openLogTerminal\)/);
  assert.match(html, /\$\('#btn-diag-terminal'\)\?\.addEventListener\('click', openLogTerminal\)/);

  const indexSrc = readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.match(indexSrc, /if \(args\?\.id === 'copy-terminal-command'\) \{[\s\S]*?buildTerminalLogCommand\(\)[\s\S]*?copy: result\.command/);

  const locales = ['de', 'en', 'es', 'fr', 'ja', 'ko', 'ru', 'zh-CN', 'zh-TW'];
  for (const name of locales) {
    const map = JSON.parse(readFileSync(path.join(ROOT, 'locales', name + '.json'), 'utf8'));
    assert.equal(typeof map['复制终端命令'], 'string', name + ' 缺少 复制终端命令');
    assert.equal(typeof map['已复制终端命令，粘贴到终端运行即可'], 'string', name + ' 缺少 已复制终端命令 文案');
    assert.match(map['已复制终端命令，粘贴到终端运行即可'], /PowerShell/, name + ' 文案应提示 Windows 使用 PowerShell');
  }
});
