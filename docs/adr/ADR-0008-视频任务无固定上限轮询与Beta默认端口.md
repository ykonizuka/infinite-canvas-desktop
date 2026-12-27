# ADR-0008：视频任务无固定上限自适应轮询与 Beta 默认端口（0.5.0-beta.2）

- 状态：已实现，隔离 mock 与安装版验收通过；仅预发布 Beta，不改正式 0.4.0-m3
- 日期：2026-12-28
- 关联：ADR-0007（存储位置迁移、自定义渠道、HappyWan 脚本）；本 ADR 补充并取代 beta.1 的旧轮询策略和默认端口行为

## 背景与根因
1. 官方 v1.1 `packages/server/src/models/tasks.ts` 对 video-query 采用 `for (attempt=0; attempt<120; attempt++) await delay(2500)`，约 5 分钟后无论上游是否仍成功生成都会保存 `paused / MODEL_TASK_PAUSED` 停止查询。用户真实 30s/720P HappyWan 任务 17:22:04.140 提交、17:39:59.652 成功（1075.5s，仅 1 次 POST），却在约 5 分钟时被暂停，直到手动恢复才取回结果。
2. Beta.1 未指定 `--ui-port` 时沿用稳定默认 17395；`runtime/v11-server.json` 里旧端口也会被 `--mcp` 优先采用，可能和稳定版抢端口。Beta 必须与稳定版默认端口隔离。

## 决策 1：无固定次数/时长上限的自适应轮询
- 通过可重复补丁 `scripts/v11-beta2-patches.cjs`（由 `scripts/v11-patches.cjs` 调用）修改官方 runtime `packages/server/src/models/tasks.ts`，不手改构建产物。
- 去掉 `attempt < 120` 与成功前所有定时退出分支。成功（拿到已保存的媒体）才 completed；仅当脚本返回明确失败并由 `executeModel` 转为 **`MODEL_TASK_FAILED`** 时才存 failed。用户取消仍存 cancelled；应用/进程关闭时远程任务保持 running，重启自动恢复查询。
- `nextVideoPollDelayMs(elapsedMs, consecutiveErrors=0)`：
  - 等待上游正常 pending 时：最初 **2 分钟每 2.5s** 查询；其后 **<10 分钟每 5s**；其后 **<30 分钟每 10s**；**≥30 分钟及以后每 20s**（长时间封顶 20s）。总等待**不封顶**、无最大查询次数。
  - 查询临时异常时：在正常节奏基础上指数退避 `2.5s → 5s → 10s → 20s → 30s 封顶`（取正常 pending 节奏与错误退避的较大值），恢复成功后清零错误计数。
  - `IC_VIDEO_POLL_SPEED` 是仅测试用壁钟加速因子（默认 1；不改变 schedule 的虚拟 elapsed 计算，不影响生产行为；不写入用户配置）。默认 schedule 另跑真实 6.8 分钟 mock 验证。
- 查询异常分类：catch 内 `modelErrorInfo` 后：
  - `MODEL_TASK_FAILED` → 保存 failed（带脚本给的可读 message）。
  - `MODEL_VIDEO_CONNECTION_CHANGED` / `MODEL_LOCAL_VIDEO_CONNECTION_UNVERIFIED` → 保持 paused 并显示原因为用户重配；不自动恢复。
  - 其余（网络断开、HTTP 5xx、超时、未知状态、缺失字段、临时下载失败等）→ **不保存 failed、不保存 paused**，任务快照保持 running，只记录不含密钥/token 的 `{taskId, code, consecutiveErrors, queryCount}` warn 日志并退避重试。
- 成功结果的 `save({status:"completed",result})` 在查询 catch 之外单独执行并立即 return：每个任务成功后不再查询/下载，POST 仅在提交阶段执行一次；恢复/重启只做 `video-query`，绝不再次 POST。
- HappyWan 脚本 terminal 解析保持：`FAILED/CANCELED/UNKNOWN`（含上游 message/code 详情）→ script failed → `MODEL_TASK_FAILED`；`SUCCEEDED` 且 `video_url/url/result.*` → completed；`SUCCEEDED` 无视频地址 → 明确 failed（`MODEL_TASK_FAILED`）；`PENDING/RUNNING`（大小写）→ pending；未知状态/缺 `task_status` 或缺 output 字段 → 抛临时异常，由外层保持 running 重试。

## 决策 2：恢复旧 Beta 的轮询暂停任务
- `ModelTasks.restore()` 在连接指纹检查之后新增：仅当持久化快照 `status==="paused" && code==="MODEL_TASK_PAUSED" && remote && remote.channelFingerprint` 时调用 `launch(record)`，先保存 running 并仅继续 GET 原 `remote.upstreamId`。不自动恢复 `MODEL_VIDEO_CONNECTION_CHANGED`、`MODEL_LOCAL_VIDEO_CONNECTION_UNVERIFIED` 或缺失指纹的任务。
- 旧的 `resume` 手动入口保留；若原连接变更，`executeModel` 仍以 `MODEL_VIDEO_CONNECTION_CHANGED` 暂停，不会重复提交。

## 决策 3：Beta 默认端口 17396（Stable 保持 17395）
- `src/main/v11-runtime.ts` `portFor()`：`app.getVersion()` 含 `-beta` 时默认端口 **17396**；稳定版默认仍 **17395**。优先级 `IC_V11_PORT` → 显式 `--ui-port` →（仅非稳定旧值的）info/session 端口 → 版本默认。
- Beta 窗口启动永远不被旧 `runtime/v11-server.json` 的端口覆盖；Beta `--mcp` 若读到旧端口 17395 会忽略并改用 17396，避免连到/拉起稳定服务；正常保存的 17396/自定义测试端口仍可复用。Beta 未传 `--root` 默认 `%LOCALAPPDATA%\InfiniteCanvasBeta` 保持不变（beta.1 已有）。
- 在线安装器 C#：Beta 使用独立快捷方式名「无限画布 Beta」、独立注册表键 `InfiniteCanvasBeta`；安装重建快捷方式时把 `Arguments` 清空，移除此前手工添加的参数，默认启动走 beta.2 的 root/port 安全默认。稳定版 0.4.0-m3 的安装目录、root、快捷方式、注册项、17397 进程不改动。

