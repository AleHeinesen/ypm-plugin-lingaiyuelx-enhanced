// 远程音源地址安全校验与有界下载。
// 统一供 shared/luoxue.js（播放器侧导入 URL）与 console/sources.mjs（控制台自定义仓库/直链）使用：
// - 只允许 https；
// - 拒绝 loopback / 私网 / 链路本地 / 保留地址（含 DNS 解析结果与重定向目标）；
// - 下载流式累计字节上限，超限立刻中止，不先 response.text() 全量读入。
// 不依赖 Node 专属模块的静态导入，QuickJS 环境可用；DNS 解析仅在 Node 等支持 node:dns 的宿主执行。

export const MAX_REMOTE_SCRIPT_BYTES = 4 * 1024 * 1024;
export const MAX_REMOTE_URL_LENGTH = 2048;
const MAX_REDIRECTS = 5;

let dnsResolverOverride = null;

/** 仅测试注入：fn(hostname) => Promise<string[]>（解析出的 IP 列表）。传 null 恢复默认。 */
export function setUrlDnsResolverForTest(resolver) {
  dnsResolverOverride = typeof resolver === 'function' ? resolver : null;
}

export function resetUrlDnsResolverForTest() {
  dnsResolverOverride = null;
}

let dnsModulePromise = null;
async function getNodeDns() {
  if (!dnsModulePromise) {
    dnsModulePromise = import('node:dns/promises')
      .then((mod) => (mod && mod.default) || mod)
      .catch(() => null);
  }
  return dnsModulePromise;
}

function isPrivateIPv4(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return true;
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = nums;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0/24, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function parseIPv4(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

/** 将 IPv6 文本解析为 16 字节数组；无法解析返回 null。 */
function parseIPv6(input) {
  let raw = String(input || '').trim().toLowerCase();
  if (!raw || raw.includes('%')) return null;
  if (raw.startsWith('[') && raw.endsWith(']')) raw = raw.slice(1, -1);
  let tail = null;
  const lastColon = raw.lastIndexOf(':');
  if (lastColon >= 0 && raw.slice(lastColon + 1).includes('.')) {
    const ipv4 = parseIPv4(raw.slice(lastColon + 1));
    if (!ipv4) return null;
    tail = [((ipv4[0] << 8) | ipv4[1]).toString(16), ((ipv4[2] << 8) | ipv4[3]).toString(16)];
    raw = raw.slice(0, lastColon + 1) + tail.join(':');
  }
  const doubleAt = raw.indexOf('::');
  if (doubleAt !== -1 && raw.indexOf('::', doubleAt + 2) !== -1) return null;
  let pieces;
  if (doubleAt !== -1) {
    const left = raw.slice(0, doubleAt);
    const right = raw.slice(doubleAt + 2);
    const leftParts = left ? left.split(':') : [];
    const rightParts = right ? right.split(':') : [];
    const missing = 8 - leftParts.length - rightParts.length;
    if (missing < 1) return null;
    pieces = [...leftParts, ...Array(missing).fill('0'), ...rightParts];
  } else {
    pieces = raw.split(':');
  }
  if (pieces.length !== 8) return null;
  const bytes = [];
  for (const piece of pieces) {
    if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
    const value = parseInt(piece, 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

function isPrivateIPv6(ip) {
  const bytes = parseIPv6(ip);
  if (!bytes) return true;
  const allZeroPrefix = bytes.slice(0, 10).every((b) => b === 0);
  // IPv4-mapped (::ffff:a.b.c.d) / IPv4-compatible (::a.b.c.d)：按内嵌 IPv4 判断
  if (allZeroPrefix && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isPrivateIPv4(bytes.slice(12).join('.'));
  }
  if (bytes.slice(0, 12).every((b) => b === 0)) return true; // :: 与 ::x 保留/环回
  if (bytes.every((b) => b === 0)) return true;
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    // NAT64 64:ff9b::/96：整段属于保留转换前缀，直接拒绝。
    return true;
  }
  if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7 ULA
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true; // fec0::/10 site-local
  if (bytes[0] === 0xff) return true; // multicast
  if (bytes[0] === 0x01 && bytes[1] === 0x00 && bytes.slice(2, 8).every((b) => b === 0)) return true; // 100::/64 discard
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true; // 2001:db8::/32 doc
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x02) return true; // 2001:2::/48 bench
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && (bytes[3] & 0xf0) === 0x10) return true; // 2001:10::/28 orchid
  // 仅允许全球单播 2000::/3
  if ((bytes[0] & 0xe0) !== 0x20) return true;
  return false;
}

export function isPrivateAddress(address) {
  const value = String(address || '').trim();
  if (!value) return true;
  const ipv4 = parseIPv4(value);
  if (ipv4) return isPrivateIPv4(value);
  if (value.includes(':')) return isPrivateIPv6(value);
  return true;
}

function isLocalHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === 'localhost.localdomain' || host === 'ip6-localhost' || host === 'ip6-loopback') return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home.arpa')) return true;
  return false;
}

