# 小林的音源扩展（YesPlayMusic Enhanced 增强版）

![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)

> **增强衍生版说明**：基于 [Linmord/ypm-plugin-lingaiyuelx](https://github.com/Linmord/ypm-plugin-lingaiyuelx) 持续优化的社区增强版，推荐搭配 **[YesPlayMusic Enhanced](https://github.com/AleHeinesen/YesPlayMusic-Enhanced)** 使用，遵循原项目 `MITNC-1.0` 协议。
>
> - **一键安装**：打开 YesPlayMusic → **设置 → 插件 → 安装插件**，粘贴 `github.com/AleHeinesen/ypm-plugin-lingaiyuelx-enhanced`
> - **核心增强**：
>   - **统一原始四档音质 & 洛雪 Hi-Res 保留**：过滤平台 AI / 母带修复音效，并完整保留洛雪回落链路的 Hi-Res 无损档位
>   - **跨平台歌单互通**：支持将其他音乐源的歌曲直接收入自建歌单
>   - **双平台副歌、评论与资料补全**：支持网易云与 QQ 音乐的副歌高潮标记、歌曲/专辑评论（含楼中楼与评论配图）以及专辑与歌手简介
>   - **隐私可控**：支持在插件设置中关闭播放记录上报

**YesPlayMusic 3.2.0** 插件：把网易云音乐和 QQ 音乐合成一个入口，共用搜索、歌单与播放；官方音源不可用时，自动回落到洛雪音源。

## 功能

- **双平台与多账号**：网易云 / QQ 音乐各自支持多账号；首页、发现页、音乐库与搜索跟随当前平台，搜索支持自动、交替排序、仅网易云、仅 QQ。
- **官方音源**：支持关闭、自动逐账号尝试、源平台失败时借用、优先指定平台官方。跨平台只替换音频地址，歌曲 ID、歌词、评论、红心与播放上报仍归原平台。
- **音质与校验**：统一保留原始四档音质（标准 128k / 极高 320k / 无损 FLAC / Hi-Res，不含平台 AI 修复/母带音效）；洛雪回落按实测采样率/位深校验，完整保留 Hi-Res 并拦截试听与错误页。
- **音质菜单的实测值**：QQ 官方和洛雪回落会复用已有的音频验证请求，把实际采样率、可读取的位深和完整文件大小交给支持该功能的增强版播放器。分段响应只采用 `Content-Range` 的总长度。MP3 不会按码率推算位深。播放器用 `≈` 标出仍来自平台的大小，同一最高档有多个匹配时优先比较实测字节数。
- **提示规则**：`每次播放`、`首次播放`（默认）或 `不提示`，同时作用于官方音源与洛雪回落；提示显示实际音质规格。
- **洛雪音源**：内置 5 个订阅仓库，支持自定义仓库、脚本直链和导入；控制台可按平台 × 档位实测可用源，插件设置可直接选择内置音源（默认「自动」）。
- **曲库扩展**：网易云 / QQ 的评论、歌单管理、收藏、关注歌手、私人 FM、相似歌曲、排行榜、每日 30 首、新碟上架、播客、逐字歌词等。
- **播放页右键**：复制歌曲链接、复制歌曲直链（5 分钟内复用缓存）、复制终端命令（追踪诊断日志，不依赖 Node；Windows 请粘贴到 PowerShell 运行）、下载歌曲（仅网易云 / QQ 官方取址）、切换平台 / 账号、歌曲信息。
- **本地控制台（可选）**：音源管理、手动评测、音乐下载、账号与设置、插件诊断与终端日志。

## 环境与安装

- 需要 **YesPlayMusic 3.2.0 或更高**。
- **Node.js 18+ 在打开控制台或使用音乐下载时需要**；不安装 Node 也能在播放器内登录、切号、播放和自动维护音源。Windows 使用控制台 / 下载还需在插件菜单开启「允许运行本机程序」。
- **安装**：播放器「设置 → 插件」粘贴 `github.com/AleHeinesen/ypm-plugin-lingaiyuelx-enhanced`，或下载 [Release](https://github.com/AleHeinesen/ypm-plugin-lingaiyuelx-enhanced/releases) 的 zip 解压后本地安装（上游原仓库：`github.com/Linmord/ypm-plugin-lingaiyuelx`）。

## 界面

![首页](docs/home.png)

首页：心动模式、我喜欢的音乐、最近播放与推荐歌单。

![播放页](docs/screenshot.png)

播放页：官方音源不可用时由洛雪音源回落，底部提示来源与实际档位。

## 使用

### 账号与多账号

- 直接点击**登录**，即可在弹窗顶部自由切换 **网易云音乐 / QQ 音乐**，并选择对应的官方登录方式（网易云支持扫码 / 短信 / 密码 / 网页 / Cookie；QQ 支持 QQ 扫码 / 微信扫码 / 网页 / Cookie）。
- 已登录时先点「退出登录」再登录即可添加新账号，旧账号仍保留在账号表；任意歌曲右键「切号·网易 / QQ·昵称」可随时切换账号，离开再重新进入页面即可刷新。
- 删除账号和逐账号状态检查可在本地控制台完成。

### 官方音源

- 「官方音源」可选：`关闭`、`自动（逐账号尝试）`、`源平台失败时借用`、`优先指定平台官方`；优先模式使用独立的「官方音源优先平台」。
- 自动模式按当前账号优先逐个尝试已登录账号，再跨平台匹配同版本歌曲并逐个尝试对方账号；全程不切换界面当前账号。
- 仅接受歌名、歌手、版本和时长高置信度一致的候选；刚判定不可用的账号 60 秒内跳过。
- 实际使用官方桥接或备用账号开播时会提示 `来自官方音源·平台·账号·音质`。

### 音质与搜索

音质为全局设置，两个平台共用：

| 选项 | 官方取址 | 洛雪回落 |
| --- | --- | --- |
| 自动（默认） | Hi-Res → 无损 → 320k → 128k，取最高可用原始文件 | Hi-Res → 无损 → 320k → 128k 逐级尝试 |
| 至少 Hi-Res | 网易云 `hires` / QQ `RS01` | 实测至少 24bit/48kHz，不足则失败 |
| 至少无损 | 优先 Hi-Res，最低 FLAC | 实测无损 FLAC，不足则失败 |
| 高音质 320k / 标准 128k | 固定档位 | 只走对应档位，不降级 |

- 取址后会做 `Range` 试播并解析音频头，拦截试听片段与错误页；提示显示实际采样率、位深或码率。
- QQ 音频验证先请求一个地址，350 毫秒后仍未完成时再并发尝试另一个。每个地址最多等待 4.5 秒，各音质共用 6 秒验证时间，受账号和播放请求剩余时间限制。首个地址通过验证后会取消其余请求。
- 如果 QQ 音频验证超时，开启洛雪回落后可继续按当前歌曲 ID 和音质策略尝试备用音源。地址不受支持和音频格式异常会分别提示。诊断日志可搜索 `[qq] probe` 查看域名、音质、结果、HTTP 状态及耗时。
- 「提示规则」可选 `每次播放`、`首次播放`（默认）或 `不提示`。
- 「搜索设置」可选 `自动`（当前平台）、`交替排序`、`仅网易云`、`仅QQ音乐`。
- 插件设置中修改音质、官方音源、提示规则立即生效；控制台修改需重载插件；「使用平台」由播放器在约 2 秒内自动同步。

### 洛雪音源

- 内置订阅：[liuyunss/LX-source](https://github.com/liuyunss/LX-source)、[pdone/lx-music-source](https://github.com/pdone/lx-music-source)、[dialen2/lx-music-source](https://github.com/dialen2/lx-music-source)、[Miao-moe/Lumen-Music-Source](https://github.com/Miao-moe/Lumen-Music-Source)、[hebijunge/musicfree-plugins](https://github.com/hebijunge/musicfree-plugins)（六源合一，直连 `plugins/lx.plugin.js`）。
- 支持自定义 GitHub 仓库、raw / jsDelivr 脚本直链和本地 lx-music 脚本；控制台可按平台 × 档位实测真实格式与速度。
- 订阅每 6 小时静默同步，不自动执行健康检查；需要时在控制台手动「同步并检查」或「立即检查」。
- 受上游收紧影响，公益 QQ（TX）源可能分时段开放或限流，建议优先网易云资源，或在控制台指定可靠音源。

### 控制台

- 地址：`http://127.0.0.1:47800`。插件加载时会尝试自动启动；也可运行 `console/启动管理控制台.bat`（Windows）或 `console/启动管理控制台.sh`（macOS / Linux）。
- 功能：音源管理 / 评测、账号与设置（官方音源、提示规则、音质）、查看插件诊断与终端日志。
- 仅监听本机 `127.0.0.1` 且无鉴权，请勿暴露到局域网或公网。

### 音乐下载（网易云 / QQ 官方取址）

- 在播放器歌曲右键菜单选择「下载歌曲」，任务会加入本地控制台队列；控制台「音乐下载」页可查看进度、取消、重试、清空，并可设置下载目录（默认 `~/Music/YesPlayMusic`，当前用户主目录下）。下载由本地 Node 控制台流式写入磁盘，不受插件沙箱 32 MB 单文件限制。
- 仅支持网易云音乐与 QQ 音乐；**取址只调用当前登录账号对应平台官方 provider 的 `stream()`**，不经过洛雪音源、跨平台兜底、官方桥接或 `copy-direct-url` 回退链。下载必须先登录对应平台账号，未登录会直接拒绝且不发起取址请求；即使平台对免费曲目可返回完整地址，也不允许匿名下载。
- 音质跟随插件当前音质设置，一期只下载音频文件（不含歌词、封面、标签写入、断点续传或导入宿主本地音乐）。队列并发上限 2、未完成任务上限 50；文件先写入插件专用临时文件 `<文件名>.ypm-part`，完成后原子独占重命名，启动或切换目录时只清理残留 `.ypm-part`，不会触碰其它程序的 `*.part` 文件；文件名会清洗 Windows 非法字符与保留名，同名自动追加 `(1)` 等后缀。
- 下载链接与每一跳重定向都会校验协议、官方 CDN 域名、端口、私网 / 环回地址与 DNS 解析结果；不向 CDN 携带登录 Cookie；限制大小（512 MB）、连接 / 空闲 / 总超时，并校验 Content-Type 与音频魔数（MP3 / FLAC / OGG / M4A / WAV），拒绝把错误页面或非音频内容写入磁盘。
- **合规提示**：仅用于下载你拥有合法权利或平台已授权的内容；VIP/付费/试听曲目不会绕过限制，请勿传播或用于商业用途。VIP / 付费 / 地区无版权 / 未登录等无法完整获取的曲目会明确失败且不写文件，不会绕过平台限制。
- 相关接口（控制台本地 `47800`，受 Host / Origin / Referer / 跨站 / JSON Content-Type / 1 MB 请求体上限保护）：`GET /api/downloads`、`GET /api/download?id=...`、`POST /api/download`、`POST /api/download/cancel`、`POST /api/download/retry`、`POST /api/download/clear`、`GET /api/download-dir`、`POST /api/download-dir`。下载目录持久化在控制台设置 `downloadDir`，写入经过设置白名单校验。

## 更新记录

### 1.0.9

- 版本号调整为 `1.0.9`，汇总 PR #30–#39。
- 安全加固：洛雪脚本探测/执行隔离沙箱与 fail-closed、统一官方取址回落矩阵、控制台本地接口 Host/Origin/JSON/1MB 上限校验、导入 URL 与日志脱敏安全。
- 新增网易云 + QQ 官方取址下载（右键「下载歌曲」+ 控制台任务队列/进度/目录设置，仅官方 provider、强制登录、安全校验与 `.ypm-part` 原子写入）。
- 网易云：云盘红心 400 回退喜欢歌单、评论「热门/最新」翻页 cursor 链修复、罗马音 `romalrc` 输出（待宿主支持渲染）、发现页最新专辑/精品歌单/歌手榜/分类组与首页货架增强。
- 社区吸纳：嵌套 ID 命名空间与裸 QQ MID 路由修复、QQ 自建歌单 `sortWeight` 排序、QQ 音频探测并发/2.5s 超时/错误分层与有界流式校验；网易云登录态竞态、官方匹配版本/年份收敛、无长度 MP3 两帧探测修复。
- 详见 [RELEASE.md](RELEASE.md) 与 Releases。

### 1.0.8

- 版本号调整为 `1.0.8`，汇总 PR #28（及原 #18–#27）的全部改动，并合入上下游小改 PR #29。
- 支持混淆洛雪音源动态校验与黑盒后端治理（自动发现/禁用/冷却/限流/统计/autoSkip 持久化/健康面板）。
- 新增通用跨平台同曲兜底、严格匹配、`flac → flac24bit` 同档质量别名回退、同曲取址去重、慢源超时放宽与失败摘要日志。
- 插件设置支持 5 个内置音源直接选择（默认「自动」，原手动改名「控制台指定平台」）；全新配置控制台显示自动并锁定指定音源选择器。
- 控制台 UI/评测/搜索适配器健康面板升级；修复音质提示漏报、平台文案、自动检查日志与 pending 兜底。
- 补齐专辑列表分页与热门评论分页加载下一页；新增 QQ 付费/VIP fallback 策略、`.gitattributes` 与 Windows 控制台 node 候选顺序优化。
- 详见 [RELEASE.md](RELEASE.md) 与 Releases。

### 1.0.7

- 版本号调整为 `1.0.7`，作为 1.0.6 之后的正式版，汇总 PR #16 的全部改动。
- 新增 QQ 音乐歌单曲目拖拽排序（`movePlaylistTrack`，需 YesPlayMusic 3.2.0+，仅本人创建的非固定歌单、1 万首以内，带远端顺序基线校验与并发串行队列）。
- 补齐 QQ 歌单管理能力：新建歌单、重命名（只改名称、不影响封面简介与标签）、删除歌单、向歌单加入歌曲与移除歌曲，以及「我喜欢」的加/删歌（本人创建歌单正确识别 `mine`，重名或撞 `dirId` 不会误改误删他人/收藏歌单）。
- QQ 与网易云两端统一歌单容量策略：超过 10,000 首的歌单均正常载入并展示前 10,000 首，界面显示真实总首数，超出 10,000 首禁止拖拽排序以防打乱远端顺序。
- 精简歌单行模型并流式分页映射，控制超大歌单在播放器插件沙箱内的内存占用；加固分页游标与切号会话复查、写入口权限匹配与归属校验，9 个语言包同步更新文案（各 247 个 key）。

### 1.0.6

- 版本号调整为 `1.0.6`，作为 1.0.5 之后的正式修复版，汇总 PR #11、#12、#14 的全部改动。
- 新增网易云歌单曲目拖拽排序（`movePlaylistTrack`，需 YesPlayMusic 3.2.0+，仅支持本人创建的非固定歌单）。
- 修复多账号切换时在途请求串数据或误删新账号缓存的竞态问题。
- 修复打开控制台失败仍提示「已打开」的问题，改为提示手动访问 `http://127.0.0.1:47800`（补齐 9 个语言包文案）。
- 补齐静默 catch 诊断日志并收敛日志格式与降噪；QQ 登录态检查仅在确认过期时标记失效。详见 [Releases](https://github.com/Linmord/ypm-plugin-lingaiyuelx/releases)。

### 1.0.5

- 版本号调整为 `1.0.5`，作为 1.0.4 之后的正式修复版，汇总 1.0.4-fix 的全部修复。
- 修复「洛雪音源」关闭后仍会回落解析的问题，兼容宿主 boolean 设置的关闭值 `""`；同步修正灰歌可播判断与控制台开关回显。

### 1.0.4-fix

- 修复 QQ 臻品母带 4.0（`AI00`）返回的映射文件名被误判，实测可正常取到 192kHz/24bit FLAC。
- 新增 QQ 臻品全景声（`Q000`，实测 44.1kHz/16bit FLAC）支持，`自动` 档位按母带 → Hi-Res → 臻品全景声 → SQ 无损回落。
- QQ 高音质取址增加 Range 验链：`RS01` 等返回成功但实际 404 时自动跳过，不再把死链交给播放器。
- 提示记忆持久化：重载插件或宿主复用已缓存地址时，开播仍会按提示规则显示音质；升级后首次加载会清一次旧 `stream` 音频缓存，重新取址并标注真实音质。
- 修复「洛雪音源」关闭后仍会回落解析的问题，兼容宿主布尔设置的关闭值 `""`。

### 1.0.4

- 新增「官方音源」跨平台取址（感谢 @f11st 的提案与初版实现，PR #8）：四种模式、多账号逐号尝试、高置信度匹配与失效缓存淘汰。
- 音质扩展为六档，网易云 / QQ 支持母带与 Hi-Res 档位，提示显示实测采样率与位深。
- 新增提示规则（每次播放 / 首次播放 / 不提示）；复制直链复用 5 分钟缓存并静默取址；新增右键复制终端命令。
- 修复发现页固定旧平台、切号缓存、QQ 多账号会话同步等问题；合入上游艺人多尺寸头像、精准缓存失效与取址字段。
- 完整说明与贡献者致谢见 [RELEASE.md](RELEASE.md)。

### 1.0.3

播放器内扫码登录与双平台多账号、无 Node 降级、音源自动维护、凭据独立存储。

### 1.0.1

补齐 QQ / 网易云评论区、歌单与歌手扩展、播客、双平台切换与洛雪评测。

### 1.0.0

合并网易云上游 v1.3.2，修正播放上报与菜单 ID 命名空间。

更多历史见 [Releases](https://github.com/Linmord/ypm-plugin-lingaiyuelx/releases)。

## 开发

打包：`python3 package.py`，产物在 `dist/`。  
插件接口见 [YesPlayMusic 插件开发指南](https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.md)。

## 许可

本仓库自有代码与文档采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（`LicenseRef-MITNC-1.0`），Copyright (c) 2026 Linmord。

该许可证基于 MIT，允许使用、修改、分发与销售，但不向 Anthropic, PBC 及其关联方、代表其行事的个人或自动化系统授予任何权利，并保留相应的文本与数据挖掘权利；它属于 source-available 许可，不是 OSI 开源许可。

第三方来源部分继续遵循各自原许可证，详见下方「第三方」。

## 第三方

业务逻辑基于两个 MIT 协议的社区插件，在此基础上增加了多音源聚合、多账号、洛雪音源接入：

- [lymzzyh/ypm-plugin-netease](https://github.com/lymzzyh/ypm-plugin-netease)
- [lymzzyh/ypm-plugin-qqmusic](https://github.com/lymzzyh/ypm-plugin-qqmusic)
- [flytotmoon/ypm-plugin-qqmusic](https://github.com/flytotmoon/ypm-plugin-qqmusic)
- [jixunmoe/qmweb-sign](https://github.com/jixunmoe/qmweb-sign)
- [youradoptyd/ypm-plugin-netease](https://github.com/youradoptyd/ypm-plugin-netease) / [aliuxq/ypm-plugin-netease](https://github.com/aliuxq/ypm-plugin-netease)
- [EricStoneChina/ypm-plugin-neteasecloudmusic](https://github.com/EricStoneChina/ypm-plugin-neteasecloudmusic) — 播客页面与节目播放（v0.4.0）

图标来自 [lyswhut/lx-music-desktop](https://github.com/lyswhut/lx-music-desktop)（MIT）。

## 免责声明

本插件不提供、不分发任何音频内容，只在你已登录的账号权限范围内取址。请遵守各平台的服务条款，不要用于商业用途。
