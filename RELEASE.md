> 本插件不提供、不分发任何音频内容、仅作研习用途、请遵守各平台的服务条款，勿用于商业用途。
> 特别说明：本次更新五个内置音源订阅，第一次加载插件时会同步最新订阅和快速检查生成音源路由表，视网络连接速度，您可能需要等待一定时间完成自检才能获得完整音源支持体验。当然，您也可以直接授权插件node进程能力，打开web控制台手动管理音源能力。

# 小林的音源扩展 1.0.9 发布说明

- **版本**：1.0.9
- **发布日期**：2026-12-29
- **适用宿主**：YesPlayMusic 3.2.0 或更高
- **平台**：网易云音乐 / QQ 音乐双平台
- **插件 ID**：`multisource`

## 版本概览

1.0.9 是 1.0.8 之后的正式更新，汇总合入 PR #30–#39：修复 1.0.8 质检发现的安全与回落问题，新增网易云 + QQ 官方取址下载、网易云发现页增强与罗马音歌词，修复评论翻页，并吸收两轮社区改动（嵌套 ID、QQ 歌单排序、QQ 探测、登录态竞态、官方匹配版本收敛等）。

本轮重点提升**安全性、下载能力、社区兼容与播放稳定性**：脚本执行彻底隔离、控制台本地接口加固、下载仅走官方 provider 且强制登录、切号与登录态竞态不再误杀会话。

## 1.0.9 更新内容

### 安全与稳定性加固（PR #31、#32）

- **洛雪脚本隔离（质检 P0 修复）**：混淆/自定义洛雪脚本的探测与执行统一走隔离沙箱并 fail-closed；无 `node:vm` 的 QuickJS 路径不再暴露 `host`、`process` 等危险全局，防止第三方音源脚本读取插件凭据文件；补充安全回归测试。
- **官方取址回落矩阵统一**：官方取址失败的回落条件统一判定，不再仅限 `unavailable`，按失败类型决定是否回落洛雪音源，与文档说明一致。
- **控制台本地接口加固**：`127.0.0.1:47800` 写入与敏感接口增加 Host / Origin / Referer / Sec-Fetch-Site / JSON Content-Type / 1 MB 请求体上限校验，防止跨站请求触发本地写操作。
- **URL 导入安全**：GitHub 仓库 / 脚本直链导入统一校验 HTTPS、拦截私网与回环地址、限制重定向跳数与响应大小，并标记自定义来源与内置订阅隔离。
- **日志脱敏与轮转**：探测/诊断日志限制 2 MB 轮转，对 Bearer、Cookie 多值等敏感信息做脱敏；`streamNoticeLive` 不再错误降级。

### 音乐下载（网易云 / QQ 官方取址，PR #36）

- 播放器歌曲右键新增「下载歌曲」，任务进入本地 Node 控制台队列；控制台「音乐下载」页可查看进度（排队 / 解析 / 下载 / 完成 / 失败）、取消、重试、清空，并可设置下载目录（默认 `~/Music/YesPlayMusic`）。
- **仅支持网易云音乐与 QQ 音乐**，取址只调用当前登录账号对应平台官方 provider 的 `stream()`，不经过洛雪音源、跨平台兜底或桥接回退链；下载前强制要求对应平台已登录。
- 音质跟随插件全局音质设置；一期只下载音频文件（不含歌词、封面、标签、断点续传）。
- 安全约束：下载链接及每一跳重定向校验协议、官方 CDN 域名、端口、私网/环回与 DNS；不向 CDN 携带登录 Cookie；限制 512 MB；校验 Content-Type 与音频魔数（MP3 / FLAC / OGG / M4A / WAV），拒绝错误页与非音频内容写入。
- 队列并发 2、未完成任务上限 50；文件先写 `<文件名>.ypm-part` 完成后原子独占重命名，只清理自身残留临时文件；文件名清洗 Windows 非法字符与保留名。
- **合规提示**：VIP / 付费 / 试听曲目不会绕过平台限制，无法完整获取时明确失败且不写文件。

### 网易云音乐（PR #30、#33、#34、#35）

