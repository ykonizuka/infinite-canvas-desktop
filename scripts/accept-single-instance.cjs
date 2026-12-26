#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { _electron: electron } = require("playwright-core");
const DESKTOP = path.resolve(__dirname, "..");
const EXE = path.resolve(process.env.IC_APP_EXE || path.join(DESKTOP, "artifacts", "InfiniteCanvas-Setup-0.1.0-m1a-x64.exe"));
const ROOT = path.join(DESKTOP, ".work", "single-instance-root");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function env(extra = {}) { const e = { ...process.env, IC_START_PATH: "/canvas", IC_AGENT_PORT: "17474", IC_PROXY_PORT: "23313", ...extra }; delete e.ELECTRON_RUN_AS_NODE; return e; }
(async () => {
    const installedExe = process.env.IC_APP_EXE || path.join(DESKTOP, ".work", "install-root", "画布 桌面", "InfiniteCanvas", "InfiniteCanvas.exe");
    if (!fs.existsSync(installedExe)) { console.error(`Installed exe not found: ${installedExe}`); process.exit(2); }
    fs.rmSync(ROOT, { recursive: true, force: true });
    const app = await electron.launch({ executablePath: installedExe, args: ["--root", ROOT, "--ui-port", "17380"], cwd: DESKTOP, env: env(), timeout: 30000 });
    let passed = false, detail = {};
    try {
        const page = await app.firstWindow({ timeout: 30000 });
        await page.waitForSelector('html[data-desktop-ready="1"]', { timeout: 25000 });
        const second = spawn(installedExe, ["--root", ROOT, "--ui-port", "17380"], { cwd: DESKTOP, env: env(), stdio: "ignore", windowsHide: true });
        const code = await new Promise((resolve, reject) => { const t = setTimeout(() => { second.kill(); reject(new Error("second instance did not exit")); }, 12000); second.once("exit", (c) => { clearTimeout(t); resolve(c); }); });
        await delay(800);
        const log = fs.readFileSync(path.join(ROOT, "logs", "desktop.log"), "utf8");
        const pages = app.windows().length;
        detail = { secondInstanceExitCode: code, firstWindowCount: pages, focusEventLogged: log.includes('"singleInstance.focus"') };
        passed = code === 0 && pages === 1 && detail.focusEventLogged;
    } finally { await app.close().catch(() => undefined); }
    fs.mkdirSync(path.join(DESKTOP, "artifacts"), { recursive: true });
    const report = { passed, installedExe, ...detail, checkedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(DESKTOP, "artifacts", "single-instance-evidence.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(JSON.stringify(report, null, 2));
    process.exit(passed ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
