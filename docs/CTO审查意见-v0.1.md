# 《无限画布桌面版开发文档》v0.1 — CTO 审查意见

**结论：有条件通过。** 架构方向成立，不需推倒重来；但 v0.1 不能直接冻结为阶段 2（M1）开发基线。必须先完成下文 6 项「阻断」修订并复审，同时把 Q1–Q15、第 19 章从「全部待用户确认」收敛为「CTO 默认基线 + 3 项真正高风险确认」。完成前不进入 M1 实现。本阶段未写任何实现代码、未修改任何文件。

审查依据：通读 `G:\imgstudio\desktop\docs\开发文档.md`（1169 行）；对照 `_ic_repo` @ `3a6b64b` 工作树、`web` 存储与资源加载源码、`_ic_repo\canvas-agent\src\config.ts`、`tools\canvas-agent` 安装树、`generated`、`_recovery`、Chrome Profile 1 IndexedDB 的只读盘点。

---

## 一、先校准事实：文档说对的，和文档已经过时的

### 1. 核实成立的关键事实（文档根因分析可信）
- `web` 13 个文件引用 localforage、12 处 `createInstance`；9 个源码文件直接调用 `localStorage`，另有多个 Zustand store 经 `createJSONStorage`/`localForageStorage` 持久化，`plugin_store` 也存于 localForage。配置/渠道 Key 在 `infinite-canvas:ai_config_store`。RC-1～RC-5 的总体判断成立。
- `vite.config.ts` 的 `localSaveEndpoint` 只注册在 `configureServer`（dev）；build 产物无该端点。`project.tsx` 的 4 秒 + 每 5 分钟 `syncCanvasMediaToDisk` 已核实；`image-storage.ts` 的 `storeImage` 仍异步调用已废弃的 `saveMediaToDisk`。`disk-storage.ts` GET 校对与 POST 保存不对称、`local-config-file.ts` 无调用方，均属实。
- `canvas-agent` 0.6.0：`src/config.ts` 硬编码 `CONFIG_DIR = path.join(os.homedir(), ".infinite-canvas")`；依赖含 `@openai/codex`、express 等。`tools\canvas-agent` 实测 0.42 GiB（4307 文件），与文档约 427–430 MB 一致。
- `generated` 实测 2.42 GiB / 1340 文件；`_recovery` 4.30 GiB；`web/dist` 19 文件。
- 未跟踪的 `audio-voice-catalog.ts`、`public/blockout*.mp4`、`public/ui-frames/`、`plugins/` 下的新增目录，在 `web/src` 与 `index.html` 中**没有任何引用**。默认不应进发布包。
- 上游 HEAD 已跟踪 `web/package-lock.json` 与 `web/pnpm-lock.yaml`、`web/pnpm-workspace.yaml`；本机 `package-lock.json` 被 npm 改动 +2828 行。本机 PATH 有 pnpm、无 bun，所以 `npm test` 的 `bun test` 当前无法直接跑。另：上游 `pnpm-workspace.yaml` 只有一行 `allowBuilds: esbuild: set this to true or false`（占位字符串），选 pnpm 前必须验证/在受控环节修正，不能假设 `--frozen-lockfile` 直接可用。

