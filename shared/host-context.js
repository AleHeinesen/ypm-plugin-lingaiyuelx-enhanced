// 插件自身对宿主 `host` 的统一访问入口。
//
// 无 node:vm 的 fail-closed 路径必须在执行不可信音源脚本前从 `globalThis` 移除
// `host` / `process` 等宿主能力；插件模块提前捕获 host 引用后继续通过 getHost()
// 工作，脚本即使经 `Function('return this')()` 拿到真实 global 也读不到宿主凭据。
//
// 取值为按需懒捕获 + 隔离后锁定：
// - 控制台（Node）会先静态导入部分共享模块、再调用 installHost() 注入 globalThis.host，
//   因此首次访问不能强求 host 已存在；
// - fail-closed 执行前调用 captureHostForIsolation()，之后永远只返回已捕获的引用，
//   不再信任可能被不可信脚本改写的 globalThis.host。
let capturedHost = (typeof globalThis !== 'undefined' && globalThis.host) ? globalThis.host : null;
let captureLocked = false;

export function getHost() {
  if (capturedHost) return capturedHost;
  if (captureLocked) return undefined;
  const current = typeof globalThis !== 'undefined' ? globalThis.host : null;
  if (current) capturedHost = current;
  return capturedHost || undefined;
}

/** 锁定并返回已捕获的 host；随后调用方负责从 globalThis 删除宿主能力。 */
export function captureHostForIsolation() {
  const current = getHost();
  captureLocked = true;
  return current;
}

export function isHostCaptureLocked() {
  return captureLocked;
}
