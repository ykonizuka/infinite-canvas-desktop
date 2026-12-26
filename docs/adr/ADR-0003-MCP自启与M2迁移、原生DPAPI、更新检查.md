# ADR-0003：MCP 冷启动自托管、M2 恢复画布迁移、原生 DPAPI 与真实更新检查

日期：2026-12-27。决策：接受。依据：`artifacts/unit.log`、`mcp-autostart-installed-evidence.json`、`m2-import-production.json`、`m2-production-summary.json`、`m2-ui-installed-evidence.json`、`install-native-dpapi-evidence.json`、`update-check-installed.json`、`final-install-evidence.json`。

## 1. `--mcp` 自动后台拉起桌面（同一安装 exe）

- 原仅转发给随包 canvas-agent MCP，桌面未运行时健康探测失败。现 launcher 先探测 `IC_AGENT_PORT`（默认 17371）的 `/health`；不可用时 `detached + windowsHide + stdio:ignore` 启动同一 `process.execPath` 的桌面主程序，参数 `--root <root> --ui-port <port> --background`；轮询 health 最长 45s 后才启动 stdio MCP 代理。
- 主程序新增 `--background`/`IC_BACKGROUND=1`：加载 UI 但 `ready-to-show` 不调用 show，写 `<root>\runtime\background.json`；`second-instance` 收到带 `--background` 的候选只记日志不抢焦点，用户普通再启动仍会唤醒窗口。
- 单实例由 Electron `app.requestSingleInstanceLock()` 保证；并发 launcher 只保留一个主进程。测试：`tests/integration/mcp-autostart.test.cjs` 在无桌面运行、两个并发 launcher 下验证唯一后台主进程、initialize/tools/list、`canvas_get_state`（`hasCanvas:true`）与 `canvas_create_text_node` 落盘；安装版同测试通过（`mcp-autostart-installed-evidence.json`）。
- 边界：后台实例不会因 MCP 客户端退出自动退出（后续可加空闲回收）；测试清理使用精确 PID 树 taskkill；真实 DSH 宿主配置仍由交接模板提供，未改写当前会话。

## 2. M2：v3 导出 ZIP 离线导入（11 恢复项目 + 全部导出媒体）

- 实现 `scripts/import-exports.cjs`：只读解压原始 ZIP（7z，做 CRC/解压错误检查）；仅取 `projects.json` 中 `version:3`、`projects[].project` 与 `files[]`；按标题过滤 `★媒体回填`/`媒体回填 NNN` 占位项目（两份目标 ZIP 中这些占位不存在，报告 `projectsFiltered:0`；未导入 recovery media 分卷占位项目）。
- 项目通过 `DesktopDataService` 正式 `commitProject`（文件写锁、CAS、修订、journal、checksum）导入；标题/节点/连线/时间/视图/背景等字段原样保留，仅补缺失兼容默认值。媒体写入 `data/blobs/sha256/<sha256>`（内容寻址、去重），`data/blobs/index.json` 把 `image_files:<image:…>` / `media_files:<video:…|media:…>` 映射到 blob；扩展 `GET /__desktop/blob/<sha>` 与渲染器 localforage 适配器返回 Blob，同时禁止嵌套 Blob 写 KV；媒体随项目原始 `storageKey` 在官方 UI 解析。
- 幂等：每个项目 requestId 由 `projectId+checksum` 确定性生成；再导入时相同 checksum 项目 `skipped-unchanged`，不增修订；已有不同内容项目报告冲突并保留不覆盖、不删除。两次隔离导入：首次 11 imported/1846 节点/386 连线/100 文件映射/98 唯一 blob；第二次 11 unchanged，总数不翻倍；doctor ok。
- **正式根迁移**：备份 `data` 至 `.work/production-backup-20261226165344`（清单 `artifacts/m2-production-before.json`，14 文件），停止相关应用（本轮开始时正式主程序已不在运行，锁空闲），`--backup` 导入。导入后 **12 个画布** = 原用户画布 `7ahEVQ7cinLDzo_619dhl`「无限画布 1」（rev 8、1 节点、checksum `0a3528e8…` 完全不变，保留）+ 11 恢复画布（1846 节点、386 连线）。总节点 1847。无 `★媒体回填`/`media-restore` 占位标题（0）。`--doctor --verify-data` 通过（12 docs checksum）；安装版官方 UI 两次启动都列出全部 12 个项目；打开「梅川路第二集」15 张图片全部加载（13 张来自 blob 完整原图），3 个视频中 2 个已加载（blob URL），保存截图/证据 `m2-ui-installed-evidence.json`、`m2-production-doctor.json`。
- **未恢复项（如实）**：两份导出共 `files[]` 含 100 个媒体文件（98 唯一哈希）已全部导入并通过 sha256 完整性校验；但节点历史引用共有 181 个唯一 `storageKey`，其中 **81 个唯一键（逐项目计 85 次）在导出 `files[]` 中不存在**（62 图/19 视频，分布于 7 个项目；问月2 不在其中）。两份原始 ZIP 与 `_recovery/.../restore/media/b*.zip` 的 100 个文件为同一批，无额外副本；`_recovery` 分卷是占位回填项目，按用户要求未导入。未伪造这些缺失媒体，也没有可用原文件可补；对应节点仍保留原标题/文本/内联预览（若有），UI 媒体 blob 解析为 null fallback。若将来找回这 81 个原始 blob，可直接以相同 storageKey 补入不改变项目。`问月舞美` 39 节点不在两份 ZIP 中（这两份为 10 项目 + 问月2 134 节点），列为不可恢复项，未伪造。
- 旧 Chrome IndexedDB/原始 ZIP 未修改；测试用真实 ZIP 只读，解压临时目录在 `.work/m2-extract`；交付安装包不包含恢复画布数据，正式根已有数据独立保存。

