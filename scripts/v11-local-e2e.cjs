#!/usr/bin/env node
/** Real-browser + real-MCP check for the isolated v1.1 local-mode migration. Seed contains no API keys. */
const fs = require("node:fs");
const path = require("node:path");
const DESKTOP = path.resolve(__dirname, "..");
const { chromium } = require(path.join(DESKTOP, "node_modules", "playwright-core"));
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const SERVER = (arg("--server", "http://127.0.0.1:17891")).replace(/\/+$/, "");
const SEED = arg("--seed", path.join(DESKTOP, ".work", "v11-browser-seed.json"));
const OUT = arg("--out", path.join(DESKTOP, "artifacts", "v11-local-e2e.json"));
const DATA = arg("--data-dir", path.join(DESKTOP, ".work", "v11-migrated-data"));
const ONLY_CHECK = args.includes("--check-persisted");
const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => fs.existsSync(p));
const report = { startedAt: new Date().toISOString(), server: SERVER, browser: EDGE, checks: {}, errors: { pageErrors: [], consoleErrors: [], badResponses: [], browserExternalRequests: [] } };
const uniqueText = arg("--text", process.env.V11_MCP_PROBE_TEXT || `MIGRATION-MCP-${Date.now()}`);
async function rpc(method, params, isNotification = false) {
    const body = { jsonrpc: "2.0", method, ...(isNotification ? {} : { id: ++rpc.id }), ...(params !== undefined ? { params } : {}) };
    const res = await fetch(SERVER + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 200)}`);
    if (isNotification) return null;
    const json = JSON.parse(text);
    if (json.error) throw new Error(`MCP error ${JSON.stringify(json.error).slice(0, 240)}`);
    return json.result;
}
rpc.id = 0;
async function callTool(name, argsObject) { const result = await rpc("tools/call", { name, arguments: argsObject }); const text = (result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n"); let parsed = null; try { parsed = JSON.parse(text); } catch { parsed = null; } return { isError: Boolean(result.isError), parsed, text: text.slice(0, 240) }; }
async function main() {
    if (!EDGE) throw new Error("No Edge/Chrome executable found");
    const seed = JSON.parse(fs.readFileSync(SEED, "utf8"));
    const browser = await chromium.launch({ executablePath: EDGE, headless: true });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    await context.addInitScript((entries) => { try { for (const [k, v] of entries) localStorage.setItem(k, v); } catch { /* pre-origin */ } }, Object.entries(seed));
    const page = await context.newPage();
    page.on("pageerror", (e) => report.errors.pageErrors.push(e.message.slice(0, 260)));
    page.on("console", (m) => { if (m.type() === "error") report.errors.consoleErrors.push(m.text().slice(0, 260)); });
    page.on("response", (r) => { if (r.status() >= 400) report.errors.badResponses.push({ status: r.status(), url: r.url().slice(0, 180) }); });
    page.on("request", (r) => { const u = new URL(r.url()); if (!["127.0.0.1", "localhost"].includes(u.hostname) && !["data:", "blob:"].includes(u.protocol)) report.errors.browserExternalRequests.push(r.url()); });
    // 1) 12 migrated canvases visible in v1.1 library, no external prompt/version traffic
    await page.goto(SERVER + "/canvas", { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(4500);
    const titles = ["无限画布 1", "梅川路第二集", "梅川路第三场", "动漫尝试", "梅川路第三集", "抖音视频复制", "梅川路第四集", "梅川路第五集（文档重建）", "梅川路第六集（10-04 快照）", "梅川路第一集（文档重建）", "梅川路资产总库（本地文件）", "问月2"];
    let text = await page.evaluate(() => document.body.innerText);
    report.checks.all12TitlesVisible = titles.every((t) => text.includes(t));
    report.checks.visibleTitleCount = titles.filter((t) => text.includes(t)).length;
    await page.screenshot({ path: path.join(DESKTOP, "artifacts", "v11-migrated-list.png") });
    // 2) open largest recovered project; count loaded media and screenshot
    await page.getByText("梅川路第二集", { exact: false }).first().click();
    await page.waitForTimeout(8500);
    report.mediaEditorUrl = page.url();
    report.mediaProjectId = new URL(page.url()).pathname.split("/").pop();
    report.media = await page.evaluate(() => ({ imgs: [...document.querySelectorAll("img")].length, imgLoaded: [...document.querySelectorAll("img")].filter((i) => i.complete && i.naturalWidth > 0).length, imgBlob: [...document.querySelectorAll("img")].filter((i) => i.src.startsWith("blob:")).length, videos: [...document.querySelectorAll("video")].length, videoReady: [...document.querySelectorAll("video")].filter((v) => v.readyState >= 1).length, videoBlob: [...document.querySelectorAll("video")].filter((v) => v.src.startsWith("blob:")).length, hasTitle: document.body.innerText.includes("梅川路第二集"), bodyChars: document.body.innerText.length }));
    report.checks.mediaProjectOpened = report.media.hasTitle && report.media.imgLoaded > 0;
    await page.screenshot({ path: path.join(DESKTOP, "artifacts", "v11-migrated-editor.png") });
    // 3) MCP against the live v1.1 local server; create one text node in the user's original single-node canvas
    await page.goto(SERVER + "/canvas", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(2500);
    await page.getByText("无限画布 1", { exact: true }).first().click();
    await page.waitForTimeout(5000);
    report.mcpProjectId = new URL(page.url()).pathname.split("/").pop();
    const healthAfterOpen = await (await fetch(SERVER + "/health")).json();
    report.healthAfterOpen = healthAfterOpen;
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "v11-local-e2e", version: "1" } });
    await rpc("notifications/initialized", undefined, true);
    const list = await rpc("tools/list", {});
    report.mcpServer = init.serverInfo;
    report.mcpToolNames = list.tools.map((t) => t.name);
    report.checks.mcpInitializeAndToolsList = Boolean(init.serverInfo?.name) && list.tools.some((t) => t.name === "canvas_get_state");
    const state1 = await callTool("canvas_get_state", { projectId: report.mcpProjectId, includeConnections: true });
    report.mcpStateBefore = { isError: state1.isError, keys: state1.parsed ? Object.keys(state1.parsed) : [], projectId: state1.parsed?.projectId, hasCanvas: state1.parsed?.hasCanvas, totalNodes: state1.parsed?.totalNodes ?? state1.parsed?.nodes?.length, text: state1.isError ? state1.text : undefined };
    report.checks.mcpGetStateConnected = !state1.isError && state1.parsed?.projectId === report.mcpProjectId;
    const existingState = state1.parsed || {};
    const existingMarker = JSON.stringify(existingState).includes(uniqueText);
    if (!existingMarker) {
        const prefs = await (await fetch(`${SERVER}/api/storage/preferences/${encodeURIComponent(report.mcpProjectId)}`)).json();
        report.viewportBefore = prefs?.value?.viewport;
        const v = prefs?.value?.viewport || { x: 0, y: 0, k: 1 };
        const x = Math.round((900 - v.x) / (v.k || 1) - 190), y = Math.round((540 - v.y) / (v.k || 1) - 70);
        const created = await callTool("canvas_create_text_nodes", { projectId: report.mcpProjectId, items: [{ text: uniqueText, title: "v1.1 MCP 实测", x, y, width: 380, height: 160 }] });
        report.mcpCreate = { isError: created.isError, keys: created.parsed ? Object.keys(created.parsed) : [], text: created.isError ? created.text : undefined };
        report.checks.mcpCreateTextNode = !created.isError;
        await page.waitForTimeout(2500);
    }
    const state2 = await callTool("canvas_get_state", { projectId: report.mcpProjectId, keyword: uniqueText, includeConnections: false });
    report.mcpStateAfter = { isError: state2.isError, nodeCount: state2.parsed?.nodeCount, matchedCount: state2.parsed?.matchedCount, keys: state2.parsed ? Object.keys(state2.parsed) : [] };
    report.checks.mcpNodeVisibleToGetState = JSON.stringify(state2.parsed || {}).includes(uniqueText);
    report.checks.mcpNodeVisibleInUi = await page.evaluate((marker) => document.body.innerText.includes(marker), uniqueText);
    await page.screenshot({ path: path.join(DESKTOP, "artifacts", "v11-mcp-editor.png") });
    // direct storage file sanity (record value shape, no keys)
    const projectFile = path.join(DATA, "projects", `${report.mcpProjectId}.json`);
    if (fs.existsSync(projectFile)) { const rec = JSON.parse(fs.readFileSync(projectFile, "utf8")); const node = rec.value.nodes.find((n) => JSON.stringify(n).includes(uniqueText)); report.persistedNode = node ? { id: node.id, type: node.type, title: node.title, metadataContentMatches: node.metadata?.content === uniqueText } : null; report.checks.mcpNodePersistedOnDisk = Boolean(node); }
    if (report.persistedNode?.id) { const stateFromApi = await callTool("canvas_get_nodes", { projectId: report.mcpProjectId, ids: [report.persistedNode.id] }); report.mcpGetNodes = { isError: stateFromApi.isError, keys: stateFromApi.parsed ? Object.keys(stateFromApi.parsed) : [], preview: stateFromApi.isError ? stateFromApi.text : undefined }; report.checks.mcpGetNodesFindsText = !stateFromApi.isError && JSON.stringify(stateFromApi.parsed || {}).includes(uniqueText); }
    const channels = await (await fetch(SERVER + "/api/channels")).json();
    report.channelsAfter = { count: channels.channels?.length, keyed: channels.channels?.reduce((n, c) => n + c.groups.filter((g) => g.hasApiKey).length, 0), masked: channels.channels?.every((c) => c.groups.every((g) => !g.apiKey)) };
    report.promptsDisabledInPage = await page.evaluate(() => { try { const p = JSON.parse(localStorage.getItem("infinite-canvas-v1:prompt_source_store") || "{}"); return { sources: p.state?.sources?.length, allDisabled: p.state?.sources?.every((s) => !s.enabled), intervalMinutes: p.state?.schedule?.intervalMinutes }; } catch { return null; } });
    report.checks.offlineNoBrowserExternalRequests = report.errors.browserExternalRequests.length === 0;
    report.checks.zeroPageErrors = report.errors.pageErrors.length === 0;
    report.checks.zeroConsoleErrors = report.errors.consoleErrors.length === 0;
    report.checks.zeroBadResponses = report.errors.badResponses.length === 0;
    report.uniqueText = uniqueText;
    report.passed = Object.entries(report.checks).filter(([k]) => !["visibleTitleCount"].includes(k)).every(([, v]) => Boolean(v));
    await browser.close();
}
main().catch((e) => { report.errors.fatal = e.stack?.slice(0, 600) || String(e); report.passed = false; }).finally(() => { report.finishedAt = new Date().toISOString(); fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); const brief = { ...report }; console.log(JSON.stringify(brief, null, 2)); process.exit(report.passed ? 0 : 1); });
