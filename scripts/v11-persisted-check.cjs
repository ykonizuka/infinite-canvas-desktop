#!/usr/bin/env node
/** After restarting the v1.1 local server, verify the MCP-created node, prompts/channels and project counts survive. */
const fs = require("node:fs");
const path = require("node:path");
const DESKTOP = path.resolve(__dirname, "..");
const { chromium } = require(path.join(DESKTOP, "node_modules", "playwright-core"));
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const SERVER = arg("--server", "http://127.0.0.1:17891").replace(/\/+$/, "");
const SEED = arg("--seed", path.join(DESKTOP, ".work", "v11-browser-seed.json"));
const E2E = JSON.parse(fs.readFileSync(arg("--e2e", path.join(DESKTOP, "artifacts", "v11-local-e2e.json")), "utf8"));
const OUT = arg("--out", path.join(DESKTOP, "artifacts", "v11-restart-persistence.json"));
const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => fs.existsSync(p));
const report = { startedAt: new Date().toISOString(), server: SERVER, checks: {}, errors: { pageErrors: [], consoleErrors: [], bad: [], external: [] } };
async function rpc(method, params, notification = false) { const r = await fetch(SERVER + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", method, ...(notification ? {} : { id: ++rpc.id }), ...(params !== undefined ? { params } : {}) }) }); const t = await r.text(); if (notification) return null; const j = JSON.parse(t); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; }
rpc.id = 0;
(async () => {
    const seed = JSON.parse(fs.readFileSync(SEED, "utf8")); const browser = await chromium.launch({ executablePath: EDGE, headless: true }); const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    await ctx.addInitScript((entries) => { try { for (const [k, v] of entries) localStorage.setItem(k, v); } catch { /* pre-origin */ } }, Object.entries(seed));
    const page = await ctx.newPage();
    page.on("pageerror", (e) => report.errors.pageErrors.push(e.message.slice(0, 200))); page.on("console", (m) => { if (m.type() === "error") report.errors.consoleErrors.push(m.text().slice(0, 200)); }); page.on("response", (r) => { if (r.status() >= 400) report.errors.bad.push([r.status(), r.url().slice(-100)]); }); page.on("request", (r) => { const u = new URL(r.url()); if (!["127.0.0.1", "localhost"].includes(u.hostname) && !["data:", "blob:"].includes(u.protocol)) report.errors.external.push(r.url()); });
    await page.goto(SERVER + "/canvas", { waitUntil: "domcontentloaded", timeout: 30000 }); await page.waitForTimeout(3500); await page.getByText("无限画布 1", { exact: true }).first().click(); await page.waitForTimeout(5500);
    report.uiHasPersistedText = await page.evaluate((marker) => document.body.innerText.includes(marker), E2E.uniqueText);
    report.uiProjectTitle = await page.evaluate(() => document.body.innerText.slice(0, 30));
    report.uiPromptConfig = await page.evaluate(() => { try { const p = JSON.parse(localStorage.getItem("infinite-canvas-v1:prompt_source_store") || "{}"); return { sources: p.state?.sources?.length, allDisabled: p.state?.sources?.every((s) => !s.enabled), intervalMinutes: p.state?.schedule?.intervalMinutes }; } catch { return null; } });
    await page.screenshot({ path: path.join(DESKTOP, "artifacts", "v11-restart-persisted.png") });
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "restart-check", version: "1" } }); await rpc("notifications/initialized", undefined, true);
    const state = await rpc("tools/call", { name: "canvas_get_state", arguments: { projectId: E2E.mcpProjectId } });
    const stateText = (state.content || []).map((c) => c.text || "").join("\n");
    report.mcpAfterRestart = { hasPersistedText: stateText.includes(E2E.uniqueText), nodeCount: JSON.parse(stateText).nodeCount, projectId: JSON.parse(stateText).projectId };
    const projects = await (await fetch(SERVER + "/api/storage/projects")).json(); const list = projects.filter((r) => r?.value?.nodes);
    report.persistedTotals = { projects: list.length, nodes: list.reduce((n, r) => n + r.value.nodes.length, 0), connections: list.reduce((n, r) => n + r.value.connections.length, 0) };
    const ch = await (await fetch(SERVER + "/api/channels")).json(); report.channels = { count: ch.channels?.length, keyed: ch.channels?.reduce((n, c) => n + c.groups.filter((g) => g.hasApiKey).length, 0), masked: ch.channels?.every((c) => c.groups.every((g) => !g.apiKey)) };
    report.health = await (await fetch(SERVER + "/health")).json();
    report.checks.uiPersisted = report.uiHasPersistedText === true; report.checks.mcpPersisted = report.mcpAfterRestart.hasPersistedText === true; report.checks.countsPreserved = report.persistedTotals.projects === 12 && report.persistedTotals.nodes === 1848 && report.persistedTotals.connections === 386; report.checks.channelsPreserved = report.channels.count === 9 && report.channels.keyed === 8 && report.channels.masked === true; report.checks.promptsDisabled = report.uiPromptConfig?.sources === 7 && report.uiPromptConfig.allDisabled === true && report.uiPromptConfig.intervalMinutes === 0; report.checks.offlineClean = report.errors.pageErrors.length === 0 && report.errors.consoleErrors.length === 0 && report.errors.bad.length === 0 && report.errors.external.length === 0; report.passed = Object.values(report.checks).every(Boolean); await browser.close();
})().catch((e) => { report.errors.fatal = String(e).slice(0, 500); report.passed = false; }).finally(() => { report.finishedAt = new Date().toISOString(); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify(report, null, 2)); process.exit(report.passed ? 0 : 1); });
