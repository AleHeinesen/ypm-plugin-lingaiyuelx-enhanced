> 本插件不提供、不分发任何音频内容、仅作研习用途、请遵守各平台的服务条款，勿用于商业用途。
> 特别说明：本次更新五个内置音源订阅，第一次加载插件时会同步最新订阅和快速检查生成音源路由表，视网络连接速度，您可能需要等待一定时间完成自检才能获得完整音源支持体验。当然，您也可以直接授权插件node进程能力，打开web控制台手动管理音源能力。

# 小林的音源扩展 1.0.8 发布说明

- **版本**：1.0.8
- **发布日期**：2026-12-26
- **适用宿主**：YesPlayMusic 3.2.0 或更高
- **平台**：网易云音乐 / QQ 音乐双平台
- **插件 ID**：`multisource`

## 版本概览

1.0.8 是 1.0.7 之后的一次大型综合更新，汇总合并了原 PR #18–#27 的功能与稳定性改动及后续新增修复（统一由 PR #28 合并，合并提交 `940a374`），并在发版前并入上下游小改 PR #29（合并提交 `90222e8`）。

本轮聚焦「洛雪音源可治理、可观测、可兜底」：支持混淆音源的动态校验和黑盒后端管理，上线通用跨平台同曲兜底与严格匹配，修复未知/慢源取址、评测预算与提示漏报问题，并在插件设置中提供 5 个内置音源直选；同时升级了控制台 UI、评测与后端健康面板。

## 1.0.8 更新内容

### 洛雪音源：混淆源支持与黑盒后端治理

- 支持直接导入/订阅混淆（obfuscated）洛雪音源：用真实沙箱动态校验替代静态明文正则检测；新增动态探测超时与脚本体积限制，未变更脚本不重复探测。
- 新增**黑盒后端管理**：无需反混淆即可自动发现音源内实际请求的后端（host + path），按后端统计调用/成功/失败/耗时/延迟归因，支持单后端禁用、冷却、限流与恢复；提供持久化策略文件。
- 新增持久化 **autoSkip 软隔离**：连续失败后端自动进入冷却/退避，成功后恢复；支持冷却 TTL、半开复检、一键禁用/启用与批量操作；禁用策略跨重启保留。
- 新增后端健康状态与控制台面板：显示后端来源/平台路由、动态多后端计数、统计分析、可折叠列表、一键复检、跨源去重与统计合并；控制台支持选中后端评测、应用评测结果（仅保留成功/仅失败）与反选。
- 自动检查与评测适配动态多后端：按平台/质量路由自动跳过已证实失败的后端，超时后若动态多后端证据成立则自动重试一次；超时/放弃的迟到结果不污染成功统计与路由归因。
- 同源 `musicUrl` 串行 handler 增加看门狗，避免脚本 handler 永不 settle 时阻塞后续同源请求；队列/取消/卸载能正确释放资源；Node 控制台使用独立 `vm` realm 执行脚本并按请求代次隔离旧请求与宿主对象。

### 跨平台同曲兜底与严格匹配

- 新增通用跨平台同曲兜底：原平台取址失败后，按歌名/歌手/时长严格匹配其它平台的同曲候选，再交由当前音源取址；支持酷我/网易云/QQ/酷狗/咪咕等平台适配（汽水无安全搜索时跳过）。
- 对齐移动端搜索参数与返回解析：修复酷我移动搜索漏召回、咪咕嵌套数据解析；严格匹配支持剥离影视作品说明尾缀（如「-《……》电视剧主题曲」），同时保护 Live/Remix/DJ/伴奏/纯音乐/Cover/TV版/片段/铃声等版本标记，避免错配其它版本。
- 同档位质量别名回退：`flac` 失败时在同一无损档自动尝试 `flac24bit`（及 `hires` 等等价别名），不再因归一后只取第一个类型而错过可播源；固定无损档不会降到有损档。
- 取址超时与预算治理：单次脚本取址超时由 5 秒放宽至 9 秒（配套 watchdog 11 秒），以覆盖慢速但可成功的源；同时保留整体预算上限与流式重试约束。
- 迟到成功复用：共享取址请求等待超时后不再立刻判失败；现场播放可继续等待同一共享请求的晚到成功结果，避免「已返回有效地址但前台先报错跳过」；跨平台命中提示会标注实际平台（如「酷我」）。
- 同曲同档 in-flight 去重与失败摘要：同一歌曲/档位的并发取址合并为一次共享请求；失败摘要日志按后端输出状态、耗时与脱敏后的响应片段，排除过期/重复请求，便于定位风控与后端故障。
- 修正同源串行队列中的并发归因，过滤异常响应与试听片段，仅接受真实音频 Range/魔数校验达标的结果；控制台检查/评测为跨平台兜底预留独立预算，并在兜底阶段放行对应平台已启用后端（原生阶段仍严格限制所选后端）。

