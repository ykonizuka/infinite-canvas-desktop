# 更新日志（CHANGELOG）

本文件记录「无限画布桌面版 / Infinite Canvas Desktop」的每个桌面版本，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。桌面版本号由本工程独立维护（带里程碑后缀，如 `0.4.0-m3`）；所封装的官方上游内核版本单独标明。`Unreleased` 只记录尚未发布的变更，当前为空。

> 版本口径：`0.4.0-m3` 是首个面向公众的**干净 v1.1.0 本地模式**分发（公开负载内置 hardened v1.1.0 运行时，新装为空工作区）。`0.3.0-m2`、`0.2.0-m1b`、`0.1.0-m1a` 是完成 M1/M2 的里程碑安装包；其中 v1.1.0 是从 `0.3.0-m2` 起通过更新 worker 接入并迁移的。旧版本安装包不随公开 Release 分发；本日志中的数字来自对应版本的构建记录、ADR、QA 报告与脱敏验收证据。

## [Unreleased]

## [0.5.0-beta.2] - 2026-12-28

> 仅预发布 Beta；稳定最新仍为 0.4.0-m3。内核仍为加固 v1.1.0（local-v11），壳版本 `0.5.0-beta.2`。

### 修复
- **异步视频轮询不再固定 5 分钟/120 次判超时**：`scripts/v11-beta2-patches.cjs` 可重复补丁官方 runtime `packages/server/src/models/tasks.ts`，移除 `attempt < 120` 与成功前定时退出；改为 `nextVideoPollDelayMs` 自适应节奏：最初 2 分钟每 2.5s，其后 <10 分钟每 5s，<30 分钟每 10s，≥30 分钟每 20s（总等待不封顶）。只有脚本显式失败→`MODEL_TASK_FAILED` 才存 failed；成功并保存媒体才 completed；取消/关闭/重启语义保留。
- **查询临时异常不再失败或暂停**：网络断开、HTTP 500/5xx、超时、未知状态、缺失字段/临时下载失败 → 任务保持 running，只写不含密钥的 `{taskId, code, consecutiveErrors, queryCount}` 诊断日志，按 2.5→5→10→20→30s 封顶指数退避重试；`MODEL_VIDEO_CONNECTION_CHANGED`/`MODEL_LOCAL_VIDEO_CONNECTION_UNVERIFIED` 仍按需重配暂停。成功结果保存一次后立即退出，任务只提交一次 POST、成功只下载一次。
- **旧 Beta 长任务自动续查**：restore 仅对 `paused + MODEL_TASK_PAUSED` 且有合法 remote fingerprint 的旧任务自动恢复 running 并只做 video-query，不重新 POST；不自动恢复需重配的连接暂停。
- **Beta 默认端口 17396**：`src/main/v11-runtime.ts` `portFor` 按 `app.getVersion()` 判断 `-beta`；beta 无 `--ui-port`/`IC_V11_PORT` 默认 17396，忽略旧 info/session 中的 17395；`--mcp` 冷启动同样用 17396；稳定版默认保持 17395。Beta 无 `--root` 仍默认 `%LOCALAPPDATA%\InfiniteCanvasBeta`。安装器更新 Beta 时清空快捷方式 Arguments，独立「无限画布 Beta」/`InfiniteCanvasBeta` 不变。

