#!/usr/bin/env node
/**
 * Candidate smoke for the v1.1 local-mode core. Runs the real desktop window + DSH-style --mcp against a DISPOSABLE copy
 * of <root>/data-v11 (old data and the live data-v11 are never modified). Emits --out JSON and exits 0 only when all checks pass.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const WORKSPACE = path.resolve(__dirname, "..");
const { _electron: electron } = require(path.join(WORKSPACE, "node_modules", "playwright-core"));
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const ROOT = path.resolve(arg("--root", "")); const CAND = path.resolve(arg("--candidate", "")); const VERSION = arg("--version", ""); const COMMIT = arg("--commit", ""); const OUT = path.resolve(arg("--out", path.join(WORKSPACE, "artifacts", "update-smoke-v11.json")));
const TEXT = `SMOKE-V11-${Date.now()}`; const PORT = Number(arg("--port", String(17520 + (process.pid % 150))));
const report = { startedAt: new Date().toISOString(), version: VERSION, commit: COMMIT, candidate: CAND, port: PORT, checks: {}, errors: { pageErrors: [], consoleErrors: [], badResponses: [], external: [], mcpBadStdout: [] } };
const titles = ["无限画布 1", "梅川路第二集", "梅川路第三场", "动漫尝试", "梅川路第三集", "抖音视频复制", "梅川路第四集", "梅川路第五集（文档重建）", "梅川路第六集（10-04 快照）", "梅川路第一集（文档重建）", "梅川路资产总库（本地文件）", "问月2"];
let smokeRoot = "";
function cleanEnv(extra = {}) { const e = { ...process.env, ...extra, IC_CORE_CANDIDATE_DIR: CAND, IC_V11_PORT: String(PORT) }; delete e.ELECTRON_RUN_AS_NODE; return e; }
async function healthy() { try { const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(700) }); return r.ok; } catch { return false; } }
async function main() {
    if (!ROOT || !fs.existsSync(path.join(ROOT, "data-v11"))) throw new Error("missing source data-v11 for v1.1 smoke");
    if (!fs.existsSync(path.join(CAND, "core.json")) || !fs.existsSync(path.join(CAND, "cli", "dist", "index.js")) || !fs.existsSync(path.join(CAND, "cli", "dist", "ui", "index.html"))) throw new Error("candidate core is incomplete");
    smokeRoot = path.join(os.tmpdir(), `infinite-canvas-v11-smoke-${process.pid}-${Date.now().toString(36)}`); fs.mkdirSync(path.join(smokeRoot, "runtime"), { recursive: true });
    fs.cpSync(path.join(ROOT, "data-v11"), path.join(smokeRoot, "data-v11"), { recursive: true });
    const bs = path.join(ROOT, "runtime", "v11-bootstrap.json"); if (fs.existsSync(bs)) fs.copyFileSync(bs, path.join(smokeRoot, "runtime", "v11-bootstrap.json"));
    const probe = process.env.IC_UPDATE_APP_EXE || process.execPath; const base = path.basename(probe).toLowerCase(); const dev = base === "node.exe" || base === "node" || base.startsWith("electron");
    const EXE = dev ? path.join(WORKSPACE, "node_modules", "electron", "dist", "electron.exe") : path.resolve(probe);
    const appArgs = [...(dev ? ["."] : []), "--root", smokeRoot, "--ui-port", String(PORT)];
    report.shellMode = dev ? "dev-electron" : "packaged-exe"; report.executable = EXE;
    const launchOpts = dev ? { args: appArgs, cwd: WORKSPACE, env: cleanEnv({ IC_START_PATH: "/canvas" }), timeout: 60000 } : { executablePath: EXE, args: appArgs, cwd: WORKSPACE, env: cleanEnv({ IC_START_PATH: "/canvas" }), timeout: 60000 };
    const app = await electron.launch(launchOpts);
    try {
        const page = await app.firstWindow({ timeout: 60000 });
        page.on("pageerror", (e) => report.errors.pageErrors.push(e.message.slice(0, 220)));
        page.on("console", (m) => { if (m.type() === "error") report.errors.consoleErrors.push(m.text().slice(0, 220)); });
        page.on("response", (r) => { if (r.status() >= 400) report.errors.badResponses.push({ status: r.status(), url: r.url().slice(0, 160) }); });
        page.on("request", (r) => { const u = new URL(r.url()); if (!["127.0.0.1", "localhost"].includes(u.hostname) && !["data:", "blob:"].includes(u.protocol)) report.errors.external.push(r.url()); });
        await page.waitForTimeout(8000); const text = await page.evaluate(() => document.body.innerText); report.visibleTitles = titles.filter((t) => text.includes(t)).length;
        report.checks.all12CanvasesVisible = report.visibleTitles === 12;
        await page.screenshot({ path: path.join(WORKSPACE, "artifacts", "update-smoke-v11-editor.png") }).catch(() => undefined);
        await page.getByText("梅川路第二集", { exact: false }).first().click(); await page.waitForTimeout(8500);
        report.media = await page.evaluate(() => ({ imgs: [...document.querySelectorAll("img")].length, loaded: [...document.querySelectorAll("img")].filter((i) => i.complete && i.naturalWidth > 0).length, hasTitle: document.body.innerText.includes("梅川路第二集") }));
        report.checks.mediaVisible = report.media.hasTitle && report.media.loaded > 0;
        await page.goto(`http://127.0.0.1:${PORT}/canvas`, { waitUntil: "domcontentloaded" }); await page.waitForTimeout(2800); await page.getByText("无限画布 1", { exact: true }).first().click(); await page.waitForTimeout(4800);
        report.projectId = new URL(page.url()).pathname.split("/").pop();
        const mcp = spawn(EXE, [...(dev ? ["."] : []), "--root", smokeRoot, "--mcp"], { cwd: WORKSPACE, env: cleanEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        let buf = "", pending = new Map(), seq = 0, stderr = ""; mcp.stderr.on("data", (c) => { stderr = (stderr + c.toString()).slice(-4000); }); mcp.stdout.setEncoding("utf8");
        mcp.stdout.on("data", (chunk) => { buf += chunk; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; let m; try { m = JSON.parse(line); } catch { if (report.errors.mcpBadStdout.length < 3) report.errors.mcpBadStdout.push(line.slice(0, 160)); continue; } if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } });
        const send = (method, params) => new Promise((resolve, reject) => { const id = ++seq; const t = setTimeout(() => reject(new Error("mcp timeout " + method)), 30000); pending.set(id, (m) => { clearTimeout(t); resolve(m); }); mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }) + "\n"); }); const notify = (method) => mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
        const init = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "update-smoke-v11", version: "1" } }); notify("notifications/initialized"); const tools = await send("tools/list", {});
        const before = await send("tools/call", { name: "canvas_get_state", arguments: { projectId: report.projectId } }); let pb = null; try { pb = JSON.parse((before.result?.content || []).map((c) => c.text || "").join("\n")); } catch { /* */ }
        const sessionFile = path.join(smokeRoot, "runtime", "v11-session.json"); let desktopToken = ""; try { desktopToken = JSON.parse(fs.readFileSync(sessionFile, "utf8")).token || ""; } catch { /* auth check below records failure */ }
        const tokenHeaders = desktopToken ? { "x-desktop-token": desktopToken } : {};
        const noAuth = await fetch(`http://127.0.0.1:${PORT}/api/storage/projects`).catch(() => null); const authProbe = await fetch(`http://127.0.0.1:${PORT}/api/storage/projects`, { headers: tokenHeaders }).catch(() => null);
        report.checks.desktopTokenEnforced = Boolean(noAuth && [401, 403].includes(noAuth.status) && authProbe && authProbe.status === 200);
        const prefs = await (await fetch(`http://127.0.0.1:${PORT}/api/storage/preferences/${encodeURIComponent(report.projectId)}`, { headers: tokenHeaders })).json(); const v = prefs?.value?.viewport || { x: 0, y: 0, k: 1 };
        const x = Math.round((900 - v.x) / (v.k || 1) - 190), y = Math.round((900 - v.y) / (v.k || 1) + 160);
        const created = await send("tools/call", { name: "canvas_create_text_nodes", arguments: { projectId: report.projectId, items: [{ text: TEXT, title: "更新候选 smoke", x, y, width: 380, height: 150 }] } });
        await page.waitForTimeout(2400); report.uiShowsSmokeNode = await page.evaluate((m) => document.body.innerText.includes(m), TEXT);
        const after = await send("tools/call", { name: "canvas_get_state", arguments: { projectId: report.projectId } }); let pa = null; try { pa = JSON.parse((after.result?.content || []).map((c) => c.text || "").join("\n")); } catch { /* */ }
        report.mcp = { server: init.result?.serverInfo, toolCount: tools.result?.tools?.length, beforeNodeCount: pb?.nodeCount, afterNodeCount: pa?.nodeCount, createIsError: Boolean(created.result?.isError) };
        report.checks.mcpInitializeAndTools = init.result?.serverInfo?.name === "infinite-canvas" && (tools.result?.tools?.length || 0) >= 13;
        report.checks.mcpGetState = pb?.projectId === report.projectId; report.checks.mcpCreateNode = !created.result?.isError; report.checks.mcpNodeVisibleInUi = report.uiShowsSmokeNode === true && pa?.nodeCount === (pb?.nodeCount || 0) + 1;
        await page.screenshot({ path: path.join(WORKSPACE, "artifacts", "update-smoke-v11-mcp.png") }).catch(() => undefined);
        mcp.stdin.end(); report.mcpExit = await new Promise((resolve) => { const t = setTimeout(() => { try { mcp.kill(); } catch { /* */ } resolve(-1); }, 12000); mcp.once("exit", (code) => { clearTimeout(t); resolve(code); }); }); report.mcpStderrTail = stderr.slice(-300); report.checks.mcpCleanStdioAndExit = report.mcpExit === 0 && report.errors.mcpBadStdout.length === 0;
        report.checks.offlineCleanWindow = report.errors.pageErrors.length === 0 && report.errors.consoleErrors.length === 0 && report.errors.badResponses.length === 0 && report.errors.external.length === 0;
    } finally { await app.close().catch(() => undefined); }
    await new Promise((r) => setTimeout(r, 1200)); report.checks.serverStopped = !(await healthy());
    report.smokeRoot = smokeRoot;
}
main().catch((e) => { report.errors.fatal = String(e.stack || e).slice(0, 700); report.checks.fatal = false; }).finally(async () => { try { if (smokeRoot) fs.rmSync(smokeRoot, { recursive: true, force: true }); } catch { /* temp cleanup best effort */ } report.passed = Object.keys(report.checks).length >= 7 && Object.values(report.checks).every(Boolean); report.finishedAt = new Date().toISOString(); fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify(report, null, 2)); process.exit(report.passed ? 0 : 1); });
