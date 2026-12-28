// 控制台「终端查看」与播放页右键「复制终端命令」统一终端命令的回归测试。
// 覆盖三平台命令/脚本路径一致、路径安全引用、路由无终端时的复制兜底、前端与 locale 文案。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
      return pathToFileURL(path.join(stubHost.dataDir || tmpdir(), 'files', name)).href;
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

test('buildTerminalLogCommand 与纯函数在 Windows/Linux/macOS 下生成同一命令且安全引用路径', () => {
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
      ? '"' + item.scriptPath + '"'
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

  // Windows 引号/空格路径：按命令行规则转义，仍是一个 -File 参数。
  const winDir = 'C:\\tmp\\a" & calc\\data dir';
  stubHost.platform = 'win32';
  stubHost.dataDir = winDir;
  const winResult = terminalCommand.buildTerminalLogCommand();
  assert.equal(winResult.ok, true);
  const winScript = winDir + '\\files\\logs\\open-terminal-logs.ps1';
  assert.equal(winResult.scriptPath, winScript);
  assert.equal(winResult.command,
    'powershell.exe -NoLogo -NoExit -ExecutionPolicy Bypass -File "C:\\tmp\\a\\" & calc\\data dir\\files\\logs\\open-terminal-logs.ps1"');
  assert.equal(winResult.argv.at(-1), winScript);

  // 以反斜杠结尾的脚本路径：末尾反斜杠需要翻倍，避免吃掉结束引号。
  const trailing = terminalCommand.buildTerminalLogSpec('win32', 'C:\\a b\\');
  assert.equal(trailing.ok, true);
  assert.ok(trailing.command.endsWith('\\\\"'), '末尾反斜杠应翻倍后再闭合双引号');

  assert.equal(terminalCommand.buildTerminalLogSpec('freebsd', '/tmp/x').ok, false);
  assert.equal(terminalCommand.buildTerminalLogSpec('linux', '').error, '无法确定终端脚本路径');
});

test('logcmd 原生终端计划运行 shared/terminal-command.js 生成的同一条命令与脚本', async () => {
  const { planTerminalWindow } = await import(LOGCMD_URL);

  const winSpec = terminalCommand.buildTerminalLogSpec('win32', 'C:\\data dir\\files\\logs\\open-terminal-logs.ps1');
  const winPlan = planTerminalWindow('win32', { argv: winSpec.argv, cwd: tmpdir() });
  assert.equal(winPlan.cmd, 'cmd.exe');
  const winCommand = winPlan.args.at(-1);
  assert.ok(winCommand.includes(psQuote('powershell.exe')));
  assert.ok(winCommand.includes(psQuote('-NoLogo')));
  assert.ok(winCommand.includes(psQuote('-File')));
  assert.ok(winCommand.includes(psQuote(winSpec.scriptPath)));

  const linuxSpec = terminalCommand.buildTerminalLogSpec('linux', '/home/a b/files/logs/open-terminal-logs.sh');
  const linuxPlan = planTerminalWindow('linux', { argv: linuxSpec.argv, cwd: tmpdir() });
  assert.deepEqual(linuxPlan.args.slice(-2), ['sh', linuxSpec.scriptPath]);

  const macSpec = terminalCommand.buildTerminalLogSpec('darwin', '/Users/a b/files/logs/open-terminal-logs.sh');
  const macPlan = planTerminalWindow('darwin', { argv: macSpec.argv, cwd: tmpdir() });
  assert.equal(macPlan.cmd, 'osascript');
  assert.ok(macPlan.args.at(-1).includes('exec ' + shQuote('sh') + ' ' + shQuote(macSpec.scriptPath)));
});

test('控制台 /api/debug/logs 无可用终端时返回与右键菜单一致的 command/scriptPath', { timeout: 20000 }, async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'ypm terminal route '));
  const port = 20000 + Math.floor(Math.random() * 30000);

  stubHost.platform = process.platform;
  stubHost.dataDir = dataDir;
  const expected = terminalCommand.buildTerminalLogCommand();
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
  assert.match(serverSrc, /const terminal = buildTerminalLogCommand\(\);/);
  assert.match(serverSrc, /argv: terminal\.argv/);
  assert.match(serverSrc, /command: terminal\.command/);
  assert.doesNotMatch(serverSrc, /logtail|LOGTAIL_SCRIPT|manualCommand|HOST_LOG_FILE/);
  assert.equal(existsSync(path.join(ROOT, 'console', 'logtail.mjs')), false, '旧 logtail.mjs 应已删除');

  const logcmdSrc = readFileSync(path.join(ROOT, 'console', 'logcmd.mjs'), 'utf8');
  assert.doesNotMatch(logcmdSrc, /logtail|manualCommand|winQuote/);

  const html = readFileSync(path.join(ROOT, 'console', 'index.html'), 'utf8');
  assert.match(html, /api\('\/api\/debug\/logs', \{ method: 'POST'/);
  assert.match(html, /const command = err && err\.data && err\.data\.command;/);
  assert.match(html, /copyPlainText\(command\)/);
  assert.match(html, /没有找到可用终端，已复制手动命令/);
  assert.match(html, /\$\('#btn-logs'\)\?\.addEventListener\('click', openLogTerminal\)/);
  assert.match(html, /\$\('#btn-diag-terminal'\)\?\.addEventListener\('click', openLogTerminal\)/);

  const indexSrc = readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.match(indexSrc, /if \(args\?\.id === 'copy-terminal-command'\) \{[\s\S]*?buildTerminalLogCommand\(\)[\s\S]*?copy: result\.command/);

  const locales = ['de', 'en', 'es', 'fr', 'ja', 'ko', 'ru', 'zh-CN', 'zh-TW'];
  for (const name of locales) {
    const map = JSON.parse(readFileSync(path.join(ROOT, 'locales', name + '.json'), 'utf8'));
    assert.equal(typeof map['复制终端命令'], 'string', name + ' 缺少 复制终端命令');
    assert.equal(typeof map['已复制终端命令，粘贴到终端运行即可'], 'string', name + ' 缺少 已复制终端命令 文案');
  }
});