### 内置音源直选与控制台交互

- 插件设置「音源来源」新增 5 个内置音源直选：
  - `六源合一`（`hebijunge/musicfree-plugins`）
  - `Dialen音源`（`dialen2/lx-music-source`）
  - `拾光音源`（`Miao-moe/Lumen-Music-Source`）
  - `liuyunss/LX-source`
  - `pdone/lx-music-source`
- 原「手动」选项更名为 **「控制台指定平台」**，继续使用控制台选择的单个指定音源。
- **默认音源来源恢复为「自动」**：自动加载全部已启用音源并按可用路由回落；插件设置页/全新配置均默认 `auto`。
- 内置音源选择严格限制在对应内置订阅仓库组内加载与尝试，不混入自定义导入副本或组外音源；多脚本内置仓库按组内路由/档位回落。
- 控制台「接入方式」按新语义展示：fresh 默认直接显示「自动」，右侧「控制台指定音源」在自动/内置模式下置灰不可点并提示对应状态；仅「控制台指定平台」时可选择指定音源。
- 修复预取命中提示漏报：通知观察器以更短间隔覆盖 pending + notice memory，支持重启/缓存/历史 memory-only 曲目开播、快速切歌与重播提示；平台提示文案统一为直接平台名（如「酷我」）。
- 网易云音质代号对齐官方 App 名称（沉浸环绕声/超清母带/臻音全景声/高清臻音/High-Res/无损/极高等等），QQ 登录失效/会员提示更明确。

### 控制台、曲库与体验

- 控制台 UI 成熟度升级：默认折叠后端/共享后端面板并记忆展开状态，移除手动拖拽排序入口，优化布局、间距、响应式与滚动稳定性，轮询重绘不闪回/不丢焦点；保留排序 API 兼容。
- 新增「跨平台搜索适配器」健康面板：按平台展示搜索熔断状态、连续失败数、冷却时间、半开试探、调用/成功/失败统计与最近错误；异常连续失败按 5/10/20/30 分钟退避，成功自动恢复。
- 新增专辑列表分页（网易云/QQ 最多翻至 500 张）；热门评论优化加载下一页。
- 自动维护增强：`refresh`/`pickAutoCheckJob` 等自动检查日志可见（开始/结果/本轮汇总），未测源 pending 兜底、失败源不重复尝试、固定档位校验实际档位；自动检查/评测结果写入健康路由表。
- 增加监听器/状态日志与控制台诊断日志可观测性修复，修复多个静默 catch 吞错问题。
- **QQ 付费/VIP 曲目 fallback 策略**：`requiresPaidPlay` 统一识别 `pay.pay_play` / `pay.payplay` / `pay_play` / `payplay` 及其 wrapper 外层字段；`unavailable` 统一使用 `playable` 策略——fallback 开启（默认）时付费/VIP 曲目仍可点击以尝试洛雪回落，关闭 fallback 时置灰不可播。
- 新增根 `.gitattributes` 固定 `.sh`/`.py` 为 LF、`.bat` 为 CRLF；Windows 控制台启动时优先尝试 `Program Files` 下的 `node.exe`（x64/x86），再回退 PATH 中的 `node`。

## 升级与兼容

