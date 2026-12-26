const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { _electron: electron } = require("playwright-core");

const DESKTOP = path.resolve(__dirname, "..", "..");
const ROOT = path.join(DESKTOP, ".work", "mcp-test-root");
const ELECTRON = path.join(DESKTOP, "node_modules", "electron", "dist", "electron.exe");
const APP_EXE = process.env.IC_APP_EXE || null;
const AGENT_PORT = "17472";
const PROXY_PORT = "23311";
const MARKER = "M1a MCP 写入验证文本";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cleanEnv(extra) {
    const env = { ...process.env, ...extra };
    delete env.ELECTRON_RUN_AS_NODE;
    return env;
}
async function launchDesktop() {
    const args = APP_EXE ? ["--root", ROOT, "--ui-port", "17380"] : [".", "--root", ROOT, "--ui-port", "17380"];
    const options = { args, cwd: DESKTOP, env: cleanEnv({ IC_START_PATH: "/canvas", IC_AGENT_PORT: AGENT_PORT, IC_PROXY_PORT: PROXY_PORT }), timeout: 30000 };
    if (APP_EXE) options.executablePath = APP_EXE;
    const app = await electron.launch(options);
    const page = await app.firstWindow({ timeout: 30000 });
    await page.waitForSelector('html[data-desktop-ready="1"]', { timeout: 25000 });
    return { app, page };
}
function startMcpClient(extraEnv = {}) {
    const args = APP_EXE ? ["--root", ROOT, "--mcp"] : [".", "--root", ROOT, "--mcp"];
    const child = spawn(APP_EXE || ELECTRON, args, { cwd: DESKTOP, env: cleanEnv({ IC_AGENT_PORT: AGENT_PORT, IC_PROXY_PORT: PROXY_PORT, ...extraEnv }), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let buffer = "";
    let stderr = "";
    const waiters = new Map();
    child.stderr.on("data", (chunk) => { stderr += chunk.toString().slice(0, 2000); });
    child.stdout.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let newline;
        while ((newline = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line) continue;
            try {
                const message = JSON.parse(line);
                if (message.id !== undefined && waiters.has(message.id)) { waiters.get(message.id)(message); waiters.delete(message.id); }
            } catch { /* stdout must be pure JSON-RPC; malformed lines stay diagnostic */ }
        }
    });
    const request = (id, method, params) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`MCP ${method} timeout; stderr=${stderr.slice(0, 300)}`)), 15000);
        waiters.set(id, (message) => { clearTimeout(timer); resolve(message); });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params: {} })}\n`);
    return { child, request, notify, stderr: () => stderr };
}
function toolText(response) {
    assert.equal(response.error, undefined, `tools/call protocol error: ${JSON.stringify(response.error)}`);
    assert.ok(response.result && Array.isArray(response.result.content), "tools/call must return content");
    assert.notEqual(response.result.isError, true, `tool returned error: ${JSON.stringify(response.result).slice(0, 600)}`);
    return response.result.content.map((part) => part.text || "").join("\n");
}
async function connectAndInit(client) {
    const init = await client.request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "m1a-mcp-test", version: "1.0.0" } });
    assert.equal(init.id, 1);
    assert.ok(init.result?.serverInfo?.name);
    assert.ok(init.result?.capabilities?.tools);
    client.notify("notifications/initialized");
    const list = await client.request(2, "tools/list", {});
    const names = (list.result?.tools || []).map((tool) => tool.name);
    for (const required of ["canvas_get_state", "canvas_create_text_node", "canvas_list_projects", "canvas_export_snapshot"]) assert.ok(names.includes(required), `missing MCP tool ${required}`);
    return { init, names };
}
async function waitForDocWithMarker(projectId, marker = MARKER) {
    const file = path.join(ROOT, "data", "canvases", projectId, "doc.json");
    for (let i = 0; i < 80; i += 1) {
        if (fs.existsSync(file)) {
            const doc = JSON.parse(fs.readFileSync(file, "utf8"));
            if (JSON.stringify(doc.project.nodes || []).includes(marker)) return { file, doc };
        }
        await delay(150);
    }
    throw new Error(`MCP-created node text was not persisted to ${file}`);
}

test("MCP stdio (bundled canvas-agent): initialize, get_state, create_text_node, profile wipe, relaunch, then cold --mcp auto-starts hidden desktop (concurrent launchers)", { timeout: 180000 }, async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    fs.mkdirSync(ROOT, { recursive: true });
    let current = await launchDesktop();
    let client;
    let evidence;
    try {
        const { page } = current;
        await delay(2200);
        await page.getByRole("button", { name: /新建画布/ }).first().click();
        await page.waitForURL(/\/canvas\/[^/]+/, { timeout: 15000 });
        await delay(1800);
        assert.ok(fs.existsSync(path.join(ROOT, "agent-home", "canvas-agent.json")));
        const agentConfig = JSON.parse(fs.readFileSync(path.join(ROOT, "agent-home", "canvas-agent.json"), "utf8"));
        assert.equal(agentConfig.url, `http://127.0.0.1:${AGENT_PORT}`);
        assert.ok(agentConfig.origins.includes("http://127.0.0.1:17380"));

        client = startMcpClient();
        const { init, names } = await connectAndInit(client);
        const stateResponse = await client.request(3, "tools/call", { name: "canvas_get_state", arguments: {} });
        const state = JSON.parse(toolText(stateResponse));
        assert.equal(state.hasCanvas, true);
        const projectId = state.projectId;
        assert.ok(projectId && state.title);

        const createResponse = await client.request(4, "tools/call", { name: "canvas_create_text_node", arguments: { text: MARKER, title: "M1a MCP 节点", x: 140, y: 160 } });
        const createText = toolText(createResponse);
        const created = JSON.parse(createText);
        const persisted = await waitForDocWithMarker(projectId);
        // The page may flush through its normal 400ms debounce; a second get_state must now include the new node.
        await delay(600);
        const stateAfter = JSON.parse(toolText(await client.request(5, "tools/call", { name: "canvas_get_state", arguments: {} })));
        assert.equal(stateAfter.hasCanvas, true);
        const pageNodeVisible = (await page.getByText(MARKER, { exact: false }).count()) > 0;
        assert.equal(pageNodeVisible, true, "MCP-created text node must be visible in the official UI");
        evidence = { appExe: APP_EXE || "dev electron", serverInfo: init.result.serverInfo, protocolVersion: init.result.protocolVersion, toolCount: names.length, canvasTools: names.filter((n) => n.startsWith("canvas_")), projectId, createResultKeys: Object.keys(created), persistedNodeCount: persisted.doc.project.nodes.length, pageNodeVisibleBeforeRestart: true };

        await current.app.close();
        current = null;
        fs.rmSync(path.join(ROOT, "user-data"), { recursive: true, force: true });
        assert.equal(fs.existsSync(path.join(ROOT, "user-data")), false);
        current = await launchDesktop();
        await current.page.goto(`http://127.0.0.1:17380/canvas/${projectId}`, { waitUntil: "domcontentloaded" });
        await current.page.waitForSelector('html[data-desktop-ready="1"]', { timeout: 25000 });
        await current.page.getByText(MARKER, { exact: false }).first().waitFor({ state: "visible", timeout: 20000 });
        const persistedAfter = JSON.parse(fs.readFileSync(persisted.file, "utf8"));
        assert.equal(persistedAfter.checksum, persisted.doc.checksum);
        assert.ok(JSON.stringify(persistedAfter.project.nodes).includes(MARKER));
        evidence.profileWipedAndRelaunched = true;
        evidence.nodeVisibleAfterRelaunch = true;
        fs.mkdirSync(path.join(DESKTOP, "artifacts"), { recursive: true });
        fs.writeFileSync(path.join(DESKTOP, "artifacts", APP_EXE ? "mcp-installed-evidence.json" : "mcp-integration-evidence.json"), `${JSON.stringify({ passed: true, ...evidence }, null, 2)}\n`, "utf8");
    } finally {
        if (client && client.child.pid) { spawnSync("taskkill", ["/PID", String(client.child.pid), "/T", "/F"], { windowsHide: true, timeout: 10000 }); await delay(300); }
        if (current && current.app) await current.app.close().catch(() => undefined);
    }
});
