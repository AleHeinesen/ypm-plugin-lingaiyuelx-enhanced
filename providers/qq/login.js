// QQ 音乐扫码登录。协议层（MQTT 编解码、二维码解码、请求签名）在各自模块里，
// 这里只负责「扫码拿到什么 → 怎么换成登录态」这一段业务逻辑。
//
// 与上游实现的差别：上游只把 uin / qqmusic_key / qrcode_id 三个字段送进 Login 兑换，
// 微信账号（uin 是 2^60 偏移的编码 ID，tmeLoginType=1）在这条路径上永远返回 1000/10006。
// 这里改成把 MQTT 推送的全部 cookie 字段都带上，并额外尝试几条不同的兑换路径。
import { cgi, clearSession, epoch, fail, session, syncActiveQQSession, verify } from './client.js';
import { t } from './i18n.js';
import { createQr, exchange as exchangeWxCode, pollStatus, STATUS as WX_STATUS } from './wxlogin.js';
import { createQr as createQqQr, exchange as exchangeQqCode, pollStatus as pollQqStatus, STATUS as QQ_STATUS } from './qqlogin.js';
import * as accounts from '../../shared/accounts.js';
import { cleanErrorText } from '../../shared/error-text.js';
import { getHost } from '../../shared/host-context.js';

// 后台请求发现登录态失效时通知前台的记录：账号 id -> 已提示的 invalidAt。
// 同一账号同一次失效只提示一次；重新登录/恢复后清掉，再次失效才会再提示。
const invalidNotice = new Map();
// 这些 signIn 错误来自切号竞态、未登录或扫码流程，并不代表当前凭据失效。
const NON_EXPIRED_SIGN_IN = /已切换|登录状态已变化|请先登录|已取消|扫码登录超时|缺少音乐库授权/;

/** 判断错误是否属于 QQ 凭据失效（而不是切号/未登录/网络/业务错误） */
export function isQQSignInExpired(error) {
  if (!error || error.code !== 'signIn') return false;
  return !NON_EXPIRED_SIGN_IN.test(String(error.message || ''));
}

function forgetQQInvalidNotice(id) {
  if (id === undefined || id === null) invalidNotice.clear();
  else invalidNotice.delete(String(id));
}

function toastQQSignInInvalid() {
  try {
    if (typeof getHost() !== 'undefined' && getHost() && getHost().ui && typeof getHost().ui.toast === 'function') {
      getHost().ui.toast(String(t('QQ音乐登录已失效，请重新登录')).slice(0, 120));
    }
  } catch (_) { /* 老版本宿主没有 ui.toast 时跳过提示 */ }
}

/**
 * 静默/后台路径遇到 QQ 登录失效时调用：
 * - 只标记当前活动且有 credential 的账号为 invalid（不删账号、不动凭据，便于重新登录/refresh）
 * - 持久化并同步活动会话，路由/官方桥据此跳过失效账号
 * - 前台 toast 提示一次；已失效的账号不再重复标记或提示
 * 返回 true 表示这是登录失效错误（非 signIn 或切号等错误返回 false）。
 */
export function markQQSignInInvalid(error) {
  if (!isQQSignInExpired(error)) return false;
  let saved = null;
  try { saved = accounts.current('qq'); } catch (_) { return true; }
  if (!saved || !saved.credential || !saved.credential.musickey) return true;
  if (saved.invalid) return true;
  const invalidAt = Date.now();
  const next = { ...saved, invalid: true, invalidAt };
  try {
    accounts.upsert('qq', next, { keepActive: true });
  } catch (_) { /* 持久化失败仍尽量提示前台 */ }
  try { syncActiveQQSession(); } catch (_) { /* 旧会话槽同步失败不影响失效标记 */ }
  const id = String(next.id);
  if (invalidNotice.get(id) !== invalidAt) {
    invalidNotice.set(id, invalidAt);
    toastQQSignInInvalid();
  }
  return true;
}

