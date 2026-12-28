// 生成可直接粘贴到系统终端的日志查看命令，不依赖 Node，也不启动本机程序。
// 命令运行由用户手动在终端完成，插件只负责写入刷新脚本并复制命令。
import { getHost } from './host-context.js';

// 在无 vm 的 fail-closed 执行前会移除 globalThis.process；这里提前捕获平台信息。
const fallbackPlatform = typeof process !== 'undefined' && process ? process.platform : '';

function hostApi() {
  return getHost() || null;
}

export function normalizeHostPlatform(value) {
  const key = String(value || '').toLowerCase();
  if (key === 'windows' || key === 'win32') return 'win32';
  if (key === 'darwin' || key === 'macos' || key === 'mac') return 'darwin';
  if (key === 'linux') return 'linux';
  return key;
}

function currentPlatform() {
  const api = hostApi();
  return normalizeHostPlatform(api?.platform || fallbackPlatform);
}

function trimEnd(value) {
  return String(value || '').replace(/[\\/]+$/, '');
}

function joinPath(platform, base, ...parts) {
  const sep = normalizeHostPlatform(platform) === 'win32' ? '\\' : '/';
  const root = trimEnd(base).replace(/[\\/]+/g, sep);
  const tail = parts
    .map((part) => String(part).replace(/^[\\/]+|[\\/]+$/g, '').replace(/[\\/]+/g, sep))
    .filter(Boolean);
  return [root, ...tail].join(sep);
}

