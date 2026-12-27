// 控制台探针日志的有界写入与敏感字段脱敏工具。
// 目标：日志只保留最近 2MB（超过后轮转 .1），写入前清除常见凭据/签名参数，
// 同时保留足以定位问题的上下文，避免探针日志无限增长或泄漏 cookie/token。
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const MAX_PROBE_LOG_BYTES = 2 * 1024 * 1024;

const SENSITIVE_KEYS = [
  'set-cookie', 'cookie', 'authorization', 'proxy-authorization',
  'token', 'access-token', 'access_token', 'refresh-token', 'refresh_token',
  'vkey', 'guid', 'sign', 'signature', 'encryptuin', 'encrypt_uin',
  'password', 'passwd', 'pwd', 'secret', 'client-secret', 'client_secret',
  'api-key', 'api_key', 'musickey', 'csrf-token', 'csrf_token',
].map((key) => key.replace(/[-_]/g, '[-_]?')).join('|');

const HEADER_LINE_RE = /(^|\n)([ \t]*(?:set-cookie|cookie|authorization|proxy-authorization)[ \t]*:[ \t]*)([^\r\n]+)/gi;
const QUOTED_VALUE_RE = new RegExp(
  `(["']?(?:${SENSITIVE_KEYS})["']?[ \\t]*[:=][ \\t]*)(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,;&}\\]]+)`,
  'gi',
);
const BARE_VALUE_RE = new RegExp(
  `((?:^|[\\s?&;,{(\\[])(?:${SENSITIVE_KEYS})[ \\t]*=[ \\t]*)([^\\s,;&}\\]]+)`,
  'gi',
);

/** 脱敏常见敏感字段（JSON / key=value / Header 形式），保留字段名和上下文。 */
export function redactSensitiveText(input) {
  let text = String(input == null ? '' : input);
  if (!text) return text;
  // 整行 Cookie/Authorization 头部可能包含以分号分隔的多个凭据，整段隐藏。
  text = text.replace(HEADER_LINE_RE, (_, lead, prefix) => lead + prefix + '[REDACTED]');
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