let attempt = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const binary = (text) => Uint8Array.from(atob(text), (x) => x.charCodeAt(0));
const encoded = (bytes) => btoa(String.fromCharCode(...bytes));

/** MQTT 推送的 cookie 是 {name: {value, domain, ...}} 结构，拍平成普通对象 */
function flattenCookies(raw) {
  const out = {};
  for (const [name, entry] of Object.entries(raw || {})) {
    const value = entry && typeof entry === 'object' && 'value' in entry ? entry.value : entry;
    if (value === undefined || value === null) continue;
    out[name] = String(value).trim().replace(/^"|"$/g, '');
  }
  return out;
}




/** 连上 MQTT 通道，等扫码结果；返回推送的 cookie 原文 */

/**
 * 把扫码推送的 cookie 换成可用的登录态。
 *
 * 这里不再假设「必须用 Login 兑换」：微信账号的 uin 是 2^60 偏移的编码 ID，
 * Login 兑换对它恒返回 1000/10006。改成依次尝试几条路径，先验证成功的那条胜出。
 * 所有路径都失败时，把每条的返回码一起报出来，便于定位。
 */

/** 从 Login 响应里挑出凭据字段；19 位 uin 走字符串，避免 Number 丢精度 */
function credentialOf(data, fallbackUin, loginType, euin) {
  const source = { ...(data?.data || {}), ...data };
  const pick = (...values) => {
    for (const v of values) {
      const text = String(v ?? '').trim();
      if (text && text !== '0') return text;
    }
    return '';
  };
  const uin = pick(source.str_musicid, source.musicid, source.uin, fallbackUin);
  const musickey = pick(source.musickey, source.musicKey);
  if (!uin || !musickey) fail('signIn', 'QQ音乐未签发正式登录凭据，请重新扫码');
  const result = { uin, musickey, loginType: source.loginType ?? loginType, euin, encryptUin: source.encryptUin || euin };
  for (const key of ['refresh_token', 'refresh_key', 'openid', 'access_token', 'unionid', 'expired_at', 'str_musicid']) {
    if (source[key] !== undefined) result[key] = source[key];
  }
  return result;
}

function parseQQCookieString(raw) {
  const text = String(raw || '').trim();
  const jar = {};
  if (!text) return jar;
  for (const part of text.split(/[;\r\n]+/)) {
    const i = part.indexOf('=');
    if (i > 0) {
      const k = part.slice(0, i).trim();
      const v = part.slice(i + 1).trim();
      if (k && v) jar[k] = v;
    }
  }
  return jar;
}

function cleanNumericUin(raw) {
  const s = String(raw || '').trim().replace(/^o0*/i, '');
  return /^\d+$/.test(s) && s !== '0' ? s : '';
}

function credentialFromQQCookie(rawCookie, fallbackUin = '') {
  const text = String(rawCookie || '').trim();
  const jar = text.includes('=') ? parseQQCookieString(text) : {};
  const musickey = String(jar.qqmusic_key || jar.qm_keyst || jar.musickey || (!text.includes('=') ? text : '')).trim();
  const uin = cleanNumericUin(fallbackUin)
    || cleanNumericUin(jar.qqmusic_uin)
    || cleanNumericUin(jar.wxuin)
    || cleanNumericUin(jar.uin)
    || cleanNumericUin(jar.p_uin);
  const euin = String(jar.euin || '').trim();
  const loginType = Number(jar.tmeLoginType) || (jar.wxuin || (uin && uin.length > 15) ? 1 : 2);
  return { uin, musickey, euin, loginType };
}

