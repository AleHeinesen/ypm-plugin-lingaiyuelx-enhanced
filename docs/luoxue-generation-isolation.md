# 洛雪音源脚本的独立 realm 隔离与无 realm fail-closed 降级

## 背景
控制台（Node）通过 `shared/async-context.js` 注入 `AsyncLocalStorage` 识别脚本 handler 异步调用链。
无 ALS 时旧 handler 在超时/取消后的异步续体中仍可能调用 `lx.request`；为了彻底隔离旧/新代脚本，
`shared/luoxue.js` 按宿主能力分两条路径执行：

## Node / 有 `node:vm` 的环境：每代独立 JS realm
- 每次脚本执行用 `node:vm` 的 `vm.createContext` + `vm.Script` 创建全新 sandbox，拥有独立的
  `globalThis` / `Object` / `Function` / `eval` / `this` 语义；不复用同 realm、不再做标识符遮蔽或 Proxy 补丁。
- 宿主通过隐藏的一次性 bridge 以受控原语注入 `lx`、`console`、定时器等：
  - 脚本侧 `lx`、`console`、定时器、`utils` 均为 sandbox 内函数/对象，host 只接收/返回字符串、数字等原语；
  - 请求 URL、参数、响应、错误经 JSON/原语序列化，宿主对象/函数不进入 sandbox；
  - sandbox 不暴露宿主 `fetch`/`process`/`require` 或真实全局对象，`.constructor.constructor('return this')()`、sloppy implicit `this`、
    Function/eval 等只能拿到本代 sandbox 全局。
- sandbox 内提供纯 JS/受控原语桥实现的标准 Web/计算全局：`atob`/`btoa`、`TextEncoder`/`TextDecoder`、
  `URL`/`URLSearchParams`、`AbortController`/`AbortSignal`（含 `AbortSignal.abort/any/timeout`，可桥接 `lx.request` 取消并清理监听）、
  `structuredClone`、`performance.now`、`crypto.getRandomValues/randomUUID`、受限 Node 风格 `Buffer`
  （`from`/`alloc`/`allocUnsafe`/`concat`/`isBuffer`、`toString`/`slice`/`equals`/`copy`/`fill` 与 Uint8Array 继承）。
  `TextDecoder` 仅支持 UTF-8 标签（`utf-8`/`utf8`/`unicode-1-1-utf-8`），其它 label 抛 `RangeError`；
  非流式 `decode` 每次重新处理 BOM（除 `ignoreBOM:true`），`{stream:true}` 分块暂存与结束 flush 保持状态一致。
  这些全局的构造器/原型均属于本代 sandbox；宿主桥只返回 JSON/primitive/hex 字符串（URL 解析结果也仅返回 JSON 字段），
  不透传宿主 URL/Crypto/AbortController/Buffer 对象或函数。`fetch`/`process`/`require` 仍保持不可用。
- 旧 handler 被超时/放弃后旧代 lx 退役：任何旧代请求（含旧代全局保留的 `{lx}`/`[lx]`/函数载体）均异步返回
  `REQUEST_ABANDONED`，不进入 trace / allowlist / backend 统计 / fetch；后续新 job 惰性创建全新 vm 代。
- `eval` / `Function` 使用 sandbox 原生实现，direct eval 词法作用域、语句完成值、`var` 声明语义保持正常。
- 动态探测 `probeScript` 与正式执行复用同一条路径：有 `node:vm` 时在本代新 sandbox 内执行，并关闭宿主观察值注入/回写；
  无 `node:vm` 时走下方已移除宿主全局的 fail-closed 执行。`checkScriptText` 只做语法编译校验，不执行脚本。

