# DeepSeek Harness MCP 接入说明（安装版）

安装版：`G:\imgstudio\InfiniteCanvas\InfiniteCanvas.exe`；正式数据根默认 `%LOCALAPPDATA%\InfiniteCanvas`。MCP 由已安装的桌面 exe 的 `--mcp` 入口提供（内部 stdio 代理到随包 `canvas-agent 0.6.0`）。**无需手动启动桌面、Agent、Proxy，也无需指定端口**。

## DSH MCP 配置模板（最后一步切换，先保留旧条目可回滚）

```json
{
  "mcpServers": {
    "infinite-canvas": {
      "command": "G:\\imgstudio\\InfiniteCanvas\\InfiniteCanvas.exe",
      "args": ["--root", "C:\\Users\\Administrator\\AppData\\Local\\InfiniteCanvas", "--mcp"],
      "env": { "ELECTRON_RUN_AS_NODE": "" }
    }
  }
}
```

> `ELECTRON_RUN_AS_NODE` 置空可避免从带该变量的宿主（如本机 Codex/DSH 环境）继承后把 Electron 当 Node 启动。命令/参数同样适用于任意安装目录与应用根。未改写当前 DSH 会话配置。

## 自动启动行为

- 桌面主程序若已运行：launcher 探测 `127.0.0.1:17371/health`，直接作为 stdio 转发客户端。
- 桌面未运行：launcher 以同一安装 exe、同一 `--root`、`--ui-port` 启动**隐藏后台主程序**（`--background`，不显示窗口），等待数据服务 + canvas-agent + canvas-proxy 健康后再连接 MCP。
- 并发多个 launcher：Electron `requestSingleInstanceLock` 保证只保留一个后台主进程；重复后台候选带 `--background`，`second-instance` 不会弹出/聚焦窗口。普通用户再次双击快捷方式会唤醒已有窗口。
- 后台应用会记录 `<root>\runtime\background.json`；它保持运行以服务后续 MCP 调用，直到正常退出。测试通过 taskkill 清理测试实例。

## 实测

- 安装版冷启动并发测试：`IC_APP_EXE=G:\imgstudio\InfiniteCanvas\InfiniteCanvas.exe node --test tests/integration/mcp-autostart.test.cjs` → PASS（见 `artifacts/mcp-autostart-installed-evidence.json`）：两个并发 launcher → `backgroundMainCount:1`、34 工具、`hasCanvas:true`、`canvas_create_text_node` 写入并落盘 1 节点、`hiddenWindowLogged:true`。
- `pnpm run test:unit`：10/10 PASS（8 单测 + MCP 运行中写入/清 profile + 冷启动并发自动拉起）。

## 端口冲突

默认端口 17371/23210/17380。旧 `tools\canvas-agent` 或 `_ic_repo\canvas-proxy` 占用时，安装版不会随机换端口：先在任务管理器/终端安全退出旧工具；测试可用 `IC_AGENT_PORT`/`IC_PROXY_PORT` 隔离。不要杀无关进程。