export async function signIn(opts = {}) {
  const host = getHost();
  const interactive = typeof host !== 'undefined' && typeof host.signInWait === 'function';
  if (!interactive) {
    // 老宿主回退到设置项 qq:loginMode 决定扫码方式
    const mode = typeof host.setting === 'function' ? host.setting('qq:loginMode') : '';
    if (mode === 'qq') return signInByQq();
    return signInByWeChat();
  }

  const current = ++attempt, generation = epoch();
  const deadline = Date.now() + 8 * 60 * 1000;
  const check = () => {
    if (current !== attempt || generation !== epoch()) fail('signIn', '扫码登录已取消，请重新点击登录');
    if (Date.now() >= deadline) fail('signIn', '扫码登录超时，请重新点击登录');
  };

  const groups = Array.isArray(opts.groups) ? opts.groups : undefined;
  const activeGroup = opts.activeGroup ? String(opts.activeGroup) : undefined;
  const tabs = [
    { id: 'wechat', label: t('微信扫码') },
    { id: 'qq', label: t('QQ 扫码') },
    { id: 'web', label: t('网页') },
    { id: 'cookie', label: t('Cookie') },
  ];
  const settingMode = typeof host.setting === 'function' ? host.setting('qq:loginMode') : '';
  let activeTab = opts.initialTab || (settingMode === 'qq' ? 'qq' : 'wechat');
  let switchedGroup = '';

  function prompt(spec = {}) {
    host.signInPrompt({ ...(groups ? { groups, activeGroup } : {}), tabs, activeTab, ...spec });
  }

  function webPrompt({ text = '', error = '', busy = false } = {}) {
    prompt({
      text: text || t('打开 QQ 音乐官方登录页面，支持 QQ 账号密码、QQ 扫码与微信扫码登录，登录完成后自动同步账号。'),
      error, busy, submitText: t('打开官方登录页'),
    });
  }

  function cookiePrompt({ text = '', error = '', busy = false } = {}) {
    prompt({
      text: text || t('可粘贴从 y.qq.com 复制的完整 Cookie（自动识别 uin 与 qqmusic_key），或分别填写。'),
      error, busy, submitText: t('验证并登录'),
      fields: [
        { key: 'uin', label: t('账号 ID（粘贴完整 Cookie 时可留空）'), placeholder: t('QQ 号或微信 wxuin 数字 ID') },
        { key: 'cookie', label: t('Cookie 或 qqmusic_key'), placeholder: t('粘贴完整 Cookie 或 qqmusic_key 值'), type: 'multiline' },
      ],
    });
  }

  try {
    while (Date.now() < deadline) {
      check();

      if (activeTab === 'wechat') {
        prompt({ text: t('正在获取微信登录二维码…') });
        let qr;
        try {
          qr = await createQr();
        } catch (e) {
          check();
          prompt({ error: String(e?.message || e) });
          const ev = await host.signInWait(0);
          if (!ev || ev.type === 'cancel') fail('signIn', '扫码登录已取消，请重新点击登录');
          if (ev.type === 'group' && ev.id && ev.id !== activeGroup) { switchedGroup = ev.id; return { __switchGroup: ev.id }; }
          if (ev.type === 'tab' && ev.id) activeTab = ev.id;
          continue;
        }
        check();
        prompt({ qr: qr.image, text: t('请用微信扫描二维码，并在手机上确认登录') });
        let wxCode = '';
        let switched = false;
        while (Date.now() < deadline) {
          check();
          const raced = await Promise.race([
            pollStatus(qr.uuid).then((s) => ({ kind: 'poll', status: s })).catch((e) => ({ kind: 'err', err: e })),
            host.signInWait(0).then((ev) => ({ kind: 'ev', ev })),
          ]);
          if (raced.kind === 'ev') {
            const ev = raced.ev;
            if (!ev || ev.type === 'cancel') fail('signIn', '扫码登录已取消，请重新点击登录');
            if (ev.type === 'group' && ev.id && ev.id !== activeGroup) { switchedGroup = ev.id; return { __switchGroup: ev.id }; }
            if (ev.type === 'tab' && ev.id && ev.id !== activeTab) { activeTab = ev.id; switched = true; break; }
            continue;
          }
          if (raced.kind === 'err') {
            prompt({ error: String(raced.err?.message || raced.err) });
            const ev = await host.signInWait(0);
            if (!ev || ev.type === 'cancel') fail('signIn', '扫码登录已取消，请重新点击登录');
            if (ev.type === 'group' && ev.id && ev.id !== activeGroup) { switchedGroup = ev.id; return { __switchGroup: ev.id }; }
            if (ev.type === 'tab' && ev.id) { activeTab = ev.id; switched = true; }
            break;
          }
          const status = raced.status;
          const hint = WX_STATUS[status.code];
          if (hint !== undefined) prompt({ qr: qr.image, text: t(hint) });
          if (status.code === 405) { wxCode = status.wxCode; break; }
          if (status.code === 402) break;
          if (status.code === 403) {
            prompt({ error: t('已在微信中取消登录，请切换方式或重试') });
            const ev = await host.signInWait(0);
            if (!ev || ev.type === 'cancel') fail('signIn', '扫码登录已取消，请重新点击登录');
            if (ev.type === 'group' && ev.id && ev.id !== activeGroup) { switchedGroup = ev.id; return { __switchGroup: ev.id }; }
            if (ev.type === 'tab' && ev.id) { activeTab = ev.id; switched = true; }
            break;
          }
        }
        if (switched) continue;
        if (!wxCode) { prompt({ text: t('二维码已过期，正在刷新…') }); continue; }
        const data = await exchangeWxCode(wxCode);
        check();
        const credential = credentialOf(data, '', 1, '');
        return await finish(credential, check);
      }

      if (activeTab === 'qq') {
        prompt({ text: t('正在获取 QQ 登录二维码…') });
        let qr;
        try {
          qr = await createQqQr();
        } catch (e) {
          check();
          prompt({ error: String(e?.message || e) });
          const ev = await host.signInWait(0);
          if (!ev || ev.type === 'cancel') fail('signIn', '扫码登录已取消，请重新点击登录');
          if (ev.type === 'group' && ev.id && ev.id !== activeGroup) { switchedGroup = ev.id; return { __switchGroup: ev.id }; }
          if (ev.type === 'tab' && ev.id) activeTab = ev.id;
          continue;
        }
        check();
        const qrContent = qr.content || qr.image;
        prompt({ qr: qrContent, text: t('请用手机 QQ 扫描二维码，并在手机上确认登录') });
        let done = null;
        let switched = false;
        while (Date.now() < deadline) {
          check();
          const ev = await host.signInWait(1000);
          if (ev) {
            if (ev.type === 'cancel') fail('signIn', '扫码登录已取消，请重新点击登录');
            if (ev.type === 'group' && ev.id && ev.id !== activeGroup) { switchedGroup = ev.id; return { __switchGroup: ev.id }; }
            if (ev.type === 'tab' && ev.id && ev.id !== activeTab) { activeTab = ev.id; switched = true; break; }
            continue;
          }
          const status = await pollQqStatus(qr.qrsig);
          check();
          const hint = QQ_STATUS[status.code];
          if (hint !== undefined && hint) prompt({ qr: qrContent, text: t(hint) });
          if (status.code === 0) { done = status; break; }
          if (status.code === 65) break;
          if (status.code === 68) {
            prompt({ error: t('已在手机上取消登录，请切换方式或重试') });
            const ev2 = await host.signInWait(0);
            if (!ev2 || ev2.type === 'cancel') fail('signIn', '扫码登录已取消，请重新点击登录');
            if (ev2.type === 'group' && ev2.id && ev2.id !== activeGroup) { switchedGroup = ev2.id; return { __switchGroup: ev2.id }; }
            if (ev2.type === 'tab' && ev2.id) { activeTab = ev2.id; switched = true; }
            break;
          }
        }
        if (switched) continue;
        if (!done) { prompt({ text: t('二维码已过期，正在刷新…') }); continue; }
        const data = await exchangeQqCode(done.uin, done.sigx);
        check();
        const credential = credentialOf(data, done.uin, 2, '');
        return await finish(credential, check);
      }

      if (activeTab === 'web') {
        webPrompt();
        while (Date.now() < deadline && activeTab === 'web') {
          const ev = await host.signInWait(0);
          if (!ev || ev.type === 'cancel') fail('signIn', '扫码登录已取消，请重新点击登录');
          if (ev.type === 'group' && ev.id && ev.id !== activeGroup) { switchedGroup = ev.id; return { __switchGroup: ev.id }; }
          if (ev.type === 'tab' && ev.id) { activeTab = ev.id; break; }
          if (ev.type === 'submit') {
            if (typeof host.webSignIn !== 'function') { webPrompt({ error: t('当前宿主环境不支持内置网页登录') }); continue; }
            webPrompt({ busy: true, text: t('请在弹出的 QQ 音乐官方页面点击登录…') });
            try {
              const res = await host.webSignIn({
                url: 'https://y.qq.com/',
                cookiesOf: 'https://y.qq.com/',
                until: ['qqmusic_key'],
                keepSignIn: true,
              });
              const parsed = credentialFromQQCookie(res?.cookie);
              if (!parsed.uin || !parsed.musickey) {
                webPrompt({ error: t('未能从网页 Cookie 中提取完整登录凭据，请改用扫码或手动粘贴 Cookie') });
                continue;
              }
              return await finish({ uin: parsed.uin, musickey: parsed.musickey, loginType: parsed.loginType, euin: parsed.euin, encryptUin: parsed.euin }, check);
            } catch (e) {
              const msg = String(e?.message || e || '');
              if (/closed/i.test(msg)) webPrompt();
              else webPrompt({ error: msg || t('网页登录失败，请改用其他登录方式') });
            }
          }
        }
        continue;
      }

      if (activeTab === 'cookie') {
        cookiePrompt();
        while (Date.now() < deadline && activeTab === 'cookie') {
          const ev = await host.signInWait(0);
          if (!ev || ev.type === 'cancel') fail('signIn', '扫码登录已取消，请重新点击登录');
          if (ev.type === 'group' && ev.id && ev.id !== activeGroup) { switchedGroup = ev.id; return { __switchGroup: ev.id }; }
          if (ev.type === 'tab' && ev.id) { activeTab = ev.id; break; }
          if (ev.type === 'submit') {
            const parsed = credentialFromQQCookie(ev.values?.cookie, ev.values?.uin);
            if (!parsed.musickey) { cookiePrompt({ error: t('请填写 qqmusic_key 或粘贴包含 qqmusic_key 的完整 Cookie') }); continue; }
            if (!parsed.uin) { cookiePrompt({ error: t('未从 Cookie 中识别到账号 ID，请在上方补充填写 QQ 号或微信数字 ID') }); continue; }
            cookiePrompt({ busy: true });
            try {
              return await finish({ uin: parsed.uin, musickey: parsed.musickey, loginType: parsed.loginType, euin: parsed.euin, encryptUin: parsed.euin }, check);
            } catch (e) {
              cookiePrompt({ error: String(e?.message || e) });
            }
          }
        }
        continue;
      }

      activeTab = 'wechat';
    }
    fail('signIn', '扫码登录超时，请重新点击登录');
  } finally {
    if (current === attempt && !switchedGroup) host.signInPrompt();
  }
}

