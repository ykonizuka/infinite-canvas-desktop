#!/usr/bin/env node
/** Local end-to-end proof for the tiny online installer: local HTTP payload server -> silent install -> fresh empty root v1.1 launch. */
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawnSync, spawn } = require("node:child_process");
const DESKTOP = path.resolve(__dirname, "..");
const { _electron: electron } = require(path.join(DESKTOP, "node_modules", "playwright-core"));
const BETA = process.argv.includes("--beta");
const OUT = path.join(DESKTOP, "artifacts", BETA ? "v11-m5-online-installer-beta2-test.json" : "v11-m3-online-installer-test.json");
const VERSION = BETA ? "0.5.0-beta.2" : "0.4.0-m3"; const INSTALL_DIR = path.join(DESKTOP, ".work", BETA ? "public-install-test-beta2" : "public-install-test"); const ROOT = path.join(DESKTOP, ".work", BETA ? "public-fresh-root-beta2" : "public-fresh-root"); const PORT = BETA ? 17815 : 17812;
const payload = path.join(DESKTOP, BETA ? "dist-release-beta" : "dist-release", `InfiniteCanvas-${VERSION}-x64-payload.zip`); const installer = path.join(DESKTOP, BETA ? "dist-release-beta" : "dist-release", `InfiniteCanvas-Setup-Online-${VERSION}.exe`);
const report = { startedAt: new Date().toISOString(), checks: {}, errors: {} };
const logFile = path.join(process.env.TEMP || "", `InfiniteCanvas-online-install-${VERSION}.log`);
function runAsync(cmd, args, env, timeout = 300000) { return new Promise((resolve, reject) => { const c = spawn(cmd, args, { env, windowsHide: true, stdio: "ignore" }); const t = setTimeout(() => { try { c.kill(); } catch { /* ignore */ } reject(new Error("installer process timed out")); }, timeout); c.once("error", (e) => { clearTimeout(t); reject(e); }); c.once("exit", (code) => { clearTimeout(t); resolve({ status: code }); }); }); }
(async () => {
    fs.rmSync(INSTALL_DIR, { recursive: true, force: true }); fs.rmSync(ROOT, { recursive: true, force: true }); fs.mkdirSync(ROOT, { recursive: true }); try { fs.rmSync(logFile, { force: true }); } catch { /* ignore */ }
    let served = 0; let failNext = 0; const server = http.createServer((req, res) => {
        if (req.url !== "/" + path.basename(payload)) { res.statusCode = 404; res.end("not found"); return; }
        if (req.headers["x-test-fail-once"] === "1") { res.statusCode = 500; res.end("injected failure"); return; }
        const st = fs.statSync(payload); res.writeHead(200, { "content-type": "application/zip", "content-length": st.size }); served += 1; fs.createReadStream(payload).pipe(res);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r)); const port = server.address().port;
    try {
        const env = { ...process.env, IC_ONLINE_PAYLOAD_URL: `http://127.0.0.1:${port}/${path.basename(payload)}` }; delete env.ELECTRON_RUN_AS_NODE;
        const inst = await runAsync(installer, ["/silent", `--install-dir=${INSTALL_DIR}`], env, 300000);
        report.installer = { exitCode: inst.status, downloadRequests: served, installDir: INSTALL_DIR };
        report.logTail = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").slice(-1200) : "";
        report.checks.installerSucceeded = inst.status === 0 && fs.existsSync(path.join(INSTALL_DIR, "InfiniteCanvas.exe")) && fs.existsSync(path.join(INSTALL_DIR, "resources/app", BETA ? "public-staging-beta" : "public-staging", "resources/core/core.json"));
        report.checks.installerFetchedFromLocalHttp = served >= 1;
        report.checks.installerLogHasShaVerification = /DOWNLOAD_OK bytes=\d+ sha256=[a-f0-9]{64} verified=True/.test(report.logTail);
        report.installedAppBytes = fs.existsSync(INSTALL_DIR) ? (function size(d) { let n = 0; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isSymbolicLink()) continue; n += e.isDirectory() ? size(p) : fs.statSync(p).size; } return n; })(INSTALL_DIR) : 0;
        // start app with a brand new empty data root; no old data, no candidate env, no cache from this machine
        const appEnv = { ...process.env, IC_START_PATH: "/canvas" }; for (const k of ["ELECTRON_RUN_AS_NODE", "IC_CORE_CANDIDATE_DIR", "IC_V11_DESKTOP_TOKEN", "IC_V11_PORT", "IC_ONLINE_PAYLOAD_URL", "IC_RELEASE_BASE_URL"]) delete appEnv[k];
        const exe = path.join(INSTALL_DIR, "InfiniteCanvas.exe"); const app = await electron.launch({ executablePath: exe, args: ["--root", ROOT, "--ui-port", String(PORT)], cwd: INSTALL_DIR, env: appEnv, timeout: 60000 });
        const page = await app.firstWindow({ timeout: 60000 }); const errs = [], bad = [], ext = []; page.on("pageerror", (e) => errs.push(e.message.slice(0, 200))); page.on("console", (m) => { if (m.type() === "error") errs.push(m.text().slice(0, 200)); }); page.on("response", (r) => { if (r.status() >= 400) bad.push([r.status(), r.url().slice(-100)]); }); page.on("request", (r) => { const u = new URL(r.url()); if (!["127.0.0.1", "localhost"].includes(u.hostname) && !["data:", "blob:"].includes(u.protocol)) ext.push(r.url()); });
        await page.waitForTimeout(8000); const text = await page.evaluate(() => document.body.innerText);
        report.freshApp = { url: page.url(), title: await page.title(), version1_1: text.includes("v1.1.0"), updateTrigger: await page.locator("[data-desktop-v11-update-trigger]").innerText().catch(() => null), emptyWorkspace: /暂无画布/.test(text), bodyStart: text.slice(0, 220), errors: { page: errs.slice(0, 4), bad: bad.slice(0, 4), external: ext.slice(0, 4) } };
        report.checks.freshInstallRunsV11Ui = page.url().startsWith(`http://127.0.0.1:${PORT}/`) && report.freshApp.title.includes("本地工作台") && report.freshApp.version1_1 && report.freshApp.updateTrigger === "内核 v1.1.0" && report.freshApp.emptyWorkspace;
        report.checks.freshInstallOfflineClean = errs.length === 0 && bad.length === 0 && ext.length === 0;
        report.checks.freshInstallNoGlobalCandidateEnv = !process.env.IC_CORE_CANDIDATE_DIR;
        let token = ""; try { token = JSON.parse(fs.readFileSync(path.join(ROOT, "runtime", "v11-session.json"), "utf8")).token || ""; } catch { /* checked */ }
        const noToken = await fetch(`http://127.0.0.1:${PORT}/api/storage/projects`).catch(() => null); const withToken = await fetch(`http://127.0.0.1:${PORT}/api/storage/projects`, { headers: { "x-desktop-token": token } }).catch(() => null);
        report.auth = { noToken: noToken?.status, withToken: withToken?.status, tokenLength: token.length };
        report.checks.freshInstallAuthEnforced = report.auth.noToken === 401 && report.auth.withToken === 200 && token.length >= 32;
        // DSH-style --mcp on the fresh install: initialize/tools list works immediately even with no canvas open.
        const mcp = spawn(exe, ["--root", ROOT, "--mcp"], { cwd: INSTALL_DIR, env: appEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        let buf = "", seq = 0, pending = new Map(), stderr = ""; mcp.stderr.on("data", (c) => { stderr = (stderr + c).slice(-500); }); mcp.stdout.setEncoding("utf8"); mcp.stdout.on("data", (chunk) => { buf += chunk; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; try { const m = JSON.parse(line); if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch { /* ignore */ } } });
        const send = (method, params) => new Promise((resolve, reject) => { const id = ++seq; const t = setTimeout(() => reject(new Error("mcp timeout " + method)), 25000); pending.set(id, (m) => { clearTimeout(t); resolve(m); }); mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }) + "\n"); }); const notify = (method) => mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
        let init = null, tools = null; try { init = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fresh-install-test", version: "1" } }); notify("notifications/initialized"); tools = await send("tools/list", {}); } catch (e) { report.errors.mcp = String(e.message || e).slice(0, 200); }
        report.mcp = { serverInfo: init?.result?.serverInfo, toolCount: tools?.result?.tools?.length, stderrTail: stderr.slice(-200) };
        mcp.stdin.end(); report.mcpExit = await new Promise((resolve) => { const t = setTimeout(() => { try { mcp.kill(); } catch { /* ignore */ } resolve(-1); }, 8000); mcp.once("exit", (code) => { clearTimeout(t); resolve(code); }); });
        report.checks.freshInstallMcpReady = init?.result?.serverInfo?.name === "infinite-canvas" && (tools?.result?.tools?.length || 0) >= 13 && report.mcpExit === 0;
        await page.screenshot({ path: path.join(DESKTOP, "artifacts", BETA ? "v11-m5-public-fresh-install-beta2.png" : "v11-m3-public-fresh-install.png") });
        await app.close();
        // failure/retry readable error: point to a missing payload; silent installer must fail with a readable log, no crash.
        const badLogBackup = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : ""; try { fs.rmSync(logFile, { force: true }); } catch { /* */ }
        const badEnv = { ...env, IC_ONLINE_PAYLOAD_URL: `http://127.0.0.1:${port}/does-not-exist.zip` }; const badRun = await runAsync(installer, ["/silent", `--install-dir=${path.join(DESKTOP, ".work", "public-install-bad")}`], badEnv, 60000); const badLog = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
        report.failurePath = { exitCode: badRun.status, readable: /下载失败/.test(badLog) }; report.checks.failurePathReadable = badRun.status !== 0 && report.failurePath.readable;
        report.passed = Object.values(report.checks).every(Boolean);
    } finally { server.close(); }
})().catch((e) => { report.errors.fatal = String(e.stack || e).slice(0, 700); report.passed = false; }).finally(() => { report.finishedAt = new Date().toISOString(); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify(report, null, 2)); process.exit(report.passed ? 0 : 1); });
