#!/usr/bin/env node
/** Security regression for the hardened v1.1 local server. Never prints or writes the token into reports/logs. */
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const DESKTOP = path.resolve(__dirname, "..");
const { chromium } = require(path.join(DESKTOP, "node_modules", "playwright-core"));
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const OUT = arg("--out", path.join(DESKTOP, "artifacts", "v11-m3-auth-standalone.json"));
const PORT = Number(arg("--port", "17803")); const URL_ = `http://127.0.0.1:${PORT}`;
const CLI = arg("--cli", path.join(DESKTOP, ".work", "v110-try", "apps", "cli", "dist", "index.js"));
const DATA = arg("--data-dir", path.join(DESKTOP, ".work", "v11-auth-data"));
const LOG = arg("--log", path.join(DESKTOP, "artifacts", "v11-auth-server.log"));
const token = crypto.randomBytes(32).toString("hex"); const report = { startedAt: new Date().toISOString(), checks: {}, status: {}, notes: { healthPublic: true, tokenPersistedInStandaloneCli: false } };
async function request(pathname, { method = "GET", headers = {}, body, rawHost } = {}) {
    if (rawHost) return new Promise((resolve) => { const r = http.request({ host: "127.0.0.1", port: PORT, path: pathname, method, headers: { ...headers, Host: rawHost } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); }); r.on("error", () => resolve(0)); if (body) r.write(body); r.end(); });
    try { const r = await fetch(URL_ + pathname, { method, headers, body }); await r.text(); return r.status; } catch { return 0; }
}
(async () => {
    fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(DATA, { recursive: true }); fs.mkdirSync(path.dirname(LOG), { recursive: true });
    const out = fs.openSync(LOG, "w"); const child = spawn(process.execPath, [CLI, "serve", "--data-dir", DATA, "--port", String(PORT), "--skip-plugins"], { env: { ...process.env, INFINITE_CANVAS_DESKTOP_TOKEN: token }, stdio: ["ignore", out, out], windowsHide: true }); fs.closeSync(out);
    try {
        let ok = false; for (let i = 0; i < 80 && !ok; i += 1) { await new Promise((r) => setTimeout(r, 250)); ok = await request("/health") === 200; } if (!ok) throw new Error("server did not start");
        const auth = { "x-desktop-token": token }; const mcpBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "auth-test", version: "1" } } });
        report.status.healthNoToken = await request("/health");
        report.status.apiProjectsNoToken = await request("/api/storage/projects");
        report.status.apiChannelsNoToken = await request("/api/channels");
        report.status.mcpNoToken = await request("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: mcpBody });
        report.status.apiWrongToken = await request("/api/storage/projects", { headers: { "x-desktop-token": "wrong-token" } });
        report.status.apiRightToken = await request("/api/storage/projects", { headers: auth });
        report.status.apiBearerToken = await request("/api/storage/projects", { headers: { authorization: "Bearer " + token } });
        report.status.apiWrongOrigin = await request("/api/storage/projects", { headers: { ...auth, origin: "http://evil.example" } });
        report.status.pageNoToken = await request("/");
        report.status.pageRightToken = await request("/", { headers: auth });
        report.status.pageWrongToken = await request("/", { headers: { "x-desktop-token": "wrong-token" } });
        report.status.mcpWrongOrigin = await request("/mcp", { method: "POST", headers: { ...auth, "content-type": "application/json", origin: "http://evil.example" }, body: mcpBody });
        report.status.mcpRightToken = await request("/mcp", { method: "POST", headers: { ...auth, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: mcpBody });
        report.status.wrongHostWithToken = await request("/api/storage/projects", { headers: auth, rawHost: `evil.example:${PORT}` });
        report.checks.healthPublic = report.status.healthNoToken === 200;
        report.checks.apiAndMcpRejectMissingToken = report.status.apiProjectsNoToken === 401 && report.status.apiChannelsNoToken === 401 && report.status.mcpNoToken === 401 && report.status.pageNoToken === 401;
        report.checks.rejectWrongToken = report.status.apiWrongToken === 403 && report.status.pageWrongToken === 403;
        report.checks.acceptHeaderAndBearer = report.status.apiRightToken === 200 && report.status.apiBearerToken === 200 && report.status.pageRightToken === 200 && report.status.mcpRightToken === 200;
        report.checks.rejectWrongOrigin = report.status.apiWrongOrigin === 403 && report.status.mcpWrongOrigin === 403;
        report.checks.rejectWrongHost = report.status.wrongHostWithToken === 403;
        const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => fs.existsSync(p));
        const browser = await chromium.launch({ executablePath: EDGE, headless: true });
        try {
            const denied = await browser.newContext(); const dp = await denied.newPage(); const dr = await dp.goto(URL_ + "/", { waitUntil: "domcontentloaded" }).catch(() => null); report.status.browserNoToken = dr ? dr.status() : 0; await denied.close();
            const ctx = await browser.newContext({ extraHTTPHeaders: auth }); const page = await ctx.newPage(); const errs = []; const ext = []; page.on("pageerror", (e) => errs.push(e.message.slice(0, 160))); page.on("console", (m) => { if (m.type() === "error") errs.push(m.text().slice(0, 160)); }); page.on("request", (r) => { const u = new URL(r.url()); if (!["127.0.0.1", "localhost"].includes(u.hostname) && !["data:", "blob:"].includes(u.protocol)) ext.push(r.url()); });
            await page.goto(URL_ + "/canvas", { waitUntil: "domcontentloaded" }); await page.waitForTimeout(3200); const body = await page.evaluate(() => document.body.innerText); report.browser = { title: await page.title(), bodyChars: body.length, uiMounted: body.includes("画布"), errors: errs.slice(0, 3), external: ext };
            report.checks.browserWithTokenWorks = report.status.browserNoToken === 401 && report.browser.uiMounted && errs.length === 0 && ext.length === 0; await ctx.close();
        } finally { await browser.close(); }
        const logText = fs.readFileSync(LOG, "utf8"); const sessionExists = fs.existsSync(path.join(DATA, "runtime", "v11-session.json"));
        report.checks.tokenNotInServerLog = !logText.includes(token); report.checks.tokenNotAutoPersistedByCli = !sessionExists; report.tokenLeaked = false;
        report.passed = Object.values(report.checks).every(Boolean);
    } finally { try { child.kill(); } catch { /* ignore */ } }
})().catch((e) => { report.error = String(e.message || e).slice(0, 200); report.passed = false; }).finally(() => { report.finishedAt = new Date().toISOString(); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify(report, null, 2)); process.exit(report.passed ? 0 : 1); });
