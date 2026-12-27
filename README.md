# 无限画布桌面版 · Infinite Canvas Desktop

> 把 **官方 Infinite Canvas（无限画布）v1.1.0 的本地模式**封装成 Windows 桌面应用：画布、生图、生视频、音频与文本创作、我的资产、提示词库、本地工作台和 MCP 工具都在本机运行，数据落在你自己的应用数据目录里，不依赖浏览器缓存。

![首次启动：空的本地工作台](docs/images/home-empty.png)

<p align="center"><sub>公开安装包首次启动为<strong>空工作区</strong>（上图为官方 v1.1.0 本地工作台，本地运行、无个人数据）。</sub></p>

**最新稳定版：`0.4.0-m3`** · **当前预发布：`0.5.0-beta.2`** · 桌面运行时基于官方 **v1.1.0**（上游提交 `8f53e36`）· Windows 10/11 x64 · Electron 40

> **0.5.0-beta.2 修复（仅 Beta）**：HappyWan 等异步视频任务不再用固定 5 分钟/120 次查询判暂停——改为无总时长/次数上限的自适应轮询（2 分钟 2.5s → 5s → 10s → 长任务 20s 封顶），只有上游/脚本明确失败才 failed；查询临时网络/5xx/未知状态保持 running 并指数退避（2.5→30s 封顶）重试；旧 Beta 的 `MODEL_TASK_PAUSED` 长任务启动自动续查（只 GET，不重复 POST，不恢复需重配的连接暂停）。Beta 无 `--ui-port` 默认 **17396**（忽略旧 info/session 的 17395），稳定版默认 17395 不变；Beta 无 `--root` 仍默认 `%LOCALAPPDATA%\InfiniteCanvasBeta`。详见 [发布说明 v0.5.0-beta.2](docs/发布说明-v0.5.0-beta.2.md) · [ADR-0008](docs/adr/ADR-0008-视频任务无固定上限轮询与Beta默认端口.md)。

> **0.5.0-beta.1 预发布说明**：在 0.4.0-m3 之上新增 **桌面版「本地存储」位置迁移**（设置 → 本地存储 → 更改存储位置…；确认后退出、独立助手复制并 SHA-256 校验、保留旧备份、自动重启；`--root`/MCP/更新跟随 `location.json`）和 **自定义渠道手动添加模型 + 阿里云 HappyWan 视频**（新渠道可直接输入 `happywan` 添加模型；内置「阿里云 HappyWan 视频（异步）」脚本与渠道模板，自动识别模型用途/脚本；无须拉取模型列表）。详细说明：[发布说明 v0.5.0-beta.1](docs/发布说明-v0.5.0-beta.1.md) · [ADR-0007](docs/adr/ADR-0007-本地存储位置迁移与自定义渠道HappyWan.md)。**Beta 请安装到独立目录并使用独立 `--root` 数据目录，不要覆盖稳定版 0.4.0-m3 的安装、快捷方式或数据根；未使用真实密钥做 HappyWan 付费生成测试。**