## 3. 原生 DPAPI helper（消除运行时 PowerShell 窗口）

- 根因：主进程及配置加解密以 `spawnSync("powershell.exe", ...)` 调 `ProtectedData`，即使 `windowsHide` 仍可能闪窗。
- 解决：构建期用 Windows 自带 .NET Framework `csc.exe` 编译 `scripts/dpapi-helper.cs` → `resources/tools/dpapi-helper.exe`（`/target:winexe`，4096 字节，无控制台窗口），读取 stdin base64、`ProtectedData.Protect/Unprotect(CurrentUser)`、写 stdout base64；主进程 `dpapiNative` 通过 `spawnSync(DPAPI_HELPER, [op], {windowsHide:true, stdio pipes})` 调用，运行路径不再含 `powershell.exe`/`Add-Type`。预加载种子解密也走同一 helper；原有 PowerShell 加密的 seed/配置密文与新 helper 互通，实测 9 渠道导入/密文恢复成功、明文扫描 0、根 HTML 无明文。安装包包含 helper；`install-native-dpapi-evidence.json`：`usedInstalledExe:true`、`otherPowerShellProcessesDuringInstalledRun:0`、`packagedMainContainsPowerShell:false`、`channels:9`、`promptSources:7`、`encryptedConfigExists:true`。
- 构建期 `encrypt-seed.cjs`/测试工具仍可使用 PowerShell（不在用户启动/运行时路径）。安装后缓存丢失 E2E 需在最终环境回归（本轮运行了新 helper 安装态导入/读取验证；E2E 旧证据来自前一安装构建）。

## 4. 真实更新检查（修复“检测更新没反应”）

- 原 override `checkLatestRelease` 为永远返回 false 的 stub。现由主进程 `ipcMain.handle("desktop:update-check")` 使用 Node HTTPS 请求 GitHub Releases API `https://api.github.com/repos/basketikun/infinite-canvas/releases/latest`（可 `IC_UPDATE_SOURCE_URL` 配置镜像），12s 超时、最多两次（仅瞬时失败/5xx 重试），返回结构化结果 `{ok,currentVersion,appVersion,latestVersion,hasUpdate,releaseName,releaseNotes,releaseUrl,publishedAt,checkedAt,error{code,message,httpStatus}}`；错误分类 TIMEOUT/NETWORK/HTTP_ERROR/RATE_LIMITED/INVALID_RESPONSE/FORBIDDEN。不依赖 raw.githubusercontent.com。
- preload 仅向受信桌面页面暴露 `window.__desktopBridge.updateCheck()`；bugfix hook 调用它，更新 `latestVersion`/hasNewVersion/release 列表，并通过 antd `App.useApp().message` 显示“发现新内核版本 v1.1.0（当前 v0.20.0）”/“已是最新…”/“检查更新失败：原因”。打开版本弹窗静默检查一次，点击“检查更新”再次真实请求并显示结果（去掉 checking 竞态 guard）。
- 实测安装版：`update-check-installed.json`、`update-check-installed.png`、日志主进程 `update.check.result`：两次 ok=true、current `v0.20.0`、latest `v1.1.0`、hasUpdate=true；页面可见提示“发现新内核版本 v1.1.0（当前 v0.20.0）”，弹窗显示 v1.1.0/2026-12-19/发布说明。仅实现检测，下载/校验/安装更新未做（下一步）。

## 5. 新安装包

`artifacts/InfiniteCanvas-Setup-0.1.0-m1a-x64.exe`，201,766,913 字节，SHA-256 `03f6319028218636297352f043187b03874df70a1270a6529a7c19497e34c2bb`，未签名；已安装至 `G:\imgstudio\InfiniteCanvas`（安装 exit 0，含 dpapi-helper.exe、core、agent/proxy、加密 seed），快捷方式存在。旧生产安装副本经其卸载器静默卸载（exit 0），正式数据根保留并在导入前后核对。安装时若旧副本/旧注册表异常，先手动静默卸载旧副本即可；测试目录 `.work/install-root` 被手动清理导致注册表指向不可用卸载器时安装器返回 2（已通过卸载旧生产副本后成功安装解决）。
