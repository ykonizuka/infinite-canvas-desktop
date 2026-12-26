#!/usr/bin/env node
/** DSH-like stdio client -> scripts/v11-mcp-bridge.cjs -> v1.1 /mcp -> live v1.1 UI. */
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const DESKTOP = path.resolve(__dirname, "..");
const { chromium } = require(path.join(DESKTOP, "node_modules", "playwright-core"));
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const SERVER = arg("--server", "http://127.0.0.1:17891").replace(/\/+$/, "");
const SEED = arg("--seed", path.join(DESKTOP, ".work", "v11-browser-seed.json"));
const OUT = arg("--out", path.join(DESKTOP, "artifacts", "v11-stdio-bridge-evidence.json"));
const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => fs.existsSync(p));
const TEXT = arg("--text", process.env.V11_BRIDGE_PROBE_TEXT || `BRIDGE-MCP-${Date.now()}`);
const report = { startedAt: new Date().toISOString(), server: SERVER, text: TEXT, checks: {}, errors: {} };
const rpc = { id: 0 };
async function main() {
    const seed = JSON.parse(fs.readFileSync(SEED, "utf8")); const browser = await chromium.launch({ executablePath: EDGE, headless: true }); const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    await ctx.addInitScript((entries) => { try { for (const [k, v] of entries) localStorage.setItem(k, v); } catch { /* pre-origin */ } }, Object.entries(seed));
    const page = await ctx.newPage(); const errs = []; page.on("pageerror", (e) => errs.push(e.message.slice(0, 200))); page.on("console", (m) => { if (m.type() === "error") errs.push(m.text().slice(0, 200)); });
    await page.goto(SERVER + "/canvas", { waitUntil: "domcontentloaded" }); await page.waitForTimeout(3000); await page.getByText("无限画布 1", { exact: true }).first().click(); await page.waitForTimeout(5500);
    report.projectId = new URL(page.url()).pathname.split("/").pop();
    const bridge = spawn(process.execPath, [path.join(DESKTOP, "scripts", "v11-mcp-bridge.cjs"), "--url", SERVER + "/mcp"], { cwd: DESKTOP, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let buf = ""; const pending = new Map(); bridge.stdout.setEncoding("utf8"); bridge.stdout.on("data", (chunk) => { buf += chunk; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; let msg; try { msg = JSON.parse(line); } catch { report.errors.badStdout = String(line).slice(0, 120); continue; } if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } } });
    let stderr = ""; bridge.stderr.on("data", (c) => { stderr += c.toString(); if (stderr.length > 4000) stderr = stderr.slice(-4000); });
    const send = (method, params) => new Promise((resolve, reject) => { const id = ++rpc.id; const timer = setTimeout(() => reject(new Error("bridge response timeout: " + method)), 25000); pending.set(id, (m) => { clearTimeout(timer); resolve(m); }); bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }) + "\n"); });
    const notify = (method) => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
    const init = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "dsh-v11-bridge-test", version: "1" } }); notify("notifications/initialized");
    const tools = await send("tools/list", {});
    report.serverInfo = init.result?.serverInfo; report.toolNames = (tools.result?.tools || []).map((t) => t.name);
    const stateBefore = await send("tools/call", { name: "canvas_get_state", arguments: { projectId: report.projectId } });
    const stateText = (stateBefore.result?.content || []).map((c) => c.text || "").join("\n"); let parsedBefore = null; try { parsedBefore = JSON.parse(stateText); } catch { /* recorded below */ }
    report.beforeNodeCount = parsedBefore?.nodeCount;
    const prefs = await (await fetch(`${SERVER}/api/storage/preferences/${encodeURIComponent(report.projectId)}`)).json(); const v = prefs?.value?.viewport || { x: 0, y: 0, k: 1 };
    const x = Math.round((900 - v.x) / (v.k || 1) - 190), y = Math.round((900 - v.y) / (v.k || 1) + 160);
    const created = await send("tools/call", { name: "canvas_create_text_nodes", arguments: { projectId: report.projectId, items: [{ text: TEXT, title: "stdio→HTTP MCP 实测", x, y, width: 380, height: 150 }] } });
    report.created = { isError: Boolean(created.result?.isError), createdNodeIds: (() => { try { return JSON.parse(created.result?.content?.[0]?.text || "{}").createdNodeIds; } catch { return null; } })() };
    await page.waitForTimeout(2500);
    report.uiShowsBridgeText = await page.evaluate((marker) => document.body.innerText.includes(marker), TEXT);
    const after = await send("tools/call", { name: "canvas_get_state", arguments: { projectId: report.projectId } }); let parsedAfter = null; try { parsedAfter = JSON.parse((after.result?.content || []).map((c) => c.text || "").join("\n")); } catch { /* */ }
    report.afterNodeCount = parsedAfter?.nodeCount; report.afterHasText = JSON.stringify(parsedAfter || {}).includes(TEXT);
    report.checks.initializeOverStdio = init.result?.serverInfo?.name === "infinite-canvas";
    report.checks.toolsListOverStdio = Array.isArray(report.toolNames) && report.toolNames.includes("canvas_get_state");
    report.checks.getStateConnected = parsedBefore?.projectId === report.projectId;
    report.checks.createNodeViaBridge = report.created.isError === false && Array.isArray(report.created.createdNodeIds) && report.created.createdNodeIds.length === 1;
    report.checks.uiShowsBridgeText = report.uiShowsBridgeText === true;
    report.checks.getStateSeesNewNode = report.afterHasText === true && report.afterNodeCount === (report.beforeNodeCount || 0) + 1;
    report.checks.cleanStdout = !report.errors.badStdout; report.checks.zeroUiErrors = errs.length === 0 && errs.join("").indexOf("404") < 0; report.uiErrors = errs.slice(0, 4);
    await page.screenshot({ path: path.join(DESKTOP, "artifacts", "v11-stdio-bridge.png") });
    bridge.stdin.end(); await new Promise((r) => bridge.once("exit", r)); report.bridgeExit = bridge.exitCode; report.checks.bridgeExitsCleanly = bridge.exitCode === 0;
    report.passed = Object.values(report.checks).every(Boolean); await browser.close();
}
main().catch((e) => { report.errors.fatal = String(e.stack || e).slice(0, 500); report.passed = false; }).finally(() => { report.finishedAt = new Date().toISOString(); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify(report, null, 2)); process.exit(report.passed ? 0 : 1); });