/** 微信扫码：微信开放平台 OAuth → code → Login 换凭据 */
async function signInByWeChat() {
  const current = ++attempt, generation = epoch();
  const deadline = Date.now() + 8 * 60 * 1000;
  const check = () => {
    if (current !== attempt || generation !== epoch()) fail('signIn', '扫码登录已取消，请重新点击登录');
    if (Date.now() >= deadline) fail('signIn', '扫码登录超时，请重新点击登录');
  };
  try {
    for (let failures = 0; Date.now() < deadline;) {
      check();
      getHost().signInPrompt({ text: t('正在获取微信登录二维码…') });
      let qr;
      try {
        qr = await createQr();
      } catch (e) {
        check();
        if (!e.retryable || failures++ >= 2) throw e;
        getHost().signInPrompt({ text: t('网络暂时不稳定，正在重试…') });
        await sleep(1500 * failures);
        continue;
      }
      check();
      getHost().signInPrompt({ qr: qr.image, text: t('请用微信扫描二维码，并在手机上确认登录') });

      let wxCode = '';
      while (Date.now() < deadline) {
        check();
        const status = await pollStatus(qr.uuid);
        check();
        const hint = WX_STATUS[status.code];
        if (hint !== undefined) getHost().signInPrompt({ qr: qr.image, text: t(hint) });
        if (status.code === 405) { wxCode = status.wxCode; break; }
        if (status.code === 402) break;
        if (status.code === 403) fail('signIn', '已在微信中取消登录，请重新扫码');
        if (!(status.code in WX_STATUS)) fail('failed', t('微信返回了未知状态（{code}）', { code: status.code }));
      }
      if (!wxCode) { getHost().signInPrompt({ text: t('二维码已过期，正在刷新…') }); failures = 0; continue; }

      const data = await exchangeWxCode(wxCode);
      check();
      const credential = credentialOf(data, '', 1, '');
      if (!credential.musickey) fail('signIn', '微信登录成功但 QQ 音乐未签发凭据，请重试');
      return await finish(credential, check);
    }
    fail('signIn', '扫码登录超时，请重新点击登录');
  } finally {
    if (current === attempt) getHost().signInPrompt();
  }
}

