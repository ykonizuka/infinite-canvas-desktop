# 无限画布桌面版 · M1a 实机交付与验收报告

> 生成时间：2026-12-26 23:58（Asia/Taipei）
> 口径：**M1a 可运行桌面预览版**。已经能安装、能离线启动、清浏览器缓存不丢数据、旧配置已导入、随包 MCP/Agent/Proxy 自动托管；尚未完成 M4 内核自动更新、M2 旧画布/媒体迁移与全部旧功能的逐项回归，不等于最终正式版。

## 1. 直接交付物

| 项目 | 值 |
|---|---|
| 安装包 | `G:\imgstudio\desktop\artifacts\InfiniteCanvas-Setup-0.1.0-m1a-x64.exe` |
| 大小 | 201,762,361 字节（约 192.4 MiB） |
| SHA-256 | `bcd84d630953493a67349b21137bb260d20939ff75b4822c4037e1d3ab1835a8` |
| 签名 | 未签名（本地验收包，SmartScreen 可能提示；正式分发需代码签名） |
| 已安装位置 | `G:\imgstudio\InfiniteCanvas\InfiniteCanvas.exe`（含 `Uninstall InfiniteCanvas.exe`） |
| 默认应用数据根 | `C:\Users\Administrator\AppData\Local\InfiniteCanvas\`（`data`、`user-data`、`logs`、`backups`、`agent-home`、`core`、`updates`、`runtime`） |
| 快捷方式 | 桌面「无限画布」、开始菜单「无限画布」 |
| 当前状态 | 已启动并在运行；内部回环端口 17380（UI/数据）、17371（Agent）、23210（Proxy） |

## 2. 已实测通过（证据在 `desktop\artifacts\`）

### 2.1 桌面形态与不依赖浏览器缓存
- 真实 NSIS 每用户安装包；静默安装到含中文与空格的路径 `G:\imgstudio\desktop\.work\install-root\画布 桌面\InfiniteCanvas\InfiniteCanvas.exe` 通过（`accept-install-evidence.json`）。
- 安装态 `pnpm run test:e2e`（`IC_APP_EXE` 指向安装后的 exe）通过：真实官方 v0.20.0 UI 新建/重命名 2 个画布 → 正常退出 → **删除整个 `<root>\user-data` 下 Chromium profile（58 个文件）** → 重启：两个画布、doc 字节 SHA-256、revision、checksum 完全一致；配置从密文恢复；`externalRequests=0, pageErrors=0, consoleErrors=0`。证据：`install-e2e-result.json`、`install-e2e-baseline.json`、`install-e2e.log`。
- 安装态 `--doctor --verify-data` 退出 0，10 项 pass（`install-doctor.json`）。
- 安装态单实例：第二进程退出码 0、首实例保持单窗口（`single-instance-evidence.json`）。
- 安装树无明文 `legacy-browser-config.json`，只有 DPAPI 加密的 `resources/app/resources/seed/legacy-browser-config.seed.enc`；安装根明文密钥扫描 0 命中。
- 数据服务实测：OS 命名管道独占写者锁、项目文档 CAS/revision、先快照修订再一次原子替换、写前 journal+fsync、requestId 幂等、空覆盖拒绝、`committed+indexPending`、索引损坏自愈、备份/恢复。

### 2.2 旧配置导入（用户追加）
- 已经从当前 Chrome Profile 1 的 `http://localhost:3000` 本地存储导出最新配置为 `G:\imgstudio\desktop\seed\legacy-browser-config.json`（101,494 字节，敏感本地文件，不进安装包明文、不打印内容）。
- 安装态首启自动导入 `<root>\data\config\app-config.enc.json`。证据 `install-legacy-config-live-evidence.json`：**9 个渠道（8 个非空 API Key；第 9 个 api.openai.com 占位渠道原本 Key 为空）、7 个提示词源（全部 enabled）、5 个默认模型引用全部可解析、WebDAV/代理/质量/分辨率等设置保留**。旧 `model="default::gpt-image-2"` 无对应渠道，已归一化为可解析的 `imageModel`。
- 安装态实机默认根 `C:\Users\Administrator\AppData\Local\InfiniteCanvas\logs\data-service.log` 记录 `legacyConfig.imported:true, channels:9, channelsWithApiKey:8`。

