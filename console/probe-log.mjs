// 控制台探针日志的有界写入与敏感字段脱敏工具。
// 目标：日志只保留最近 2MB（超过后轮转 .1），写入前清除常见凭据/签名参数，
// 同时保留足以定位问题的上下文，避免探针日志无限增长或泄漏 cookie/token。
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const MAX_PROBE_LOG_BYTES = 2 * 1024 * 1024;

const SENSITIVE_KEYS = [
  'set-cookie', 'cookie', 'authorization', 'proxy-authorization', 'x-csrf-token', 'csrf-token', 'csrf_token',
  'token', 'access-token', 'access_token', 'refresh-token', 'refresh_token',
  'musickey', 'qqmusic_key', 'music_u', 'MUSIC_U', 'pt4_token',
  'vkey', 'guid', 'sign', 'signature', 'encryptuin', 'encrypt_uin',
  'password', 'passwd', 'pwd', 'secret', 'client-secret', 'client_secret',
  'api-key', 'api_key', 'csrf', '__csrf',
  'uin', 'p_uin', 'skey', 'p_skey', 'psrf_qqunionid', 'psrf_qqopenid', 'psrf_qqaccess_token',
  'wxuin', 'wxopenid', 'wxrefresh_token',
].map((key) => key.replace(/[-_]/g, '[-_]?')).join('|');

// 允许行首带 HH:MM:SS / [level] 等前缀；Cookie/Authorization 行整段隐藏到行尾，
// 覆盖 Bearer token、分号分隔的多值 Cookie 与 Set-Cookie 属性。
const HEADER_LINE_RE = /(^|\n)([^\r\n]*?(?:set-cookie|cookie|authorization|proxy-authorization|x-csrf-token|csrf-token)[ \t]*:[ \t]*)([^\r\n]+)/gi;
const BEARER_TOKEN_RE = /\b(Bearer)[ \t]+[^\s,;]+/gi;
const QUOTED_VALUE_RE = new RegExp(
  `(["']?(?:${SENSITIVE_KEYS})["']?[ \\t]*[:=][ \\t]*)(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,;&}]+)`,
  'gi',
);
const BARE_VALUE_RE = new RegExp(
  `((?:^|[\\s?&;,{(\\[])(?:${SENSITIVE_KEYS})[ \\t]*=[ \\t]*)([^\\s,;&}]+)`,
  'gi',
);

/** 脱敏常见敏感字段（JSON / key=value / Header 形式），保留字段名和上下文。 */
export function redactSensitiveText(input) {
  let text = String(input == null ? '' : input);
  if (!text) return text;
  // 整行 Cookie/Authorization 头部可能包含以分号分隔的多个凭据，整段隐藏。
  text = text.replace(HEADER_LINE_RE, (_, lead, prefix) => lead + prefix + '[REDACTED]');
  // 非 Header 位置的 Bearer token 也整体隐藏，避免只保留首段。
  text = text.replace(BEARER_TOKEN_RE, (_, scheme) => scheme + ' [REDACTED]');
  // JSON 字段及带引号的 key=value。
  text = text.replace(QUOTED_VALUE_RE, (_, prefix) => prefix + '[REDACTED]');
  // URL 查询串/表单体里的 key=value（前面不是敏感键的一部分）。
  text = text.replace(BARE_VALUE_RE, (_, prefix) => prefix + '[REDACTED]');
  return text;
}

function boundLineBytes(text, maxBytes) {
  let out = String(text);
  if (!out.endsWith('\n')) out += '\n';
  const buf = Buffer.from(out, 'utf8');
  if (buf.length <= maxBytes) return out;
  const marker = '…';
  let tail = buf.subarray(buf.length - Math.max(1, maxBytes - Buffer.byteLength(marker, 'utf8') - 1)).toString('utf8');
  let result = marker + tail;
  if (!result.endsWith('\n')) result += '\n';
  while (Buffer.byteLength(result, 'utf8') > maxBytes && result.length > 1) {
    result = result.slice(1);
  }
  return result;
}

/** 有界追加一行日志：超过上限时轮转 .1（保留最新），异常不影响主流程。 */
export function appendBoundedLogLine(filePath, line, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? Math.floor(options.maxBytes) : MAX_PROBE_LOG_BYTES;
  const text = boundLineBytes(line, maxBytes);
  const bytes = Buffer.byteLength(text, 'utf8');
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    let currentSize = 0;
    if (existsSync(filePath)) {
      try { currentSize = statSync(filePath).size; } catch (_) { currentSize = 0; }
    }
    if (currentSize > 0 && currentSize + bytes > maxBytes) {
      const rotated = filePath + '.1';
      try { if (existsSync(rotated)) rmSync(rotated, { force: true }); } catch (_) { /* 忽略 */ }
      try {
        renameSync(filePath, rotated);
      } catch (_) {
        try { writeFileSync(filePath, '', 'utf8'); } catch (_) { /* 忽略 */ }
      }
    }
    appendFileSync(filePath, text, 'utf8');
  } catch (_) {
    // 落盘失败不影响主流程。
  }
}

/** 创建带脱敏和轮转的日志写入函数。 */
export function createProbeLogWriter(filePath, options = {}) {
  return (line) => {
    appendBoundedLogLine(filePath, redactSensitiveText(line), options);
  };
}

/**
 * 安装控制台探针日志：先脱敏消息体，再添加时间戳写入 YPM_PROBE_LOG，
 * 同时镜像 console.log/warn/error。返回 log 与 restore。
 */
export function createProbeLogger(filePath, options = {}) {
  const targetConsole = options.console || console;
  const append = createProbeLogWriter(filePath, options);
  const rawLog = targetConsole.log.bind(targetConsole);
  const stamp = () => new Date().toISOString().slice(11, 19);
  const log = (msg) => {
    const line = stamp() + ' ' + redactSensitiveText(String(msg == null ? '' : msg));
    rawLog(line);
    try { append(line + '\n'); } catch (_) { /* 落盘失败不影响主流程 */ }
  };
  const originals = {};
  for (const level of ['log', 'warn', 'error']) {
    originals[level] = targetConsole[level];
    const original = targetConsole[level].bind(targetConsole);
    targetConsole[level] = (...args) => {
      original(...args);
      try {
        const message = redactSensitiveText(args.map(String).join(' '));
        const line = stamp() + ' [' + level + '] ' + message;
        append(line + '\n');
      } catch (_) { /* 忽略 */ }
    };
  }
  const restore = () => {
    for (const level of ['log', 'warn', 'error']) {
      if (originals[level]) targetConsole[level] = originals[level];
    }
  };
  return { log, restore };
}
