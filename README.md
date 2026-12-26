# 无限画布桌面版 — M1a 垂直切片

> **M2 / 0.3.0-m2（v1.1.0 官方本地模式接入）**：安装包 `artifacts/InfiniteCanvas-Setup-0.3.0-m2-x64.exe`（203,533,897 bytes，SHA-256 `52760df72a25b4533e0e7b54602dc205acda6e5eaa2dfb9816389c3ceb10bf18`，未签名）。**正式安装版已安装 0.3.0-m2 并完成真实更新到 v1.1.0**：正式旧 data 与备份逐文件 SHA-256 比对 160 文件 changed 0，正式 `data-v11` 迁移 12 项目/1847 节点/386 连线、100 原件校验、338 回退、9 渠道/8 密钥、7 提示词源；打包 exe worker smoke 9/9；正式窗口实测 v1.1.0、12 标题、5/5 图片、零错误，应用已正常运行。新运行时=官方 v1.1 CLI/本地服务器（`FsStorage`、`http://127.0.0.1`、`/mcp`）+ 官方 v1.1 UI，数据目录独立 `<root>/data-v11`；旧 `<root>/data` 与旧内核槽 `v0.20.0-bundled-backup` 保留用于回滚。`scripts/build-v11-core.cjs` 从发布源码快照 install→CLI/UI build→hoisted deploy 构建候选；`scripts/migrate-v020-to-v11.cjs` 只读旧数据经官方 HTTP API 写入 v1.1；`scripts/v11-mcp-bridge.cjs` + `src/main/v11-runtime.ts` 让桌面 `--mcp` 按活动内核分流到 v1.1 `/mcp`；`scripts/update-core.cjs` 构建/复用候选、迁移、候选 smoke（`scripts/update-smoke-v11.cjs` 真实窗口/媒体/离线/--mcp）再原子激活。详见 `docs/adr/ADR-0005-v1.1本地模式接入与M2迁移.md`。正式旧 UI 导航未改（v1.1 显示的是官方新版 UI）；仍存在安全/兼容边界：本地 server 未加 token/Origin（只绑回环/受控 launcher），私有渠道文件正式根已收紧为 Administrator+SYSTEM ACL 但非 DPAPI，旧 368 个 config 节点显示缺插件占位，81 唯一缺失源节点 placeholder，DSH 冷启动无画布上下文，自动构建依赖系统 pnpm 且约 9 分钟；v1.1 内更新弹窗入口尚未接回。

> **当前工作树版本 0.2.0-m1b（更新链路开发版）**：安装包 `artifacts/InfiniteCanvas-Setup-0.2.0-m1b-x64.exe`（203,512,575 bytes，SHA-256 `bb600fcc32fe8f3a72a8bd3d5cea267a3b4ce8baf0a2c0997653fcefd1221a6e`，未签名），已安装到 `G:\imgstudio\InfiniteCanvas`。冻结基线 tag `stage2-m1a-20261227` 与 `snapshots/stage2-20261227-0233/` 未改。M1b 新增：真实检测更新（GitHub Releases API）、更新弹窗“下载并重建内核”入口、`scripts/update-core.cjs` worker（下载缓存/校验/解压/重建/v1.1 失败保留旧内核/回滚）、候选 smoke 校验器、`<root>/core/active.json` 活跃内核指针与回滚。**v1.1.0 上游 monorepo 与 M1a 桌面适配层不兼容，实际重建在 build 阶段失败，未切换**；详见 `docs/adr/ADR-0004-M1b内核更新链路与v1.1.0重建评估.md` 与 `artifacts/v110-build.log`。按用户更正，画布导航 UI 未改动。`pnpm run build:core` 默认仍构建 v0.20.0；`scripts/build-core.cjs` 新增 `--tag/--version/--commit/--source-dir/--out/--vendor/--work` 供更新 worker 使用。`pnpm run build:installer` 现在包含 dpapi-helper、加密 seed、`resources/updater`（更新脚本+适配模板+playwright-core）并输出 0.2.0-m1b 安装包。

> 开发/验收切片，不是可分发安装包。真实数据目录与用户浏览器数据未触碰；`seed/legacy-browser-config.json` 为敏感本地文件，不要提交、不要打印内容。

## 已实现（可复现）