/** QQ 号扫码：ptlogin2 → ptsigx → oauth2.0/authorize → QQConnectLogin */
async function signInByQq() {
  const current = ++attempt, generation = epoch();
  const deadline = Date.now() + 8 * 60 * 1000;
  const check = () => {
    if (current !== attempt || generation !== epoch()) fail('signIn', '扫码登录已取消，请重新点击登录');
    if (Date.now() >= deadline) fail('signIn', '扫码登录超时，请重新点击登录');
  };
  try {
    for (let failures = 0; Date.now() < deadline;) {
      check();
      getHost().signInPrompt({ text: t('正在获取 QQ 登录二维码…') });
      let qr;
      try {
        qr = await createQqQr();
      } catch (e) {
        check();
        if (!e.retryable || failures++ >= 2) throw e;
        getHost().signInPrompt({ text: t('网络暂时不稳定，正在重试…') });
        await sleep(1500 * failures);
        continue;
      }
      check();
      const inPlayer = typeof getHost() !== 'undefined' && getHost() && !getHost().__console;
      if (inPlayer && !qr.content) return await signInByWeChat();
      getHost().signInPrompt({ qr: inPlayer ? qr.content : qr.image, text: t('请用手机 QQ 扫描二维码，并在手机上确认登录') });

      let done = null;
      while (Date.now() < deadline) {
        check();
        const status = await pollQqStatus(qr.qrsig);
        check();
        const hint = QQ_STATUS[status.code];
        if (hint !== undefined && hint) getHost().signInPrompt({ qr: inPlayer ? qr.content : qr.image, text: t(hint) });
        if (status.code === 0) { done = status; break; }
        if (status.code === 65) break;
        if (status.code === 68) fail('signIn', '已在手机上取消登录，请重新扫码');
        if (!(status.code in QQ_STATUS)) fail('failed', t('QQ 返回了未知状态（{code}）', { code: status.code }));
        await sleep(1000);
      }
      if (!done) { getHost().signInPrompt({ text: t('二维码已过期，正在刷新…') }); failures = 0; continue; }

      const data = await exchangeQqCode(done.uin, done.sigx);
      check();
      const credential = credentialOf(data, done.uin, 2, '');
      if (!credential.musickey) fail('signIn', 'QQ 登录成功但 QQ 音乐未签发凭据，请重试');
      return await finish(credential, check);
    }
    fail('signIn', '扫码登录超时，请重新点击登录');
  } finally {
    if (current === attempt) getHost().signInPrompt();
  }
}

