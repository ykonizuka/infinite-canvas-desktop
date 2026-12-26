#!/usr/bin/env node
"use strict";

/**
 * Extra zero-paid regression cases:
 *   r05: clean empty root first-run + config import (no secrets) + persistence across restart
 *   r07: single-instance second launch / clean lifecycle
 */
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const {
  parseArgs, assertRunId, WORK_ROOT, ARTIFACTS_ROOT, ensureDir, writeJson, readJson,
  sleep, waitFor, redactText, cleanChildEnv, isInside, samePath, isRootInUse, getCanvasProcesses,
  registerSecrets, readChannelsRaw,
} = require("./lib/common.cjs");
const { inspectCandidate, inspectRoot } = require("./lib/isolation.cjs");
const { DesktopSession, canListen } = require("./lib/desktop.cjs");
const { CaseEvidence, loadSecretsForScan, scanPathsForSecrets } = require("./lib/evidence.cjs");
const UI = require("./lib/gray-ui.cjs");

function assertRoot(root, runId) {
  const r = path.resolve(root);
  const rel = path.relative(WORK_ROOT, r);
  if (!isInside(WORK_ROOT, r) || !/^gray-[^\\/]+[\\/]root-[^\\/]+$/i.test(rel)) throw new Error("QA root must be under .work/qa/gray-*/root-*");
  return r;
}
function secretsFromRoot(root) {
  try { for (const c of readChannelsRaw(path.join(root, "data-v11", "private", "channels", "channels.json"))) for (const g of c.groups || []) if (typeof g.apiKey === "string") registerSecrets([g.apiKey]); } catch { /* empty root */ }
}