function fileUrlToPath(url, platform) {
  const text = String(url || '');
  if (!/^file:\/\//i.test(text)) return '';
  let rest = text.slice(7);
  try { rest = decodeURIComponent(rest); } catch (_) { /* 保留原样 */ }
  if (/^\/[A-Za-z]:\//.test(rest)) rest = rest.slice(1);
  return normalizeHostPlatform(platform) === 'win32' ? rest.replace(/\//g, '\\') : rest;
}

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

// 按 Windows 命令行解析规则引用单个参数：始终加双引号，引号前反斜杠翻倍，末尾反斜杠翻倍。
function quoteWindowsArg(value) {
  const text = String(value);
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
      continue;
    }
    out += '\\'.repeat(backslashes) + ch;
    backslashes = 0;
  }
  out += '\\'.repeat(backslashes * 2) + '"';
  return out;
}

function logPaths(api, platform) {
  const dataDir = trimEnd(api?.dataDir);
  const diag = dataDir ? joinPath(platform, dataDir, 'files', 'logs', 'diagnostics.log') : '';
  return { diag };
}

export function buildWindowsLogScript(paths) {
  const diag = psQuote(paths.diag);
  return [
    "$Host.UI.RawUI.WindowTitle = '小林的音源扩展 · 终端日志'",
    '$diag = ' + diag,
    "Write-Host '小林的音源扩展 · 终端日志（新增日志自动追加，Ctrl+C 退出）' -ForegroundColor Cyan",
    "Write-Host ('文件：' + $diag) -ForegroundColor DarkGray",
    'while (-not (Test-Path -LiteralPath $diag)) { Start-Sleep -Milliseconds 500 }',
    '$first = $true',
    '$anchor = @()',
    "$lastStamp = ''",
    'while ($true) {',
    '  Start-Sleep -Milliseconds 300',
    '  $info = Get-Item -LiteralPath $diag -ErrorAction SilentlyContinue',
    '  if (-not $info) { continue }',
    "  $stamp = [string]$info.Length + '|' + [string]$info.LastWriteTimeUtc.Ticks",
    '  if ($stamp -eq $lastStamp) { continue }',
    '  try { $lines = [System.IO.File]::ReadAllLines($diag, [System.Text.Encoding]::UTF8) } catch { continue }',
    '  $lastStamp = $stamp',
    '  $nonEmpty = @($lines | Where-Object { $_.Trim().Length -gt 0 })',
    '  if ($nonEmpty.Count -eq 0) { continue }',
    '  if ($first) {',
    '    $start = [Math]::Max(0, $nonEmpty.Count - 200)',
    '    for ($i = $start; $i -lt $nonEmpty.Count; $i++) { Write-Host $nonEmpty[$i] }',
    '    $first = $false',
    '  } else {',
    '    $found = -1',
    '    for ($i = $nonEmpty.Count - $anchor.Count; $i -ge 0; $i--) {',
    '      $ok = $true',
    '      for ($j = 0; $j -lt $anchor.Count; $j++) {',
    '        if ($nonEmpty[$i + $j] -ne $anchor[$j]) { $ok = $false; break }',
    '      }',
    '      if ($ok) { $found = $i; break }',
    '    }',
    '    if ($found -ge 0) {',
    '      for ($i = $found + $anchor.Count; $i -lt $nonEmpty.Count; $i++) { Write-Host $nonEmpty[$i] }',
    '    } else {',
    '      $start = [Math]::Max(0, $nonEmpty.Count - 20)',
    '      for ($i = $start; $i -lt $nonEmpty.Count; $i++) { Write-Host $nonEmpty[$i] }',
    '    }',
    '  }',
    '  $take = [Math]::Min(3, $nonEmpty.Count)',
    '  $anchor = @($nonEmpty[($nonEmpty.Count - $take)..($nonEmpty.Count - 1)])',
    '}',
    '',
  ].join('\r\n');
}

export function buildUnixLogScript(paths) {
  const diag = shQuote(paths.diag);
  return [
    '#!/bin/sh',
    "printf '\\033]0;%s\\007' '小林的音源扩展 · 终端日志'",
    "printf '%s\\n' '小林的音源扩展 · 终端日志（新增日志自动追加，Ctrl+C 退出）'",
    'printf \'%s\\n\' ' + shQuote('文件：' + paths.diag),
    'anchor_file="$(mktemp)"',
    'rm -f "$anchor_file"',
    'first=1',
    'while true; do',
    '  if [ -f ' + diag + ' ]; then',
    '    awk -v anchor_file="$anchor_file" -v first="$first" \'',
    '      { line[++n] = $0 }',
    '      END {',
    '        ac = 0',
    '        if (!first) {',
    '          while ((getline a < anchor_file) > 0) anchor[++ac] = a',
    '          close(anchor_file)',
    '        }',
    '        if (first) {',
    '          start = n - 199; if (start < 1) start = 1',
    '          for (i = start; i <= n; i++) if (line[i] != "") print line[i]',
    '        } else {',
    '          found = 0',
    '          if (ac > 0) {',
    '            for (i = 1; i + ac - 1 <= n; i++) {',
    '              ok = 1',
    '              for (j = 1; j <= ac; j++) if (line[i + j - 1] != anchor[j]) { ok = 0; break }',
    '              if (ok) { found = i; break }',
    '            }',
    '          }',
    '          if (found > 0) {',
    '            for (i = found + ac; i <= n; i++) if (line[i] != "") print line[i]',
    '          } else {',
    '            start = n - 19; if (start < 1) start = 1',
    '            for (i = start; i <= n; i++) if (line[i] != "") print line[i]',
    '          }',
    '        }',
    '        c = 0',
    '        for (i = n; i >= 1 && c < 3; i--) if (line[i] != "") last[++c] = line[i]',
    '        printf "" > anchor_file',
    '        for (i = c; i >= 1; i--) print last[i] > anchor_file',
    '        close(anchor_file)',
    '      }\' ' + diag,
    '    first=0',
    '  fi',
    '  sleep 0.4',
    'done',
    '',
  ].join('\n');
}

/**
 * 由平台与脚本路径生成右键菜单/控制台共用的结构化终端命令。
 * @param {'win32'|'darwin'|'linux'|string} platform
 * @param {string} scriptPath
 */
export function buildTerminalLogSpec(platform, scriptPath) {
  const normalized = normalizeHostPlatform(platform);
  if (!['win32', 'darwin', 'linux'].includes(normalized)) return { ok: false, error: '暂不支持当前系统' };
  const target = String(scriptPath || '');
  if (!target) return { ok: false, error: '无法确定终端脚本路径' };
  const isWindows = normalized === 'win32';
  const scriptName = isWindows ? 'logs/open-terminal-logs.ps1' : 'logs/open-terminal-logs.sh';
  const argv = isWindows
    ? ['powershell.exe', '-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', target]
    : ['sh', target];
  const command = isWindows
    ? 'powershell.exe -NoLogo -NoExit -ExecutionPolicy Bypass -File ' + quoteWindowsArg(target)
    : 'sh ' + shQuote(target);
  return { ok: true, platform: normalized, isWindows, scriptName, scriptPath: target, argv, command };
}

export function buildTerminalLogCommand() {
  const api = hostApi();
  if (!api) return { ok: false, error: '宿主环境不可用' };
  const platform = currentPlatform();
  if (!['win32', 'darwin', 'linux'].includes(platform)) return { ok: false, error: '暂不支持当前系统' };
  if (!api.files || typeof api.files.write !== 'function') return { ok: false, error: '当前宿主不支持文件写入' };
  const paths = logPaths(api, platform);
  if (!paths.diag) return { ok: false, error: '无法确定日志目录' };
  const isWindows = platform === 'win32';
  const scriptName = isWindows ? 'logs/open-terminal-logs.ps1' : 'logs/open-terminal-logs.sh';
  const content = isWindows ? buildWindowsLogScript(paths) : buildUnixLogScript(paths);
  let savedUrl = '';
  try {
    savedUrl = api.files.write(scriptName, isWindows ? '\uFEFF' + content : content) || '';
  } catch (e) {
    return { ok: false, error: '写入终端脚本失败：' + (e?.message || e) };
  }
  let scriptPath = '';
  if (api.dataDir) scriptPath = joinPath(platform, api.dataDir, 'files', scriptName);
  if (!scriptPath) scriptPath = fileUrlToPath(savedUrl, platform);
  const spec = buildTerminalLogSpec(platform, scriptPath);
  if (!spec.ok) return spec;
  return { ...spec, ok: true };
}
