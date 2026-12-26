# ADR-0002：T4 PoC 与 M1a 垂直切片实测（2026-12-26）

- 状态：已接受（限于 M1a 开发切片，不等同于 M1a/M1 全量验收）
- 依据：ADR-0001、`artifacts/m1a-e2e-result.json`、`artifacts/unit.log`、`artifacts/mcp-test.log`、`artifacts/mcp-integration-evidence.json`、`artifacts/legacy-config-live-evidence.json`

## 1. P-01 两种方案

- **方案 A（原 P-01，改上游 use-canvas-store 为项目级持久化）**：源级可行性成立但需替换 Zustand `persist` 单 item 协议、拆出项目索引与每项目 storage API，并改动 create/rename/delete/import/replace/update 等全部路径及撤销/导出/插件调用方；本轮未完成该完整实现，不能声称已实测通过。
- **方案 B（备选：内核外适配层 + store API 扩展）**：已在本轮实现并实测。官方 `canvas_store` 仍整包生成 Zustand 字符串，适配器 `src/adapters/localforage.ts` 维护上次服务器确认的项目快照/修订，稳定哈希 diff 后逐项目 PUT，未变项目 0 写入；服务端仍独立 CAS/空覆盖保护/项目级 409。
- **决策**：M1a PoC 实测优先采用方案 B，将其登记为 P-01 选定候选；M1a 退出门前由 CTO 对 9.2 的项目隔离、水合、冲突归属、性能、兼容门槛签字。当前实测证据：`m1a-e2e-result.json` 中编辑/新建 Beta 不改写 Alpha 的 `doc.json` 字节；`legacy/browser config` 与单测覆盖 CAS、幂等、空覆盖；尚未做 400/1000 节点性能与完整回归，因此 **P-01 正式转正仍未完成**。

## 2. localStorage 同步种子/覆盖

- 官方 `main.tsx` 首行注入 `desktop-bootstrap.ts`；在任何 store 模块求值前安装 `localStorage` 内存 shim，初始值来自 preload 的 `ipcRenderer.sendSync('desktop:seed')`（主进程从数据服务 bootstrap seed/推送更新取得）。官方 i18n、配置、提示词源、Agent store 的模块级 localStorage 读取均拿到种子；写操作排队经 CSRF 头写入数据服务，ready 前服务端 409 拒绝。E2E 实测：清空整个 `<root>\user-data` 后重启，配置内容哈希一致，9 链路 E2E 中 0 外部页面请求/0 console error/0 page error。限制：内存 shim 未实现 Storage 属性式访问（仅方法），当前官方代码未发现依赖；非字符串 localforage 值（Blob 媒体）不支持。

## 3. Agent token 内存垫片

- `canvas-agent-url/token` 只从 `<root>\agent-home\canvas-agent.json` 注入主进程 seed 到渲染器内存，本地存储 shim 对这两个键不调用数据服务；E2E 实测 KV 持久化文件不含 token，日志与全根目录扫描不含 Agent token，删除 profile 后重启由主进程重新注入（不是从 profile 恢复）。限制：上游官方 UI 连接 SSE 时仍把 token 放在 `/events?token=` 查询串，后续需 P-06 同源网关消除；当前桌面日志不记录页面请求 URL。

## 4. safeStorage 实测与决定

- 实测 Electron 40.10.6：`safeStorage.encryptString` 生成 `v10` 密文；在当前未打包桌面运行（自定义 userData/sessionData/清除 profile）下，跨进程解密抛出 `Error while decrypting…`（`artifacts/m1a-e2e.log` 早期失败、T4 测试日志）。因此“直接以 safeStorage 密文 + 删除 user-data”不能同时满足加密配置可恢复。
- M1a 采用主进程 `powershell.exe` 调用 Windows DPAPI `ProtectedData.Protect/Unprotect(CurrentUser)`，主进程/数据服务间只传 base64，不将明文放命令行、环境变量或日志。实测配置密文跨退出、删除 `<root>\user-data`、重启后可解密，明文扫描 0 命中。
- 后续：打包后复测 safeStorage 与 Local State 行为；若保留 DPAPI，则把 PowerShell 依赖替换为原生/受限助手并做性能与可用性验证。

## 5. 内置服务、MCP、旧配置导入

- `resources/services/canvas-agent` 为 0.6.0 副本，P-06 补丁已注入 `INFINITE_CANVAS_HOME`、移除启动 token 打印、移除自动 `checkVersions()`；`canvas-proxy` 为本机补丁副本。主进程启动时自动拉起二者并健康检查（`artifacts/m1a-e2e-result.json` 所在根日志记录 `canvas-agent.started`/`canvas-proxy.started`/`service.health.ok`），退出时按进程树终止；不依赖 `tools\canvas-agent` 或手工端口。
- `pnpm run test:unit` 包含真实协议集成测试 `tests/integration/mcp-control.test.cjs`：测试自建 Electron 桌面 → 自动启动数据服务/Agent/Proxy → 官方画布页新建项目并连接 → 用 `InfiniteCanvas.exe --mcp`（Electron launcher）真实 stdio 完成 initialize/tools/list（34 工具、25 个 canvas_*）/tools/call `canvas_get_state`，返回 `hasCanvas:true` 与真实 projectId/title/viewport。证据 `artifacts/mcp-integration-evidence.json`。
- 旧配置：`legacy-browser-config.json` 首次启动自动导入，已有配置跳过；`artifacts/legacy-config-live-evidence.json` 实测 9 渠道、8 个非空 API Key（第 9 个是 `api.openai.com` 空 Key 占位，与用户“9 个含 Key”口径不一致，按源文件如实记录）、5 个模型字段全部可解析（旧 `default::gpt-image-2` 归一化为可解析的 `imageModel`）、7 个启用提示词源及 30 分钟调度设置、8 个 Key 明文全根扫描 0 命中、加密配置存在。只有 localStorage 配置导入，未导入浏览器画布/媒体。

## 6. 未关闭 / 下一步

- 补齐：NSIS 安装包与真实快捷方式/卸载、单实例 E2E、300 次故障注入、deep check 全量 M1b、P-01 门槛完整性能/回归、同源 Agent 网关与 DSH 宿主配置实际写入、在线源显式开启 UI、媒体 Blob 上传、托盘后台/壳更新更新器。
- 本轮只写 `desktop/` 工程文件与 `docs/adr/ADR-0002`，未改 `docs/开发文档.md`、`_ic_repo` 原工作树、`generated` 或 `_recovery`。