function stripIpv6Brackets(hostname) {
  const host = String(hostname || '');
  if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
  return host;
}

/**
 * 同步静态校验：https 协议、URL 长度、凭据、主机名/字面 IP 的私网与保留地址。
 * @returns {{ url: URL, hostname: string, href: string }}
 */
export function validateRemoteUrlStatic(rawUrl, options = {}) {
  const raw = String(rawUrl || '').trim();
  const maxLength = Number.isFinite(options.maxLength) ? options.maxLength : MAX_REMOTE_URL_LENGTH;
  if (!raw) {
    const err = new Error('请填写音源地址');
    err.code = 'UNSAFE_URL';
    throw err;
  }
  if (raw.length > maxLength) {
    const err = new Error('地址过长');
    err.code = 'UNSAFE_URL';
    throw err;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    const err = new Error('地址格式不正确');
    err.code = 'UNSAFE_URL';
    throw err;
  }
  if (parsed.protocol !== 'https:') {
    const err = new Error('地址必须使用 https://（不允许 http 或其他协议）');
    err.code = 'UNSAFE_URL';
    throw err;
  }
  if (parsed.username || parsed.password) {
    const err = new Error('地址不允许包含用户名或密码');
    err.code = 'UNSAFE_URL';
    throw err;
  }
  const hostname = stripIpv6Brackets(parsed.hostname).toLowerCase();
  if (!hostname) {
    const err = new Error('地址缺少主机名');
    err.code = 'UNSAFE_URL';
    throw err;
  }
  const literalV4 = parseIPv4(hostname);
  const literalV6 = hostname.includes(':') ? parseIPv6(hostname) : null;
  if (literalV4 || literalV6) {
    const privateAddress = literalV4 ? isPrivateIPv4(hostname) : isPrivateIPv6(hostname);
    if (privateAddress) {
      const err = new Error('地址指向本机、内网、链路本地或保留地址，已拒绝：' + hostname);
      err.code = 'UNSAFE_URL';
      throw err;
    }
    return { url: parsed, hostname, href: parsed.href };
  }
  if (isLocalHostname(hostname)) {
    const err = new Error('地址指向本机或内网主机名，已拒绝：' + hostname);
    err.code = 'UNSAFE_URL';
    throw err;
  }
  return { url: parsed, hostname, href: parsed.href };
}

async function resolveHostAddresses(hostname, options = {}) {
  const override = typeof options.resolveHost === 'function' ? options.resolveHost : dnsResolverOverride;
  if (override) {
    const result = await override(hostname);
    if (Array.isArray(result)) return result.map((item) => String(item));
    if (typeof result === 'string' && result) return [result];
    return [];
  }
  const dns = await getNodeDns();
  if (!dns || typeof dns.lookup !== 'function') return null; // 非 Node/无 DNS 模块的运行环境只做静态校验
  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    return (Array.isArray(records) ? records : [records]).map((r) => (typeof r === 'string' ? r : r && r.address)).filter(Boolean);
  } catch (e) {
    const err = new Error('域名解析失败，无法验证目标地址安全性：' + (e && e.code ? e.code : (e && e.message ? e.message : String(e))));
    err.code = 'UNSAFE_URL';
    throw err;
  }
}