async function r05(args, ev) {
  const runId = assertRunId(String(args["run-id"]));
  const root = assertRoot(String(args.root || ""), runId);
  const sutExe = path.resolve(String(args["sut-exe"]));
  const port = Number(args["ui-port"] || 17966);
  const candidate = inspectCandidate(sutExe);
  ev.check("sut.exists.sha256", candidate.exists && Boolean(candidate.exeSha256) && candidate.bundlesLocalV11, { expected: "packaged candidate with bundled local-v11", actual: { sha256: candidate.exeSha256, version: candidate.packageVersion, bundlesV11: candidate.bundlesLocalV11 } });
  const before = inspectRoot(root);
  ev.check("R-05.emptyRoot.initiallyEmpty", !before.dataExists || before.projectCount === 0, { expected: "new clean root: no projects/data-v11 before first launch", actual: { dataExists: before.dataExists, projects: before.projectCount } });
  if (isRootInUse(root, getCanvasProcesses())) throw new Error("empty root already in use");
  let session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
  try {
    ev.check("R-05.firstRun.health", session.health?.ok === true, { expected: "first-run health ok", actual: session.health });
    await waitFor(async () => (await UI.bodyText(session)).includes("画布库"), { timeout: 15000, interval: 250, label: "empty library shell" });
    await waitFor(async () => (await UI.bodyText(session)).includes("还没有画布"), { timeout: 15000, interval: 250, label: "empty library message" }).catch(() => null);
    const emptyText = await UI.bodyText(session);
    const prj = await session.storageProjects();
    ev.check("R-05.firstRun.emptyLibrary", prj.ok && prj.rows.length === 0 && emptyText.includes("还没有画布"), { expected: "0 projects and 还没有画布 empty state", actual: { apiProjectRows: prj.rows.length, uiEmptyState: emptyText.includes("还没有画布"), bodyChars: emptyText.length } });
    ev.check("R-05.firstRun.noBadResponses", session.network.badResponses.length === 0, { expected: 0, actual: session.network.badResponses.slice(0, 6) });
    ev.check("R-05.firstRun.noPageErrors", session.network.pageErrors.length === 0, { expected: 0, actual: session.network.pageErrors.slice(0, 5) });
    await ev.screenshot(session.page, "R-05-empty-root-library.png");
    // Build a strictly secret-free v7 config fixture from the current empty-profile preferences.
    const currentPrefs = await session.page.evaluate(() => {
      const cfg = JSON.parse(localStorage.getItem("infinite-canvas-v1:ai_config_store") || "{}")?.state?.config || null;
      const ps = JSON.parse(localStorage.getItem("infinite-canvas-v1:prompt_source_store") || "{}")?.state || null;
      return { cfg, ps };
    });
    if (!currentPrefs.cfg || !currentPrefs.ps) throw new Error("EMPTY_PROFILE_PREFS_UNAVAILABLE");
    const fixtureCfg = {
      ...currentPrefs.cfg,
      channels: [], models: [], apiKey: "", baseUrl: "",
      quality: "medium", count: "2", canvasImageCount: "2", systemPrompt: `QA-R05-IMPORT-${runId}`,
      proxyEnabled: false, generateImageThumbnails: false,
    };
    const fixture = {
      app: "infinite-canvas", version: 7, exportedAt: new Date().toISOString(),
      config: fixtureCfg,
      callScripts: { scripts: [], removedBuiltinIds: [] },
      syncConnections: {},
      objectStorage: { endpoint: "", region: "", bucket: "", accessKeyId: "", secretAccessKey: "", publicBaseUrl: "", forcePathStyle: true },
      promptSources: { sources: (currentPrefs.ps.sources || []).map((s) => ({ ...s, enabled: false })), schedule: { ...(currentPrefs.ps.schedule || {}), intervalMinutes: 0 } },
    };
    const fixtureText = JSON.stringify(fixture, null, 2);
    if (/sk-[A-Za-z0-9]{12,}|apiKey"\s*:\s*"[^"]{8,}/.test(fixtureText)) throw new Error("REFUSE_TO_WRITE_SECRET_BEARING_FIXTURE");
    const fixturePath = path.join(ev.caseDir, "r05-secret-free-config.json");
    fs.writeFileSync(fixturePath, fixtureText + "\n", "utf8");
    ev.log("info", "R-05.fixture.written", { fixture: "r05-secret-free-config.json", bytes: Buffer.byteLength(fixtureText), channels: 0, sourceCount: fixture.promptSources.sources.length, marker: fixtureCfg.systemPrompt, quality: fixtureCfg.quality, count: fixtureCfg.count });
    const dialog = await UI.openSettings(session);
    const fileInput = dialog.locator('input[type="file"][accept*="json"]');
    await fileInput.setInputFiles(fixturePath);
    await waitFor(async () => (await UI.bodyText(session)).includes("配置与用户偏好已导入"), { timeout: 12000, interval: 250, label: "config import success toast" });
    await session.uiWait(700);
    const readPrefs = () => session.page.evaluate(() => {
      const cfg = JSON.parse(localStorage.getItem("infinite-canvas-v1:ai_config_store") || "{}")?.state?.config || {};
      const ps = JSON.parse(localStorage.getItem("infinite-canvas-v1:prompt_source_store") || "{}")?.state || {};
      return { quality: cfg.quality ?? null, count: cfg.count ?? null, systemPrompt: cfg.systemPrompt ?? null, canvasImageCount: cfg.canvasImageCount ?? null, promptSourceCount: (ps.sources || []).length, allPromptSourcesDisabled: (ps.sources || []).every((s) => !s.enabled), intervalMinutes: ps.schedule?.intervalMinutes ?? null };
    });
    let prefs = await readPrefs();
    ev.check("R-05.import.applied", prefs.quality === "medium" && prefs.count === "2" && prefs.systemPrompt === `QA-R05-IMPORT-${runId}` && prefs.promptSourceCount === 7 && prefs.allPromptSourcesDisabled && prefs.intervalMinutes === 0, { expected: "imported quality=medium, count=2, systemPrompt marker, 7 disabled sources interval 0", actual: prefs });
    await ev.screenshot(session.page, "R-05-after-import-settings-open.png").catch(() => null);
    await UI.closeSettings(session);
    const c1 = await session.closeGracefully(); session = null;
    ev.check("R-05.first.close.clean", Boolean(c1 && c1.mainExited && c1.serverAlive === false && c1.portFree), { expected: "normal close after import", actual: c1 });
    session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
    await waitFor(async () => (await UI.bodyText(session)).includes("画布库"), { timeout: 15000, interval: 250, label: "library after restart" });
    await session.uiWait(800);
    prefs = await readPrefs();
    ev.check("R-05.import.persistedAfterRestart", prefs.quality === "medium" && prefs.count === "2" && prefs.systemPrompt === `QA-R05-IMPORT-${runId}` && prefs.allPromptSourcesDisabled && prefs.intervalMinutes === 0, { expected: "imported non-secret preferences persist across restart", actual: prefs });
    const prj2 = await session.storageProjects();
    ev.check("R-05.import.doesNotCreateProjects", prj2.ok && prj2.rows.length === 0, { expected: "0 projects after import on empty root", actual: prj2.rows.length });
    ev.check("R-05.restart.noBadResponses", session.network.badResponses.length === 0 && session.network.pageErrors.length === 0, { expected: "no 4xx/errors after import restart", actual: { bad: session.network.badResponses.slice(0, 5), pageErrors: session.network.pageErrors.slice(0, 5) } });
    const c2 = await session.closeGracefully(); session = null;
    ev.check("R-05.second.close.clean", Boolean(c2 && c2.mainExited && c2.serverAlive === false && c2.portFree), { expected: "normal close after import verification", actual: c2 });
  } finally {
    if (session && !session._closed) await session.closeGracefully().catch(() => undefined);
  }
}

async function r07(args, ev) {
  const runId = assertRunId(String(args["run-id"]));
  const root = assertRoot(String(args.root || ""), runId);
  const sutExe = path.resolve(String(args["sut-exe"]));
  const port = Number(args["ui-port"] || 17967);
  const candidate = inspectCandidate(sutExe);
  ev.check("sut.exists.sha256", candidate.exists && Boolean(candidate.exeSha256), { expected: "candidate exists", actual: { sha256: candidate.exeSha256, version: candidate.packageVersion } });
  if (isRootInUse(root, getCanvasProcesses())) throw new Error("test root already in use");
  let session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
  try {
    const firstMain = session.info?.pid;
    ev.check("R-07.first.healthy", session.health?.ok === true && Boolean(firstMain), { expected: "first instance healthy", actual: { health: session.health, mainPid: firstMain } });
    const beforeInfos = session.info;
    // Second explicit launch on the same root/port. It should notify the first instance and exit.
    const child = spawn(sutExe, ["--root", root, "--ui-port", String(port)], { cwd: path.dirname(sutExe), env: cleanChildEnv({ IC_V11_PORT: String(port), IC_START_PATH: "/canvas" }), stdio: "ignore", windowsHide: true });
    const secondPid = child.pid;
    let exited = false, exitCode = null, exitSignal = null;
    child.once("exit", (code, signal) => { exited = true; exitCode = code ?? null; exitSignal = signal ?? null; });
    try { await waitFor(() => exited, { timeout: 15000, interval: 150, label: "second launch exits" }); } catch { /* record below */ }
    if (!exited) { try { child.kill(); } catch { /* ignore */ } await sleep(400); }
    await sleep(700);
    const healthAfter = await session.healthNow();
    const newInfo = session.readInfo();
    ev.check("R-07.secondLaunch.exitsBySingleInstance", exited && exitCode === 0, { expected: "second process exits with code 0 (focus/exit existing)", actual: { exited, exitCode, exitSignal } });
    ev.check("R-07.first.staysHealthy.noSecondServer", Boolean(healthAfter.ok) && newInfo?.pid === firstMain && newInfo?.port === beforeInfos?.port && newInfo?.childPid === beforeInfos?.childPid, { expected: "first instance stays healthy; runtime server PID/port/child unchanged", actual: { healthAfter, infoBefore: beforeInfos, infoAfter: newInfo } });
    await ev.screenshot(session.page, "R-07-after-second-launch.png");
    const close = await session.closeGracefully(); session = null;
    ev.check("R-07.final.close.clean", Boolean(close && close.mainExited && close.mainAlive === false && close.serverAlive === false && close.portFree && !close.closeError), { expected: "close first instance: main/server stop, port free", actual: close });
    await sleep(500);
    const residual = getCanvasProcesses().filter((p) => (p.cmd || "").toLowerCase().includes(root.toLowerCase()));
    ev.check("R-07.noResidualProcesses", residual.length === 0, { expected: "no process linked to test root after close", actual: residual.map((p) => p.pid) });
    const portFree = await canListen(port);
    ev.check("R-07.port.freeAfterClose", portFree, { expected: true, actual: portFree });
  } finally {
    if (session && !session._closed) await session.closeGracefully().catch(() => undefined);
  }
}

async function main() {
  const args = parseArgs();
  const caseName = String(args.case || "");
  if (args.help || !["r05", "r07"].includes(caseName)) {
    console.log("Usage: node scripts/qa/gray-extra.cjs --case r05|r07 --run-id <gray-...> --root <.work/qa/gray-.../root-*> --ui-port 179xx --sut-exe <exe>");
    process.exit(args.help ? 0 : 2);
  }
  const runId = assertRunId(String(args["run-id"] || ""));
  const caseId = caseName === "r05" ? "R-05" : "R-07";
  const ev = new CaseEvidence({ runId, caseId });
  let status = "FAIL";
  try {
    if (caseName === "r05") await r05(args, ev); else await r07(args, ev);
    status = ev.checks.every((c) => c.passed || c.severity !== "required") ? "PASS" : "FAIL";
  } catch (error) {
    ev.log("error", "case.fatal", { message: redactText(error.message || error).slice(0, 700) });
    ev.check("case.noFatalError", false, { expected: "no fatal exception", actual: redactText(error.message || error).slice(0, 600) });
    status = "FAIL";
  } finally { ev.finish(status); process.exit(status === "PASS" ? 0 : 1); }
}
main();