/** 手机 App 扫码：MQTT 推送 cookie → Login 兑换（只有 QQ 号账号走这条） */

/** 登录收尾：复核凭据、写入多账号表、设为当前账号 */
async function finish(credential, check) {
  const user = await verify(credential, check);
  check();
  // 登录只写入账号表；是否切到它由 switchAccount 决定。
  // 这样已登录状态下也能继续登录新账号，不会把当前账号顶掉。
  const existing = accounts.list('qq').find((a) => a.id === String(credential.uin));
  const hadActive = !!accounts.current('qq');
  accounts.upsert('qq', {
    id: String(credential.uin),
    name: user.name,
    imageUrl: user.imageUrl || '',
    loginType: credential.loginType,
    credential,
    invalid: false,
    invalidAt: 0,
  }, { keepActive: true });
  forgetQQInvalidNotice(credential.uin);
  // 没有当前账号（首次登录或退出当前账号后新登录）时新账号自动成为当前
  if (!hadActive) accounts.setActive('qq', String(credential.uin));
  syncActiveQQSession();
  return user;
}


/**
 * 手动填 cookie 登录。
 * 用户在浏览器登录 y.qq.com 后可以拿到 qqmusic_key + qqmusic_uin（或微信的 wxuin）。
 * 这条路绕过扫码，适合扫码通道不可用、或想直接搬用已有会话的场景。
 * input: { uin, musickey, loginType? }
 */