## 验证证据（禁止真实付费生成；全部使用本地 mock 与隔离 root）
- 调度单测 `tests/unit/video-poll-policy.test.cjs`：2.5s→5s→10s→20s 边界、错误退避 2.5/5/10/20/30s 封顶全过。
- 真实本地 runtime + mock HTTP（`scripts/test-beta2-polling.cjs`，`artifacts/v11-m5-beta2-polling-tests.json`，8 场景全过）：
  - `success_after_old_limit`：上游前 155 次 pending（PENDING/RUNNING 交替），**实际共 156 次 GET**（超过旧 120 次；累计虚拟 schedule >700s），之后 SUCCEEDED + video_url → completed，媒体落盘，**POST=1、视频下载=1**。
  - `transient_errors_then_success`：中途 GET 依次遇 HTTP 500、socket 断开、未知 `task_status`、缺 output 字段，之后 RUNNING→SUCCEEDED；采样到的任务状态只有 running→completed（无 failed/paused），最终完成，POST=1、下载=1。
  - `explicit_failed`（上游 FAILED 带 `mock upstream failure: content rejected` / `DataInspectionFailed`）、`upstream_canceled`（CANCELED）、`upstream_unknown`（UNKNOWN）→ 均 failed、`MODEL_TASK_FAILED`、带详情；POST=1、下载=0。
  - `success_without_url`：SUCCEEDED 无 URL → failed、`MODEL_TASK_FAILED`，无下载、POST=1。
  - `user_cancel`：用户取消 → cancelled / `MODEL_TASK_CANCELLED`，无下载，取消后无继续查询。
  - `restart_resume_and_pause_filter`：优雅关闭时未完成的远程任务持久化为 running；重启后该 running 任务自动恢复查询至 completed；将旧任务快照置为 paused/MODEL_TASK_PAUSED 后重启自动恢复至 completed；置为 paused/MODEL_VIDEO_CONNECTION_CHANGED 的任务保持 paused 且不再查询；重启前后 **POST 总数保持 3（每个任务仅初始 1 次）**、视频下载恰 2 次。
- **默认真实墙钟长等待**（`--long-default`；真实 runtime、无加速环境变量；`artifacts/v11-m5-beta2-polling-long-default.json`）：mock 在首个 GET 后 **405s** 内保持 RUNNING，随后 SUCCEEDED；任务实际等待 **408,705ms（约 6.81 分钟）** 才 completed，超过旧 5 分钟上限且期间没有暂停/失败；共 **106 次 GET**（前段间隔≈2.51s，中位≈5.005s，体现2分钟后退避到5s），**POST=1、视频下载=1**，落盘 mp4 2,069 bytes；所有查询与提交均带 mock Bearer 校验。加速场景另证明 >120 次仍查询；默认 106 次少于120是退避减少了查询，不是提前停止。
- **安装版 UI 实测**（`scripts/test-beta2-ui-video.cjs`，安装 payload 的 beta.2 exe，隔离 root）：本地 mock 渠道可选（happywan），画布新增视频节点输入 prompt→点生成；运行中界面显示「生成中」「停止」，mock 观测到 50 次查询→SUCCEEDED→completed；最终界面显示「播放视频」，`<video>`=1，媒体 mp4 8023 bytes，**POST=1、下载=1**，无失败或 pageerror。`artifacts/v11-m5-beta2-ui-video-e2e.json`。
- 渠道 UI 回归（安装版 beta.2，原 M4 用例）：手动新增 happywan/Key 草稿保存/模板/脚本选择弹窗/关闭重启持久化 7 checks 全过（`artifacts/v11-m5-beta2-channel-ui-e2e.json`）。
- 默认端口（packaged beta.2 exe，隔离 root 预置 `runtime/v11-server.json` 与 session 均为旧 17395）：无 `--ui-port` 窗口启动到 `http://127.0.0.1:17396/canvas`，session/info 均写 17396；`--mcp` 冷启动同样落到 17396 并返回 13 tools，不碰 17395；`artifacts/v11-m5-beta2-default-port.json` 全过。
- 公共 beta.2 资产 clean scan 0 命中、在线安装器本地 HTTP 9/9、独立空 root 离线 UI/auth/MCP/失败路径通过；`artifacts/public-release-beta2-clean-scan.json`、`v11-m5-online-installer-beta2-test.json`。

## 边界与未完成
- 真实付费 HappyWan 生成未执行；所有上游行为为本地 mock，不能保证真实阿里云在极端长时任务/限流下的具体响应，但客户端策略不再按固定时间/次数误判失败。
- 只有脚本显式 failed（含 SUCCEEDED 无 URL）才失败；若渠道凭据失效或配置缺失，任务会保持 running 并按退避持续重试，用户可手动取消；这是「不把临时错误当失败」策略的取舍。
- `IC_VIDEO_POLL_SPEED` 仅测试用；默认 schedule 的 10s/20s 阶段由单测覆盖，真实墙钟长测到 6.81 分钟（覆盖 2.5s→5s 与旧 5 分钟边界）。
- Beta 未签名；正式 0.4.0-m3 未重建/未改安装/root/快捷方式/注册项；未 push/未创建 GitHub prerelease。