### 2. 文档未涵盖、但会改变 M2 验收基线的新事实（审查时仍在变动，冻结前须复验）
- `_recovery\canvas-rescue-20261226\restore\` 已出现：`01-canvas-projects.zip`（约 4.0 MB）、`projects-11.json`（约 7.4 MB）、`media\*.zip`。读取时 `media` 下 39 个可读分卷（目录计数 40，可能仍在写）；逐卷解压累计约 522 MB，含 49 个 PNG、50 个 MP4、39 个 `projects.json`；`restore` 目录共约 533 MB。
- `restore\01-canvas-projects.zip` 的 `projects.json` 为 `app=infinite-canvas, version=3`，**11 个项目、合计 1846 个节点**：原事故 7 集/项目（合计 1023 节点）+ 文档重建 2 集 + 资产总库 615 节点 + 问月2 134 节点。文档 §1.2「7 个画布、1002 个节点」既与它自己列出的 463/422/39/32/21/20/26（相加 1023）矛盾，也与现实恢复产物不符；连线数亦与事故说明的旧数字不同。
- 现网 `Chrome\User Data\Profile 1\IndexedDB\http_localhost_3000.indexeddb.*` 仍在，约 21.6 MB blobs + 0.7 MB leveldb；`_recovery\canvas-rescue-20261226\backup-after-projects` 另存了该 profile 的一份约 8.8 MB 备份。
- 结论：文档 §1.5、§8.1、§8.4、AC-07 仍以「旧恢复包不含媒体字节、只能逐个人工挂接、基线是 7 画布 1002 节点」为前提，**已落后于现场证据**。这些目录可能正被其他工作追加，复审冻结时要重新清点；但设计不能再把「恢复媒体只能手挂」写成默认现实。

---

## 二、阻断问题（先改文档并复审；未关闭不得冻结 M0 / 进入 M1）

### B-01 目录模型与 Agent 配置根不满足「全部在本机指定目录」（§5.1、§5.3、§10.1、§10.3、D7、D10、Q3/Q5）
现状把程序、数据、`core/logs/backups/updates`、Chromium profile（Electron 默认还会写 `%APPDATA%\InfiniteCanvas`）、Agent 配置（`~/.infinite-canvas`）分散在至少三四个根；Q5 还把 Agent 配置根重定向推到「中期向上游提交」。即使验收全绿，用户指定的目录之外仍有明文 token、配置和运行文件，直接违反硬性要求。
**修订要求：** 定义单一「应用根」（安装时选定，默认 `%LOCALAPPDATA%\InfiniteCanvas`；也允许显式分开数据根）：
`<root>\app`（只读程序）、`data`（真相源）、`user-data`（Electron profile/缓存，可丢，需 `app.setPath('userData'/'sessionData')` 重定向）、`logs`、`backups`、`core`（内核槽）、`updates`、`agent-home`、`runtime`。
Agent 的 `CONFIG_DIR` 重定向（环境变量/`--config-dir`）必须作为本地补丁纳入锁定基线，并解决 MCP stdio 的兼容：DSH 侧 MCP 启动项改为经桌面提供的 launcher/环境变量读取 `<root>\agent-home\canvas-agent.json`，否则旧 MCP 仍读 `~/.infinite-canvas`。旧目录首次迁移并保留备份，不作为长期第二数据点。

### B-02 「真正桌面版行为」没有规格与验收（§4.1、§10.5、§11.4、§13.3；缺失章节）
文档只有零散的托盘/对话框/外链字样，**没有托盘与后台行为、关闭窗口语义、原生文件对话框、导出下载、拖拽/粘贴本地文件、窗口状态、右键编辑菜单、生成完成通知的规范与 AC**。现有网页有拖拽/粘贴上传（`infinite-canvas.tsx`、`project.tsx`、`image/video` 页）；Electron 32+ 已移除 `File.path`，必须用 `webUtils.getPathForFile` 或字节流，文档完全没写。生成与 Agent 依赖页面在线（§10.3.7），而「关闭到托盘」若销毁渲染器会中断生图。
**修订要求：** 新增「桌面行为规格」章：窗口大小/位置/多显示器/DPI 记忆；关闭按钮默认语义与托盘菜单（显示、暂停/继续、退出）；关闭到托盘=隐藏保活（渲染器不销毁）还是仅退出；有生成任务时退出的确认；托盘/后台在 M3 随任务托管落地，M1 明确「关闭窗口=退出」也不得假装已支持后台。原生打开/另存为/选择目录/恢复备份/挂接本地文件的默认目录与取消语义；`will-download` 接管 blob/zip 导出到用户选定路径；拖拽/粘贴文件授权与大小上限；外链一律 `setWindowOpenHandler`→`shell.openExternal`（仅 http/https）；快捷方式/开始菜单/开机启动默认关闭/升级与卸载清理。每项配 AC。

### B-03 「所有引用文件在本地」未闭环，仍默认接受在线 UI 资源（§11.7、§11.4 最后一条、§9.3 第 5 步、D9）
§11.7 把提示词库远程源、插件市场、版本检查留给「官方行为 + 失败降级」，但 `env.ts` 默认 `PLUGIN_REGISTRY_URL=cdn.jsdelivr.net`、`DOCS_URL=docs.canvas.best`；插件安装器会 `fetch(url)` 后以 blob URL 动态 `import()`，插件源码可存 store 但本地插件每次仍回源 `fetch`。失败降级≠所有引用资源在本地；断网冷启动会产生无谓请求/报错，也不能保证插件离线可用。
**修订要求：** 建立构建期「运行时资源白名单」扫描：默认构建不得包含任何非本地可执行/样式/字体/插件/版本清单依赖；`VITE_PLUGIN_REGISTRY_URL` 置空或改本地 `plugins/index.json`，官方插件若属支持范围须带许可证/哈希随包内置否则默认关闭；提示词源默认只用本地快照（许可证允许时）或空库并显式提示「联网启用」，不得自动请求第三方；版本检查只由桌面更新器；遥测/分析默认关闭并在运行时配置与网络层同时封禁（官方 `config.js` 空默认本身已关闭分析，文档应如实写）。明确唯一允许的外网是「用户配置并发起的 AI API 调用」及用户显式开启的在线源。新增 AC：断网冷启动 + 交互 5 分钟，外网请求计数为 0，资源加载失败为 0。

### B-04 写入协议与不变量仍有可执行性漏洞（§4.3、§6.3–6.5、§10.5、AC-05）
1) **§6.4 第 7 步**「全量保留修订则直接重命名旧 `doc.json`」→ 第 8 步才替换新文件：两步之间断电 `doc.json` 不存在，直接违反 AC-05「100% doc.json 可读且校验通过」。必须先复制/硬链接旧版到 revisions（或利用上一次已落盘修订），`doc.json` 始终由一次原子替换切换，绝不先移走当前。
2) **单写者范围未闭合**：`--import`、迁移、恢复、GC、索引重建、壳/内核升级、卸载同样写数据目录；文档未规定它们全部经数据服务或共用同一把 OS 独占锁/命名 mutex（不是 pid 文件），也未定义备份的一致性快照协议。备份「只读快照」在并发写时不可凭空成立。
3) **读屏障仍是客户端自觉**：D5 说水合前不提交，但服务端无法知道客户端何时水合完成。必须改为服务端发放会话级读租约：连接先取 bootstrap（含各域初始 revision），客户端水合完成后调用 ready，之后该租约才允许写；空覆盖保护只拦「空」，拦不住旧的**非空**状态。清 localStorage 后，`use-agent-store`、`i18n`、ui 偏好、`index.html` 内联主题脚本都会在异步恢复前直接读到空值——需要同步种子注入或未就绪不渲染/不写回，不能依赖各 store 自觉。
4) **索引失败语义**：§6.4 第 9 步若文档已提交但索引更新失败，必须返回「已提交（committed + indexPending）」并自愈；不能报失败让 UI 重发产生新修订。`requestId` 幂等记录需崩溃后可恢复，否则重试变成 409/重复提交。

### B-05 2.4GB generated 与最新恢复产物没有切实纳入路径，验收基线已失真（§1.5、§7.4、§8.1–8.5、Q12、AC-07/12、R-13/R-15）
§8.4 对 `generated` 与事故素材只给「人工挂接、不自动认领」；没有文件级守恒口径、哈希匹配、容量预算。同时上一节列出的新恢复包（11 项目/1846 节点、约 522 MB 的 49 PNG+50 MP4 分卷）完全不在文档迁移与对账范围。旧 7 画布事故确实丢过媒体，但现在已有新恢复材料，不能继续把「媒体缺失」当默认前提。
**修订要求：**
- 迁移输入按「路径+大小+SHA-256+计数」冻结清单；新 `restore\*.zip` 作为正式导入夹具，纳入 AC-07，不再只认旧无媒体 zip。验 zip 完整性、v3 结构、内部 `files[]` 与 storageKey 映射，对账后写报告。
- `generated` 1340 文件全量算内容 SHA-256：与恢复包/旧 IndexedDB 中 Blob 同哈希者自动去重绑定（不重复占空间）；未同哈希者用时间戳/提示词摘要/生成日志/节点元数据列候选，批量人工确认；仍不匹配的整批归档到 `<root>\data\archive\generated`（只读保留），不得默默排除。报告必须满足「1340 = 已绑定/重复 + 已归档 + 拒绝」，并列出每项依据；原件只读、不删除、不改写。
- 选定基线（恢复包 vs 旧检索恢复稿）要明确，不能同时用「7 画布/1002 节点」和各处不同数字；以冻结清单的 counts 与规范化 SHA-256 为准。
- 新增容量模型：2.42 GB generated + 约 0.52 GB 恢复媒体 + 浏览器 Blob 去重后的活动库、修订、暂存、备份峰值；给出所需空闲空间并在迁移/更新前预检。

### B-06 会话鉴权承载与密钥注入不完整（§11.2、§4.3、§6.6、§10.3.3、§11.5、§10.4）
- §11.2 桌面窗口用 `X-Desktop-Session` 类头，但 `EventSource`、`<img>/<video>` 媒体加载、`<a download>`、`navigator.sendBeacon` 不能任意加自定义头；外部浏览器给了 cookie，桌面内嵌窗口没给完整机制。**修订：** 内嵌窗口由主进程向 Electron session 注入每启动一次 HttpOnly、SameSite=Strict、host-only 会话 cookie（不落渲染层存储）；写接口再加 preload 提供的自定义 CSRF 头 + Origin/Host/Content-Type 校验；流式媒体用短时效签名 URL 或 cookie 鉴权，明确 Range/SSE/下载语义。
- §10.3.3 把托管 Agent 的 url/token「注入 localStorage」。上游 `use-agent-store.ts` 启动即从 localStorage 读，`connectAgent` 也把 token 写 localStorage；这会把明文 token 写进 Chromium profile，违反 D11/G7/AC-17。**修订：** Agent token 保存在主进程/DPAPI 配置，只在渲染器内存注入（preload 引导或授权 IPC）；若仍用同名 localStorage 键，必须是内存态存储垫片，磁盘零明文；`use-agent-store`/local-agent-panel 的持久化纳入补丁清单，AC-17 扫描范围加 Chromium profile。
- 退出 flush 不能依赖 `pagehide` 的异步 fetch 可靠完成：主进程 `before-quit`/`window-all-closed` 先阻止退出→通知渲染器 flush（IPC）→等服务确认/超时→可选 `sendBeacon` 兜底；与托盘后台语义一并定义。

---

## 三、高风险问题（同一轮修订，复审前关闭或写入带责任人的验证任务）

- **H-01 `bridgeApi`/schema 兼容锚点自证循环（§9.4–9.7、D9、AC-14/15）。** 上游没有 `bridgeApi`，也没有「旧内核支持只读模式」的声明；`core.json` 由桌面流水线自己生成，自己声明自己兼容不能证明新上游与适配层契约成立。**修订：** 把 `bridgeApi` 明确定义为「桌面适配层契约版本」，由可执行的契约测试套件（localforage 子集、localStorage 键与初始化顺序、运行时配置键、CSP 所需源、插件加载、路由/静态资源、`bridgeApi` 自身）判定；每个新内核候选必须跑全套通过才可发布。旧内核只读/写拒绝由桌面数据服务与适配层强制实现，不寄望上游 manifest。
- **H-02 壳的无人值守更新与失败回滚没有闭环（§9.6.8、§13.3、M4、AC-15、Q2）。** 9.6 只详述内核槽；壳只写「提示安装新版桌面应用」，AC-15 的壳回滚还是人工重装旧安装包。**修订：** 补全壳更新器：签名清单→下载到 `updates`→校验 SHA-256 与 Authenticode 发布者→等待正常退出完成 flush→静默运行 NSIS 升级（`/S`，处理运行中实例、锁与退出码）→启动健康标记；新壳连续启动失败/自检失败时，从保留的上一安装包自动静默重装并验证版本；数据目录不动。安装器遇到旧实例时只能请求其优雅退出或由应用内更新器先退出，禁止杀进程/强写。
- **H-03 UI 端口策略自相矛盾（§5.4 对 §10.3.4）。** 一处说冲突顺延，一处说不用不可控随机端口作 UI 源；端口变化会作废 Agent origins、外部书签、CSP/cookie/旧链接。**修订：** 固定默认 17380；被占用时拒绝启动并显示占用者，提供显式 `--ui-port` 修改且同步更新 Agent origins 与重启；严禁静默顺延。代理 23210 可沿用「顺延并写配置」；Agent 17371 先验身份才可复用。
- **H-04 补丁栈可行性与包管理（§9.2、§9.3.6、Q6）。** P-01 要求把 `use-canvas-store` 从整包持久化改为项目级，这是对上游核心状态机的改造，不是轻量包装；localStorage 也没有构建别名可拦，只能入口覆盖/改造，均需 M1 先 PoC 并逐条设回归。**修订：** 为 P-01～P-05 + Agent token/配置根补丁设契约用例与上限例外审批；明确选 pnpm（上游 HEAD 的 `web/pnpm-workspace.yaml` + `pnpm-lock.yaml`），本机被 npm 改脏的 `package-lock.json` 不进入桌面构建，验证并受控修正 `allowBuilds` 占位值，不依赖固定于本机的 Node 26，CI/Electron 内置 Node/bun 测试策略写明。
- **H-05 备份/保留的容量与空间预检（§7.3–7.4、R-13、AC-12）。** 2.4 GB 级活动库按「7 个日备份 + 4 个周备份」若无去重最多约 27 GB；修订历史 20 个/项目 × 11 项目的聊天文本也不小。文档只把硬链接写成「建议」。**修订：** 备份内未变更文件硬链接/块级去重为硬要求；备份/迁移/导入/升级前做空闲空间预检，活动数据目录不足即拒绝并给明确操作，备份目标不可用不阻塞编辑但必须持续告警；修订设每项目总量上限（见第 19 章答复）并纳入备份排除规则。GC 的引用扫描必须计入修订、回收站、导入暂存、未决提交日志，不能只看当前文档/目录/日志。
- **H-06 旧数据迁移路径 B 的可操作性及离线快照（§8.2、Q12）。** 旧源 3000 被 Vite dev 占用，迁移页却要在同一 origin 才读得到 IndexedDB；文档没有「停旧 dev→桌面迁移模式占用 3000（localhost 与 127.0.0.1 两个源分别做）→旧浏览器打开→关旧应用页」的步骤。另有已存在的 Chrome LevelDB 备份（`backup-after-projects`）这种没有浏览器可开/源已不存在的离线情形。**修订：** 写明两源迁移 runbook 与端口让渡；把「本机 Chromium IndexedDB 只读提取器（对 LevelDB/blob 副本操作，不碰原件）」列为离线兜底工具，或用正式纳入范围以外的只读工具完成，并在文档明确能力与限制；源计数/哈希只读对账，不写旧库、不删旧数据。

---

## 四、中/低问题（随修订一并处理）

**中**
- M-01 文档内部事实漂移：1002 vs 1023 节点；§20 未记录 HEAD 新跟踪的 pnpm 文件、新恢复产物、当前 Chrome profile；M0 退出门写「Q1/Q2/Q5/Q6/Q7」而 ★ 只标了 Q1/Q2/Q14/Q5/Q6。统一修订并重新盘点 §20。
- M-02 §12.1 日志位置「可留应用级或随数据目录，实现时固定一种」不确定；并入统一根 `<root>\logs`，并在备份/卸载策略中写清。
- M-03 CSP/插件安全：`plugin-loader.ts` 用 `import(blobURL)` 求值插件，严格 CSP 需要为本地插件放开 `script-src blob:`，这是真实安全取舍；§11.4 只写「严格 CSP」未给策略。修订：CSP 按本地同源、blob 插件白名单、用户可配 AI/代理/Agent 源逐项列策略与验收，不默认 `*`；并验证官方动态 import/worker/流式渲染在该 CSP 下工作。
- M-04 Electron 运行时落点待实证：`safeStorage` 若数据服务放 `utilityProcess` 是否可用（不可用则由主进程经最小 IPC 加解密）；`canvas-agent` 在 Electron 内置 Node/无系统 Node 条件下（含 @openai/codex 子进程、原生模块）兼容性。列 M1 PoC，不晚于 M3。
- M-05 M1 工期明显偏乐观：数据服务全量、适配层、CAS/幂等、加密、备份、健康页、故障注入、性能都塞进「2–4 周、1.5 人」。建议拆 M1a（垂直切片演示）与 M1b（全量 M1 退出门），工期重估；时间表不得写死为承诺。
- M-06 内核槽切换的静态资源语义未写：同一 origin 下切换槽后 `index.html` 必须 no-store/按槽版本化路径，旧页面在重载前仍可完成提交；不能删除仍被窗口加载的槽；`--doctor` 在应用运行时只读、不抢锁。
- M-07 打包白名单/未跟踪物：构建产物、`build/` 缓存、`_recovery`、`generated`、`web/public/blockout*.mp4`、`ui-frames` 等不得进入安装包；每次发布生成文件清单与哈希扫描。

**低**
- L-01 `--doctor/--safe-mode/--import/--ui-port` 的参数语法、互斥、输出 JSON schema、退出码未定，验收命令依赖这些；在文档补一张 CLI 约定表。
- L-02 版本/渠道/术语表状态清理（Q14 在第 18 章表中有行、第 19 章全体默认值待批，「待确认」标签与新决策状态要同步）。
- L-03 备份恢复/卸载/迁移的用户可见提示需固定错误码与操作指引（重试、换目录、重新录入 Key），实现时以同一套错误码贯穿健康页、日志、诊断包与提示条。

---

## 五、先修订文档的清单（按顺序，全部完成再复审）

1. **§3 D7/D9/D10/D11、§5**：改为单一应用根布局（含 `app/data/user-data/logs/backups/core/updates/agent-home/runtime`），补 Electron `userData/sessionData` 重定向、卸载保留策略、分开设置数据根的高级选项与拒绝网络/同步盘规则。
2. **§10.3、§9.2、Q5**：Agent 配置根重定向补丁列为锁定基线必做；写清 MCP stdio/DSH 如何找到新配置；给出 `~/.infinite-canvas` 旧配置迁移与旧 DSH 配置兼容步骤；删除「中期再说」。
3. **新增桌面行为规格章（§10.6 或 §13.5）**：B-02 全部行为 + 默认语义 + 托盘后台与生图/Agent 在线依赖关系 + 每项对应 AC。
4. **§11.7、§11.4、§9.3**：本地资源白名单、在线源默认关闭/显式启用、插件本地注册表、提示词本地快照、遥测关闭、外链白名单；新增构建期离线资源扫描与断网 AC。
5. **§6.4–6.5、§4.3、§10.5**：原子提交改「先复制/硬链接修订，后一次替换」；写者清单与统一锁；服务端读租约/ready 握手；索引失败返回 committed+indexPending；幂等日志崩溃可恢复；退出 flush 的主进程握手。
6. **§11.2、§10.3.3、§11.5、§10.4**：cookie + CSRF 头 + 短时签名媒体 URL；Agent token 内存注入不落 profile；AC-17 扫描含 Chromium profile。
7. **§7.4、§8、AC-07/12、R-13/15**：纳入新恢复包与 generated 的内容哈希匹配/归档规则、1396 守恒口径、冻结基线清单、容量预检与备份去重硬要求。
8. **§9.4–9.7**：bridgeApi 改为桌面契约测试；壳更新器/回滚完整状态机与 NSIS 参数；按槽版本化静态资源；旧内核只读由数据服务强制。
9. **§5.4、§10.3.4、Q7**：固定 17380 与显式改端口的同步流程，删除「静默顺延 UI 端口」。
10. **§9.2、§13.4、§14**：Q6 处置写成清单与规则；pnpm 唯一锁 + `allowBuilds` 验证；M1 拆 M1a/M1b 重排。
11. **§18、§19**：把下列 Q 结论与参数结论写入为「CTO 已批准默认基线」，仅留高风险用户确认项；同步修改 M0 退出门（已完成项逐条销账）。
12. **§16**：按本条重写/新增验收：AC-05 加复制-替换故障注入；AC-07 冻结新基线；AC-12 加空间预检/去重；AC-17 加 profile 与 Agent token；新增 AC-27 桌面行为（托盘/后台/对话框/下载/拖拽/外链）、AC-28 离线零外网资源、AC-29 壳更新失败回滚、AC-30 统一根无外部散落文件（含 Agent-home）、AC-31 历史资产守恒（若未并入 AC-07）。
13. **§20**：刷新事实索引（pnpm 文件与占位符、当前恢复目录、Profile 1、未引用未跟踪物判断）。

---

## 六、Q1–Q15 结论（CTO 定；不再整表推给用户）

| 项 | 结论（已给默认） | 是否需用户 |
|---|---|---|
| Q1 壳 | **Electron（Windows x64）**。Tauri+Node sidecar 增加 Rust/Node 双栈交付面无收益。锁 Electron 稳定大版本与其内置 Node（CI 干净机验证，不追本机 Node 26）；数据服务建议独立 `utilityProcess`，密钥加解密如 safeStorage 不可用则留主进程最小 IPC。 | 否 |
| Q2 更新 | **选 B，并补足无人值守语义（B+）**：内核走独立签名 A/B 槽，自动下载/验签/自检/回滚；壳走签名安装包，自动下载，默认下次正常退出或空闲重启时静默安装，失败自动重装上一版。排除把每次内核更新打成整包（A），也不是不设发布门的全自动 C。 | 自动静默装壳一事需用户确认（见第八节） |
| Q3 目录 | **采用统一应用根**（见 B-01），默认 `%LOCALAPPDATA%\InfiniteCanvas`；安装时可改；数据不放在 `app` 下；拒绝网络盘/同步盘；卸载默认保留数据；按 Windows 用户隔离；数据根与程序根可高级分设。 | 否（安装时用户选路径） |
| Q4 上游 | 唯一上游 `basketikun/infinite-canvas` 稳定 tag；允许预发指定 commit/本地镜像/离线 bundle；固定 SHA、记录来源与哈希，绝不追分支 HEAD。 | 否 |
| Q5 canvas-agent | **随包分发、锁定版本（先 0.6.0），配置根重定向到 `<root>\agent-home` 纳入补丁与版本锁**；删除对 `tools\canvas-agent`、全局 npm、`npx @latest` 的运行依赖。升级随桌面评审；保留 MCP stdio 经桌面 launcher 调用。安装包增大必须接受并实测压缩后体积。 | 仅确认接受安装包体积；方案不再选择 |
| Q6 未提交补丁 | **保留** `canvas-proxy/index.js` 本机稳定性补丁并入配套服务基线（再加固）；**废弃不进入发布**：`disk-storage.ts`、`local-config-file.ts`、`vite.config.ts` 的 `/api/local-save` dev 中间件、`project.tsx` 的 4s/5min 巡检，以及 `image-storage.ts`/`file-storage.ts` 中调旧落盘函数的两处改动（归档不带走）；**新增** P-01～P-05 + Agent token/配置根补丁，逐条登记测试。`package-lock.json` 的本地 npm 改动弃用；**未跟踪物默认全部不入发布**：`audio-voice-catalog.ts`、`public/*.mp4`、`public/ui-frames/`、`plugins/canvas/ppt-page`、`plugins/infinite-canvas/skills/sketch` 经 grep 均无运行时引用；如产品负责人主张其中有正式功能，须在 1 个工作日内以引用证据申请纳入，否则排除。清理 `_ic_repo` 前先将 diff+未跟踪文件做带哈希归档。 | 否 |
| Q7 外部浏览器 | 保留同源回环外部浏览器能力（配对会话、可撤销、可只读）；UI 固定 17380，不静默顺延。 | 否 |
| Q8 单实例 | 应用级单实例（每 Windows 用户/会话）；二次启动聚焦已有窗口；数据目录独占锁为第二道防线；仅显式 `--doctor`/`--safe-mode` 只读诊断可另起且不启写服务；多 Windows 用户天然隔离；不做共享数据目录多写。 | 否 |
| Q9 备份 | 默认每日一次 + 当日未备则退出补跑 + 迁移/导入/升级/批量删除前强制；7 日 + 4 周，硬链接去重；可配置第二备份目标（外接盘/NAS），活动数据目录仍拒绝网络/同步盘；RPO=0 对已确认提交；RTO 以 T0 恢复演练实测。 | 否 |
| Q10 遥测/在线 | 遥测默认关闭；版本检查只走桌面更新器；在线提示词源、插件市场默认关闭，使用本地快照/本地注册表，用户显式开启才联网；AI 上游照用户配置；失败降级且不阻塞保存/启动。 | 否 |
| Q11 签名/渠道 | 更新清单签名 + Windows 代码签名；无证书阶段仅内网/受控内部测试，不对外发稳定版；签名密钥不进应用/仓库，渠道根可配置本地目录/HTTPS；stable 人工批准发布。 | **是：证书/私钥保管、更新源与预算** |
| Q12 迁移范围 | 画布/素材/配置/可读日志/插件 KV/Agent 连接为必做；预览、提示词缓存默认不迁；恢复材料从「仅手工挂接」改为「新恢复包正式导入 + generated 哈希匹配/归档」（B-05）；旧源只读、不删除。 | 否 |
| Q13 平台 | 本期仅 Windows 10/11 x64（最低版本随锁定的 Electron 支持范围定并在 CI 验证）；macOS/Linux 不在本期。 | 否 |
| Q15 版本 | 桌面独立 SemVer；内核版本分开显示；渠道 internal/beta/stable；产物命名如 `InfiniteCanvas-<ver>-win-x64-setup.exe`；账本追加 `versions.jsonl`。 | 否 |

Q14 结论：**按下表批准为默认基线（改动处已标注）**，实现不得自行加边界值；变更走文档台账。无需用户逐项确认。

---

## 七、第 19 章边界参数逐项判断（← 表示对文档建议值的修改/补充）

| 参数 | CTO 结论 |
|---|---|
| 桌面 UI/数据服务端口 | 默认 **17380**，仅回环；← 被占用时**不得静默顺延**，拒绝启动并提示，显式 `--ui-port` 改动并同步 Agent origins。 |
| canvas-proxy 端口/超时 | 23210、240000ms 同意；端口被非本应用占用可探测下一端口并写配置、明示用户。 |
| canvas-agent 端口 | 17371 同意；占用先验身份，身份不明不复用并提示冲突。 |
| 画布合并窗口 | 保留 400ms 去抖；←「编辑静默强制提交」定为 **2s**，另设未提交硬上限 **5s**（连续编辑也提交）；失焦/隐藏/最小化/退出立即 flush。 |
| 退出前等待 flush | ← 由 5s 提为 **10s**，显示「正在保存」；超时由用户选择继续等待/查看未保存项/明确放弃，不静默丢。 |
| 文档修订保留 | 最近 20 个 + 每小时/每日各 1 个、保留 30 天同意；← 加每项目修订总量上限 **256MB 或 2×当前文档大小（取大者）**，超限时先保留小时/天代表与最近 20 个。 |
| 回收站/项目删除保留 | 30 天同意；物理清空前自动备份 + 确认。 |
| 孤儿 Blob GC | 7 天观察期，首版默认关闭/仅手动同意；扫描必须计入修订、回收站、导入暂存、未决提交。 |
| 本地自动备份频率 | 每日 1 次 + 退出补跑 + 迁移/导入/升级/批量删除前强制同意；加空间预检，不足阻塞更新/导入但不阻塞日常编辑。 |
| 备份保留 | 7 日 + 4 周同意，但**硬链接/块级去重为硬要求**，附容量预检与告警；否则默认降为 3 日 + 2 周。 |
| 单包导入上限 | 归档 20GB、解压总量 40GB、条目 100000、单条目 4GB 同意；加解压比/实际写出总量双重上限与空间预检。 |
| 导入/迁移分块 | 4MB/块、重试 3 次指数退避同意；断点清单持久化。 |
| 配对码与会话 | 10 分钟一次、设备会话空闲 7 天、记住设备 30 天同意；←「记住」默认不开、需显式勾选。 |
| 单文档/请求体大小 | 32MB / 16MB 暂同意；← 冻结前必须用最大真实画布实测；超限要有流式/分段方案，不能只报错阻断。 |
| 数据服务写重试 | ← 改为 4 次 **50/150/400/800ms**；仍失败则可见错误并保留旧版本。 |
| 代理目标策略 | 默认拒绝回环/私网/链路本地/云元数据，仅显式 allowlist 例外（本地模型、ComfyUI）同意；240s 超时同意；← 请求体上限提为 **128MB** 可配置（先测大视频/大提示词）；← 并发由「Node 默认」改为 **64 个并发请求、SSE 长连接另计上限 32**，超限 429/503。重定向逐跳校验。 |
| 代理/Agent 健康探测与重启 | 5s 间隔、连续 3 次失败、退避 1/5/15s、10 分钟最多 3 次同意；超限停止并显示手动重启。 |
| Agent token 校验失败 | 同意不无限重试，提示并允许重连/由桌面重新注入 token；不得把 token 写入日志或 URL。 |
| 日志轮转 | 10MB × 5 同意；落 `<root>\logs`，UTF-8 JSONL、脱敏。 |
| 更新检查周期/重试 | 24h 同意；启动后 60s 首次 + 之后每 24h（抖动 ±10%）；失败重试 1 次；同版本失败后不再自动重试；手动检查始终可用。 |
| 内核槽保留 | 当前 + 上一稳定槽、稳定 7 天后可清更老槽同意；被使用中的槽不得清。 |
| 单实例第二启动 | 聚焦已有窗口同意，不启第二写者；仅显式诊断模式例外。 |
| ZIP 展开路径规则 | 拒绝绝对路径、`..`、符号链接/重解析点、硬链接与不确定类型同意；另拒绝/默认不支持加密 ZIP，单条目流式写出限长；违反则整包拒绝。 |

---

## 八、只剩用户必须确认的高风险事项（其余由 CTO/产品默认值推进）

1. **Q11 签名与分发信任**：是否已有/愿意购置 Windows 代码签名证书，私钥由谁保管；更新渠道/下载托管放哪、由谁付费运维。没有它不得对外宣称 stable 自动更新。
2. **壳的无人值守安装授权**：是否接受「签名 stable 壳更新在后台下载验证后，于下次正常退出/重启时静默安装，失败自动回退」，而非每次手工点下一步。建议接受；beta 渠道用户主动选择。
3. **体积与磁盘预算接受度**：随包 Agent 原始安装树约 0.42 GB，Electron+内核+Agent 后的安装体积与运行数据/备份（含保留 generated 原件与多份硬链接备份）会到 GB 级；是否接受。Q5 方案本身已定为随包，不再让用户选。
4. **（M2 迁移前操作确认，非设计前置）**：选择迁移窗口，暂停旧浏览器里的生产编辑，保留原数据/旧目录只读，完成对账后再切换主用。属于操作拍板，不阻塞文档修订单。

---

## 九、阶段 2 开发范围、目录、首个里程碑与验收命令

> 口径：阶段 2 = 文档 M1（持久化底座 + Electron 壳 MVP + 最小桌面原生行为）。以下为基线，不含 M2 旧数据导入、M3 服务托管/配对、M4 内核同步/更新器实现（但 M1 的接口要为它们留好：存储协议、版本账本字段、服务健康接口、`core.json` 契约）。M1 前必须先完成上述阻断修订复审。

### 9.1 明确范围
**范围内**
- Electron Windows x64 工程：主进程（窗口/单实例/路径/生命周期）、安全 preload（`contextIsolation:true`、`nodeIntegration:false`、`sandbox:true`、最小 IPC 白名单）、窗口状态记忆、系统对话框、下载保存、拖拽/粘贴文件桥（`webUtils.getPathForFile`，不暴露任意路径读取）、外链交系统浏览器、最小右键编辑菜单；默认关闭窗口=优雅退出。托盘/后台保活、系统通知明确留 M3（M1 不承诺）。
- 统一应用根初始化：`app`（只读）、`data`、`user-data`（profile 重定向）、`logs`、`backups`、`runtime`；数据根/程序根选路径及拒绝网络盘/同步盘。
- 数据服务（utilityProcess，单写者）：项目列表 + 每项目文档、Blob 内容寻址 + refs、KV（含插件命名空间）、配置加密域（safeStorage 经主进程）、单文档提交（OS 锁、CAS、requestId 幂等、读租约/ready、空覆盖保护、原子临时写→fsync→原子替换、修订副本先快照）、批量事务、索引重建、损坏隔离与回退、最小修订/每日备份与恢复、启动自愈（清 tmp、一致性标记）、`--doctor`/`--safe-mode`、结构化脱敏日志。
- 桌面适配层：localforage 构建别名；`localStorage` 持久键的早期种子/拦截（Agent token 不落盘）；官方内核的 P-01～P-05 与 Agent 相关补丁；运行时配置本地化。
- 资源与打包：官方内核隔离检出、固定 SHA、pnpm 冻结安装、类型检查/构建、`core.json`+文件清单+SHA-256；确定性的首版 NSIS 每用户安装包（可选路径、快捷方式、默认不开机启动、卸载保留数据）；壳更新器只保留接口/桩，不做自动安装。
- 验证脚本骨架：单元、集成、故障注入、E2E（Playwright Electron 或等价）、数据对账、密钥扫描、离线资源扫描。

**范围外（本阶段不做，不得用降级/假实现冒充）**
- 旧数据导入器/迁移助手/对真实历史资产的对账（M2；M1 使用合成/隔离 fixture 验收）。
- canvas-proxy/canvas-agent 的桌面托管与生命周期、外部浏览器配对、长稳（M3；M1 可继续用现有进程联调开发，但发布验收不依赖 `tools\canvas-agent` 或 dev server）。
- 内核同步流水线、内核槽切换器、壳/内核更新器、发布渠道（M4）。
- 托盘后台、生成完成通知、文件关联/协议注册（M3+/后续变更）。

### 9.2 建议目录（替换文档 §9.9；`desktop` 只是工程根，不复制上游业务源码）
```
G:\imgstudio\desktop\
  package.json  pnpm-lock.yaml  electron-builder 配置  tsconfig*.json
  docs\  开发文档.md  adr\  runbook\
  src\main\       app.ts window.ts single-instance.ts ipc.ts paths.ts dialogs.ts downloads.ts drag-drop.ts external-links.ts menu.ts
  src\preload\    index.ts（最小白名单 API）
  src\data\       service.ts lock.ts documents.ts blobs.ts kv.ts config-crypto.ts index.ts backup.ts restore.ts gc.ts migrate.ts doctor.ts errors.ts
  src\adapters\   localforage.ts local-storage.ts runtime-config.ts core-bridge.ts
  src\shared\     protocol.ts schemas.ts error-codes.ts
  patches\        series  *.patch  patches.lock.json
  resources\      icons\  local-plugins\  prompts-seed\（有许可证时）  services.lock.json
  scripts\        build-core.ts build-installer.ts verify-data.ts verify-offline-assets.ts make-fixtures.ts acceptance\
  tests\          unit\ integration\ fault\ e2e\ perf\ fixtures\
  releases\       versions.jsonl（追加式）
  artifacts\      （git 忽略；诊断包/对账报告/截图）
```
约定：所有 fixture 与输出在 `artifacts\` 或 `G:\imgstudio\desktop\.work\`，不入发布包；`patches` 由隔离检出的固定上游应用；`resources\core` 构建生成不入库；上游仍保留在 `_ic_repo`，CI 不就地改用户工作树。

### 9.3 首个可演示里程碑 M1a（建议 1–2 周内能演示；不用等全量 M1b）
**「装得上、断网能用、清缓存不丢、Key 不露明文」**：在干净 Windows（无 Node/npm/bun、断网）安装到含空格与中文的路径→启动进入官方内核 UI→新建或打开 fixture 画布、编辑保存→正常退出→由测试脚本删除 `<root>\user-data` 下整个 Chromium profile（IndexedDB/localStorage/Cache/Code Cache）→重启→项目和配置全部仍在且内容哈希一致→`--doctor --verify-data` 通过；保存一份带测试 Key 的配置，对 `<root>`、日志、诊断包做明文扫描仅见密文；从最小备份恢复后对账一致；二次启动聚焦已有窗口。完成这个切片后再扩 M1b（全部域、并发/CAS/冲突、故障注入、备份轮转、最小原生文件行为、全套 M1 AC）。

### 9.4 可执行验收命令（阶段 2 应落地的命令契约；当前仓库尚无这些脚本，不代表已通过）
```powershell
cd G:\imgstudio\desktop
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test:unit
pnpm build:core -- --upstream-sha 3a6b64b602ad062b29fac66902ed18a7ef5fd9dc --source G:\imgstudio\_ic_repo
pnpm verify:offline-assets -- --dist .\resources\core --fail-on-external
pnpm test:fault -- --points tmp,fsync,revision-snapshot,replace,index --runs 30 --out artifacts\fault
pnpm test:e2e -- --suite m1 --exe .\artifacts\win-unpacked\InfiniteCanvas.exe
pnpm build:installer

pnpm accept:install -- --installer .\artifacts\InfiniteCanvas-Setup-0.1.0.exe --root "D:\验收 目录\InfiniteCanvas" --offline
pnpm accept:cache-loss -- --root "D:\验收 目录\InfiniteCanvas" --wipe-profile --out artifacts\ac02.json
pnpm accept:single-instance -- --exe "D:\验收 目录\InfiniteCanvas\app\InfiniteCanvas.exe"
pnpm verify:dataset -- --data-root "D:\验收 目录\InfiniteCanvas\data" --manifest .\tests\fixtures\m1.manifest.json
pnpm secret-scan -- --root "D:\验收 目录\InfiniteCanvas" --fixture .\tests\fixtures\dummy-api-key.txt --out artifacts\ac17.json

# 安装后原生产物自检（不依赖 Node / dev server）
& "D:\验收 目录\InfiniteCanvas\app\InfiniteCanvas.exe" --doctor --json-out "D:\验收\doctor.json"
& "D:\验收 目录\InfiniteCanvas\app\InfiniteCanvas.exe" --safe-mode --data-root "D:\验收 目录\InfiniteCanvas"
```
验收断言语义（脚本内固化）：
- 安装到 `D:\验收 目录\InfiniteCanvas` 后，`<root>\app` 运行中哈希不变；所有运行状态写入落在同一 `<root>`（含 Agent-home 的 M3 子项），`%APPDATA%`/`%LOCALAPPDATA%`/用户主目录下不得新增应用文件。
- 关闭 `3000/23210/17371` 所有 dev 进程并断网，冷启动 ≤3s（实测回填）、可操作、外网请求为 0、无资源 404/错误风暴。
- `accept:cache-loss` 在退出后删除整个 `<root>\user-data`，重启后对账等于清理前最后确认状态；AGENT token、API Key 在 `<root>\user-data`、日志、诊断包零明文。
- `test:fault` ≥300 次各注入点（每点≥30）后 `--doctor --verify-data` 100% doc.json 可读、校验通过、数据等于最后确认修订；索引损坏自动重建。
- `accept:single-instance` 只存在一个写服务进程；第二启动退出码按文档 CLI 表返回聚焦/成功，不产生第二写者。
- 断网与清空浏览器存储是独立门禁，不因「UI 看起来还在」放行。

---

**最终意见：有条件通过，v0.1 修订后再复审，不在当前稿上启动 M1 实现。** 条件即第二节 B-01～B-06 全部关闭、H-01～H-06 有明确修订、§18/19 改为 CTO 默认基线与三项用户高风险确认；其余方向（本地文件系统为真相源、单写者+CAS+原子替换+备份、Electron 壳、内核/壳分离更新）维持。
