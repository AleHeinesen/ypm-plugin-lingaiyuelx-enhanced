// console-launcher.js：把 Web 控制台挂在插件生命周期上。
//
// 宿主能力（见插件文档 host.spawn）：
//   - 插件可以启动本机程序，需要 permissions.process + 用户勾选「允许运行本机程序」
//   - 「插件停止时，它启动的程序会一起结束」——正常停用插件时成立
//
// 所以：模块加载时 spawn 一个 node 跑 server.mjs。
// 另外 server.mjs 自己也会盯父进程，宿主被强杀时也能退出，双保险。

import { setConsoleAlive } from './console-state.js';
import { getHost } from './host-context.js';

const CONSOLE_PORT = 47800;
export const CONSOLE_LAUNCH_FAILURE_MESSAGE = "控制台未能启动：请确认已安装 Node.js 18+，并在插件菜单开启「允许运行本机程序」，然后重新加载插件";
let consoleProc = null;
let consoleTried = false;

/** 控制台是否已经在跑：探测端口比看进程靠谱 */
async function consoleAlive() {
  try {
    const res = await fetch(`http://127.0.0.1:${CONSOLE_PORT}/api/status`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch (_) {
    return false;
  }
}

// node 在各个平台的常见安装位置。
// 宿主的 spawn 会先查 PATH，再查 Homebrew 等目录，但 GUI 应用继承的 PATH
// 往往不含 nvm / volta 之类装出来的 node，所以这里再补几个候选。
// Windows 优先 Program Files x64/x86 下的 node.exe，最后才回退 PATH 的 `node`；
// 候选按顺序 spawn，命中即停止。若 Program Files 里是过旧（<18）或损坏的 Node，
// 请更新/卸载该安装，或调整其权限/路径后重新加载插件，让候选能落到可用的 node。
export function nodeCandidates() {
  const host = getHost();
  const platform = (host && host.platform) || "";
  if (platform === "windows") {
    return [
      "C:/Program Files/nodejs/node.exe",
      "C:/Program Files (x86)/nodejs/node.exe",
      "node",
    ];
  }
  if (platform === "darwin") {
    return [
      "node",
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      "/usr/bin/node",
    ];
  }
  return [
    "node",
    "/usr/bin/node",
    "/usr/local/bin/node",
    "/snap/bin/node",
  ];
}

function notifyLaunchFailure(message) {
  try {
    const host = getHost();
    if (host && host.ui && typeof host.ui.toast === "function") {
      const text = typeof host.t === "function" ? host.t(message) : message;
      host.ui.toast(String(text).slice(0, 120));
      return true;
    }
  } catch (_) { /* 老版本宿主没有 ui.toast 时只写日志 */ }
  return false;
}

function resetConsoleProcess(proc) {
  if (consoleProc !== proc) return;
  consoleProc = null;
  consoleTried = false;
  setConsoleAlive(false);
  console.warn("[console] 控制台进程已退出，下次操作将尝试重新拉起");
}

function watchConsoleProcess(proc) {
  if (!proc) return;
  const onExit = () => resetConsoleProcess(proc);
  // 真实宿主 3.2.0 的 host.spawn 返回冻结普通对象：只有 wait()，没有事件接口，
  // 也没有 exitCode/killed 属性。wait() resolve/reject 都表示进程已结束。
  if (typeof proc.wait === "function") {
    try {
      Promise.resolve(proc.wait()).then(onExit, onExit);
      return;
    } catch (_) {
      onExit();
      return;
    }
  }
  try {
    if (typeof proc.once === "function") {
      proc.once("exit", onExit);
      proc.once("close", onExit);
    } else if (typeof proc.on === "function") {
      proc.on("exit", onExit);
    }
  } catch (_) { /* 老宿主返回的进程对象可能没有事件接口 */ }
}

function launch(options = {}) {
  const notify = options.notify !== false;
  if (consoleTried) return false;
  consoleTried = true;
  const failureMessage = CONSOLE_LAUNCH_FAILURE_MESSAGE;
  const host = getHost();
  if (!host || typeof host.spawn !== "function") {
    console.warn("[console] 宿主不支持 host.spawn，控制台需要手动启动");
    setConsoleAlive(false);
    if (notify) notifyLaunchFailure(failureMessage);
    return false;
  }

  const dir = (host.dir || "").replace(/\\/g, "/");
  if (!dir) {
    setConsoleAlive(false);
    if (notify) notifyLaunchFailure(failureMessage);
    return false;
  }
  const script = dir + "/console/server.mjs";
  const args = [script, "--plugin-dir", dir];
  if (host.dataDir) args.push("--data-dir", String(host.dataDir));
  if (host.pid) args.push("--parent", String(host.pid));

  // 依次试候选路径，第一个能起来的就用
  const candidates = nodeCandidates();
  const failures = [];
  for (const bin of candidates) {
    try {
      consoleProc = host.spawn(bin, args);
      watchConsoleProcess(consoleProc);
      setConsoleAlive(true);
      console.warn("[console] 已启动管理控制台 http://127.0.0.1:" + CONSOLE_PORT + "（" + bin + "）");
      return true;
    } catch (e) {
      failures.push(bin + "：" + (e && e.message ? e.message : e));
    }
  }
  const message = failureMessage;
  setConsoleAlive(false);
  console.warn(
    "[console] 找不到可用且已获授权的 node，控制台需要手动启动。" +
    (failures.length ? "尝试结果：" + failures.join("；") + "。" : "") +
    message + "。"
  );
  if (notify) notifyLaunchFailure(message);
  return false;
}

/**
 * 按需确保控制台可用：先探测，最近没试过就尝试拉起，并短暂等待端口就绪。
 * 供右键菜单等交互动作调用；不重复弹失败 toast，由调用方给出清晰指引。
 */
export async function ensureConsoleRunning(options = {}) {
  const waitMs = Number.isFinite(options.waitMs) ? Math.max(0, options.waitMs) : 2500;
  if (await consoleAlive()) {
    setConsoleAlive(true);
    return { ok: true };
  }
  setConsoleAlive(false);
  if (consoleProc && (consoleProc.exitCode != null || consoleProc.killed)) {
    consoleProc = null;
    consoleTried = false;
  }
  let attempted = Boolean(consoleProc);
  if (!consoleTried) attempted = launch({ notify: false }) || attempted;
  if (!attempted) return { ok: false, message: CONSOLE_LAUNCH_FAILURE_MESSAGE };
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (await consoleAlive()) {
      setConsoleAlive(true);
      return { ok: true };
    }
  }
  setConsoleAlive(false);
  return { ok: false, message: CONSOLE_LAUNCH_FAILURE_MESSAGE };
}

/** 插件停用时调用；spawn 的进程宿主会自己收，这里只清引用 */
export function shutdownConsole() {
  if (consoleProc && typeof consoleProc.kill === "function") {
    try { consoleProc.kill(); } catch (_) { /* 已结束 */ }
  }
  consoleProc = null;
  consoleTried = false;
}

export function consoleStatus() {
  return { launched: Boolean(consoleProc), pid: (consoleProc && consoleProc.pid) || 0, port: CONSOLE_PORT };
}

// 模块加载即启动：控制台已经在跑就跳过，避免重复开进程。
consoleAlive().then((alive) => {
  setConsoleAlive(alive);
  if (alive) {
    console.warn("[console] 控制台已在运行，跳过启动");
    return;
  }
  try {
    launch();
  } catch (e) {
    console.warn("[console] 启动失败: " + (e && e.message ? e.message : e));
  }
});
