#!/usr/bin/env node
/** Candidate-core smoke validator. Uses a disposable root (data docs copied, blobs read-only junction); never edits the real root. */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { _electron: electron } = require("playwright-core");
const args = process.argv.slice(2);
function arg(name, fallback) { const i = args.indexOf(name); if (i >= 0) return args[i + 1]; return fallback; }
const ROOT = path.resolve(arg("--root", ""));
const CANDIDATE = path.resolve(arg("--candidate", ""));
const OUT = path.resolve(arg("--out", path.join(ROOT, "updates", "smoke.json")));
const VERSION = arg("--version", "");
const COMMIT = arg("--commit", "");
const WORKSPACE = process.env.IC_UPDATE_WORKSPACE || path.resolve(__dirname, "..");
let APP_EXE = process.env.IC_UPDATE_APP_EXE || process.execPath;
let IS_DEV_ELECTRON = path.basename(APP_EXE).toLowerCase().includes("electron");
if (path.basename(APP_EXE).toLowerCase() === "node.exe" || path.basename(APP_EXE).toLowerCase() === "node") {
    APP_EXE = path.join(WORKSPACE, "node_modules", "electron", "dist", "electron.exe");
    IS_DEV_ELECTRON = true;
}
const SMOKE_ROOT = path.join(os.tmpdir(), `infinite-canvas-update-smoke-${process.pid}`);
const AGENT_PORT = "17479", PROXY_PORT = "23319", UI_PORT = "17382";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function cleanEnv(extra) { const e = { ...process.env, ...extra }; delete e.ELECTRON_RUN_AS_NODE; return e; }
function killTree(pid) { if (pid) require("node:child_process").spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 8000 }); }
function mcpClient() {
    const appArgs = IS_DEV_ELECTRON ? [WORKSPACE, "--root", SMOKE_ROOT, "--ui-port", UI_PORT, "--mcp"] : ["--root", SMOKE_ROOT, "--ui-port", UI_PORT, "--mcp"];
    const child = spawn(APP_EXE, appArgs, { cwd: WORKSPACE, env: cleanEnv({ IC_AGENT_PORT: AGENT_PORT, IC_PROXY_PORT: PROXY_PORT, IC_CORE_CANDIDATE_DIR: CANDIDATE }), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let buffer = ""; const waiters = new Map();
    child.stdout.on("data", (chunk) => { buffer += String(chunk); let nl; while ((nl = buffer.indexOf("\n")) >= 0) { const line = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1); if (!line) continue; try { const msg = JSON.parse(line); if (msg.id !== undefined && waiters.has(msg.id)) { waiters.get(msg.id)(msg); waiters.delete(msg.id); } } catch { /* ignore */ } } });
    const request = (id, method, params) => new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error(`smoke MCP ${method} timeout`)), 20000); waiters.set(id, (msg) => { clearTimeout(t); resolve(msg); }); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
    return { child, request, notify: (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params: {} })}\n`) };
}
(async () => {
    const evidence = { version: VERSION, commit: COMMIT, candidate: CANDIDATE, smokeRoot: SMOKE_ROOT, passed: false, errors: [], checks: {} };
    let app, mcp;
    try {
        if (!ROOT || !CANDIDATE || !fs.existsSync(path.join(CANDIDATE, "dist", "index.html"))) throw new Error("smoke arguments/candidate missing");
        fs.rmSync(SMOKE_ROOT, { recursive: true, force: true });
        const realData = path.join(ROOT, "data"), smokeData = path.join(SMOKE_ROOT, "data");
        fs.cpSync(realData, smokeData, { recursive: true, filter: (src) => path.basename(src) !== "blobs" });
        if (fs.existsSync(path.join(realData, "blobs"))) fs.symlinkSync(path.join(realData, "blobs"), path.join(smokeData, "blobs"), "junction");
        const realAgent = path.join(ROOT, "agent-home", "canvas-agent.json");
        if (fs.existsSync(realAgent)) {
            const agent = JSON.parse(fs.readFileSync(realAgent, "utf8"));
            agent.url = `http://127.0.0.1:${AGENT_PORT}`; agent.origins = [...new Set([...(agent.origins || []), `http://127.0.0.1:${UI_PORT}`, `http://localhost:${UI_PORT}`])];
            fs.mkdirSync(path.join(SMOKE_ROOT, "agent-home"), { recursive: true });
            fs.writeFileSync(path.join(SMOKE_ROOT, "agent-home", "canvas-agent.json"), JSON.stringify(agent, null, 2), "utf8");
        }
        const index = JSON.parse(fs.readFileSync(path.join(realData, "canvases", "index.json"), "utf8"));
        const expected = index.projects.map((p) => ({ id: p.id, title: p.title }));
        const env = cleanEnv({ IC_START_PATH: "/canvas", IC_AGENT_PORT: AGENT_PORT, IC_PROXY_PORT: PROXY_PORT, IC_CORE_CANDIDATE_DIR: CANDIDATE });
        const launchArgs = IS_DEV_ELECTRON ? [".", "--root", SMOKE_ROOT, "--ui-port", UI_PORT] : ["--root", SMOKE_ROOT, "--ui-port", UI_PORT];
        app = await electron.launch({ ...(IS_DEV_ELECTRON ? {} : { executablePath: APP_EXE }), args: launchArgs, cwd: WORKSPACE, env, timeout: 30000 });
        const page = await app.firstWindow({ timeout: 30000 });
        const pageErrors = []; page.on("pageerror", (e) => pageErrors.push(e.message.slice(0, 200)));
        await page.waitForFunction(() => document.body.innerText.trim().length > 20, null, { timeout: 30000 });
        await delay(2500);
        const listText = await page.evaluate(() => document.body.innerText);
        const visible = expected.filter((p) => listText.includes(p.title));
        evidence.checks.allCanvasTitlesVisible = expected.length > 0 && visible.length === expected.length;
        evidence.checks.canvasCount = { expected: expected.length, visible: visible.length };
        const opened = expected.find((p) => p.id === index.projects[0].id) || expected[0];
        if (!opened) throw new Error("no canvas available for open smoke");
        await page.getByText(opened.title, { exact: false }).first().click();
        await page.waitForURL((url) => url.pathname.startsWith(`/canvas/`), { timeout: 20000 });
        await delay(3500);
        const editorText = await page.evaluate(() => document.body.innerText);
        evidence.checks.editorOpened = editorText.includes(opened.title);
        mcp = mcpClient();
        const init = await mcp.request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "update-smoke", version: "1" } });
        if (!init.result?.serverInfo?.name) throw new Error("MCP initialize failed");
        mcp.notify("notifications/initialized");
        let state = null, lastMcp = null;
        for (let i = 0; i < 40; i += 1) {
            try {
                const resp = await mcp.request(10 + i, "tools/call", { name: "canvas_get_state", arguments: {} });
                if (!resp.error && !resp.result?.isError) { const parsed = JSON.parse((resp.result?.content || []).map((p) => p.text || "").join("\n")); lastMcp = parsed; if (parsed.hasCanvas && parsed.projectId === opened.id) { state = parsed; break; } }
                else lastMcp = resp.error || resp.result;
            } catch (e) { lastMcp = String(e); /* retry until connected */ }
            await delay(350);
        }
        evidence.checks.mcpGetState = Boolean(state?.hasCanvas);
        if (!state) {
            evidence.mcpDebug = { lastMcp };
            try { evidence.mcpDebug.agentLogTail = fs.readFileSync(path.join(SMOKE_ROOT, "logs", "canvas-agent.log"), "utf8").slice(-1800); } catch { /* optional */ }
        }
        evidence.checks.noPageErrors = pageErrors.length === 0;
        evidence.errors = pageErrors;
        await page.screenshot({ path: OUT.replace(/\.json$/, ".png") }).catch(() => undefined);
        evidence.passed = Object.values(evidence.checks).filter((v) => typeof v === "boolean").every(Boolean);
    } catch (error) {
        evidence.errors.push(error instanceof Error ? error.message : String(error));
    } finally {
        if (mcp?.child?.pid) { killTree(mcp.child.pid); await delay(300); }
        if (app) await app.close().catch(() => undefined);
        await delay(500);
        try { fs.unlinkSync(path.join(SMOKE_ROOT, "data", "blobs")); } catch { /* no junction */ }
        for (let i = 0; i < 5; i += 1) { try { fs.rmSync(SMOKE_ROOT, { recursive: true, force: true }); break; } catch { await delay(400); } }
    }
    fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(evidence, null, 2) + "\n");
    console.log(JSON.stringify(evidence));
    process.exit(evidence.passed ? 0 : 1);
})();