- 下载安装：[GitHub Releases](https://github.com/ykonizuka/infinite-canvas-desktop/releases)
- 本次更新说明：[发布说明 v0.4.0-m3](docs/发布说明-v0.4.0-m3.md) · [CHANGELOG](CHANGELOG.md)
- 第一次使用：[使用说明](docs/使用说明.md)
- 灰度与验收现状：[灰度验收摘要](docs/灰度验收摘要.md)

> **说明**：本仓库是社区维护的**桌面封装工程**，不是官方仓库，也不代表上游官方发布。上游项目为 [basketikun/infinite-canvas](https://github.com/basketikun/infinite-canvas)。本仓库目前**未附独立开源许可证**，第三方组件跟随各自许可证，详见文末「第三方与许可」。安装包目前**未做代码签名**，Windows SmartScreen 可能提示；请从 Releases 下载并核对 SHA-256。

## 目录

- [界面速览](#界面速览)
- [功能亮点](#功能亮点)
- [快速开始](#快速开始)
- [首次配置自己的 AI 渠道](#首次配置自己的-ai-渠道)
- [数据放在哪里](#数据放在哪里)
- [离线、提示词源与隐私](#离线提示词源与隐私)
- [MCP 接入（DeepSeek Harness / DSH 等）](#mcp-接入deepseek-harness--dsh-等)
- [旧版数据迁移与恢复说明](#旧版数据迁移与恢复说明)
- [更新说明与 Releases](#更新说明与-releases)
- [当前架构](#当前架构)
- [灰度验收摘要](#灰度验收摘要)
- [已知限制](#已知限制)
- [开发指南](#开发指南)
- [第三方与许可](#第三方与许可)

## 界面速览

| 画布库：迁移后的 12 个真实项目示例 | 画布：MCP 写入文本节点（隔离验收环境） |
|---|---|
| ![画布库](docs/images/canvas-library.png) | ![画布与 MCP](docs/images/canvas-mcp.png) |

> 截图来自作者本机迁移或隔离验收环境：画布库中的“梅川路……”等作品标题、提示词与测试节点都是**示例数据**，**不会随公开安装包分发**。公开安装包首次启动只有空工作区；下文「旧版数据迁移」中的 12 个画布是作者机器从旧版升级时的实际结果，不是安装包自带内容。截图不包含 API Key、渠道配置或账号信息。

## 功能亮点

桌面壳负责“把本地模式跑好、把数据管好、把更新接上”，创作功能来自**官方 Infinite Canvas v1.1.0 本地模式**（独立运行时的官方 CLI 本地服务器 + 官方 v1.1 UI，加少量桌面补丁）。

| 能力 | 说明 |
|---|---|
| 画布与节点 | 官方 v1.1 的无限画布：文本、图片、视频、音频节点、连线与分组式创作；画布库、导入画布、导出/备份入口随官方 UI 提供 |
| 生图 / 生视频 / 生音频 / 文本 | 在“创作 / 本地工作台”选择模型与规格后生成；支持图片创作、视频创作、音频创作与 Agent 模式。实际可用模型取决于**你自己配置的渠道**与上游能力 |
| 我的资产（资产库） | 生成结果与导入媒体归档到本机资产库，可在画布中引用；支持资产文件夹、预览与图片回退（Q-02 修复后，新生成图片在资产页可直接显示封面） |
| 提示词库与素材 | 官方界面提供提示词源与素材页；桌面版默认把在线提示词源**全部停用**，离线不自动刷新，需要时由你在界面里手动启用 |
| 本地工作台 | 官方 v1.1 的统一创作入口：选择模型后发提示词，或直接进入画布编辑 |
| MCP 集成 | 同一个 `InfiniteCanvas.exe --root <根> --mcp` 提供 stdio MCP，桥接到本地 v1.1 服务器的 `/mcp`（13 个工具），可让 DSH 等支持 MCP 的宿主读取画布、创建/修改节点；桌面未运行时 launcher 可隐藏自启后台实例 |
| 本地离线 | 已保存的画布、媒体、配置数据在本机；渲染页默认不请求在线提示词/版本检查/遥测。AI 生成、内核重建和更新检查需要网络 |
| 数据持久化 | v1.1 数据写 `<数据根>\data-v11`；浏览器 profile 单独放在 `v11-user-data`，只是可清理的页面缓存。实测删除整个 `v11-user-data` 后重启，画布、图片、视频、记录仍在 |
| 内置更新入口 | v1.1 官方 UI 的版本面板走桌面更新桥：检查 GitHub Releases 更新、下载并重建内核、候选 smoke 通过后写入内核槽并原子切换 `core\active.json`，失败保留当前内核，支持回滚到上一槽 |
| 旧版兼容与迁移 | 从旧 v0.20 桌面版升级的机器保留旧 `data` 与旧内核槽；迁移器只读旧数据、经官方 v1.1 HTTP API 写入 `data-v11`，旧数据不被修改，可回滚。**公开全新安装不走这一步** |

## 快速开始

### 系统要求

- Windows 10 / 11 x64。
- 在线安装器需要联网访问 GitHub Releases（下载约 140 MB 的应用负载）；离线可改用下方的完整负载 zip。
- 普通使用**不需要**安装 Node.js、pnpm、Python 或浏览器扩展。
- 自备可用的 AI 渠道（Base URL 与 API Key）；生成模型是否可用取决于你的渠道权限与网络。

### 方式一：在线小安装器（推荐）

1. 打开发布页 [Releases](https://github.com/ykonizuka/infinite-canvas-desktop/releases)，在 `v0.4.0-m3` 资产中下载：
   - `InfiniteCanvas-Setup-Online-0.4.0-m3.exe`（在线小安装器，当前构建约 17 KB；安装时自动下载负载）
   - `release-manifest-0.4.0-m3.json`（资产列表、字节数、SHA-256，**校验值以 Release 附件为准**）
2. 可先校验安装器哈希（PowerShell）：

   ```powershell
   Get-FileHash .\InfiniteCanvas-Setup-Online-0.4.0-m3.exe -Algorithm SHA256
   ```

3. 运行在线安装器。它会：
   - 把应用负载下载到临时目录（约 100–150 MB；网络不稳时会重试最多 3 次，界面可直接重试或关闭）；
   - 校验负载的 SHA-256，再解压到暂存目录并替换安装目录；
   - 默认安装到 `%LOCALAPPDATA%\Programs\InfiniteCanvas`（当前用户目录，**不需要管理员权限**）；
   - 创建桌面与开始菜单快捷方式，写入当前用户的卸载项，然后启动应用。
4. 如需静默或自定义程序目录（高级用法）：

   ```powershell
   # 默认安装到 %LOCALAPPDATA%\Programs\InfiniteCanvas
   .\InfiniteCanvas-Setup-Online-0.4.0-m3.exe /silent

   # 指定程序目录（路径含空格请加引号）
   .\InfiniteCanvas-Setup-Online-0.4.0-m3.exe /silent --install-dir="D:\Apps\InfiniteCanvas"
   ```

   > 在线安装器会替换所选程序目录；请先正常退出正在运行的旧实例。它**不删除** `%LOCALAPPDATA%\InfiniteCanvas` 下的应用数据。在线安装器的下载源可在测试时通过 `IC_ONLINE_PAYLOAD_URL` 或 `IC_RELEASE_BASE_URL` 覆盖，普通用户无需设置。
   >
   > 在线安装器带来的负载是公开程序包；它**不包含**任何 API Key、渠道、画布、个人 seed 或作者机器数据。

### 方式二：完整负载 zip（可离线安装 / 免安装运行）

1. 在同一个 Release 下载 `InfiniteCanvas-0.4.0-m3-x64-payload.zip`（当前构建约 140 MB）和 `release-manifest-0.4.0-m3.json`。
2. 校验哈希（值以 Release 清单为准）：

   ```powershell
   Get-FileHash .\InfiniteCanvas-0.4.0-m3-x64-payload.zip -Algorithm SHA256
   ```

3. 解压到任意本机目录（例如 `D:\Apps\InfiniteCanvas`），运行其中的 `InfiniteCanvas.exe`。
4. 这种方式没有开始菜单与卸载项，可自行创建快捷方式；删除程序目录即可移除程序。应用数据仍然写入 `%LOCALAPPDATA%\InfiniteCanvas`（可用 `--root` 改到其他本机目录）。

> Release 中还可能有可选的 `InfiniteCanvas-v1.1.0-runtime-x64.zip`（预构建的 v1.1.0 内核运行时归档，供参考/缓存预置）；公开负载本身已内置该运行时，**正常安装不需要它**。
> 各资产大小与 SHA-256 以 Release 页面和随附 `release-manifest-0.4.0-m3.json` 为准（最终重建后可能更新，本文不写死哈希）。

### 方式三：从源码运行（开发者）

见[开发指南](#开发指南)。

### 卸载

- 在线安装版：运行安装目录中的 `Uninstall InfiniteCanvas.cmd`，或在 Windows“设置 → 应用 → 已安装的应用”卸载“无限画布桌面版”。
- 卸载脚本只延迟删除程序目录并清理当前用户卸载登记；**不会删除** `%LOCALAPPDATA%\InfiniteCanvas` 中的应用数据、备份与日志。要彻底移除数据，请先退出应用、确认已备份，再手动删除该数据根。

## 首次配置自己的 AI 渠道

公开安装包是**干净的空配置**：没有内置渠道、没有 API Key、没有画布。首次启动会直接进入官方 v1.1.0 本地工作台的“暂无画布 / 暂无素材”空状态（见首图）。

1. 打开应用（在线安装器完成后会自动启动）。
2. 在官方 v1.1 界面的设置/渠道/模型管理入口中**添加你自己的 AI 渠道**：填写渠道名称、Base URL、API Key、可用模型；如有自定义协议/脚本需求，选择对应脚本或按官方 v1.1 的脚本绑定方式配置。
   - 不同 v1.1 版本界面入口名称可能略有差异，以实际界面为准；核心都是为本机 v1.1 本地服务添加渠道（`/api/channels`，返回时会脱敏）。
   - 需要哪些参数、模型名怎么写，以你使用的服务商文档为准。
3. 回到“创作”或画布，选择刚配置的模型，先做一次最小规格的试生成。
4. 生成结果可在画布节点、我的资产与工作台记录中查看。若生成失败，先看渠道权限、余额与模型是否开放（例如某些渠道对 `MiniMax-H3-Max` 会返回“模型尚未开放”的 400，这不是桌面版缺陷）。

更细的步骤、常见故障与备份建议见 [使用说明](docs/使用说明.md)。

## 数据放在哪里

默认应用根（`--root`）是 **`%LOCALAPPDATA%\InfiniteCanvas`**，也可以启动时指定其他本机目录。公开安装包默认直接内置 v1.1.0 运行时，因此新装机器上主要有：

```text
%LOCALAPPDATA%\InfiniteCanvas\
├─ data-v11\                 # 【真相源】官方 v1.1 本地模式数据（项目、图片/视频/音频与预览、渠道私有目录等）
├─ v11-user-data\            # Electron/Chromium 页面 profile（localStorage 偏好、缓存、Code Cache）——可清理的缓存层
├─ v11-home\                 # v1.1 子进程隔离的 home/配置目录
├─ core\
│    ├─ active.json          # 当前激活内核槽指针（原子切换）
│    └─ versions\<id>\       # 现役与可回滚的内核运行时
├─ runtime\                  # 启动种子（v11-bootstrap.json）、会话/后台标记等运行期文件
├─ logs\                     # 结构化脱敏日志（不含画布正文/Key/token）
└─ data\ + 旧内核槽（仅从旧 v0.20 升级且完成迁移的机器保留）
```

要点：

- **画布、媒体与渠道的真相源在 `data-v11`**，不是浏览器缓存。QA 实测：聚焦/写入/生成后删除**整个** `v11-user-data` 再重启，画布、图片、视频、生成记录仍在且可播放。
- `v11-user-data` 只是页面 profile，可整目录删除来排除缓存问题；应用偏好等会从启动种子与数据服务侧恢复。不要把它当成唯一备份对象。
- v1.1 的渠道文件属于官方 FsStorage 的本地私有文件，位于 `data-v11` 的私有目录中；桌面/部署流程通过 **Windows ACL（当前用户 + SYSTEM）**收紧访问，**不是 DPAPI 加密**。旧 v0.20 的 DPAPI 加密只用于旧 `data\config\app-config.enc.json`（由原生 `dpapi-helper.exe` 处理，供旧版数据服务与迁移器读取）；不要把 `data-v11` 的私有目录分享或提交到仓库。
- 备份/迁移：先正常退出应用并关闭可能后台运行的 MCP 实例，然后备份 `<根>\data-v11`、`<根>\runtime\v11-bootstrap.json`、`<根>\v11-user-data`（保留偏好）与 `<根>\core\active.json`/内核槽；最稳妥是备份整个应用根并排除 `v11-user-data` 中的缓存子目录，或直接整根复制到安全位置。恢复时先备份当前根，再用同一或兼容版本加载。详见[使用说明 · 备份与恢复](docs/使用说明.md#备份恢复与排障)。
- 可以通过 `InfiniteCanvas.exe --root <目录>` 换一个应用根（例如隔离测试或放到更大容量的本机盘）；不要让多个实例同时写同一个根。

## 离线、提示词源与隐私

- **没有遥测/统计分析**：桌面版在构建与运行期关闭了官方前端的分析/自动版本检查逻辑；不向任何统计分析服务上报使用行为。
- **提示词源默认全部停用**：旧版迁移或新装的启动种子都保留提示词源条目，但 `enabled:false`、自动刷新间隔 `0`。是否联网启用某个在线提示词源由你在界面中显式开启。内置在线源可能因网络/上游变化而失败，失败不影响画布与生成。
- **版本检查只由桌面更新桥承担**：v1.1 版本面板通过桌面桥调用 GitHub Releases API 检查更新；不使用页面自动拉取 `raw.githubusercontent.com`。检查更新/下载/重建内核需要网络，查询失败会显示错误并可重试。
- **离线可用范围**：启动、打开画布、查看已落盘图片/视频、编辑画布、保存、管理资产、删除 profile 后恢复、离线回归（R-04）都可在断网下工作（QA 实测渲染页面 0 外部请求、0 页面错误）。**AI 生成、下载在线提示词源、检查/重建更新**需要网络。
- **你的 AI 调用**：桌面版不会替你使用或上传 API Key；Key 由你填入，调用由本机 v1.1 服务器发往你在渠道里配置的上游地址。
- **日志脱敏**：日志只记录事件与错误码，不写画布正文、提示词、聊天内容、媒体字节、API Key 或访问 token；QA 对证据、profile、日志做过真实凭据 canary 扫描（0 命中）。

## MCP 接入（DeepSeek Harness / DSH 等）

同一个安装的 `InfiniteCanvas.exe` 既是桌面程序，也是 MCP stdio launcher：

```text
InfiniteCanvas.exe --root <应用根> --mcp
```

- 它把 stdio MCP 协议桥接到本机 v1.1 服务的 Streamable HTTP `/mcp`（测得 **13 个工具**，如 `canvas_get_state`、`canvas_get_nodes`、`canvas_create_text_nodes`）。
- 桌面未运行时会以同一 exe、同一 `--root` 启动**隐藏的后台主程序**（`--background`），等待数据/本地服务健康后再连接；并发多个 launcher 只会保留一个后台实例。
- MCP 请求使用桌面在**本次启动生成的内存 token**（经环境变量传给桥接脚本，不出现在命令行或日志）；launcher 与 HTTP 服务都只绑定/访问 `127.0.0.1`。
- 画布类工具读取的是当前桌面窗口里已连接的画布；如果没有任何画布窗口/上下文（例如完全冷启动后尚未打开画布），工具可能返回“当前没有已连接画布”。桌面已运行时先打开一个画布再调用最稳妥（已知限制）。

DSH 的 MCP 配置片段（把路径替换为你机器上的实际安装位置与用户名）：

```json
{
  "mcpServers": {
    "infinite-canvas": {
      "command": "C:\\Users\\<你的用户名>\\AppData\\Local\\Programs\\InfiniteCanvas\\InfiniteCanvas.exe",
      "args": ["--root", "C:\\Users\\<你的用户名>\\AppData\\Local\\InfiniteCanvas", "--mcp"],
      "env": { "ELECTRON_RUN_AS_NODE": "" }
    }
  }
}
```

> 如果是从源码运行或自定义了安装目录/应用根，把 `command` 与 `--root` 换成实际路径。把 `ELECTRON_RUN_AS_NODE` 置空可避免从宿主继承该变量而被当成纯 Node 启动。完整说明、作者本机安装版实测与端口冲突处理见 [DSH MCP 接入说明](docs/DSH-MCP接入说明.md)。本仓库不改写你的 DSH 配置。

## 旧版数据迁移与恢复说明

> 本节描述**从旧 v0.20 桌面版升级的机器**（仍保留旧 `<根>\data`）发生的事情；公开全新安装没有旧数据需要迁移，也不会自带作者的数据。

- **结构**：旧版 v0.20 数据在 `<根>\data`（数据服务 + 官方 v0.20.0 内核 + 旧 canvas-agent）；新版 v1.1 数据独立在 `<根>\data-v11`。旧数据、旧内核槽（如 `v0.20.0-bundled-backup`）与旧 Chrome/原始导出 zip 都**只读保留**，可用来回滚。
- **迁移方式**：`scripts/migrate-v020-to-v11.cjs` 只读旧数据，经**官方 v1.1 本地 HTTP API**写入 `data-v11`（项目、偏好、图片、视频、预览、渠道等），不手改畸形文件。更新 worker 在新数据目录尚无项目时自动执行；已迁移过则跳过。
- **作者机器实测结果（仅供了解规模，不属于公开包）**：
  - 项目：**12 个**（1 个原有“无限画布 1” + 11 个恢复项目：恢复项目 1846 节点 + 用户画布 1 节点 = **1847 节点**、**386 条连线**）；旧数据中重复的 connection id 重命名 **145 处**（6 个项目），from/to 与数量不变，否则 v1.1 会因 `CONNECTION_ID_EXISTS` 打不开项目。
  - 媒体：旧 `blobs` 中 **100 个原件**（50 图片 + 50 媒体，含视频）全部导入并逐个 SHA-256 校验 **100/100**；旧节点里 **338 个内联 `data:` 缩略图**保留为确定性的非原件回退键 `image:legacy-inline-*`（仅是显示回退，不是原始高清文件）；另有 **25 个未解析逻辑 key（119 处引用）**从运行时字段中性化，避免 v1.1 对缺失资源无限 404/错误风暴。
  - 配置：**9 个渠道 / 8 个非空 API Key / 19 个模型**经官方 API 写入并验证（接口返回全部脱敏；Key 不在日志、报告、种子中）；旧渠道标识与默认 `channelId::model` 归一化为 v1.1 的 `groupId::model`；默认图片模型可解析。
  - 提示词：保留 **7 个提示词源**条目但全部 `enabled:false`、间隔 `0`；偏好保留，从无常驻密钥的 `runtime\v11-bootstrap.json` 注入页面首屏。
  - 旧数据保护：正式旧 `data` 与迁移前备份逐文件哈希比对 **160 文件、0 变更**；旧内核、旧 Chrome 数据与原始 zip 未改。
- **缺失媒体与只读占位（诚实降级，不伪造）**：
  - 旧数据共有 181 个唯一 `storageKey` 引用，但并非每个都有原始文件；迁移记录 25 个未解析逻辑 key，对应 119 处引用被中性化。
  - 0.4.0-m3 增加 `scripts/recover-missing-media-v11.cjs`：从历史 `generated` 素材中按字节大小、尺寸/时长与同哈希校验，增量补回 **15 个媒体**（15 资产、9 预览、涉及 5 个项目、15 节点、2 槽位）。补回后 QA 报告仍记录 **54 个未解析节点 / 47 个槽位 / 66 个唯一 key** 属真实无源，显示为空/占位，不伪造图或视频。
  - 旧 **368 个 `config` 节点**在 v1.1 中已无内置插件类型；桌面补丁把它们渲染为**只读 legacy config 占位节点**，不删除、不改变节点总数，也不能在 v1.1 中当原生 config 节点编辑。
  - 旧 **视频原件**已按哈希导入，0.4.0-m3 已实测恢复的旧视频可实际播放（此前只验证了图片加载）。
- **模型脚本修正**：0.4.0-m3 通过 `scripts/upgrade-v11-model-scripts.cjs` 修正旧渠道在 v1.1 的模型协议绑定：脚本持久化到 v1.1 的 `scripts/state`（含旧自定义/legacy 脚本），修正 `scriptId`；普通 `MiniMax-H3` 真实视频生成据此成功（见灰度摘要）。
- **回滚**：内核激活由 `core\active.json` 决定；旧内核槽与旧 `data` 保留。更新器与 `scripts/update-core.cjs --rollback`（安装版由随包 updater worker 提供）可把 active 指回上一内核；回滚程序不会自动降级或删除新数据。早期阶段冻结基线（`stage2-m1a-20261227`）与回滚脚本见[基线冻结与回滚说明](docs/基线冻结与回滚说明.md)（历史文档，路径含作者本机，仅供开发者参考）。

## 更新说明与 Releases

- **本版本更新说明**：[docs/发布说明-v0.4.0-m3.md](docs/发布说明-v0.4.0-m3.md)
- **完整历史**：[CHANGELOG.md](CHANGELOG.md)（0.4.0-m3 → 0.3.0-m2 → 0.2.0-m1b → 0.1.0-m1a）
- **下载**：<https://github.com/ykonizuka/infinite-canvas-desktop/releases>（当前 tag：`v0.4.0-m3`）

应用内更新路径：

1. 打开官方 v1.1 界面的版本面板（右上角版本号/更新入口），点击“检查更新”；桌面桥向 GitHub Releases API 查询最新版本与更新说明。
2. 有新版本时点击“下载并重建内核”。更新 worker 会下载官方源码归档、校验并解压、重建 v1.1 运行时、在新数据为空时执行旧数据迁移、运行候选 smoke（真实窗口 + `--mcp`），全部通过后把候选写入 `core\versions\<id>` 并原子切换 `core\active.json`；按界面提示重启后生效。
3. 任一步骤失败都**不切换 active**，旧内核继续可用；上一内核槽保留，可回滚。
4. 重建更新需要联网访问 GitHub 与依赖源，并需要本机解压/构建工具；全新构建实测约 **8–9 分钟**（视机器与网络而定），期间请保持应用运行。安装包内的 updater 已打包 pnpm CLI 与 smoke 所用组件，但**不会**把整个离线构建依赖链都内嵌，离线环境可能无法重建新内核。
5. **壳（Electron 程序本身）没有自动静默更新**：要升级安装器/壳自身，请从 Releases 下载新安装包重新安装（保留应用数据）。也没有代码签名与发布回滚守护，正式对外分发前请先确认（见「已知限制」）。

## 当前架构

```text
┌────────────────────────────── 无限画布桌面版（Electron 40）──────────────────────────────┐
│ 主进程（InfiniteCanvas.exe）                                                              │
│  · 单实例、窗口/生命周期、安全 session、webRequest 注入本次启动 token                      │
│  · 选择/保留 active 内核槽（core/active.json）→ 启动 v1.1 本地运行时或旧 v0.20 回滚路径      │
│  · 更新桥：GitHub Releases 检查；更新 worker 下载→校验→重建→迁移→候选 smoke→槽与回滚        │
│  · 旧版数据服务 / DPAPI helper（仅旧 v0.20 数据与回滚路径保留；公开新装不包含旧内核与 agent）  │
│                                                                                            │
│  ┌─ 活动内核：local-v11 @ v1.1.0（随公开负载内置；也可由更新器重建为新槽）──────────────┐   │
│  │ 官方 v1.1 CLI 本地服务器（回环端口）+ 官方 v1.1 UI（Electron 窗口加载本地 URL）     │   │
│  │ 存储：官方 FsStorage → <root>\data-v11（项目、assets/images|media、previews、private）│   │
│  │ 鉴权：每启动随机 256-bit token；除 /health 外都要 x-desktop-token/Bearer；         │   │
│  │       Host 仅允许 127.0.0.1/localhost/[::1]:当前端口；Origin 必须同源；Cache-Control: no-store│
│  │ 补丁：自动版本检查禁用；提示词源默认 disabled；版本面板走桌面更新桥；              │   │
│  │       legacy config 只读渲染；Q-02/Q-03 资产预览探测兼容；模型脚本持久化修复         │   │
│  └─────────────────────────────────────────────────────────────────────────────────────┘   │
│  · MCP：`--root <根> --mcp` → stdio JSON-RPC ↔ v1.1 `/mcp`（13 工具，token 经环境传递；无窗口时隐藏自启）│
│  · 独立的 `v11-user-data`（profile/缓存，可删）、`v11-home`（子进程隔离 home）、`runtime`、`logs`     │
└────────────────────────────────────────────────────────────────────────────────────────────┘
  旧版 v0.20 回滚路径（仅旧版升级环境）：官方 v0.20 内核 + localforage/localStorage 适配层 + 独立数据服务
  → `<root>\data`（改为升级前的只读保留），DPAPI 保护旧配置；v1.1 私有渠道改为 Windows ACL 收紧
```

| 组件 | 现状（0.4.0-m3） |
|---|---|
| 桌面壳 | Electron `40.10.6`；主进程 `src/main/main.ts`、v1.1 运行时管理 `src/main/v11-runtime.ts`、preload `src/preload/v11-preload.ts` |
| 官方内核 | 桌面封装目标为官方 v1.1.0（上游标签 `v1.1.0`，提交 `8f53e3604398534558bf799d9eeb67c7b6e80e0e`）；公开负载内置 hardened `local-v11` 运行时（约 40 MiB 的独立 CLI/dist 部署，约 13–14 MB 压缩归档）；**新装无需网络重建即可直接用 v1.1** |
| 存储 | v1.1 官方 FsStorage 落 `<根>\data-v11`；每个项目/资产由官方本地服务读写；旧 v0.20 的 CAS/修订/原子替换数据服务只服务旧数据与回滚，不再写入 v1.1 数据 |
| 鉴权加固 | 每次启动随机 256-bit token（只存内存与当前用户限制的运行时会话文件供 `--mcp` 使用；不经 URL/日志）；除 `/health` 外所有 API（含 `/api*`、`/mcp`、页面资源）要求 token；Host/Origin 同源校验；只绑回环。旧 v0.20 的 `canvas-agent 0.6.0` 回滚路径保留其原有 token/Origin 白名单模型 |
| DPAPI 配置助手 | `resources\tools\dpapi-helper.exe`：Windows 自带 .NET Framework 编译的原生 C# 助手（stdin/stdout），供旧 v0.20 数据服务/迁移器加解密旧配置；启动时不再弹 PowerShell 窗口。**v1.1 的渠道文件不由 DPAPI 加密**，靠 ACL |
| 更新器 | `scripts/update-core.cjs` worker（随包装入 `resources\updater`）：GitHub Release 检查/下载→源码归档校验→`build-v11-core`（pnpm install/build/deploy hoisted）→迁移/跳过→`update-smoke-v11` 候选 smoke→槽复制→原子 active 切换；失败保留旧 active；支持 `--rollback`。绑定 pnpm CLI、playwright-core 与 smoke 脚本随包而非系统全局安装 |
| MCP | 同一 exe 的 `--mcp` 可自动拉起隐藏后台；`v11-mcp-bridge.cjs` stdio ↔ `/mcp`；协议/工具版本以实际 v1.1 运行时为准（实测 13 工具） |
| 旧版迁移 | `migrate-v020-to-v11.cjs`（只读旧 data → v1.1 HTTP API）、`upgrade-v11-model-scripts.cjs`、`recover-missing-media-v11.cjs`、`import-exports.cjs`（v3 画布导出 zip 离线导入旧数据服务）、`v11-patches.cjs`（离线/鉴权/legacy/Q-02/Q-03 补丁） |

更详细的设计与证据见 [ADR-0005：v1.1 本地模式接入与 M2 迁移](docs/adr/ADR-0005-v1.1本地模式接入与M2迁移.md)、[ADR-0004：更新链路与 v1.1.0 重建评估](docs/adr/ADR-0004-M1b内核更新链路与v1.1.0重建评估.md)、[ADR-0003](docs/adr/ADR-0003-MCP自启与M2迁移、原生DPAPI、更新检查.md)、[ADR-0002](docs/adr/ADR-0002-T4-PoC与M1a实测.md) 及[开发文档](docs/开发文档.md)（阶段 1 设计基线；其中关于 v0.20 数据服务的通用不变量与参数仍具参考价值，**现行 v1.1 运行架构以 ADR-0005 与源码为准**）。

## 灰度验收摘要

> 详细依据、口径与未覆盖项见 [灰度验收摘要](docs/灰度验收摘要.md)。完整 QA 证据保存在发布工作区内部 `artifacts/qa-gray-*/`，不随公开安装包分发。

**QA 最终报告（2026-12-27 06:21，运行 `gray-20261227-0612-d3e9`）：GO** —— **Q-02、Q-03 均已修复并关闭**，缺陷账本无未关闭 P0/P1/P2；QA 建议可进入发布审批（正式发布、签名与正式根升级由发布负责人完成）。最终运行时上的零费用回归：**Q-03 24/24、Q-02 29/29、核心冒烟 22/22、R-05 12/12、R-07 7/7、TC-PERSIST-01 27/27**。

| 用例 | 结果 | 关键实测（详细见摘要） |
|---|---|---|
| TC-IMG-01 真实生图 | **PASS**（较早运行时） | 作者自配渠道 + `gpt-image-2`，提交 1 次，**118.4s 成功**；1 张 **1024×1024 PNG，772,014 字节**；结果卡显示、加入资产、插入测试画布、正常重启后仍在；原 12 项目哈希未变 |
| TC-VID-01 真实生视频 | **PASS**（普通 `MiniMax-H3`，较早运行时） | 最低短规格：4 秒、768P、16:9，**21.8s 成功**；**878,616 字节 MP4**，ffprobe/全片解码 0 错，**4.458s 可播放**；结果卡与画布节点均实际播放；原 12 项目哈希未变。首次尝试 `MiniMax-H3-Max` 被上游以 400“视频模型尚未开放”拒绝（渠道权限，不计产品缺陷） |
| TC-PERSIST-01 正常关闭→重启 | **PASS（27/27，最终运行时）** | 关闭干净、端口释放；重启后 12 标题、图片、视频可播、生成记录与存储引用、9 渠道/8 Key、7 提示词源 disabled 均在 |
| TC-PERSIST-02 MCP 写入→强杀→重启 | **PASS（33/33，前序运行）** | MCP 创建文本节点 UI 可见并落盘后强杀主进程；重启后节点、图片、视频仍可用，项目数据一致 |
| TC-PERSIST-03 删除整个 profile→重启 | **PASS（28/28，前序运行重跑）** | 删除整个 `v11-user-data` 后重启，数据、记录、图片与视频播放均正常（首轮出现一次 QA 脚本等待超时，手动 1s 内加载，新克隆重跑通过，列为观察） |
| R-01～R-07 回归冒烟 | **PASS（22/22，最终运行时）** | 画布库/打开/返回、恢复媒体、MCP 控制、离线与坏响应（渲染页面 0 外部请求/0 坏响应/0 控制台与页面错误）、鉴权/权限/脱敏；R-05 12/12、R-07 7/7 |
| Q-02（新生成图片资产页预览 404） | **已修复，最终运行时 PASS（29/29），关闭** | 预览不存在时回退真实原图（1024×1024、与原生成 PNG 的 SHA-256 一致）；鉴权/负路径保留 |
| Q-03（旧视频聚焦时 preview/image 探测 404 控制台噪声） | **已修复，最终运行时 PASS（24/24），关闭** | 修复 `8cfba2c`：`video:`/`audio:` 键的预览/图片探测返回 **204**（无 body、不伪造图）；真实播放仍走 media 路由，200 原字节；旧视频实际播放（1344×768、12.25s），0 坏响应、0 console/pageError、0 外部请求 |

> **口径说明**：最终运行时复测没有再次付费生成——两张成功生成（图/视频）的真实证据来自同一候选 exe、修复前的较早运行时，最终运行时重新加载/播放/持久化验证了已有生成媒体；TC-PERSIST-02/03 来自前序 run（33/33、28/28）。QA 记录了几项不阻断发布的残余观察（自动化工具对未读 204 body 的 `ERR_ABORTED` 语义、一次冷启动等待超时未复现、测试专用深链等），详见 [灰度验收摘要](docs/灰度验收摘要.md)。

## 已知限制

按重要度列出当前真实边界（不是营销免责声明，均为开发/QA 记录）：

1. **未签名**：安装器、负载 exe 与内核运行时均无 Windows 代码签名，SmartScreen/杀软可能拦截；无签名清单更新渠道与壳自动更新回滚守护。正式分发前应完成签名与发布门（见开发文档 Q11）。
2. **更新重建的成本与依赖**：内核重建需要网络、源码下载、pnpm 安装与构建；全新构建约 8–9 分钟，期间依赖 GitHub/依赖源可达。离线只能使用内置或已缓存/已构建的内核槽，不能凭空重建新版本。壳（安装器/exe）升级需重新下载安装包，没有静默自动更新。
3. **公开安装包不含个人配置**：不含 API Key、渠道、seed、12 个迁移画布、作者生成的图片/视频；首次启动为空工作区，必须自行配置渠道，生成受你的渠道权限与余额约束。示例截图中的作品和测试节点只是作者环境的展示。
4. **v1.1 渠道文件不是 DPAPI 加密**：官方 v1.1 本地模式把渠道保存在 `data-v11` 的 FsStorage 文件中；当前靠 Windows ACL（当前用户 + SYSTEM）收紧，不等同于 DPAPI。旧版 `data` 的 DPAPI 密文仍保留作迁移/回滚。请不要分享 `data-v11\private` 或未脱敏的诊断信息。
5. **旧数据只读占位**：旧 `config` 节点 **368 个**显示为只读占位（原插件/节点类型不在 v1.1）；缺失真实媒体的键在补回 15 个后仍有 **54 个未解析节点/47 槽位/66 唯一键**为空占位；**338 个旧内联图**只是非原件的显示回退。不能从这些占位恢复出原本不存在的原始文件。
6. **迁移与恢复的适用范围**：迁移只在作者机器/隔离根验证（12 画布/1847 节点、9 渠道/8 Key/19 模型等）；没有任何“旧浏览器 IndexedDB 在线迁移助手”或外部浏览器配对、托盘后台保活、系统通知、WebDAV 同步验证；`--mcp` 完全冷启动且无已打开画布时可能没有画布上下文（先打开画布最稳）。
7. **灰度范围有限**：真实付费生成只执行了 1 张图片 + 1 个普通 H3 视频（另 1 次 Max 上游 400）；未逐个验证所有模型/渠道/分辨率/参考图/首尾帧/音频/长时长，未做 24 小时长稳、100 次重启、300 次故障注入、多机多 Windows 版本矩阵、崩溃上报。音频、文本与更多图片模型由官方 v1.1 提供，但不在本次真实灰度验证范围内。
8. **上游产物偏差**：灰度中普通 H3 实际返回 1344×768（7:4）且容器带近静音 AAC 音轨（`videoGenerateAudio=false`、请求未带 audio 字段），属上游产物特性，不是桌面版修改；记录在灰度摘要。
9. **安全/兼容的残余观察**：一次测试专用深链冷启动出现资源请求被取消引发的控制台错误（正常路径未复现）；一次清 profile 后 QA 脚本等待超时（手动正常、重跑通过）。Q-02/Q-03 修复放在官方 v1.1 服务器路由层；上游后续版本变更时需随内核更新重放补丁并跑契约/回归。
10. **平台**：仅 Windows 10/11 x64；macOS/Linux 未提供。仓库未附独立开源许可证（见下）；截图与文档中的作者本机路径需替换为你自己的路径。

## 开发指南

> 面向想从源码构建或继续开发的贡献者。当前真实运行架构以 [ADR-0005](docs/adr/ADR-0005-v1.1本地模式接入与M2迁移.md) 与 `src/` 为准；早期设计文档 [docs/开发文档.md](docs/开发文档.md) 描述的是 v0.20/M1 阶段的数据服务不变量与验收框架，不要直接套用其旧路径/旧路由（官方 v1.1 没有旧 `/config` 等页面）。历史上 0.4.0-m3 之前各版本的冻结证据见 `docs/基线冻结与回滚说明.md`、`docs/M1a-实机交付与验收报告.md` 与 `docs/第二轮整改验收记录.md`。

### 环境

- Windows 10/11 x64、PowerShell 5.1+、Git、Node.js（开发机在 Node 26 下构建；v1.1 内核构建也需要 Node、pnpm 与 `tar`）、pnpm。
- 不需要 bun。`pnpm install` 安装 Electron 40.10.6、electron-builder、Playwright-core（smoke/QA 用）与 TypeScript 5.9.3。

### 常用命令（package.json 实际脚本）

```powershell
pnpm install
pnpm typecheck                 # tsc 检查 main + adapters
pnpm build                     # 编译 main → dist/main；adapter 类型检查
pnpm test:unit                 # Node 内置测试：tests/unit + tests/integration（数据服务、legacy 配置、MCP 控制/自启）
pnpm test:e2e                  # M1a 时代桌面垂直切片冒烟（历史基线；v1.1 的端到端脚本见 scripts/v11-*.cjs）
pnpm test:security             # scripts/v11-auth-test.cjs：v1.1 本地服务鉴权回归（不打印 token）
pnpm verify:offline-assets     # 离线资源扫描
pnpm secret-scan -- --root <根> --fixture <dummy-key 文本> --out <报告>
pnpm verify:dataset -- --data-root <根>\data --manifest <fixture 清单>
```

运行开发态桌面（需检查环境没有把 Electron 当成 Node 的 `ELECTRON_RUN_AS_NODE` 继承）：

```powershell
pnpm exec electron . --root <隔离根>          # 默认根 %LOCALAPPDATA%\InfiniteCanvas；可加 --ui-port（旧数据服务端口）
# 旧 v0.20 数据服务的只读诊断（检查 <根>\data，不校验 v1.1 的 data-v11；仅升级/旧数据环境使用）
pnpm exec electron . --root <隔离根> --doctor --verify-data --json-out artifacts\doctor.json
```

v1.1 内核构建与更新工具（直接用 node 运行，不全是 package.json 脚本；**这些脚本没有统一的 `--help`**，请以脚本头部注释与下面列出的参数为准；维护/迁移类操作只在隔离根或已备份的根上执行）：

```powershell
# 从上游 v1.1 源码快照构建独立本地运行时（需 pnpm/tar 与网络；产物含 cli/ 与 core.json）
node scripts\build-v11-core.cjs --source-dir <上游 v1.1 源码目录> --out <候选输出目录> --tag v1.1.0 --commit <40位提交SHA> [--reuse-work]

# 内核更新 worker（默认根 %LOCALAPPDATA%\InfiniteCanvas；下载→校验→重建→迁移→候选 smoke→写版本槽→切 active）
node scripts\update-core.cjs --root <根> --version <如 v1.1.0> [--commit <SHA>] [--workspace <updater 工作区>] [--updates-dir <目录>]
node scripts\update-core.cjs --root <根> --rollback        # 回到 active.previousVersionId；没有上一槽则失败

# 候选 v1.1 runtime 的真实窗口 + --mcp 冒烟（自动复制 data-v11 到临时根，不改活跃数据）
node scripts\update-smoke-v11.cjs --root <根> --candidate <候选运行时目录> --version <版本> --commit <SHA> --out <报告.json>

# 旧数据迁移/修复（需已运行的目标版本官方本地服务；不要指向生产根做试验）
node scripts\migrate-v020-to-v11.cjs --server <本地服务URL> --old-root <根> [--old-data <旧data>] [--report <报告>]
node scripts\upgrade-v11-model-scripts.cjs --server <本地服务URL> --old-root <根> [--report <报告>] [--dpapi-helper <helper.exe>]
node scripts\recover-missing-media-v11.cjs --server <本地服务URL> --manifest <清单.json> [--report <报告>]   # 鉴权 token 经环境变量传入

# 回归/实测脚本（各自带有隔离根/服务地址/输出参数与环境要求，详见脚本头部；不要指向唯一的正式数据）
node scripts\v11-auth-test.cjs
node scripts\v11-local-e2e.cjs ; node scripts\v11-desktop-e2e.cjs ; node scripts\v11-persisted-check.cjs
```

构建桌面程序与公开发布变体：

```powershell
pnpm build                                  # 生成 dist/main、dist/preload 等
pnpm build:installer                        # 旧 v0.20 完整 NSIS 构建链：build → DPAPI helper → 加密 seed → stage updater → package installer
node scripts\build-public-release.cjs       # 当前公开 0.4.0-m3 干净变体：仅 dist + 内置 hardened v1.1 runtime + updater + DPAPI helper
                                            # → release-public\win-unpacked；生成 dist-release\ 的 payload zip、在线小安装器、可选 runtime zip、release-manifest
node scripts\test-online-installer.cjs      # 在线安装器本地端到端：本地 HTTP 负载服务 → 静默安装 → 空根启动 v1.1
```

> `build:core` / `build:installer` 的默认目标仍是旧 v0.20.0 内核构建流程（历史基线），**不是**公开 v1.1 包的构建方式；公开包由 `build-public-release.cjs` 组装，其输入 `resources\core` 是 hardened v1.1 runtime（`core.json` 中 `runtime:"local-v11"`）。`build-v11-core.cjs` 需要上游源码快照与网络/依赖安装；它**不读取**用户数据或密钥。维护脚本参数随代码演进，若与本文不一致以脚本头部/源码为准；本文档不保存作者本机路径与密钥。

### 目录结构（节选）

```text
desktop/
├─ src/
│  ├─ main/            main.ts（主机/单实例/窗口/生命周期/更新桥）、v11-runtime.ts（v1.1 本地服务进程、token、会话桥、MCP 路由）
│  ├─ preload/         preload.ts（旧数据服务 UI 桥）、v11-preload.ts（v1.1 启动种子、更新桥）
│  ├─ data/            data-service.ts / http-server.ts / lock.ts / verify.ts（旧 v0.20 的数据服务：CAS、修订、原子写、校验、备份）
│  └─ adapters/        localforage.ts、local-storage.ts、runtime.ts；overrides/ 与 v11/（版本 UI、legacy config 节点只读组件等）
├─ scripts/            构建、迁移、更新、验证、公开打包、在线安装器源码（online-installer/InfiniteCanvasOnlineInstaller.cs）
├─ tests/              unit/、integration/（MCP 控制与自启）、e2e/（历史冒烟）
├─ docs/               README、使用/发布/灰度说明、开发文档、CTO 审查意见、ADR、runbook 式记录、images/
├─ package.json        版本 0.4.0-m3（仅由发布流程更新）
└─ CHANGELOG.md
```

### 测试与质量证据

- 单元/集成：`pnpm test:unit`；MCP 相关真实进程测试见 `tests/integration/mcp-control.test.cjs`、`mcp-autostart.test.cjs`。
- v1.1 专项：鉴权 `v11-auth-test.cjs`、本地浏览器/迁移 `v11-local-e2e.cjs`、桌面壳 + `--mcp` `v11-desktop-e2e.cjs`、持久化 `v11-persisted-check.cjs`、更新弹窗 UI `v11-update-ui-e2e.cjs`、更新 smoke `update-smoke-v11.cjs`。
- QA 灰度：结论摘要 [docs/灰度验收摘要.md](docs/灰度验收摘要.md)；原始证据与机器可读状态在内部工作区 `artifacts/qa-gray-*/`（不随包发布）。
- 测试中产生的隔离根、缓存、日志请放工作区临时目录，不要指向你的正式数据根；灰度会写入并删除隔离根的整个 profile，禁止对唯一副本直接运行破坏性脚本。

## 第三方与许可

- **本仓库**目前未附独立开源许可证（没有 `LICENSE` 文件；不要假定可再分发或商用）。第三方组件与上游代码跟随各自许可证；本仓库不冒充官方。
- 上游：**Infinite Canvas**（`basketikun/infinite-canvas`），本地模式运行时基于官方 **v1.1.0**（提交 `8f53e3604398534558bf799d9eeb67c7b6e80e0e`）；上游仓库带 MIT 许可证，版权归原作者与贡献者所有。桌面版包含的 v1.1 运行时、UI、资源与补丁均来自该上游或在其上修改。
- 桌面壳与构建：Electron 40.10.6（MIT）、electron-builder 26.0.12（MIT）、TypeScript 5.9.3（Apache-2.0）、Playwright-core 1.56.1（Apache-2.0）、pnpm（MIT，供更新 worker 构建用）。
- 随包组件：官方 v1.1 本地服务及其依赖（第三方依赖许可见随包/上游清单）；旧版回滚路径涉及的 `@basketikun/canvas-agent` 0.6.0 与 `@basketikun/canvas-proxy` 0.1.0（MIT）只在旧环境/旧内核槽中存在，**公开干净安装包不包含**它们；原生 `dpapi-helper.exe` 为桌面工程自有的 C# 源码，使用 Windows .NET Framework 的 DPAPI。
- 致谢：感谢官方 Infinite Canvas 作者与贡献者，以及 Electron、pnpm、Playwright 等开源项目。

---

**相关链接**：[使用说明](docs/使用说明.md) · [发布说明 v0.4.0-m3](docs/发布说明-v0.4.0-m3.md) · [灰度验收摘要](docs/灰度验收摘要.md) · [CHANGELOG](CHANGELOG.md) · [文档索引](docs/README-文档索引.md) · [DSH MCP 接入](docs/DSH-MCP接入说明.md) · [Releases](https://github.com/ykonizuka/infinite-canvas-desktop/releases)