### 验证
- 调度边界单测 `tests/unit/video-poll-policy.test.cjs` 通过。
- 本地 mock + 真实 runtime 8 场景通过（`artifacts/v11-m5-beta2-polling-tests.json`）：>旧上限 156 次 GET 后成功（POST=1/下载=1）；HTTP 500/socket 断开/未知状态/缺字段期间保持 running→completed；FAILED/CANCELED/UNKNOWN/成功无 URL→failed `MODEL_TASK_FAILED` 带详情；用户取消→cancelled；重启自动继续 running 与旧 `MODEL_TASK_PAUSED`（仅 GET），connection-changed 暂停不恢复；重启前后 POST 数不变。
- 默认真实墙钟长测（`artifacts/v11-m5-beta2-polling-long-default.json`）：405s 内上游持续 RUNNING，最终等待 **408,705ms（约 6.81 分钟）** 才 completed，106 次 GET（首段≈2.5s，中位≈5.0s），POST=1、下载=1、落盘 mp4 2,069 bytes。
- 安装版 UI（`artifacts/v11-m5-beta2-ui-video-e2e.json`）：HappyWan mock 渠道可选→发送→界面「生成中」→「播放视频」（`<video>`=1），任务 running→completed，POST=1、下载=1、落盘 8023 bytes、0 pageerror。
- 安装版预置旧 17395 info/session：无参数启动窗口到 17396；`--mcp` 冷启动 17396 + 13 tools（`artifacts/v11-m5-beta2-default-port.json`）。
- 其他：beta.2 clean scan 0 命中；在线安装器本地 HTTP 9/9；渠道 UI 回归 7/7；typecheck/unit/integration/auth 结果以本轮最终日志为准。
- 未做真实付费 HappyWan 生成；仅预发布 Beta，不触碰正式 0.4.0-m3；未 push/发布 prerelease。详见 [ADR-0008](docs/adr/ADR-0008-视频任务无固定上限轮询与Beta默认端口.md)。

## [0.5.0-beta.1] - 2026-12-27

> 预发布（prerelease）；稳定最新仍为 0.4.0-m3。桌面内核仍为加固 v1.1.0（local-v11），beta 壳版本不再用默认根隐式进入稳定数据。

### 新增
- **本地存储位置迁移（v1.1 UI 设置 → 本地存储）**：桌面专用卡片显示当前根、可迁移数据量与说明；「更改存储位置…」使用 Electron 原生目录选择、中文确认框、可读错误/成功状态；迁移请求持久化后退出应用，独立 helper（随包 updater）等待旧主/服务进程完全退出，复制到同卷临时目录、逐文件大小+SHA-256 校验，再原子切换目标并写 `location.json`；旧根保留作备份；失败回滚并重启旧根显示可读错误。
- **根指针跟随**：主进程 `resolveDesktopRoot` 递归/防环跟随 `location.json`；`--root`、快捷方式、DSH `--mcp --root <旧root>`、更新与数据路径全部适用；隔离/自定义根不会改固定默认根指针；`-beta` 版本无 `--root` 时默认使用 `%LOCALAPPDATA%\InfiniteCanvasBeta`。
- **自定义渠道手动添加模型**：新建空渠道也提供「手动添加模型」输入与「增加模型」，无需先拉取成功；提交前保留并保存 API Key 草稿（无分组则自动创建默认分组）；加入后进入正常分组视图，可选择/编辑/移除模型与调用脚本；修复 API Key 失焦创建分组时新渠道输入丢失。
- **阿里云 HappyWan 渠道模板与内置视频脚本**：渠道列表新增「阿里云 HappyWan」模板（`https://cn-beijing.maas.qianwenaiapi.com/api/v1` + 模型 `happywan`）；`guessCapability("happywan")` 自动为 video，`defaultCallScriptId` 自动为 `happywan-video`；脚本提交 `POST .../api/v1/services/aigc/video-generation/video-synthesis`（DashScope 异步头/Bearer/指定 JSON 字段，options 映射 resolution/ratio/seconds/generateAudio），查询 `GET .../api/v1/tasks/<task_id>` 并处理 PENDING/RUNNING/SUCCEEDED（video_url/url/result.video_url）/FAILED/CANCELED/UNKNOWN，无 task_id/无视频地址给出诊断；参考素材明确报错不发送；兼容域名、`/api/v1`、完整地址及部署前缀。
- **0.5.0-beta.1 公共 clean 资产**：`dist-release-beta/` 在线小安装器（独立「无限画布 Beta」快捷方式与 `InfiniteCanvasBeta` 卸载注册项，不覆盖正式）、payload zip、可选 runtime zip 与 manifest；预置最终加固运行时，干净空 root 离线可用。稳定版 `dist-release/` 0.4.0-m3 保持不变。