export async function signInByCookie(input = {}) {
  const uin = String(input.uin ?? '').trim();
  const musickey = String(input.musickey ?? '').trim();
  if (!uin || !musickey) fail('setup', '请同时填写账号 ID 和登录凭据');
  if (!/^\d+$/.test(uin)) fail('setup', '账号 ID 应该是一串数字');
  const loginType = Number(input.loginType) || (uin.length > 15 ? 1 : 6);
  const credential = { uin, musickey, loginType };
  const generation = epoch();
  const check = () => { if (generation !== epoch()) fail('signIn', '登录状态已变化，请重试'); };
  return await finish(credential, check);
}

// signIn 只负责登录，不负责切换：已登录时再登录会新增账号，当前账号保持不变。
export async function account() {
  // 多账号：优先看设置项 qq:activeAccount（插件设置里能直接切），
  // 没设置就沿用控制台写入的 active 指针。
  // 不能回落到 session —— signOut 只是把 active 清空，session 里还留着凭据，
  // 一回落就等于「退出登录后刷新又登上了」。
  // 先按墓碑清理一遍：宿主内存里可能还留着控制台删掉的账号
  accounts.purge('qq');
  const chosen = typeof getHost().setting === 'function' ? getHost().setting('qq:activeAccount') : '';
  const all = accounts.list('qq');
  const saved = (chosen && all.find((a) => a.id === String(chosen))) || accounts.current('qq');
  if (!saved) return null;
  const credential = saved.credential;
  const generation = epoch();
  if (!credential || !credential.musickey) return null;
  const check = () => { if (generation !== epoch()) fail('signIn', '登录状态已变化，请重新扫码'); };
  const revive = (target) => {
    // 登录态恢复正常：把「已失效」标记摘掉，控制台的红色提示也就没了
    if (target && (target.invalid || target.invalidAt)) {
      accounts.upsert('qq', { ...target, invalid: false, invalidAt: 0 }, { keepActive: true });
    }
    if (target) forgetQQInvalidNotice(target.id);
  };
  try {
    const user = await verify(credential, check);
    revive(saved);
    return user;
  } catch (e) {
    if (e.code !== 'signIn') throw e;
    if (credential.refresh_token && credential.refresh_key) {
      try {
        const data = await cgi('music.login.LoginServer', 'Login', { ...credential, musicid: credential.uin, str_musicid: credential.uin, loginMode: 2 }, { platform: 'android', session: credential, comm: { tmeLoginType: credential.loginType || 6 } });
        check();
        const fresh = credentialOf(data, credential.uin, credential.loginType, credential.euin);
        if (saved) accounts.upsert('qq', { ...saved, credential: fresh, invalid: false, invalidAt: 0 }, { keepActive: true });
        if (saved) forgetQQInvalidNotice(saved.id);
        return await verify(fresh, check);
      } catch (error) { if (error.code !== 'signIn') throw error; }
    }
    // 凭据失效：不删账号，只标记，控制台会显示「登录已失效」，
    // 用户还能看到它、重新登录一次就能接着用（删不删由用户决定）。
    if (generation === epoch() && saved) {
      accounts.upsert('qq', { ...saved, invalid: true, invalidAt: Date.now() }, { keepActive: true });
    } else if (generation === epoch()) clearSession();
    return null;
  }
}

