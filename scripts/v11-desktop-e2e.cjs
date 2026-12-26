#!/usr/bin/env node
/** Electron shell with active local-v11 candidate: real window UI + DSH-compatible `electron . --root <root> --mcp` routing. */
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const DESKTOP = path.resolve(__dirname, "..");
const { _electron: electron, chromium } = require(path.join(DESKTOP, "node_modules", "playwright-core"));
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const ROOT = path.resolve(arg("--root", path.join(DESKTOP, ".work", "v11-desktop-root")));
const PORT = Number(arg("--port", "17401"));
const OUT = arg("--out", path.join(DESKTOP, "artifacts", "v11-desktop-e2e.json"));
const TEXT = arg("--text", process.env.V11_DESKTOP_PROBE_TEXT || `DESKTOP-MCP-${Date.now()}`);
const report = { startedAt: new Date().toISOString(), root: ROOT, port: PORT, text: TEXT, checks: {}, errors: { pageErrors: [], consoleErrors: [], badResponses: [], external: [] } };
const rpc = { id: 0 };
const titles = ["无限画布 1", "梅川路第二集", "梅川路第三场", "动漫尝试", "梅川路第三集", "抖音视频复制", "梅川路第四集", "梅川路第五集（文档重建）", "梅川路第六集（10-04 快照）", "梅川路第一集（文档重建）", "梅川路资产总库（本地文件）", "问月2"];
function cleanEnv(extra = {}) { const e = { ...process.env, ...extra }; delete e.ELECTRON_RUN_AS_NODE; return e; }
async function healthy() { try { const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(700) }); return r.ok; } catch { return false; } }
async function main() {
    const app = await electron.launch({ args: [".", "--root", ROOT, "--ui-port", String(PORT)], cwd: DESKTOP, env: cleanEnv({ IC_START_PATH: "/canvas", IC_V11_PORT: String(PORT) }), timeout: 45000 });
    const page = await app.firstWindow({ timeout: 45000 });
    page.on("pageerror", (e) => report.errors.pageErrors.push(e.message.slice(0, 220)));
    page.on("console", (m) => { if (m.type() === "error") report.errors.consoleErrors.push(m.text().slice(0, 220)); });
    page.on("response", (r) => { if (r.status() >= 400) report.errors.badResponses.push({ status: r.status(), url: r.url().slice(0, 160) }); });
    page.on("request", (r) => { const u = new URL(r.url()); if (!["127.0.0.1", "localhost"].includes(u.hostname) && !["data:", "blob:"].includes(u.protocol)) report.errors.external.push(r.url()); });
    await page.waitForTimeout(7500);
    let desktopToken = ""; try { desktopToken = JSON.parse(fs.readFileSync(path.join(ROOT, "runtime", "v11-session.json"), "utf8")).token || ""; } catch { /* checked below */ }
    const tokenHeaders = desktopToken ? { "x-desktop-token": desktopToken } : {};
    const authNo = await fetch(`http://127.0.0.1:${PORT}/api/storage/projects`).catch(() => null); const authWrong = await fetch(`http://127.0.0.1:${PORT}/api/storage/projects`, { headers: { "x-desktop-token": "wrong" } }).catch(() => null); const authOk = await fetch(`http://127.0.0.1:${PORT}/api/storage/projects`, { headers: tokenHeaders }).catch(() => null); const authOrigin = await fetch(`http://127.0.0.1:${PORT}/api/storage/projects`, { headers: { ...tokenHeaders, origin: "http://evil.example" } }).catch(() => null); const mcpNo = await fetch(`http://127.0.0.1:${PORT}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => null);
    report.auth = { noToken: authNo?.status, wrongToken: authWrong?.status, rightToken: authOk?.status, wrongOrigin: authOrigin?.status, mcpNoToken: mcpNo?.status, sessionTokenLength: desktopToken.length };
    report.checks.desktopTokenEnforcement = report.auth.noToken === 401 && report.auth.wrongToken === 403 && report.auth.rightToken === 200 && report.auth.wrongOrigin === 403 && report.auth.mcpNoToken === 401;
    report.checks.tokenNotInRendererDom = desktopToken.length >= 32 && !(await page.content()).includes(desktopToken);
    report.shell = { url: page.url(), title: await page.title(), userAgent: (await page.evaluate(() => navigator.userAgent)).slice(0, 140) };
    let text = await page.evaluate(() => document.body.innerText);
    report.listVisible = titles.filter((t) => text.includes(t)).length;
    report.checks.shellLoadsLocalV11Ui = page.url().startsWith(`http://127.0.0.1:${PORT}/`) && report.shell.title.includes("本地工作台") && report.listVisible === 12;
    await page.screenshot({ path: path.join(DESKTOP, "artifacts", "v11-desktop-list.png") });
    await page.getByText("梅川路第二集", { exact: false }).first().click();
    await page.waitForTimeout(8500);
    report.media = await page.evaluate(() => ({ imgs: [...document.querySelectorAll("img")].length, loaded: [...document.querySelectorAll("img")].filter((i) => i.complete && i.naturalWidth > 0).length, blob: [...document.querySelectorAll("img")].filter((i) => i.src.startsWith("blob:")).length, hasTitle: document.body.innerText.includes("梅川路第二集") }));
    report.checks.mediaVisibleInElectron = report.media.hasTitle && report.media.loaded > 0;
    await page.screenshot({ path: path.join(DESKTOP, "artifacts", "v11-desktop-editor.png") });
    // DSH compatibility: same exe + --mcp, no config changes, routed by active local-v11 manifest to stdio->/mcp bridge.
    await page.goto(`http://127.0.0.1:${PORT}/canvas`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    await page.getByText("无限画布 1", { exact: true }).first().click();
    await page.waitForTimeout(5000);
    report.projectId = new URL(page.url()).pathname.split("/").pop();
    const exe = path.join(DESKTOP, "node_modules", "electron", "dist", "electron.exe");
    const mcp = spawn(exe, [".", "--root", ROOT, "--mcp"], { cwd: DESKTOP, env: cleanEnv({ IC_V11_PORT: String(PORT) }), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let buf = "", errText = ""; mcp.stderr.on("data", (c) => { errText += c.toString(); if (errText.length > 6000) errText = errText.slice(-6000); });
    const pending = new Map(); mcp.stdout.setEncoding("utf8"); mcp.stdout.on("data", (chunk) => { buf += chunk; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; let msg; try { msg = JSON.parse(line); } catch { report.errors.badMcpStdout = (report.errors.badMcpStdout || []).concat(line.slice(0, 160)).slice(0, 3); continue; } if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } } });
    const send = (method, params) => new Promise((resolve, reject) => { const id = ++rpc.id; const t = setTimeout(() => reject(new Error("mcp timeout " + method)), 30000); pending.set(id, (m) => { clearTimeout(t); resolve(m); }); mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }) + "\n"); });
    const notify = (method) => mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
    const init = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "dsh-v11-desktop-test", version: "1" } }); notify("notifications/initialized");
    const tools = await send("tools/list", {});
    report.mcp = { serverInfo: init.result?.serverInfo, toolCount: tools.result?.tools?.length, names: (tools.result?.tools || []).map((t) => t.name).slice(0, 16) };
    const stateBefore = await send("tools/call", { name: "canvas_get_state", arguments: { projectId: report.projectId } }); let before = null; try { before = JSON.parse((stateBefore.result?.content || []).map((c) => c.text || "").join("\n")); } catch { /* */ }
    report.beforeNodeCount = before?.nodeCount;
    const prefs = await (await fetch(`http://127.0.0.1:${PORT}/api/storage/preferences/${encodeURIComponent(report.projectId)}`, { headers: tokenHeaders })).json(); const v = prefs?.value?.viewport || { x: 0, y: 0, k: 1 };
    const x = Math.round((900 - v.x) / (v.k || 1) - 190), y = Math.round((900 - v.y) / (v.k || 1) + 160);
    const created = await send("tools/call", { name: "canvas_create_text_nodes", arguments: { projectId: report.projectId, items: [{ text: TEXT, title: "DSH→--mcp→v1.1 实测", x, y, width: 400, height: 150 }] } });
    let cn = null; try { cn = JSON.parse((created.result?.content || []).map((c) => c.text || "").join("\n")); } catch { /* */ }
    report.created = { isError: Boolean(created.result?.isError), createdNodeIds: cn?.createdNodeIds };
    await page.waitForTimeout(2500);
    report.uiShowsMcpText = await page.evaluate((marker) => document.body.innerText.includes(marker), TEXT);
    const after = await send("tools/call", { name: "canvas_get_state", arguments: { projectId: report.projectId } }); let pa = null; try { pa = JSON.parse((after.result?.content || []).map((c) => c.text || "").join("\n")); } catch { /* */ }
    report.afterNodeCount = pa?.nodeCount; report.afterHasText = JSON.stringify(pa || {}).includes(TEXT);
    await page.screenshot({ path: path.join(DESKTOP, "artifacts", "v11-desktop-mcp.png") });
    mcp.stdin.end(); const exitCode = await new Promise((resolve) => { const t = setTimeout(() => { try { mcp.kill(); } catch { /* */ } resolve(-1); }, 12000); mcp.once("exit", (code) => { clearTimeout(t); resolve(code); }); });
    report.mcpExit = exitCode; report.mcpStderrTail = errText.slice(-500);
    report.checks.dshStyleMcpInitialize = init.result?.serverInfo?.name === "infinite-canvas" && report.mcp.toolCount >= 13;
    report.checks.mcpGetStateViaDesktopExe = before?.projectId === report.projectId;
    report.checks.mcpCreateNodeViaDesktopExe = report.created.isError === false && Array.isArray(report.created.createdNodeIds) && report.created.createdNodeIds.length === 1;
    report.checks.mcpNodeVisibleInElectronUi = report.uiShowsMcpText === true && report.afterHasText === true && report.afterNodeCount === (report.beforeNodeCount || 0) + 1;
    report.checks.mcpStdoutCleanJsonLines = !report.errors.badMcpStdout;
    report.checks.mcpProcessExits = exitCode === 0;
    report.checks.zeroWindowErrors = report.errors.pageErrors.length === 0 && report.errors.consoleErrors.length === 0 && report.errors.badResponses.length === 0 && report.errors.external.length === 0;
    try { const logs = fs.readdirSync(path.join(ROOT, "logs")).map((f) => fs.readFileSync(path.join(ROOT, "logs", f), "utf8")).join("\n"); report.checks.tokenNotInLogs = desktopToken.length >= 32 && !logs.includes(desktopToken); } catch { report.checks.tokenNotInLogs = false; }
    await app.close().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 1200)); report.serverStoppedAfterWindowClose = !(await healthy());
    report.checks.serverStopsWithApp = report.serverStoppedAfterWindowClose;
}
main().catch((e) => { report.errors.fatal = String(e.stack || e).slice(0, 700); report.passed = false; }).finally(() => { report.passed = Object.values(report.checks).every(Boolean); report.finishedAt = new Date().toISOString(); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify(report, null, 2)); process.exit(report.passed ? 0 : 1); });
