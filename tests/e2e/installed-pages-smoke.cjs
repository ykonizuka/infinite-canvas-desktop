const { _electron: electron } = require("playwright-core");
const fs = require("node:fs");
const path = require("node:path");
(async () => {
    const DESKTOP = "G:/imgstudio/desktop";
    const exe = process.env.IC_APP_EXE;
    const ROOT = path.join(DESKTOP, ".work", "pages-smoke-root");
    fs.rmSync(ROOT, { recursive: true, force: true });
    const env = { ...process.env, IC_START_PATH: "/canvas", IC_AGENT_PORT: "17475", IC_PROXY_PORT: "23314" };
    delete env.ELECTRON_RUN_AS_NODE;
    const options = { args: exe ? ["--root", ROOT, "--ui-port", "17380"] : [".", "--root", ROOT, "--ui-port", "17380"], cwd: DESKTOP, env, timeout: 30000 };
    if (exe) options.executablePath = exe;
    const app = await electron.launch(options);
    const pages = [];
    const external = [], errors = [];
    try {
        const page = await app.firstWindow({ timeout: 30000 });
        page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
        page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });
        page.on("request", (r) => { try { const u = new URL(r.url()); if (["http:", "https:", "ws:", "wss:"].includes(u.protocol) && !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) external.push({ route: currentRoute, url: r.url().slice(0, 140) }); } catch {} });
        let currentRoute = "";
        for (const route of ["/canvas", "/image", "/video", "/prompts", "/assets", "/config"]) {
            currentRoute = route;
            const before = errors.length;
            await page.goto(`http://127.0.0.1:17380${route}`, { waitUntil: "domcontentloaded", timeout: 20000 });
            await page.waitForSelector('html[data-desktop-ready="1"]', { timeout: 20000 });
            await page.waitForTimeout(1200);
            const info = await page.evaluate(() => ({
                title: document.title,
                textLength: document.body.innerText.trim().length,
                preview: document.body.innerText.trim().slice(0, 140).replace(/\s+/g, " "),
                config: (() => { try { const c = JSON.parse(localStorage.getItem("infinite-canvas:ai_config_store")).state.config; return { channels: c.channels.length, promptSources: JSON.parse(localStorage.getItem("infinite-canvas:prompt_source_store_v2")).state.sources.length }; } catch { return null; } })(),
            })).catch((e) => ({ error: e.message.slice(0, 160) }));
            pages.push({ route, ...info, newErrors: errors.slice(before) });
        }
        const dataFiles = [];
        const walk = (d) => { if (!fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else dataFiles.push(path.relative(path.join(ROOT, "data"), p)); } };
        walk(path.join(ROOT, "data"));
        const report = { passed: pages.every((p) => p.textLength > 40 && !p.error) && errors.length === 0 && external.length === 0 && dataFiles.some((f) => f.includes("config")) && dataFiles.some((f) => f.endsWith("workspace.json")), exe: exe || "dev", pages, errors, external, dataFiles: dataFiles.slice(0, 20), profileIsSeparateFromData: fs.existsSync(path.join(ROOT, "user-data")) && fs.existsSync(path.join(ROOT, "data")) };
        fs.writeFileSync(path.join(DESKTOP, "artifacts", exe ? "install-pages-smoke.json" : "dev-pages-smoke.json"), JSON.stringify(report, null, 2) + "\n");
        console.log(JSON.stringify({ passed: report.passed, pages: pages.map((p) => ({ route: p.route, textLength: p.textLength, preview: p.preview, config: p.config, newErrors: p.newErrors })), errors, external, profileIsSeparateFromData: report.profileIsSeparateFromData }, null, 2));
        process.exitCode = report.passed ? 0 : 1;
    } finally { await app.close().catch(() => undefined); }
})().catch((e) => { console.error(e); process.exit(1); });