/** 退出只切走当前账号，凭据留在账号表里，随时可以切回来 */
export function cancelSignIn() {
  attempt++;
}

export function signOut() {
  attempt++;
  accounts.setActive('qq', '');
  // session 是历史遗留的单一凭据槽，清掉它才不会在别处被回落到
  clearSession();
}

/** 真正清空：删掉所有账号和 session（给「清除全部登录」用） */
export function clearAll() {
  attempt++;
  accounts.clear('qq');
  clearSession();
}

/** 账号管理：列出 / 切换 / 删除 */
export function accounts_() {
  // 宿主每隔几秒会把内存里的 storage 整表写回磁盘，控制台删掉的账号会被写回来；
  // 这里按 settings 里的墓碑再清一遍，宿主内存副本也就干净了。
  accounts.purge('qq');
  return accounts.publicView('qq');
}

/** 逐个检查账号登录态，更新「已失效」标记（控制台的「检查登录状态」用）；只有确实过期才标记失效，网络错误不动标记 */
export async function verifyAccounts() {
  const generation = epoch();
  for (const saved of accounts.list('qq')) {
    if (generation !== epoch()) break;
    if (!saved.credential || !saved.credential.musickey) {
      accounts.upsert('qq', { ...saved, invalid: true, invalidAt: Date.now() }, { keepActive: true });
      continue;
    }
    try {
      const user = await verify(saved.credential, () => {});
      accounts.upsert('qq', { ...saved, name: user.name || saved.name, imageUrl: user.imageUrl || saved.imageUrl || '', invalid: false, invalidAt: 0 }, { keepActive: true });
      forgetQQInvalidNotice(saved.id);
    } catch (e) {
      if (e && e.code === 'signIn') {
        accounts.upsert('qq', { ...saved, invalid: true, invalidAt: Date.now() }, { keepActive: true });
      } else {
        console.warn('[qq] 检查账号「' + (saved.name || saved.id) + '」登录态失败：' + cleanErrorText(e));
      }
    }
  }
  syncActiveQQSession();
  return accounts.publicView('qq');
}
export function switchAccount(id) {
  const found = accounts.list('qq').find((a) => a.id === String(id));
  if (!found) fail('unavailable', '找不到这个账号');
  accounts.setActive('qq', found.id);
  syncActiveQQSession();
  return accounts.publicView('qq');
}
export function removeAccount(id) {
  accounts.remove('qq', String(id));
  if (accounts.current('qq')) syncActiveQQSession();
  else clearSession();
  return accounts.publicView('qq');
}