- 插件版本由 `1.0.7` 升级为 `1.0.8`，安装或更新后请重新加载插件。
- 新增 5 个内置音源选项与 `manual`（控制台指定平台）；旧配置中 `sourceMode: "manual"` 继续有效并按「控制台指定平台」运行；未设置时默认为 `auto`。
- 本轮新增/修改了控制台面板与后端治理统计文件（`luoxue/backends.json`、`backend-stats.json`、`health.json`、`evaluation.json` 等），均按原有数据目录保存，首次运行自动迁移/重建。
- 控制台运行需要 Node.js 18+，并需在宿主插件权限中允许本插件运行本机程序（`node`）；若控制台未自动启动可手动确认权限后重载插件。
- 跨平台兜底依赖各平台公开搜索接口，受网络/平台策略影响可能变化；当原平台返回有效地址时不会绕行兜底。
- 9 个语言包（`zh-CN`、`zh-TW`、`en`、`ja`、`ko`、`de`、`fr`、`es`、`ru`）相关文案保持 key 集合一致。

## 验证记录

- 自动化测试：在 `master` 合并 PR #28（`940a374`）与 PR #29（`90222e8`）后运行 `node --test tests/*.mjs`，**397 / 397 全部通过**（0 失败）；`node --check` 覆盖所有改动/入口 JS 通过；`git diff --check` 通过。
- 本机测试与真机验证：本轮期间从 `1.0.7-local-128` 至 `1.0.7-local-140` 多次实装验证；覆盖《遗失的心跳》晚到成功 391ms、〈忘记时间〉8 秒慢源成功、`flac → flac24bit` 同档回退、跨平台酷我匹配（《够爱》酷我 id `285030`）、控制台评测两阶段预算与兜底 allowlist 放行、全新数据默认 `sourceMode=auto` 与内置订阅自动同步。
- 评审状态：PR #28 经 `PR 评审` 多轮复审（后端治理、跨平台兜底、vm 隔离与标准 API 边界等），最终提交 `2632aaa` 判定 **P0=0 / P1=0 / P2=0，可合并**（[最终评审评论](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/28#issuecomment-8094904925)）；PR #29（QQ 付费/fallback、`.gitattributes`、Windows node 候选顺序）最终判定 **P0=0 / P1=0 / P2=0，可合并**（[评审评论](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/29#issuecomment-8096716372)）。
- 上下游检查：发版前完成上下游只读审计（`upstream-downstream-audit-20261226.md`），未发现必须整包吸收的大型功能缺口；已将明确可合入的 QQ 付费/fallback 策略、`.gitattributes` 与 Windows 控制台 node 候选顺序作为 PR #29 合入，其它可选模型/登录类改动留待后续版本。

## 贡献者与致谢

- [**@Linmord**](https://github.com/Linmord)：项目维护者，组织并完成 1.0.8 的聚合改动、评审修复、上下游检查与本机测试。
- 感谢洛雪生态与各内置订阅/音源项目：`liuyunss/LX-source`、`pdone/lx-music-source`、`dialen2/lx-music-source`、`Miao-moe/Lumen-Music-Source`、`hebijunge/musicfree-plugins`，以及 LX Music / YesPlayMusic 社区的开源实现与协议参考。
- 感谢上下游参考实现：[youradoptyd/ypm-plugin-netease](https://github.com/youradoptyd/ypm-plugin-netease)、[lymzzyh/ypm-plugin-netease](https://github.com/lymzzyh/ypm-plugin-netease)、[lymzzyh/ypm-plugin-qqmusic](https://github.com/lymzzyh/ypm-plugin-qqmusic)、[loiyan9527/ypm-plugin-lingaiyuelx](https://github.com/loiyan9527/ypm-plugin-lingaiyuelx)、[Srekr/ypm-plugin-lingaiyuelx](https://github.com/Srekr/ypm-plugin-lingaiyuelx)。

## 相关链接

- 项目主页：<https://github.com/Linmord/ypm-plugin-lingaiyuelx>
- 上一正式版 1.0.7：<https://github.com/Linmord/ypm-plugin-lingaiyuelx/releases/tag/v1.0.7>
- 本轮主 PR：[#28](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/28)（汇总原 #18–#27 及新增改动）、[#29](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/29)（上下游小改）
- 原堆叠 PR（已整合关闭）：#18–#27
- 问题反馈：<https://github.com/Linmord/ypm-plugin-lingaiyuelx/issues>