- **云盘歌曲红心回退**：云盘曲调用 `/api/radio/like` 返回业务 400 时，先校验云盘曲归属与「我喜欢」歌单（`specialType === 5` 且 owner 匹配），再回退 `/api/playlist/manipulate/tracks` 单曲添加/移除并回读确认；保留正常红心路径与非云盘 400 原错误，切号安全并清理缓存与顺序基线。
- **评论翻页修复**：适配宿主只传 `offset` 不传 `cursor` 的行为，按 offset 缓存并重放服务端 cursor 链，「热门」与「最新」评论均可继续加载下一页。
- **罗马音歌词（数据层）**：歌词请求补齐参数以返回 `romalrc`，输出顶层与逐行 `romaji`，保留翻译与罗马音；隐藏翻译时仍保留罗马音。当前 YesPlayMusic 3.2.0 宿主尚未渲染 `romaji` 字段，数据已输出供后续宿主支持。
- **发现页增强**：最新专辑支持地区筛选与分页、精品歌单（游标分页）、歌手榜、完整分类组，以及首页最新专辑/推荐歌手货架（从发现页标签进入）。

### 控制台与终端（PR #37）

- 「打开终端 / 查看终端日志」统一复用右键菜单的终端命令实现，移除旧日志命令分支。
- 修复 PowerShell / cmd 参数引用与变量展开风险：改用 PowerShell 单引号引用、直接传递参数数组；Windows 下用隐藏启动器打开可见 PowerShell（兼容 PowerShell 5.1），失败后依次回退 `pwsh` 与手动命令提示。
- 控制台本地 `47800` 接口统一受 Host / Origin 等来源校验保护。

### 社区改动吸纳（PR #38、#39）

**嵌套 ID 命名空间与 QQ 歌单/探测（PR #38）**

- 嵌套实体 ID（专辑/艺人等）统一加平台命名空间前缀，避免网易云与 QQ 的嵌套 ID 撞号导致跨平台误路由；裸 QQ MID 推断统一覆盖喜欢判断、事件目标、下载目标、曲目菜单与流缓存键等入口。
- QQ 自建歌单按 `sortWeight` 稳定排序，「我喜欢」置顶；补齐边界排序保护。
- QQ 音频探测优化：探测超时 2.5 秒、并发限流与耗时预算，连续切歌不互相排队拖慢；错误分层——仅超时允许洛雪回落，内容/地址类错误不回落；FLAC 容器头校验，2048 字节有界流式读取并在读完后取消响应体；重定向目标复验；大 ID3 标签的 MP3 不再被 `.flac` 校验误拒。

**登录态竞态、官方匹配与 MP3 探测（PR #39）**

- **网易云登录态竞态**：`api()` 对请求前 cookie 快照做 `MUSIC_U / __csrf` 一致性校验后才写回 Set-Cookie，迟到旧响应不再覆盖新会话；`account()` 在 `verify()` 途中遇到切号或新登录时不误标 `invalid`、不清空新会话；扫码登录跨轮携带二维码 cookie 链；`verify()` 写回同样受会话快照守卫。
- **官方桥接匹配质量**：单曲详情补充专辑、艺人、年份、ISRC 等元数据（不改歌单列表精简模型）；候选匹配新增 ISRC 优先、年份差超 1 年软收敛（不把候选清空）、跨专辑收敛到最高分版本并保留未知专辑候选、搜索 `partial` 结果防御。
- **MP3 探测修复**：无 Content-Length / 无 Xing 头的流式 MP3 也能按采样率与码率识别，并校验连续两帧合法帧头，避免把随机字节或错误页误判成 MP3；保留 2048 字节有界流式读取。

## 升级与兼容

- 插件版本由 `1.0.8` 升级为 `1.0.9`，安装或更新后请重新加载插件。
- 下载功能需要本机 Node.js 18+ 与插件「允许运行本机程序」权限；不开启时下载任务不会执行、控制台无法自动启动（可手动运行 `console/启动管理控制台.bat` / `.sh`）。
- 1.0.9 未引入新的音源模式；此前「自动 / 控制台指定平台 / 五个内置音源」配置与账号、歌单、缓存数据保持兼容。
- 罗马音歌词需要后续宿主版本支持渲染，属宿主侧限制，不影响现有歌词显示。

