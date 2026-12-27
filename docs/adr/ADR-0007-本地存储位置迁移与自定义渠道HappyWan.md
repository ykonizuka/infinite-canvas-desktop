# ADR-0007：本地存储位置迁移与自定义渠道 / HappyWan 视频脚本（0.5.0-beta.1）

- 状态：已实现，隔离根与安装版 beta 验收通过；预发布版本，不改动正式 0.4.0-m3 安装与正式数据根
- 日期：2026-12-27
- 版本：`0.5.0-beta.1`（tag/资产名统一使用该版本；稳定 latest 仍为 0.4.0-m3）

## 1. 本地存储位置迁移（桌面专用）

### 1.1 决策
- 应用根解析统一走 `src/main/root-location.ts` 的 `resolveDesktopRoot`：从默认根或 `--root` 起点递归读取 `location.json`，最多 16 层并检测环路；指针无效/目标不存在时安全停在上一层。主进程在进入 v0.20 回退或 v1.1 之前完成解析，因此 `--mcp --root <旧root>`、快捷方式默认启动、更新 worker 与 v1.1 数据路径全部自动跟随。新根直接 `--root <新root>` 也可启动。
- 预发布安全：版本号含 `-beta` 且未传 `--root` 时默认根为 `%LOCALAPPDATA%\InfiniteCanvasBeta`，绝不隐式进入稳定根。稳定版默认根仍为 `%LOCALAPPDATA%\InfiniteCanvas`。
- `--root <隔离root>` 迁移只在该旧根写 `location.json`；仅当启动源自固定默认根（或默认根解析链）时才更新默认根指针，测试/自定义根不会污染正式根指针。
- 官方 v1.1「本地存储」设置页顶部插入 `LocalStorageRelocationCard`（无 preload 桥时隐藏）：显示当前位置、可迁移数据量/文件数、新位置和说明；「更改存储位置…」走 main `dialog.showOpenDialog` 原生目录选择；选择后显示确认对话框（未确认不修改任何东西），确认后才发迁移请求。错误/成功状态以可读中文横幅显示，并支持关闭。
- IPC/桥：`__infiniteDesktopStorage` 仅暴露 `getState/chooseLocation/relocateTo/status/dismissStatus`，全部校验 sender 必须是当前 v1.1 窗口且 URL 属于本次本地 server；不暴露 token、任意 fs/shell。`relocateTo(target)` 可直接由自动化调用，原生目录选择在 UI 按钮路径中使用。

### 1.2 独立 helper 与数据安全
- main 校验目标（绝对路径、本地固定盘、不等于/不位于当前 root 内、目标不存在或为空目录、上级存在、可写、可用空间 ≥ 拟复制字节 + max(1 GiB, 10%)）后写 `<旧root>/runtime/relocation-request.json`（不含密钥），以 Electron-as-node 分离启动 `scripts/relocate-storage.cjs`，随后 `app.quit()`。
- helper 等待旧 main 与 v1.1 server 子进程完全退出（最多 40s），重新校验目标；先复制到目标同卷兄弟临时目录 `.infinitecanvas-relocating-<id>`，逐文件校验大小 + SHA-256，全部通过后才用 rename 替换空/不存在的目标；随后写指针、成功状态并启动新 root（保留原 `--ui-port`，避免与稳定实例端口冲突）。
- 复制包含 `data-v11`、`core`、`updates`、`backups`、`runtime/v11-bootstrap.json`、`v11-home` 及其他业务文件；明确跳过并记录：`v11-user-data`（Chromium 缓存/配置）、`logs`（日志）、`runtime/v11-server.json`、`runtime/v11-session.json`（临时会话）、`location.json`、`.canvas.lock`、`.canvas.url`、迁移请求/状态/helper 日志。新 root 会自动重新生成这些临时文件。
- 旧 root 保留作备份，除附加的 `location.json` 与 `runtime/relocation-*.json/log` 元数据外，既有文件不删除不改写；未复制任何登录 token/会话到新 root（启动时生成新 token）。
- 失败/异常：在写指针前失败则清理临时目录、目标不切换，旧 root 业务文件不变；若在替换后/写指针阶段失败会恢复旧指针并删除新复制目标；helper 写 `<旧root>/runtime/relocation-status.json`（state=failed、可读 message/code/detail）并重启旧 root；UI 读取并显示可读错误横幅。测试专用环境变量 `IC_RELOCATE_TEST_FAIL=copy|verify|pointer` 仅用于确定性故障注入，正常用户路径不设置。

## 2. 自定义渠道手动添加模型

- v1.1 原始实现仅在已有模型的 normal 分支提供手动输入；新建空渠道只显示 Key/拉取/赞助商。修改 `channel-editor-panel.tsx` 在 `newChannel` 分支也显示「手动添加模型」输入与「增加模型」按钮，说明不依赖拉取；模型名任意（如 `happywan`）。
- 新增模型时先合并尚未提交的 `keyDraft` 到目标分组（没有分组则创建「默认分组」），再 `onChange` 保存并选中该分组；`addModels`/`addManual` 同样冲刷 keyDraft。修复新渠道分组从无到有时 `FadeContent` key 变化导致面板重挂载、已输入模型名丢失的问题：空渠道阶段 key 固定为 `new`，添加模型后进入正常渠道/分组视图，显示用途、调用方式选择（`ModelCallSelectModal`）、移除按钮。
- `channel-sponsors.ts` 增加「阿里云 HappyWan」模板：名称、`https://cn-beijing.maas.qianwenaiapi.com/api/v1`、模型 `happywan`（video → `happywan-video`）；点击「使用」自动套用并创建默认分组，用户只需填自己的 API Key，不硬编码任何密钥。模板卡片与赞助商列表同风格，使用新图标 `packages/workbench/public/icons/happywan.svg`。