### 测试与边界
- 详见 [ADR-0007](docs/adr/ADR-0007-本地存储位置迁移与自定义渠道HappyWan.md) 与 `artifacts/v11-m4-*` 证据：隔离小根 A→B→C、非法目标、失败回滚、正式数据隔离副本 805,549,367 bytes 大迁移、安装版 beta 渠道/存储/MCP/更新、HappyWan mock 6 项测试。
- **未做真实 HappyWan 付费生成**（不使用用户密钥做计费验证）；仅本地 mock/离线 HTTP 验证协议。Beta 不替换正式 0.4.0-m3 安装/数据；未签名、DPAPI 残余风险沿用 0.4.0-m3。

## [0.4.0-m3] - 2026-12-27

> 上游内核：官方 Infinite Canvas **v1.1.0**（`local-v11`，`8f53e3604398534558bf799d9eeb67c7b6e80e0e`）。本版完成 v1.1 官方本地模式运行时加固、UI 更新入口接回、旧数据迁移收尾、Q-02/Q-03 修复与公开干净分发。

### 新增

- **内置 hardened v1.1.0 运行时**：公开负载直接携带官方 v1.1.0 本地服务器 + UI（`core.json`：`runtime:"local-v11"`，`upstreamCommit: 8f53e360…`；运行时解包约 40.4 MiB）。全新安装**无需联网构建**即可启动 v1.1 空工作区；数据独立在 `<根>\data-v11`。
- **v1.1 本地服务鉴权加固**：每次启动生成 256-bit 桌面 token；除 `/health` 外所有请求（`/api*`、`/mcp`、页面与资源）都必须携带 `x-desktop-token` 或 `Authorization: Bearer`；校验 `Host` 仅允许回环（`127.0.0.1`/`localhost`/`[::1]` 当前端口）与同源 `Origin`；响应 `Cache-Control: no-store` 等。渲染进程的请求由 Electron `webRequest` 注入 token（页面 JS 不持有）；`--mcp` 经环境变量/运行时会话文件获取 token，不写日志与 URL。`/health` 也限回环。
- **v1.1 官方 UI 内的更新入口**：版本面板经 preload 桥接到桌面更新能力——“检查更新”（GitHub Releases API，含更新说明）与“下载并重建内核”；提供 v1.1 专用更新弹窗组件（`src/adapters/v11/version-release-modal.tsx`）。
- **更新 worker 自动化与内核槽切换**：`scripts/update-core.cjs` 对 v1.1 源执行下载/缓存校验 → `build-v11-core` 重建 → 若 `data-v11` 为空则只读旧数据经 HTTP API 迁移 → 候选运行时真实冒烟（`update-smoke-v11.cjs`）→ 复制到 `core\versions\<id>` → 原子写 `core\active.json`；失败保留旧 active；支持 `--rollback` 回滚到上一内核槽；同版本已构建候选可复用。
- **随更新器打包工具链**：`resources\updater` 内置 pnpm CLI、Playwright-core、v1.1 构建/迁移/候选冒烟/桥接脚本，更新重建不依赖系统全局安装 pnpm（仍需要 `tar`、网络与原生构建运行环境）。
- **`legacy config` 只读节点**：官方 v1.1 无旧 `config` 节点类型；新增只读渲染补丁（`src/adapters/v11/legacy-config-node.tsx`），旧节点保留为只读占位而不是“缺少插件”空白，不删除、不改节点数。
- **模型协议脚本修正**：`scripts/upgrade-v11-model-scripts.cjs` 把旧渠道的脚本绑定迁入 v1.1 `scripts/state`，持久化 legacy/自定义脚本并修正模型 `scriptId`（0.4.0-m3 之前 legacy `MiniMax-H3` 视频脚本无法被正确调用的问题由此解决）。
- **缺失媒体增量恢复**：`scripts/recover-missing-media-v11.cjs` 按字节大小、图片尺寸/视频时长与哈希校验，从历史 `generated` 素材中补回 **15 个媒体资产**（15 个节点、2 个槽位、涉及 5 个项目；写 9 个预览）；其余真实无源保持空占位。
- **公开干净分发（public clean build）**：`scripts/build-public-release.cjs` 产出仅含 `dist` + hardened v1.1 runtime + updater + 原生 DPAPI helper 的公开负载；不包含 `seed`/个人加密配置/渠道/画布/旧 v0.20 内核/旧 `canvas-agent`/`canvas-proxy`/个人日志或 profile。
- **轻量在线小安装器（C# WinForms）**：`InfiniteCanvas-Setup-Online-0.4.0-m3.exe`（当前构建 17,408 字节）从 Release 下载负载，校验内嵌 SHA-256，解压暂存后替换程序目录，创建桌面/开始菜单快捷方式与当前用户卸载入口；支持重试、`/silent` 与 `--install-dir=`/`/dir=`；**不触碰应用数据根**。
- **发布资产与清单**：`dist-release\` 输出公开负载 zip（`InfiniteCanvas-0.4.0-m3-x64-payload.zip`）、在线安装器、可选预构建运行时归档（`InfiniteCanvas-v1.1.0-runtime-x64.zip`）与 `release-manifest-0.4.0-m3.json`（角色/字节数/SHA-256/禁止路径检查/内置 runtime 身份）。最终大小与哈希以 Release 资产与 manifest 为准。
- **MCP 与发布包的关系明确化**：公开负载内置 v1.1 本地 `/mcp` 与 stdio 桥；`InfiniteCanvas.exe --root <根> --mcp` 为统一入口（13 个工具）。`v11-mcp-bridge.cjs` 支持可选 `--project-id`/`--token` 参数，token 经环境传递。
- **公开文档体系**：重写根 `README.md`，新增本 `CHANGELOG.md`、`docs\发布说明-v0.4.0-m3.md`、`docs\使用说明.md`、`docs\灰度验收摘要.md`、`docs\README-文档索引.md` 与三张干净界面截图（`docs\images\`）。

### 变更

- **更新目标切换为 v1.1 独立运行时**：非空 `data-v11` 时跳过迁移；候选激活前必须先通过真实窗口 + `--mcp` 冒烟；`active.json` 记录 `versionId`、`previousVersionId`、`runtime`、`dataDir`；切换失败或异常不再写成“成功”。
- **旧数据迁移（作者机器正式根实测，非公开包内容）**：12 个项目 = 1 个原有「无限画布 1」+ 11 个恢复项目；**1847 节点、386 连线**；旧数据重复 connection id 重命名 145 处（6 个项目，from/to 与数量不变）；旧字符串引用转为 v1.1 `{kind, storageKey|url}` 结构；100 个原始媒体（50 图片 + 50 媒体文件）全部导入并逐个 SHA-256 校验 100/100；338 个旧内联 `data:` 缩略图保留为 `image:legacy-inline-*` 非原件回退键；25 个未解析逻辑 key（119 处引用）中性化；旧 `data`（160 文件）与旧内核槽、旧 Chrome 数据保持只读未改。
- **配置迁移**：9 个渠道 / 8 个非空 API Key / 19 个模型经官方 `/api/channels` 写入（接口返回脱敏，日志/报告/种子不含 Key）；旧渠道标识复用为 v1.1 group id，默认模型值 `channelId::model` 与 `groupId::model` 兼容；提示词源 7 个保留但全部 `enabled:false`、刷新间隔 0；无密钥启动种子写入 `<根>\runtime\v11-bootstrap.json` 并在首屏逻辑前注入。
- **私有渠道 ACL 收紧**：对 `data-v11\private` 递归移除继承并仅授予当前部署用户与 `SYSTEM`（部署验证时为当前管理员账户 + SYSTEM）；**不是 DPAPI 加密**（官方 v1.1 使用 FsStorage 普通文件）。旧 v0.20 的 DPAPI 加密配置保留给旧数据服务/迁移器只读使用。
- **版本面板交互**：v1.1 内的“检查更新”返回成功/已是最新/失败分类（12s 超时、最多 1 次重试）；更新说明直接显示 GitHub Release 正文；状态轮询与最终“完成/失败”来自 worker 状态文件。
- **`--mcp` 入口**：活动内核为 v1.1 时复用 v1.1 `/mcp`；桌面未运行时自动启动隐藏后台实例；旧内核槽仍走旧 canvas-agent 路径（仅回滚环境）。
- 发布脚本中的版本断言仍为 `0.4.0-m3`；`package.json` 版本保持 `0.4.0-m3`。

### 修复

- **Q-02（新生成图片在资产页预览 404）**：图片预览资产不存在时，`GET /api/assets/:collection/:key` 回退到真实原图（`previews` 查不到时改用 `images` 同键），不伪造缩略图；鉴权、404 负路径不变。提交 `50326d3`。QA 在修复后的运行时及最终运行时上均复测 **29/29 PASS**（原图同字节/SHA-256、1024×1024），该缺陷关闭。
- **Q-03（旧视频聚焦时控制台出现 preview/image 404）**：对 `video:`/`audio:` 键的 `previews`/`images` 预览探测返回 **204**（不返回假图片，不再产生 404 噪声）；真实播放仍走 `/api/assets/media`。提交 `8cfba2c`。**QA 最终验证**：在最终运行时上 **24/24 PASS，CLOSED**——旧视频实际播放（`readyState=4`、1344×768、12.25s、`currentTime` 正常推进），`previews`/`images` 探测直接 HTTP 均为 204 无 body，`media` 返回 200 原字节 MP4（7,646,506 字节，SHA-256 与磁盘一致）；UI 0 个 ≥400 响应、0 consoleError、0 pageError、0 外部渲染请求；无 token 401/错 token 403/错 Origin 403/无 token media 401 保持。
- **旧视频实际播放**：恢复出的旧视频节点在安装版窗口可真实播放（`readyState=4`、`currentTime` 正常推进、1344×768、12.25s 抽检，媒体原字节 7,646,506 字节）；此前只验证过图片显示。
- **模型脚本绑定与 scriptId**：见“新增”；旧自定义脚本不再因 v1.1 脚本注册表缺失而失效。
- **证据/文档修复**：Q-02 之前的 dry-run 脚本/参数校验失败、冒烟中的旧 404 噪声已随修复与运行时更新消失；QA 核心冒烟 22/22 通过。
- **内核更新状态机**：首次隔离实测中“激活已成功但状态序列化引用错误导致误报 failed”的笔误已修复（`candidate` 变量）；同版本候选复用避免失败重试重复构建。

### 安全

- v1.1 本地服务仅回环并引入每启动 token + Host/Origin 校验（见“新增”）；桌面 `webRequest` 只对本次本地服务源注入 token，不注入请求头到其他源。
- MCP token 不经命令行、日志或报告输出；鉴权回归验证无 token 401、错 token/错 Origin/错 Host 403、正确 token 200（`scripts/v11-auth-test.cjs`）。
- 私有渠道目录 ACL 收紧（当前用户 + SYSTEM）；日志/诊断/报告/种子不写 Key；QA 对 404 个文件（约 41.7 MB，含新 run artifacts、profile、日志）做真实 8 个渠道 Key 的 canary 扫描，命中 0。
- 公开负载构建断言禁止 `seed/`、`resources/seed`、`resources/services`（旧 agent/proxy）进入；`release-manifest` 记录 `personalSeedIncluded:false`、`oldV020CoreIncluded:false`、`oldCanvasAgentOrProxyIncluded:false`。

### 测试与验证

- **真实灰度（作者授权渠道，共 3 次付费提交）**：
  - `TC-IMG-01` **PASS**：`gpt-image-2` 生图 1 张，**118.4s 成功**，输出 1024×1024 PNG、**772,014 字节**；结果卡显示、加入资产、插入测试画布，正常重启后仍在，原 12 项目哈希不变。
  - `TC-VID-01`（第 1 次 `MiniMax-H3-Max`）：上游渠道返回 **HTTP 400“视频模型尚未开放”**，未重试、未计为产品缺陷。
  - `TC-VID-01`（第 2 次普通 `MiniMax-H3`）：4 秒、768P、16:9，**21.8s 成功**，输出 **878,616 字节** MP4（实际 1344×768、4.458s），ffprobe 与全片解码 0 错；结果卡与画布节点实际播放，原 12 项目哈希不变。
- **持久化**：最终运行时 `TC-PERSIST-01` 正常关闭→重启 **27/27 PASS**；前序运行 `TC-PERSIST-02` MCP 写入→强杀→重启 **33/33 PASS**、`TC-PERSIST-03` 删除整个 `v11-user-data`→重启 **28/28 PASS**（重跑；首轮 QA 脚本等待超时作为观察保留）。最终运行时按发布负责人要求只复跑 01，未重跑 02/03。
- **回归冒烟**：最终运行时 **Q-03 24/24 PASS、Q-02 29/29 PASS、核心冒烟（R-01/02/03/04/06）22/22 PASS**（含渲染页面离线 0 外部请求、0 坏响应、0 pageError）、`R-05` 空根/配置导入 **12/12 PASS**、`R-07` 单实例/清理 **7/7 PASS**。
- **QA 最终结论（2026-12-27 06:21，最终运行 `gray-20261227-0612-d3e9`）**：Q-02、Q-03 均已修复并关闭；缺陷账本无未关闭 P0/P1/P2；**QA 最终建议 GO（可进入 Lead/CTO 发布审批）**。最终运行时 0 次付费生成，付费成功证据来自较早运行时（同一候选 exe、同一数据/UI）；最终运行时重新加载、播放、持久化验证既有生成图/视频与恢复媒体。脱敏 canary 扫描累计 16 个目录、**697 文件（约 74.3 MB）**、0 命中。残余观察（不阻断）：自动化工具对未读 204 body 的 `ERR_ABORTED` 语义、一次清 profile 后冷启动等待超时（未复现、重跑 28/28）、测试专用深链等，详见灰度摘要。**本日志不代替 Lead/CTO 的正式发布审批。**

### 文档

- 根 README 从过时的 M1a 切片说明重写为面向用户与开发者的公开首页（含安装、首次配置、数据位置、离线/隐私、MCP、迁移、更新、架构、灰度摘要、已知限制、许可）。
- 新增使用说明、v0.4.0-m3 发布说明、灰度验收摘要、文档索引与三张公开截图；`docs\DSH-MCP接入说明.md` 保留（路径为作者环境示例，使用时替换为实际安装路径）。

## [0.3.0-m2] - 2026-12-27

> 上游内核：接入官方 **v1.1.0** 本地模式（`local-v11`），同时保留旧 v0.20.0 回滚路径。该版本安装包本身仍内置旧 v0.20.0 内核（203,533,897 字节，未签名）；安装后由更新 worker 构建并激活 v1.1。

### 新增

- **官方 v1.1.0 本地模式运行时**：以独立运行时接入官方 `@basketikun/infinite-canvas` CLI/本地服务器（`serve`）+ 官方 UI；`core.json` 以 `runtime:"local-v11"` 区分；数据目录独立为 `<根>\data-v11`（旧 `data` 不改）。
- **可复现的 v1.1 运行时构建器** `scripts\build-v11-core.cjs`：从上游发布源码快照 `pnpm install --frozen-lockfile --ignore-scripts` → 过滤构建 UI + esbuild CLI → `pnpm deploy --prod --node-linker=hoisted` → 自包含 `cli/`（约 40.4 MiB）与 `core.json`。
- **v1.1 离线启动补丁**：构建期禁用启动时自动版本检查（避免自动请求 GitHub raw），保留手动更新入口由桌面更新桥承担；提示词源种子全部停用、间隔 0。
- **旧数据迁移器** `scripts\migrate-v020-to-v11.cjs`：只读旧 `data`（blobs、projects、配置密文、偏好），经官方 v1.1 HTTP API 写入 `projects`/`preferences`/`assets`/`channels`；同时产出无密钥的 localStorage 启动种子。
- **v1.1 MCP 桥**：`scripts\v11-mcp-bridge.cjs`（stdio JSON-RPC ↔ `/mcp`，stdout 仅协议数据）；实测 13 个工具、`canvas_get_state` 与 `canvas_create_text_nodes` 写入并 UI 可见、落盘。
- **v1.1 候选冒烟** `scripts\update-smoke-v11.cjs`：对 `data-v11` 的临时副本启动真实桌面窗口与 `--mcp`，验证 12 标题、5/5 图片加载、离线零错误、MCP 写入并退出清理；9/9 检查通过。
- **更新 worker 接回 v1.1**：`update-core.cjs` 识别 v1.1 monorepo 源码，调用 v1.1 构建器；候选首次构建时若 `data-v11` 为空，则临时启动候选本地服务执行迁移、写启动种子；同版本有效候选可复用。
- **内核槽与回滚**：候选写入 `core\versions\<id>`（带 `install.json`），`active.json` 原子切换并保留 `previousVersionId`；`--rollback` 回到上一槽。隔离根与作者正式根均完成实测。

### 变更

- 安装版更新链路从“仅旧 v0.20 重建”扩展为 v1.1 优先；旧 `v0.20.0-bundled-backup` 槽保留用于回滚。
- 正式根（作者机器）从 v0.20 升级到 v1.1.0：12 个项目/1847 节点/386 连线、9 渠道/8 Key/19 模型、7 提示词源（停用）；旧 `data` 与迁移前备份逐文件 SHA-256 比对 160 文件、0 变更。
- 隔离根与正式根的打包 exe worker 均跑通：`metadata/cached/build/migrate/smoke/activate/done`；正式环境更新后窗口以 v1.1.0 直接启动，离线 0 外部渲染请求。

### 修复

- v1.1 迁移时旧项目重复 connection id 导致 `CONNECTION_ID_EXISTS`：重命名 145 处（6 项目）并保留拓扑。
- 旧节点字符串引用 → v1.1 结构化引用；旧失效资源键中性化，避免缺失预览的 404 风暴。
- 旧配置缺失默认模型解析：复用旧渠道 id 为 v1.1 分组 id，默认值兼容。
- 更新 worker 首次真实运行暴露出状态序列化笔误（`candidate is not defined`）导致“已激活却记失败”；已修复并重跑 done，新增候选复用。

### 已知边界（当时，未在 m2 关闭）

- v1.1 本地服务尚未加 token/Host/Origin 校验（仅回环、受控 launcher）；`data-v11\private` 渠道不是 DPAPI 加密（后续 m3 加固：ACL）；v1.1 UI 尚无更新入口；MCP 桥只验证部分工具；旧 `config` 节点仍为缺插件占位；未做真实付费生图/生视频灰度。

## [0.2.0-m1b] - 2026-12-27

> 上游内核：官方 v0.20.0 基线（`3a6b64b`）仍为内置内核；本版重点是更新链路。安装包 203,512,575 字节，未签名。

### 新增

- **真实更新检测**：主进程调用 GitHub Releases API（12s 超时 + 一次重试、错误分类与限速识别）；preload 暴露 `updateCheck`，桌面 UI 显示当前/最新版本与发布说明。
- **内核更新 worker**：`scripts\update-core.cjs` 下载官方源码归档（校验/缓存/断点续传）、解包、调用内核构建器、候选验证、复制到内核槽并切换 `active`、失败保留旧 active；支持回滚到上一内核。
- **更新 UI 入口**：“检查更新 / 下载并重建内核”弹窗与进度（M1b 时期的更新桥与界面）；`update-smoke.cjs`（旧内核候选冒烟）。
- **构建器参数化**：`build-core.cjs` 支持 `--tag/--version/--commit/--source-dir/--out/--vendor/--work`，更新 worker 可构建指定版本。
- **更新器打包**：`stage-updater` 把更新脚本、适配模板、Playwright-core 与 pnpm CLI 打进 `resources\updater`；安装包可独立运行 worker。
- **内核槽**：`core\active.json`、`core\versions\<id>`、`previousVersionId` 与回滚路径。

### 变更

- v1.1.0 monorepo 与 M1a 的 v0.20 Zustand/localforage 适配层不兼容：本版尝试重建 v1.1.0 时在构建阶段失败，**未切换** active（保留 v0.20）；这次失败促成 0.3.0-m2 改为“独立 v1.1 本地模式运行时”。
- 旧 v0.20 构建仍是 `pnpm build:core` 默认目标。

### 修复

- 更新检查不再写死为 `async () => false`，改为真实查询；更新状态文件区分阶段与错误。
- 冻结基线 `stage2-m1a-20261227` 与快照目录保持不变，供回滚。

### 文档

- 增加 M1b ADR（更新链路与 v1.1.0 重建评估）、回滚脚本与基线冻结说明。

## [0.1.0-m1a] - 2026-12-27

> 首个可运行桌面版本与冻结基线（`stage2-m1a-20261227`，提交 `161da70…`；安装包 201,766,913 字节，未签名）。内置官方 v0.20.0 内核、旧数据服务与随包 canvas-agent 0.6.0 / canvas-proxy 0.1.0。**这些旧组件已不在 0.4.0-m3 公开包中**，仅存在于旧环境回滚路径。

### 新增

- **Electron 桌面壳**：统一应用根（默认 `%LOCALAPPDATA%\InfiniteCanvas`，支持 `--root`/`--data-root`/`--ui-port`）、`userData/sessionData/logs/crashDumps` 重定向到根内、应用级单实例、优雅退出（先让渲染器 flush 再停子进程）、`--doctor --verify-data --json-out` 只读诊断、`--safe-mode`、`--help/--version` 与中文参数错误提示。
- **官方 v0.20.0 内核适配层**：隔离检出上游 `3a6b64b` 构建；localforage 构建别名、localStorage 内存 shim 与同步种子、禁用分析/在线版本检查/远程提示词自动刷新；渲染器启动 bootstrap 与退出 flush 钩子。
- **本地数据服务（utilityProcess 单写者）**：OS 命名管道/文件锁、工作区与项目文档（CAS/revision/checksum/写前修订快照/一次原子替换/写前 journal/requestId 幂等/空覆盖保护）、可重建索引、KV、加密配置域、最小备份/恢复、verify/doctor。
- **原生 DPAPI 配置保护**：初版 T4 实测 Electron `safeStorage` 在当前环境跨进程解密失败，改为纯原生 `dpapi-helper.exe`（Windows .NET Framework C#，stdin/stdout，无 PowerShell 窗口）加解密旧 `app-config.enc.json`；主进程不再启动 PowerShell。
- **旧配置与画布数据导入**：旧浏览器导出/恢复 ZIP 经数据服务导入（12 个画布 = 1 个新画布 + 11 个恢复项目；1846 恢复节点 + 386 连线；过滤“★媒体回填”占位项目）；98 个唯一媒体 Blob 入内容寻址库；旧渠道 9 个/8 个非空 Key 迁移（接口脱敏）；提示词源 7 个。
- **随包 canvas-agent 0.6.0 自动托管**：P-06 补丁（`INFINITE_CANVAS_HOME` 重定向、去 token 打印、去 npm 版本检查）；`canvas-agent` 与 `canvas-proxy` 随包装入 `resources/services`，健康探测、日志入 `<根>\logs`、退出按进程树清理。
- **MCP 冷启动自启**：`InfiniteCanvas.exe --root <根> --mcp` 在桌面未运行时以隐藏后台实例自启（单实例、并发 launcher 只保留一个后台）；stdio 转发到 canvas-agent；Agent token 仅在内存/受控文件，不落 Chromium profile。
- **真实更新检查入口**（M1a 第二轮整改）：GitHub Releases API 检查，显示当前 v0.20.0 / 最新 v1.1.0 与发布说明。
- **NSIS 每用户安装/卸载**、快捷方式、固定快照与回滚脚本。

### 变更

- 交付口径由“垂直切片”转为可安装基线；用户自己的真实数据目录与浏览器数据保持只读，所有验收在隔离根或备份后执行。
- M1a 的 `docs\M1a-实机交付与验收报告.md`、ADR-0001/0002/0003 记录 T4 PoC、方案选择与实测。

### 修复

- 修复“DPAPI helper 启动弹 PowerShell 窗口”（原生 helper 实测运行期间 PowerShell 进程数为 0）。
- 修复本地数据服务锁、退出清理、MCP 并发自启、旧配置缺失默认模型解析等第一批问题；MCP 测试覆盖运行中写入、清 profile 后重启、冷启动并发。
- 首轮评审发现的 README/种子/个人路径泄露风险通过公开构建白名单与脱敏扫描处理（公开干净分发在 0.4.0-m3 正式成型）。

### 测试与证据

- 单元与集成（数据服务、旧配置、MCP 控制/自启）、安装版清 `user-data` 恢复（E2E）、MCP 自动启动并发、空根与配置导入、真实 DPAPI 解密校验（9 渠道/8 非空 Key、7 提示词源、5 个默认模型可解析）、`--doctor --verify-data` 通过；独立 QA 灰度与真实生图/视频在 0.4.0-m3 阶段完成。

[Unreleased]: 当前无未发布条目。
