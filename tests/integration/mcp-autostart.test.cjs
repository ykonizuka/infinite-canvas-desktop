const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const DESKTOP = path.resolve(__dirname, "..", "..");
const ROOT = path.join(DESKTOP, ".work", "mcp-autostart-root");
const APP_EXE = process.env.IC_APP_EXE || null;
const ELECTRON = path.join(DESKTOP, "node_modules", "electron", "dist", "electron.exe");
const PROJECT_ID = "coldcanvas01";
const AGENT_PORT = "17478", PROXY_PORT = "23318", UI_PORT = "17381";
const MARKER = "冷启动自动写入节点";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function cleanEnv(extra) { const e = { ...process.env, ...extra }; delete e.ELECTRON_RUN_AS_NODE; return e; }
function startLauncher() {
    const args = APP_EXE ? ["--root", ROOT, "--ui-port", UI_PORT, "--mcp"] : [".", "--root", ROOT, "--ui-port", UI_PORT, "--mcp"];
    const child = spawn(APP_EXE || ELECTRON, args, { cwd: DESKTOP, env: cleanEnv({ IC_AGENT_PORT: AGENT_PORT, IC_PROXY_PORT: PROXY_PORT, IC_START_PATH: `/canvas/${PROJECT_ID}` }), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let buffer = "", stderr = "";
    const waiters = new Map();
    child.stderr.on("data", (c) => { stderr += String(c).slice(0, 2000); });
    child.stdout.on("data", (chunk) => {
        buffer += String(chunk);
        let nl;
        while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1);
            if (!line) continue;
            try { const msg = JSON.parse(line); if (msg.id !== undefined && waiters.has(msg.id)) { waiters.get(msg.id)(msg); waiters.delete(msg.id); } } catch { /* non-protocol */ }
        }
    });
    const request = (id, method, params) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`MCP ${method} timeout; stderr=${stderr.slice(0, 300)}`)), 45000);
        waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params: {} })}\n`);
    return { child, request, notify, stderr: () => stderr };
}
async function initialize(client, label) {
    const init = await client.request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: `cold-${label}`, version: "1.0.0" } });
    assert.ok(init.result?.serverInfo?.name && init.result?.capabilities?.tools, `initialize failed: ${JSON.stringify(init).slice(0, 300)}`);
    client.notify("notifications/initialized");
    const list = await client.request(2, "tools/list", {});
    const names = (list.result?.tools || []).map((t) => t.name);
    assert.ok(names.includes("canvas_get_state") && names.includes("canvas_create_text_node"));
    return { init, names };
}
function toolText(resp) {
    if (resp.error) throw new Error(JSON.stringify(resp.error).slice(0, 240));
    if (!resp.result || resp.result.isError) throw new Error(JSON.stringify(resp.result).slice(0, 240));
    return (resp.result.content || []).map((p) => p.text || "").join("\n");
}
function killTree(pid) { if (pid) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10000 }); }

test("cold --mcp (desktop NOT running): two concurrent launchers auto-start exactly one hidden desktop; initialize/get_state/create_text_node persist", { timeout: 130000 }, async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    fs.mkdirSync(ROOT, { recursive: true });
    const { DesktopDataService } = require(path.join(DESKTOP, "dist/data/data-service.js"));
    const fakeSecrets = { async encrypt(s) { return Buffer.from(s, "utf8").toString("base64"); }, async decrypt(s) { return Buffer.from(s, "base64").toString("utf8"); } };
    const svc = new DesktopDataService({ root: ROOT, dataRoot: path.join(ROOT, "data"), secrets: fakeSecrets });
    await svc.init();
    await svc.commitProject({ projectId: PROJECT_ID, baseRevision: 0, requestId: "coldfixture0001", project: { id: PROJECT_ID, title: "冷启动验证画布", createdAt: "2026-12-27T00:00:00.000Z", updatedAt: "2026-12-27T00:00:00.000Z", nodes: [], connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines", showImageInfo: false, viewport: { x: 0, y: 0, k: 1 } } });
    await svc.shutdown();
    const clients = [];
    let passed = false;
    try {
        const c1 = startLauncher(); clients.push(c1);
        const c2 = startLauncher(); clients.push(c2);
        const [a1, a2] = await Promise.all([initialize(c1, "a"), initialize(c2, "b")]);
        let state = null;
        for (let i = 0; i < 90; i += 1) {
            try {
                const resp = await c1.request(100 + i, "tools/call", { name: "canvas_get_state", arguments: {} });
                const parsed = JSON.parse(toolText(resp));
                if (parsed.hasCanvas && parsed.projectId === PROJECT_ID) { state = parsed; break; }
            } catch { /* UI may not have connected yet */ }
            await delay(300);
        }
        assert.ok(state, "auto-started hidden desktop must connect the requested project canvas to MCP");
        const created = JSON.parse(toolText(await c2.request(300, "tools/call", { name: "canvas_create_text_node", arguments: { text: MARKER, title: "冷启动节点", x: 180, y: 160 } })));
        const docPath = path.join(ROOT, "data", "canvases", PROJECT_ID, "doc.json");
        let doc = null;
        for (let i = 0; i < 80; i += 1) {
            const parsed = JSON.parse(fs.readFileSync(docPath, "utf8"));
            if (JSON.stringify(parsed.project.nodes).includes(MARKER)) { doc = parsed; break; }
            await delay(200);
        }
        assert.ok(doc && doc.project.nodes.length === 1, "MCP-created text node must persist in the desktop data root");
        const bg = JSON.parse(fs.readFileSync(path.join(ROOT, "runtime", "background.json"), "utf8"));
        assert.ok(Number.isInteger(bg.pid) && bg.pid > 0);
        const ps = "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'InfiniteCanvas.exe' -or $_.Name -eq 'electron.exe') -and $_.CommandLine -match '--background' -and $_.CommandLine -notmatch '--type=' } | Measure-Object | Select-Object -ExpandProperty Count";
        const count = Number(String(spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 15000 }).stdout || "").trim());
        const logText = fs.readFileSync(path.join(ROOT, "logs", "desktop.log"), "utf8");
        const evidence = { passed: true, appExe: APP_EXE || "dev electron", concurrentLaunchers: 2, backgroundMainCount: count, backgroundPid: bg.pid, serverInfo: a1.init.result.serverInfo, toolCount: a1.names.length, projectId: state.projectId, title: state.title, hasCanvas: state.hasCanvas, nodeTitle: "冷启动节点", persistedNodeCount: doc.project.nodes.length, hiddenWindowLogged: logText.includes("window.background.hidden"), mcpToolCallReturnedNode: Boolean(created) };
        assert.equal(evidence.hiddenWindowLogged, true);
        assert.ok(count === 1, `expected exactly one background main instance, got ${count}`);
        passed = true;
        fs.mkdirSync(path.join(DESKTOP, "artifacts"), { recursive: true });
        fs.writeFileSync(path.join(DESKTOP, "artifacts", APP_EXE ? "mcp-autostart-installed-evidence.json" : "mcp-autostart-evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
    } finally {
        for (const c of clients) killTree(c.child.pid);
        await delay(500);
        try { const bg = JSON.parse(fs.readFileSync(path.join(ROOT, "runtime", "background.json"), "utf8")); killTree(bg.pid); } catch { /* cold start failed before background.json */ }
        await delay(800);
    }
    assert.ok(passed);
});
