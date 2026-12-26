// 独立 JS realm（Node node:vm）的注入点：避免在 shared/luoxue.js 模块顶层静态 import 'node:vm'
// （QuickJS 无此模块）；Node 控制台可静态 import 并注入，测试/Node 环境由 luoxue 动态 import 兜底。
let vmModule = null;

export function installVmModule(vm) {
  if (vm && typeof vm.createContext === 'function' && typeof vm.Script === 'function') {
    vmModule = vm;
    return true;
  }
  return false;
}

export function getVmModule() {
  return vmModule;
}

export function setVmModuleForTest(vm) {
  vmModule = vm || null;
}

export async function ensureNodeVm() {
  if (vmModule) return true;
  try {
    const vm = await import('node:vm');
    return installVmModule(vm);
  } catch (_) {
    return false;
  }
}