- `pnpm run build:core`：从 `G:\imgstudio\_ic_repo` 用 `git archive 3a6b64b…` 只读提取到 `vendor/`，在 `.work/core-build` 隔离构建官方 v0.20.0 UI（desktop 注入：localforage 别名、localStorage 种子 shim、版本/提示词调度/分析禁用、canvas flush 钩子、antd 6.6.5 ModalStyles 类型兼容），产出 `resources/core/dist` + `core.json` + SHA-256；`pnpm run verify:offline-assets` 扫描外部资源。
- `pnpm run bundle:services`：把锁定 0.6.0 的 `canvas-agent` 复制到 `resources/services/canvas-agent` 并打 P-06 补丁（`INFINITE_CANVAS_HOME`、去 token 打印、去 npm 版本检查），复制本机 `canvas-proxy` 至 `resources/services/canvas-proxy`。
- Electron 主进程：统一应用根（`--root`/`--data-root`/`--ui-port`），`userData` keyring 与 `sessionData` `<root>\user-data` 重定向，应用级单实例，正常退出先用 preload/IPC 渲染器 flush 再停子进程并生成退出备份；`--doctor --verify-data --json-out`、`--safe-mode` 只读诊断；`--mcp` stdio launcher。
- 自动托管：主进程 fork `utilityProcess` 数据服务（17380 回环，仅本机），自动拉起随包 `canvas-agent`（默认 17371，`IC_AGENT_PORT` 可隔离测试）与 `canvas-proxy`（默认 23210，`IC_PROXY_PORT` 可隔离测试），健康探测、日志入 `<root>\logs`，退出按进程树终止；页面自动获得内存态 Agent 连接信息（不落 profile/KV）。
- 数据服务：OS 命名管道独占写者锁、workspace、项目文档 CAS/revision、内容校验和、先快照修订再一次原子替换、写前 journal + fsync、requestId 幂等重放、空覆盖保护、可重建索引/`indexPending`、KV、加密配置域、备份/恢复、只读 verify/doctor。
- 加密：T4 实测 Electron 40 `safeStorage` v10 密文在当前未打包/自定义 profile 环境跨进程解密失败，本切片改由主进程调用 **Windows DPAPI `ProtectedData`（CurrentUser）**；密文在 `<root>\data\config\app-config.enc.json`，明文仅存在内存。**不要删除/移动 `seed/legacy-browser-config.json` 之外的其他用户数据**；旧配置首次初始化自动导入（已存在配置则跳过）。
- 适配器：构建别名把 `localforage` 接到桌面适配器；`canvas_store` 仍由上游整包 state 触发，但适配器以项目为单位做稳定哈希 diff，仅提交变更项目（P-01 备选实测）；其余 localforage 字符串键走 KV（Blob/媒体上传本切片不支持）。`localStorage` 由页面入口第一模块安装内存 shim，同步种子来自数据服务；`canvas-agent-token/url` 仅内存可存在，不持久化。
- 新增 M1a 验证：真实桌面 UI 新建/重命名两个画布 → 退出 → 删除整个 `<root>\user-data` → 重启后两画布、修订/校验和、配置、加密密文全部一致；DPAPI 密文可解密；8 个非空 API Key 与内存 token 全目录明文扫描 0 命中。

## 命令

```powershell
cd G:\imgstudio\desktop
pnpm install
pnpm run build:core
pnpm run bundle:services
pnpm run build
pnpm run test:unit        # 8 个单测 + 1 个真实 Electron/MCP/stdio 集成测试
pnpm run test:e2e         # 真实 Electron UI 垂直切片，产出 artifacts/m1a-e2e-result.json
node scripts\verify-dataset.cjs --data-root G:\imgstudio\desktop\.work\e2e-root\data
# doctor（需先解除当前环境可能继承的 ELECTRON_RUN_AS_NODE）：
$env:ELECTRON_RUN_AS_NODE=$null
.\node_modules\electron\dist\electron.exe . --root G:\imgstudio\desktop\.work\e2e-root --data-root G:\imgstudio\desktop\.work\e2e-root\data --doctor --verify-data --json-out artifacts\doctor-after-e2e.json
```

运行（开发模式）：`pnpm exec electron . --root <根> [--data-root <数据根>] [--ui-port 17380]`。`electron.launch`/脚本中需清除继承的 `ELECTRON_RUN_AS_NODE`。`--mcp` 由主进程拉起随包 Agent 的 stdio MCP；真实 MCP 集成测试见 `tests/integration/mcp-control.test.cjs`，它会自建托管进程/测试端口并实际调用 `canvas_get_state`，返回 `hasCanvas:true` 的真实画布状态。

## 证据文件（artifacts/，均不含真实密钥）

- `m1a-e2e-result.json`、`m1a-baseline.json`、`m1a-phase1-editor.png`、`m1a-phase2-after-profile-wipe.png`
- `unit.log`（8/8 + MCP 集成 1/1）、`mcp-test.log`、`mcp-integration-evidence.json`
- `legacy-live.log`、`legacy-config-live-evidence.json`：9 渠道、8 个非空 Key（第 9 个 `api.openai.com` 空 Key 占位）、5 个默认模型引用全部可解析（旧 `default::…` 归一化为 imageModel）、7 提示词源全部启用、明文件扫描 0 命中
- `doctor-after-e2e.json`、`verify-dataset.json`、`core-build.log`

## 本轮未完成 / 未验证（不得当通过）

- **NSIS 安装包未构建**（`build:installer` 明确返回未实现）；单实例 E2E 与 300 次故障注入脚本尚未实现；`safeStorage` 直接方案失败已绕为 DPAPI，打包后需复测。
- 媒体 Blob 上传/删除项目/生成工作台/提示词在线源/托盘后台/通知/壳自动更新未做；真实旧浏览器配置仅导入两份 localStorage 配置，不迁画布/媒体。
- 真实 DSH 宿主配置未自动改写（避免擅改），只验证桌面 launcher 的真实 stdio MCP 协议路径；`canvas-agent` 上游前端连接仍在 SSE URL 查询串携带 token（后续 P-06 同源网关需解决）；当前 `canvas-agent`/`canvas-proxy` 随包副本由脚本复制到 resources，未进安装包分发。
- 离线证据是页面请求监听（非网络层全量出站封禁）；真实 MCP 画布控制只验证了 `canvas_get_state`，其余工具未逐个调用。