/**
 * 异步校验：静态规则 + DNS 解析后的所有 IP 均不得为私网/本地/保留地址。
 * @returns {Promise<{ url: URL, hostname: string, href: string, addresses: string[]|null }>}
 */
export async function validateRemoteUrl(rawUrl, options = {}) {
  const checked = validateRemoteUrlStatic(rawUrl, options);
  const addresses = await resolveHostAddresses(checked.hostname, options);
  if (addresses && addresses.length) {
    for (const address of addresses) {
      if (isPrivateAddress(address)) {
        const err = new Error('地址解析到本机、内网、链路本地或保留地址，已拒绝：' + checked.hostname + ' -> ' + address);
        err.code = 'UNSAFE_URL';
        throw err;
      }
    }
  } else if (addresses && addresses.length === 0) {
    const err = new Error('域名解析失败，无法验证目标地址安全性：' + checked.hostname);
    err.code = 'UNSAFE_URL';
    throw err;
  }
  return { ...checked, addresses };
}

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    try {
      const value = headers.get(name);
      if (value != null) return String(value);
    } catch (_) { /* fallback */ }
  }
  const lower = name.toLowerCase();
  if (typeof headers === 'object') {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) return String(headers[key]);
    }
  }
  return '';
}

function byteLengthOfText(text) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).byteLength;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

function decodeBytes(chunks, total) {
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(merged);
  let out = '';
  for (let i = 0; i < merged.length; i++) out += String.fromCharCode(merged[i]);
  try { return decodeURIComponent(escape(out)); } catch (_) { return out; }
}

async function readTextBounded(response, maxBytes) {
  const contentLength = getHeader(response.headers, 'content-length');
  if (contentLength && /^\d+$/.test(contentLength.trim()) && Number(contentLength.trim()) > maxBytes) {
    try { if (response.body && typeof response.body.cancel === 'function') await response.body.cancel(); } catch (_) {}
    throw new Error('内容过大');
  }
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    let total = 0;
    const chunks = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += chunk.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (_) {}
          throw new Error('内容过大');
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock && reader.releaseLock(); } catch (_) {}
    }
    return decodeBytes(chunks, total);
  }
  const text = await response.text();
  if (byteLengthOfText(text) > maxBytes) throw new Error('内容过大');
  return text;
}

/**
 * 下载远程文本：逐个重定向校验目标地址、流式累计字节上限。
 * 返回 { text, finalUrl }；错误保留 HTTP 状态等可读信息。
 */
export async function downloadRemoteText(rawUrl, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_REMOTE_SCRIPT_BYTES;
  const maxRedirects = Number.isFinite(options.maxRedirects) ? options.maxRedirects : MAX_REDIRECTS;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 20000;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持网络下载');
  const headers = options.headers || {};
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let currentUrl = String(rawUrl || '').trim();
  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const validated = await validateRemoteUrl(currentUrl, options);
      currentUrl = validated.href;
      const init = { headers, redirect: 'manual' };
      if (controller) init.signal = controller.signal;
      const response = await fetchImpl(currentUrl, init);
      const status = Number(response && response.status) || 0;
      const location = getHeader(response && response.headers, 'location');
      if (status >= 300 && status < 400 && location) {
        try { if (response.body && typeof response.body.cancel === 'function') await response.body.cancel(); } catch (_) {}
        if (hop >= maxRedirects) throw new Error('重定向次数过多');
        try {
          currentUrl = new URL(location, currentUrl).href;
        } catch (_) {
          throw new Error('重定向目标地址格式不正确');
        }
        continue;
      }
      if (response && response.url && String(response.url) !== currentUrl) {
        const finalChecked = await validateRemoteUrl(String(response.url), options);
        currentUrl = finalChecked.href;
      }
      if (!response || !response.ok) {
        const err = new Error('HTTP ' + (response && response.status ? response.status : 0));
        err.status = status;
        throw err;
      }
      const text = await readTextBounded(response, maxBytes);
      return { text, finalUrl: currentUrl };
    }
    throw new Error('重定向次数过多');
  } catch (e) {
    if (controller && controller.signal.aborted) throw new Error('请求超时');
    throw e;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