## 验证记录

- 全量测试：`node --test tests/*.mjs` **540 / 540 通过**（0 失败，0 跳过）；`node --check` 全部改动文件通过。
- 评审记录：PR #30–#39 均完成评审与安全检查（云盘红心、QA 安全加固、评论翻页、罗马音、发现页、下载 MVP、终端命令、两轮社区吸纳），PR #39 经过二次增量复核，均判定无 P0/P1 阻断项后合并。
- 本机验证：云盘红心回退按离线 mock 全覆盖；下载在本地控制台完成队列/进度/取消/失败路径验证；QQ 歌单排序、嵌套 ID 与社区第二轮吸纳由本机测试包实测；正式版 1.0.9 由合并提交 `83a1375` 打包产出。
- 质检报告：`plugin-quality-audit-1.0.8-20261227.md` 指出的 P0/P1 已由 PR #31、#32 修复；社区候选审计报告见 `community-absorb-20261229-7c0d98a.md`、`community-absorb-r2-3198756.md`。

## 贡献者与致谢

- [**@Linmord**](https://github.com/Linmord)：项目维护者，完成 1.0.9 的评审修复、下载/发现页/评论翻页、安全加固与两轮社区吸纳整合。
- 感谢社区参考实现与提交作者：
  - [Yukikaze2233/ypm-plugin-netease-hifi](https://github.com/Yukikaze2233/ypm-plugin-netease-hifi)：云盘红心 400 回退与登录态竞态修复（`9e48265`、`21d3bec`）。
  - [AleHeinesen/ypm-plugin-lingaiyuelx-enhanced](https://github.com/AleHeinesen/ypm-plugin-lingaiyuelx-enhanced)：嵌套 ID 命名空间、QQ 自建歌单 `sortWeight` 排序、QQ 音频探测、官方匹配版本收敛与 MP3 探测修复（`174211d`、`2278225`、`bd4ddfe`、`43a7bce`、`16f21ce`）。
  - [MaHaoxuantb/ypmn-plugin-netease](https://github.com/MaHaoxuantb/ypmn-plugin-netease)：罗马音歌词 `romalrc` 思路参考（`7aecef6`）。
  - 继续感谢既有上下游参考实现：[lymzzyh/ypm-plugin-netease](https://github.com/lymzzyh/ypm-plugin-netease)、[lymzzyh/ypm-plugin-qqmusic](https://github.com/lymzzyh/ypm-plugin-qqmusic)、[youradoptyd/ypm-plugin-netease](https://github.com/youradoptyd/ypm-plugin-netease)、[loiyan9527/ypm-plugin-lingaiyuelx](https://github.com/loiyan9527/ypm-plugin-lingaiyuelx)、[Srekr/ypm-plugin-lingaiyuelx](https://github.com/Srekr/ypm-plugin-lingaiyuelx) 以及五个内置洛雪订阅仓库。
- 感谢洛雪生态与各内置订阅/音源项目：`liuyunss/LX-source`、`pdone/lx-music-source`、`dialen2/lx-music-source`、`Miao-moe/Lumen-Music-Source`、`hebijunge/musicfree-plugins`，以及 LX Music / YesPlayMusic 社区的开源实现与协议参考。

## 相关链接

- 项目主页：<https://github.com/Linmord/ypm-plugin-lingaiyuelx>
- 上一正式版 1.0.8：<https://github.com/Linmord/ypm-plugin-lingaiyuelx/releases/tag/v1.0.8>
- 本轮 PR：[#30](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/30)、[#31](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/31)、[#32](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/32)、[#33](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/33)、[#34](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/34)、[#35](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/35)、[#36](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/36)、[#37](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/37)、[#38](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/38)、[#39](https://github.com/Linmord/ypm-plugin-lingaiyuelx/pull/39)
- 问题反馈：<https://github.com/Linmord/ypm-plugin-lingaiyuelx/issues>