## 无独立 realm（QuickJS 播放器 / `node:vm` 不可用）：fail-closed
- 同 realm 无法提供独立 `globalThis`，因此执行不可信脚本前先由 `shared/host-context.js` 锁定插件已捕获的
  宿主引用，再把 `globalThis` 上的 `host`、`process`、`require`、`module`、`exports`、`__dirname`、`__filename`、
  `global`、`Buffer`、`setImmediate`、`clearImmediate` 删除（不可删除时置为 `undefined` 并复查）；删除持续到进程结束，
  避免异步定时器/回调稍后重新读到宿主能力。插件自身及 `console` / `providers` / `shared` 均通过捕获引用继续工作。
  脚本即使经 `({}).constructor.constructor('return this')()` 或 `lx.send.constructor('return this')()` 取得真实全局，
  也读不到 `host` / `host.files` 凭据或 `process`；无法完成上述移除时 fail-closed 拒绝执行。
- 此路径仍是同 realm：脚本可以修改其余全局对象与定时器，隔离强度低于 Node `node:vm`；仅作为宿主不提供 `node:vm`
  时的降级路径，不宣称具备独立 realm 级隔离。
- 不做同 realm 的 Proxy/Function/eval 遮蔽，也不因 handler 被放弃而重新执行脚本。
- 某 job 被放弃时进入排空（drain/quarantine）：旧 `lx.request` 一律 `REQUEST_ABANDONED`；同源新请求排队等待，
  不启动新 job，直到旧 raw handler Promise 真正 settle 后清理旧定时器、解除排空并复用原 host（保留初始化状态）。
- 若旧 handler 永不 settle，排队请求在 deadline 到达时以明确错误 `SOURCE_ISOLATION_TIMEOUT` 失败，绝不与旧 handler
  并发混淆或将旧请求归入新 job；此时源在本次进程生命周期内会持续不可用（每次请求等到 deadline 才失败）。
  恢复方式：由用户/上层重新导入或重新加载该脚本（重导入/重载/禁用后重新启用），不要反复发送请求等待自动恢复；
  底层 fail-closed 重建会被明确拒绝为 `SOURCE_ISOLATION_UNAVAILABLE`。
- 放弃旧 job 时 `timerRuntime.retired = true` 只阻止旧代**新**定时器调度，不会撤销/取消已经排队的定时器回调；
  已排队回调仍会执行（以便旧 handler 走到 `REQUEST_ABANDONED` 回调路径）。若旧 handler 必须依赖新定时器才能 settle，
  将被该取舍阻断，属 fail-closed 预期限制。

## 已知限制：Node vm 路径新代重新执行顶层代码
- Node/vm 路径旧代被放弃/超时后，下一个请求会创建全新 vm 沙箱并重新执行一次脚本顶层代码：顶层 `lx.request`、
  token/订阅拉取、非幂等副作用会重跑一次，闭包内会话缓存重置；二次初始化失败会清理失败 setup/lx 并显式失败。
- 无 realm 的 fail-closed 路径不重执行脚本，因此保留原 host 状态；代价是旧 handler 永不 settle 时该源在隔离排空期
  只能等待或明确超时失败（fail-closed），需要重新导入/重载脚本才能恢复。
- 评估过“仅旧 handler 未 settle 才重建/复用旧 lx”：放弃时 handler 通常尚未 settle，而同 realm 复用无法保证旧
  异步续体不触达新 job，故不采用；Node/vm 路径以独立 realm 承担隔离成本。

## 探测与测试
- `probeScript` 使用临时脚本状态执行探测，不持久化脚本，不污染已加载列表/基线/缓存；探测结束清理脚本定时器并退役临时 lx。
- 安全回归测试见 `tests/qa-p0-script-isolation.test.mjs`：覆盖真实 vm 与模拟无 vm 下 `host.files.readText('credentials.json')`、
  `process`、构造器链逃逸均不可读；无 vm fail-closed 新代脚本移除宿主全局后，正常脚本的 `lx.request`/console/timers、取址与插件核心接口仍工作。

## 测试观察说明
- 宿主测试通过 `__` 前缀纯数据宿主观察通道读取脚本结果（仅纯 JSON 数据，按代次所有权合并）；
  脚本内 lx/函数/包含 lx 的载体、动态 Function/eval 写入、旧代新增 primitive 不向真实全局发布；
  Node/vm 路径不再使用同 realm Proxy 遮蔽，隔离完全由独立 realm 承担。