### 2.3 MCP 控制与随包服务（用户追加）
- 安装包内含 Electron 40.10.6、官方内核 v0.20.0 dist、`canvas-agent 0.6.0` 完整依赖、`canvas-proxy`、`core.json`、加密 seed；用户不需要单独启动 Vite/Agent/Proxy。
- 桌面主进程自动托管数据服务 17380、canvas-agent 17371、canvas-proxy 23210；实机已核对三个端口均为 `InfiniteCanvas` 子进程，日志 `service.health.ok`。
- **MCP 连接测试已正式纳入 `pnpm run test:unit`**（`tests/integration/mcp-control.test.cjs`）：测试自建桌面、自动托管服务，经 `InfiniteCanvas.exe --root <root> --mcp` 真 stdio 完成 initialize → tools/list（34 工具，25 个 `canvas_*`）→ `canvas_get_state` 成功 → `canvas_create_text_node` 实际写画布 → UI 出现节点 → 落盘 → 关闭并清空 profile → 重启节点仍在。开发态 `pnpm run test:unit` 最终 9/9 通过（`unit.log`）。
- **安装态 MCP 全链路也通过**：`IC_APP_EXE=<安装 exe> node --test tests/integration/mcp-control.test.cjs` → PASS（`mcp-installed-test.log`、`mcp-installed-evidence.json`）：真实 stdio initialize（canvas-agent 0.6.0，protocol 2025-06-18）、tools/list 34 工具、get_state、create_text_node 写入、doc.json nodeCount=1、删 profile 重启后节点仍可见且 checksum 不变。
- DSH 宿主配置已切换：`C:\Users\Administrator\AppData\Local\DeepSeek-Official-20261217\dsh-user-data\harness\profiles\desktop\cordis.patch.yml` 的 `mcp-infinite-canvas` 已指向 `G:/imgstudio/InfiniteCanvas/InfiniteCanvas.exe`，参数 `--root C:/Users/Administrator/AppData/Local/InfiniteCanvas --mcp`；原配置备份为同目录 `cordis.patch.yml.bak-before-canvas-desktop-20261226`。当前已运行的 DSH 进程内存缓存旧命令，已用旧路径兼容桥（原文件备份 `index.js.original-20261226`）把本会话的旧 MCP 子进程接到安装版 `--mcp`；DSH 重启后将直接读取新配置，不再经过旧路径。

### 2.4 功能页面冒烟
- 安装态 `node tests/e2e/installed-pages-smoke.cjs`（`IC_APP_EXE` 指向安装 exe）通过：`/canvas`、`/image`、`/video`、`/prompts`、`/assets`、`/config` 均可打开且有内容，errors=0、externalRequests=0，配置页读回 channels=9、promptSources=7（`install-pages-smoke.json`）。**仅验证页面打开、配置读回与离线无外网请求；未逐项执行真实生图/生视频/上传/下载生成。**

## 3. 尚未完成 / 未验证（下一阶段）

1. **正式代码签名与自动更新**：安装包未签名；壳更新器、内核同步重编译/AB 槽切换/自动回滚尚未实现（文档 M4）。当前已安装版还不是最终正式版。
2. **真实旧画布/媒体迁移（M2）**：桌面版默认根当前是 0 个画布。上一轮救援恢复在旧 Chrome 中的 11 个画布（1846 节点；媒体回填只完成第 1 批并留下一个 `★媒体回填 001` 临时占位卡）尚未迁移进桌面版；旧浏览器数据未动。M2 需把恢复包/媒体与旧 IndexedDB 正式导入并逐项对账。
3. **默认端口的旧服务占用手动迁移**：本机已安全停止旧 `tools\canvas-agent` 与旧 `_ic_repo\canvas-proxy` 进程，所以安装版可使用默认 17371/23210；旧 `启动无限画布.bat`/Vite :3000 未删除，Chrome 旧页仍在。安装版目前不会自动识别/接管用户仍开着的旧服务。
4. **完整旧功能回归**：真实调用图像生成、视频生成、上传、提示词在线源显式开启、媒体 Blob 落盘/删除、插件、WebDAV、托盘/后台保活、通知等尚未逐项验收；`canvas_*` 其余写工具未逐个实测。
5. **工程门禁**：300 次故障注入、`test:fault`、完整 400/1000 节点性能与全回归、卸载保留数据实机演练、P-01 方案 B 正式转正、canvas-agent 从源码重建（当前 P-06 是锁定 dist 打补丁）尚未完成。
6. **加密实现硬化**：当前 DPAPI 由主进程调用 PowerShell `ProtectedData`，安装态实测可用，但还不是原生/打包内助手；需后续替换为原生实现。
7. **MCP 自动启动边界**：桌面版运行时会自动托管全部服务；若桌面版完全退出，DSH 的 `--mcp` launcher 目前不会自动拉起主程序（需先打开桌面版或用后续的登录自启/自动拉起增强）。
8. **DSH 本会话内直接调用返回**：新配置已在磁盘生效，旧会话已通过兼容桥接至安装版；因本会话前期已耗尽 infinite-canvas 的 discovery 读取额度，未能在此对话里再取得一次成功的 `canvas_list_projects` 返回；真实 stdio 协议与安装版端到端写入已由上述自动化测试实际通过。DSH 重启后可直接用新配置复验。

## 4. 复现/验收入口

```powershell
# 安装包
G:\imgstudio\desktop\artifacts\InfiniteCanvas-Setup-0.1.0-m1a-x64.exe
# 已安装程序（当前正在运行）
G:\imgstudio\InfiniteCanvas\InfiniteCanvas.exe
# 默认数据根
C:\Users\Administrator\AppData\Local\InfiniteCanvas
# 文档与专家审查
G:\imgstudio\desktop\docs\开发文档.md
G:\imgstudio\desktop\docs\CTO复审意见-v0.2.md
G:\imgstudio\desktop\docs\DSH-MCP接入说明.md
```
