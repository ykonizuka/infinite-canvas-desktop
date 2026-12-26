#!/usr/bin/env node
/** v1.1 UI update flow: available -> apply (real worker, cached candidate, isolated root) -> active switched -> restart shows new core. */
const fs = require("node:fs");
const path = require("node:path");
const DESKTOP = path.resolve(__dirname, "..");
const { _electron: electron } = require(path.join(DESKTOP, "node_modules", "playwright-core"));
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const ROOT = path.resolve(arg("--root", path.join(DESKTOP, ".work", "v11-update-ui-root"))); const PORT = Number(arg("--port", "17811"));
const OUT = path.join(DESKTOP, "artifacts", "v11-m3-update-apply-e2e.json");
const report = { startedAt: new Date().toISOString(), checks: {}, errors: [] };
function cleanEnv() { const e = { ...process.env, IC_START_PATH: "/canvas", IC_V11_PORT: String(PORT), IC_UPDATE_ARCHIVE: path.join(DESKTOP, ".work", "updates", "v1.1.0", "source.tar.gz.part") }; delete e.ELECTRON_RUN_AS_NODE; delete e.IC_CORE_CANDIDATE_DIR; return e; }
async function launch() { const app = await electron.launch({ args: [".", "--root", ROOT, "--ui-port", String(PORT)], cwd: DESKTOP, env: cleanEnv(), timeout: 45000 }); const page = await app.firstWindow({ timeout: 45000 }); waitForUi(page); return { app, page }; }
async function waitForUi(page) { for (let i = 0; i < 40; i += 1) { try { const t = await page.locator("[data-desktop-v11-update-trigger]").innerText({ timeout: 1500 }); if (t.trim()) return t.trim(); } catch { /* still booting */ } await page.waitForTimeout(500); } throw new Error("update trigger not rendered"); }
(async () => {
    let first = await launch(); let { app, page } = first; const errs = []; page.on("pageerror", (e) => errs.push(e.message.slice(0, 180))); page.on("console", (m) => { if (m.type() === "error") errs.push(m.text().slice(0, 180)); });
    const beforeLabel = await waitForUi(page); report.beforeLabel = beforeLabel;
    await page.locator("[data-desktop-v11-update-trigger]").click(); await page.locator("[data-desktop-v11-update-check]").click();
    await page.locator('[data-desktop-v11-update-result="available"]').waitFor({ timeout: 30000 }); report.availableText = (await page.locator('[data-desktop-v11-update-result="available"]').innerText()).slice(0, 260);
    await page.screenshot({ path: path.join(DESKTOP, "artifacts", "v11-m3-update-available.png") });
    report.checks.checkFindsNewVersion = report.availableText.includes("发现新内核版本") && report.availableText.includes("v1.1.0");
    await page.locator("[data-desktop-v11-update-apply]").click();
    await page.locator('[data-desktop-v11-update-result="ok"]').waitFor({ timeout: 220000 }); report.applyText = (await page.locator('[data-desktop-v11-update-result="ok"]').innerText()).slice(0, 300);
    report.progressText = (await page.locator("[data-desktop-v11-update-progress]").innerText().catch(() => "")).slice(0, 300); report.restartButton = await page.locator("[data-desktop-v11-update-restart]").count();
    await page.screenshot({ path: path.join(DESKTOP, "artifacts", "v11-m3-update-applied.png") });
    report.checks.applyShowsSuccessAndRestart = report.applyText.includes("更新成功") && report.applyText.includes("重启") && report.restartButton === 1;
    report.checks.noUiErrorsDuringApply = errs.length === 0;
    await app.close();
    const activeAfter = JSON.parse(fs.readFileSync(path.join(ROOT, "core", "active.json"), "utf8")); report.activeAfter = { versionId: activeAfter.versionId, previousVersionId: activeAfter.previousVersionId, runtime: activeAfter.runtime, version: activeAfter.version };
    report.checks.activeSwitched = activeAfter.versionId === "v1.1.0-8f53e3604398" && activeAfter.runtime === "local-v11";
    const status = JSON.parse(fs.readFileSync(path.join(ROOT, "updates", "update-status.json"), "utf8")); report.workerStatus = { state: status.state, stage: status.stage, versionId: status.versionId, previousVersionId: status.previousVersionId, runtime: status.runtime, smokeEvidence: status.smokeEvidence };
    report.checks.workerDone = status.state === "done" && status.stage === "done";
    const smoke = JSON.parse(fs.readFileSync(status.smokeEvidence, "utf8")); report.smoke = { passed: smoke.passed, checks: smoke.checks }; report.checks.candidateSmokePassed = smoke.passed === true;
    // "restart": close old window then launch the new process (same as app.relaunch) and verify new kernel label/UI
    first = await launch(); ({ app, page } = first); const afterLabel = await waitForUi(page); report.afterRestartLabel = afterLabel; report.afterRestartUrl = page.url();
    await page.screenshot({ path: path.join(DESKTOP, "artifacts", "v11-m3-update-after-restart.png") });
    report.checks.restartLoadsNewCore = afterLabel === "内核 v1.1.0";
    await page.locator("[data-desktop-v11-update-trigger]").click(); await page.locator("[data-desktop-v11-update-check]").click(); await page.locator('[data-desktop-v11-update-result="latest"]').waitFor({ timeout: 30000 }); report.latestAfterRestart = (await page.locator('[data-desktop-v11-update-result="latest"]').innerText()).slice(0, 200); report.checks.afterRestartShowsLatest = report.latestAfterRestart.includes("已是最新内核") && report.latestAfterRestart.includes("v1.1.0");
    await app.close();
})().catch((e) => { report.errors.push(String(e.stack || e).slice(0, 700)); }).finally(() => { report.passed = Object.keys(report.checks).length >= 8 && Object.values(report.checks).every(Boolean); report.finishedAt = new Date().toISOString(); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify(report, null, 2)); process.exit(report.passed ? 0 : 1); });