## 3. 内置 HappyWan 视频脚本（`happywan-video`）

- 新增 `packages/model-runtime/src/call-scripts/happywan.ts` 并注册到 `builtin.ts`；id `happywan-video`，名称「阿里云 HappyWan 视频（异步）」。
- 服务地址归一：支持 origin、`/api/v1`、完整 `/api/v1/services/aigc/video-generation/video-synthesis`，并保留额外部署前缀；提交 URL = `${apiRoot}/services/aigc/video-generation/video-synthesis`，查询 = `${apiRoot}/tasks/${encodeURIComponent(taskId)}`，其中 `apiRoot = origin + prefix + /api/v1`。
- 提交：`POST`，headers `Authorization: Bearer <apiKey>`、`Content-Type: application/json`、`X-DashScope-Async: enable`；body 仅 `{"model": <model>, "input":{"prompt":...}, "parameters":{"reference_task_type":"auto","resolution":"1080P","ratio":"adaptive","duration":5,"audio":true}}` 为默认；映射 options.resolution（转大写）/ratio/seconds（duration）/generateAudio（仅布尔值；缺省 true）；无参考素材字段。若带参考图/视频/音频，直接中文报错「仅支持纯文本生成」，不发请求。
- 提交响应取 `output.task_id`（兼容顶层），缺失抛错并带响应字段诊断。查询 `GET` 同上 Bearer；`output.task_status` 大小写归一：PENDING/RUNNING→pending；SUCCEEDED→completed，url 依次兼容 `output.video_url`、`output.url`、`output.result.video_url`（及 `result.url`）；缺失 url 返回 failed + output 字段诊断；FAILED/CANCELED/UNKNOWN→failed + 上游 message/error_message/error/code；未知状态抛错。
- `model-utils.ts`：`guessCapability("happywan")` → video（VIDEO_KEYWORDS 加入 happywan）；`defaultCallScriptId(name, "video")` 对含 happywan 的名称自动返回 `happywan-video`；用户仍可在选择面板改脚本/用途。
- **未使用任何用户密钥做真实 HappyWan 付费生成**。验证为本地 mock/离线 HTTP：默认字段与官方 curl 逐字段一致、baseUrl 四种形态、options 映射（含 audio=false）、PENDING/RUNNING/SUCCEEDED 各 URL 别名、FAILED/CANCELED/UNKNOWN、缺 task_id/缺 url/未知状态、参考素材拒绝且零请求、真实本地 HTTP server 观测 POST→task_id→GET→video_url（`tests/unit/happywan-script.test.cjs`，6 tests 全过；证据 `artifacts/unit-happywan-m4.log`）。

## 4. 测试证据与限制
- 存储小根 A→B→C（开发 runtime，真实 IPC/桥，198,433,938 bytes / 5,594 files）：UI 卡片、5 类非法目标拒绝、两次迁移旧根既有文件哈希不变、新根哈希一致、指针/重启、`--root A --mcp` 沿 A→B→C 附到运行中的新服务（13 tools）全通过。`artifacts/v11-m4-storage-small-e2e.json`
- 失败回滚（注入 verify 失败）：旧根哈希不变、无指针、无半成品/临时目录、旧根重启、UI 可读错误横幅全通过。`artifacts/v11-m4-storage-failure-e2e.json`
- 正式数据隔离副本大迁移：805,549,367 bytes / 6,510 files，helper 158.4s（含逐文件 SHA-256 双读），墙钟 160.9s，状态 success 且 verifiedFiles/bytes 全等，旧根既有文件不变，新根 13 个项目记录可服务。`artifacts/v11-m4-storage-big-e2e.json`
- 安装版 beta（在线安装 payload 后）渠道 UI：新渠道手动添加 happywan，API Key 草稿保存（hasApiKey=true，公开 API 不回显密钥），自动 capability=video/scriptId=happywan-video，脚本选择弹窗含 HappyWan 与「新增脚本」，模板套用，关闭重启后配置/脚本仍存在；0 pageerror。开发与安装版分别通过：`artifacts/v11-m4-channel-ui-e2e.json`、`artifacts/v11-m4-installed-channel-beta-e2e.json`
- 安装版 beta 存储迁移：真实安装 exe、隔离 root 156,065,524 bytes / 814 files，墙钟 12.9s，旧备份哈希不变、新根哈希相同、重启用新根、同 exe `--mcp --root 旧根` 跟指针（13 tools）、更新入口显示当前内核 v1.1.0 已是最新。`artifacts/v11-m4-installed-storage-beta-e2e.json`
- 公共 beta 资产：在线小安装器（`无限画布 Beta` 独立快捷方式/独立注册表键，不覆盖正式）、payload、可选 runtime；clean scan 0 命中；独立空 root 安装后离线 0 外网/鉴权/MCP 通过。见 `dist-release-beta/release-manifest-0.5.0-beta.1.json` 与 `artifacts/v11-m4-online-installer-beta-test.json`。
- 限制：真实 HappyWan API 连通性/计费生成未执行（需用户确认提示词和费用）；参考素材字段未确认所以明确拒绝；目标必须为本地固定盘（网络/可移动盘拒绝）；迁移按文件逐一 SHA-256，超大数据耗时随文件数与体积增长；预发布不替换正式 0.4.0-m3 安装/数据/快捷方式/注册表；未做代码签名；DPAPI 渠道风险沿用 0.4.0-m3。
