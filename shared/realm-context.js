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

// 安全随机源：Node 通过 node:crypto 注入 randomBytes/randomUUID（只向 sandbox 返回
// 字节/hex/UUID primitive，不暴露宿主对象）；无安全随机源时返回 null，由调用方显式失败，
// 绝不静默降级 Math.random。
let nodeCryptoProvider = null;
let nodeCryptoInit = null;

function makeNodeCryptoProvider(mod) {
  if (!mod || typeof mod.randomBytes !== 'function') return null;
  return {
    randomBytes(length) {
      const buf = mod.randomBytes(length);
      const out = new Uint8Array(length);
      for (let i = 0; i < out.length; i++) out[i] = buf[i];
      return out;
    },
    randomUUID: typeof mod.randomUUID === 'function' ? () => String(mod.randomUUID()) : null,
  };
}

export async function ensureNodeCrypto() {
  if (nodeCryptoProvider) return nodeCryptoProvider;
  if (!nodeCryptoInit) {
    nodeCryptoInit = (async () => {
      try {
        const mod = await import('node:crypto');
        const provider = makeNodeCryptoProvider(mod);
        if (provider) { nodeCryptoProvider = provider; return provider; }
      } catch (_) { /* try host WebCrypto */ }
      try {
        const wc = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
        if (wc && typeof wc.getRandomValues === 'function') {
          nodeCryptoProvider = {
            randomBytes(length) {
              const out = new Uint8Array(length);
              let filled = 0;
              while (filled < out.length) {
                const chunk = out.subarray(filled, Math.min(out.length, filled + 65536));
                wc.getRandomValues(chunk);
                filled += chunk.length;
              }
              return out;
            },
            randomUUID: typeof wc.randomUUID === 'function' ? () => String(wc.randomUUID()) : null,
          };
          return nodeCryptoProvider;
        }
      } catch (_) { /* no secure source */ }
      return null;
    })();
  }
  return await nodeCryptoInit;
}

export function getNodeCrypto() {
  return nodeCryptoProvider;
}

/** 仅用于测试注入/模拟安全随机源（null 模拟缺失，应显式失败）。 */
export function setNodeCryptoForTest(provider) {
  nodeCryptoProvider = provider || null;
  nodeCryptoInit = Promise.resolve(nodeCryptoProvider);
  return nodeCryptoProvider;
}
