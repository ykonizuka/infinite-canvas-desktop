#!/usr/bin/env node
/** Isolated desktop storage relocation acceptance: UI card, invalid targets, A→B→C, file hashes, old backup untouched, MCP pointer follow. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const cp = require("node:child_process");
const DESKTOP = path.resolve(__dirname, "..");
const { _electron: electron } = require(path.join(DESKTOP, "node_modules", "playwright-core"));
const helper = require(path.join(DESKTOP, "scripts", "relocate-storage.cjs"));
const PORT = 17920; const A = path.join(DESKTOP, ".work", "m4-small-root"), B = path.join(DESKTOP, ".work", "m4-small-target-b"), C = path.join(DESKTOP, ".work", "m4-small-target-c");
const OUT = path.join(DESKTOP, "artifacts", "v11-m4-storage-small-e2e.json"); const report = { checks: {}, flows: [], errors: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function manifest(root) { const out = {}; const plan = helper.walk(root); for (const f of plan.files) { const p = path.join(root, f.rel); out[f.rel] = { bytes: fs.statSync(p).size, sha256: crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex") }; } return out; }
async function waitServer(root, timeout = 150000) { const deadline = Date.now() + timeout; while (Date.now() < deadline) { try { const s = JSON.parse(fs.readFileSync(path.join(root, "runtime/v11-session.json"), "utf8")); const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(800) }); if (r.ok && s.token) { const a = await fetch(`http://127.0.0.1:${PORT}/api/storage/projects`, { headers: { "x-desktop-token": s.token }, signal: AbortSignal.timeout(1500) }); if (a.status === 200) return { session: s, projects: (await a.json()).length }; } } catch { /* starting */ } await sleep(350); } throw new Error("server not ready at " + root); }
async function stopServer(root) { let s; try { s = JSON.parse(fs.readFileSync(path.join(root, "runtime/v11-session.json"), "utf8")); } catch { return; } for (const pid of [s.pid, s.childPid]) { if (pid) { try { process.kill(pid); } catch { /* already exited */ } } } await sleep(900); }
async function flow(from, target, name, checkUI) {
    fs.rmSync(target, { recursive: true, force: true }); const t0 = Date.now();
    const env = { ...process.env, IC_START_PATH: "/canvas" }; delete env.ELECTRON_RUN_AS_NODE; delete env.IC_CORE_CANDIDATE_DIR; delete env.IC_V11_DESKTOP_TOKEN;
    const app = await electron.launch({ args: [".", "--root", from, "--ui-port", String(PORT)], cwd: DESKTOP, env, timeout: 60000 }); const page = await app.firstWindow({ timeout: 60000 });
    const pageErrors = []; page.on("pageerror", (e) => pageErrors.push(e.message.slice(0, 180))); await sleep(7000);
    const before = manifest(from); let ui = null, invalid = [];
    if (checkUI) {
        await page.getByRole("button", { name: "配置", exact: true }).click(); await page.waitForTimeout(1000); await page.getByText("本地存储", { exact: true }).first().click(); await page.waitForTimeout(1600);
        const card = page.locator("[data-desktop-storage-card]"); await card.waitFor({ timeout: 8000 });
        ui = { cardText: (await card.innerText()).slice(0, 620), current: await page.locator("[data-desktop-storage-current]").innerText(), bytes: await page.locator("[data-desktop-storage-bytes]").innerText(), button: await card.getByRole("button", { name: /更改存储位置/ }).count() };
        await page.screenshot({ path: path.join(DESKTOP, "artifacts", "v11-m4-storage-settings-card.png") });
        const nonempty = path.join(DESKTOP, ".work", "m4-small-nonempty"); fs.mkdirSync(nonempty, { recursive: true }); fs.writeFileSync(path.join(nonempty, "keep.txt"), "keep");
        for (const [label, t] of [["same", from], ["inside", path.join(from, "nested-target")], ["relative", "relative-target"], ["nonempty", nonempty], ["unc", "\\\\server\\share\\folder"]]) { const r = await page.evaluate((x) => window.__infiniteDesktopStorage.relocateTo(x), t); invalid.push({ label, ok: r.ok, message: r.error && r.error.message }); }
    }
    let result; try { result = await page.evaluate((t) => window.__infiniteDesktopStorage.relocateTo(t), target); } catch (e) { result = { error: String(e.message || e).slice(0, 200) }; }
    await Promise.race([app.waitForEvent("close").catch(() => {}), sleep(12000)]); await waitServer(target); const dur = Date.now() - t0;
    const afterOld = manifest(from); let oldUnchanged = true; const changed = [];
    for (const [rel, meta] of Object.entries(before)) { const now = afterOld[rel]; if (!now || now.sha256 !== meta.sha256 || now.bytes !== meta.bytes) { oldUnchanged = false; changed.push(rel); } }
    const afterNew = manifest(target); let newMatches = true; const mismatched = [];
    for (const [rel, meta] of Object.entries(before)) { const now = afterNew[rel]; if (!now || now.sha256 !== meta.sha256 || now.bytes !== meta.bytes) { newMatches = false; mismatched.push(rel); } }
    const pointer = JSON.parse(fs.readFileSync(path.join(from, "location.json"), "utf8")); const status = JSON.parse(fs.readFileSync(path.join(target, "runtime/relocation-status.json"), "utf8")); const served = await waitServer(target);
    const oldSessionExisted = fs.existsSync(path.join(from, "runtime/v11-session.json"));
    const flowReport = { name, from, target, durationMs: dur, result, invalid, ui, pageErrors, beforeFiles: Object.keys(before).length, beforeBytes: Object.values(before).reduce((n, x) => n + x.bytes, 0), oldUnchanged, changed, newMatches, mismatched, pointerTarget: pointer.target, status: { state: status.state, files: status.files, bytes: status.bytes, verifiedFiles: status.verifiedFiles, durationMs: status.durationMs, skipped: status.skipped }, newProjects: served.projects, newSessionPid: served.session.pid, oldSessionAfter: oldSessionExisted, targetHasUserDataCopied: fs.existsSync(path.join(target, "v11-user-data")) && !checkUI };
    report.flows.push(flowReport);
    if (checkUI) { report.checks.uiCardVisible = Boolean(ui && ui.cardText.includes("存储位置") && ui.current && ui.button === 1); report.checks.invalidTargetsRejected = invalid.length === 5 && invalid.every((x) => !x.ok && x.message) && pageErrors.length === 0; fs.writeFileSync(path.join(DESKTOP, "artifacts", "v11-m4-storage-small-invalid.json"), JSON.stringify(invalid, null, 2) + "\n"); }
    report.checks[`${name}Requested`] = Boolean(result && result.ok && result.pending);
    report.checks[`${name}OldBackupUnchanged`] = oldUnchanged && Object.keys(before).length > 0 && fs.existsSync(path.join(from, "marker-root.txt")) && fs.readFileSync(path.join(from, "marker-root.txt"), "utf8").includes("isolation marker");
    report.checks[`${name}NewRootHashVerified`] = newMatches && status.state === "success" && status.verifiedFiles === Object.keys(before).length && status.verifiedBytes === Object.values(before).reduce((n, x) => n + x.bytes, 0);
    report.checks[`${name}PointerAndRestart`] = pointer.target === path.resolve(target) && served.projects === 12 && served.session.pid !== undefined && status.durationMs <= dur;
    if (checkUI) { await stopServer(target); }
    return served;
}
(async () => {
    const betaRuntime = path.join(DESKTOP, ".work", "v11-m4-build", "core"); if (!fs.existsSync(path.join(A, "core/versions/v1.1.0-8f53e3604398/cli/dist/index.js")) || crypto.createHash("sha256").update(fs.readFileSync(path.join(A, "core/versions/v1.1.0-8f53e3604398/cli/dist/index.js"))).digest("hex") !== crypto.createHash("sha256").update(fs.readFileSync(path.join(betaRuntime, "cli/dist/index.js"))).digest("hex")) { fs.rmSync(path.join(A, "core/versions/v1.1.0-8f53e3604398"), { recursive: true, force: true }); fs.cpSync(betaRuntime, path.join(A, "core/versions/v1.1.0-8f53e3604398"), { recursive: true }); }
    await flow(A, B, "AtoB", true);
    await flow(B, C, "BtoC", false);
    // MCP launched with the ORIGINAL old root A must follow A→B→C pointers and attach to the running C server.
    const exe = path.join(DESKTOP, "node_modules", "electron", "dist", "electron.exe"); const env = { ...process.env, ELECTRON_RUN_AS_NODE: undefined }; delete env.ELECTRON_RUN_AS_NODE;
    const mcpResult = await new Promise((resolve) => { const c = cp.spawn(exe, [DESKTOP, "--root", A, "--mcp"], { cwd: DESKTOP, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }); let buf = "", seq = 0; const pending = new Map(); const done = (v) => { try { c.kill(); } catch { /* */ } resolve(v); }; const timer = setTimeout(() => done({ error: "timeout" }), 20000); c.stdout.setEncoding("utf8"); c.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; try { const m = JSON.parse(line); if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch { /* */ } } }); const send = (method, params) => new Promise((res) => { const id = ++seq; pending.set(id, res); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }) + "\n"); }); (async () => { try { const init = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "m4-pointer-test", version: "1" } }); c.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"); const tools = await send("tools/list", {}); clearTimeout(timer); done({ server: init?.result?.serverInfo, toolCount: tools?.result?.tools?.length }); } catch (e) { clearTimeout(timer); done({ error: String(e.message || e).slice(0, 200) }); } })(); });
    report.mcpFromOriginalRoot = mcpResult; report.checks.mcpFollowsPointerChain = mcpResult.toolCount === 13;
    await stopServer(C);
    report.passed = Object.keys(report.checks).length >= 9 && Object.values(report.checks).every(Boolean);
})().catch((e) => { report.errors.push(String(e.stack || e).slice(0, 900)); }).finally(() => { report.finishedAt = new Date().toISOString(); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify({ passed: report.passed, checks: report.checks, flows: report.flows.map((f) => ({ name: f.name, durationMs: f.durationMs, files: f.beforeFiles, bytes: f.beforeBytes, oldUnchanged: f.oldUnchanged, newMatches: f.newMatches, status: f.status, ui: f.ui && { current: f.ui.current, bytes: f.ui.bytes, button: f.ui.button }, invalid: f.invalid.length, result: f.result, targetHasUserDataCopied: f.targetHasUserDataCopied })), mcp: report.mcpFromOriginalRoot, errors: report.errors }, null, 2)); process.exit(report.passed ? 0 : 1); });
