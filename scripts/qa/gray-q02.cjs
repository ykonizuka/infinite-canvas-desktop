#!/usr/bin/env node
"use strict";

/**
 * Q-02 targeted zero-paid regression after the preview fallback fix.
 * Requires a clone whose data-v11 has the generated image from TC-IMG-01 and
 * whose explicit core slot was replaced with the new runtime under test.
 * Never generates media; never changes product source or the formal root.
 */
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const {
  parseArgs, assertRunId, ensureDir, readJson, writeJson, sha256File, sha256Buffer, sleep, waitFor,
  redactText, isInside, WORK_ROOT, ARTIFACTS_ROOT, getCanvasProcesses, readChannelsRaw, registerSecrets,
} = require("./lib/common.cjs");
const { DesktopSession } = require("./lib/desktop.cjs");
const { CaseEvidence, loadSecretsForScan, scanPathsForSecrets } = require("./lib/evidence.cjs");
const { inspectRoot } = require("./lib/isolation.cjs");
const UI = require("./lib/gray-ui.cjs");

const EXPECTED_IMAGE_KEY = "image:df4aab54-f42c-4640-a786-56247a86e145";
const EXPECTED_IMAGE_SHA = "de9e6d6b31695d86b1d633c2275095fc407b07b08e0cb554f75b6877dc9c8da8";
const EXPECTED_RUNTIME_CLI_SHA = "eb7af82eaf5d67c3d6e88b2b3a51d50bf7650c22bc274d21715002344ec28c42"; // commit 8cfba2c (Q-03 runtime)

function rawGet(port, pathname, headers) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method: "GET", headers }, (res) => {
      let bytes = 0;
      res.on("data", (c) => { bytes += c.length; });
      res.on("end", () => resolve({ status: res.statusCode, contentType: res.headers["content-type"] || null, bytes }));
    });
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve({ status: 0, contentType: null, bytes: 0 }));
    req.end();
  });
}

async function run(args, ev) {
  const runId = assertRunId(String(args["run-id"]));
  const root = path.resolve(String(args.root || ""));
  const sutExe = path.resolve(String(args["sut-exe"]));
  const port = Number(args["ui-port"] || 17964);
  if (!isInside(WORK_ROOT, root) || !/^gray-[^\\/]+[\\/]root-/i.test(path.relative(WORK_ROOT, root))) throw new Error("Q-02 requires an isolated QA root");
  const state = readJson(path.join(ARTIFACTS_ROOT, `qa-${runId}`, "run-state.json"));
  if (state.imageKey !== EXPECTED_IMAGE_KEY || state.imageAssetSha256 !== EXPECTED_IMAGE_SHA) throw new Error("Q-02 fixture state mismatch (expected prior real generated image)");
  const identity = readJson(path.join(ARTIFACTS_ROOT, `qa-${runId}`, "runtime-identity.json"), null);
  const cliPath = path.join(root, "core", "versions", "v1.1.0-8f53e3604398", "cli", "dist", "index.js");
  ev.check("runtime.explicitCoreSlot.present", fs.existsSync(cliPath), { expected: "explicit root core slot exists for v1.1.0-8f53e3604398", actual: path.relative(root, cliPath) });
  const cliSha = fs.existsSync(cliPath) ? sha256File(cliPath) : null;
  ev.check("runtime.cli.sha256", cliSha === EXPECTED_RUNTIME_CLI_SHA, { expected: "eb7af82e…8c42 (CTO 8cfba2c Q-02/Q-03 runtime)", actual: cliSha });
  const active = readJson(path.join(root, "core", "active.json"), null);
  ev.check("runtime.root.activePointer", active?.versionId === "v1.1.0-8f53e3604398" && active?.runtime === "local-v11", { expected: "v1.1.0-8f53e3604398 local-v11", actual: active ? { versionId: active.versionId, runtime: active.runtime, version: active.version } : null });
  registerSecrets([]);
  for (const c of readChannelsRaw(path.join(root, "data-v11", "private", "channels", "channels.json"))) for (const g of c.groups || []) if (typeof g.apiKey === "string") registerSecrets([g.apiKey]);

  let session;
  const verifyAssetsPage = async (label) => {
    if (!/\/assets\/?$/.test(new URL(session.page.url()).pathname)) {
      // Real user flow after launch/restart: start at /canvas, click sidebar 资产.
      await waitFor(async () => (await UI.bodyText(session)).includes("画布库"), { timeout: 12000, interval: 250, label: `${label} canvas shell before assets` });
      const link = session.page.locator('a[href="/assets"]').filter({ visible: true }).first();
      await link.waitFor({ state: "visible", timeout: 8000 });
      await link.click();
      await waitFor(async () => /\/assets\/?$/.test(new URL(session.page.url()).pathname), { timeout: 12000, interval: 250, label: `${label} assets route via sidebar` });
    }
    await session.uiWait(900);
    await waitFor(async () => (await UI.bodyText(session)).includes("我的资产"), { timeout: 12000, interval: 250, label: `${label} assets shell` });
    // v1.1 /assets opens on the asset-library root (folder cards). Enter the
    // default folder that holds the freshly generated image/video assets.
    const folder = session.page.getByText("默认素材", { exact: true }).filter({ visible: true }).first();
    if (await folder.count()) {
      await folder.click();
      await session.uiWait(800);
    }
    await waitFor(async () => {
      const t = await UI.bodyText(session);
      const imgs = await session.page.evaluate(() => {
        const vis = [...document.querySelectorAll("img")].filter((i) => i.offsetParent !== null);
        return { total: vis.length, loaded: vis.filter((i) => i.complete && i.naturalWidth > 0).map((i) => ({ naturalWidth: i.naturalWidth, naturalHeight: i.naturalHeight, scheme: (i.src || "").split(":")[0] })) };
      });
      return t.includes("灰度测试 gray-20261227") && imgs.loaded.length > 0 ? { text: t, imgs } : false;
    }, { timeout: 15000, interval: 300, label: `${label} generated asset entry + image cover loaded` });
    const stats = await session.page.evaluate(() => {
      const t = document.body.innerText;
      const imgs = [...document.querySelectorAll("img")].filter((i) => i.offsetParent !== null);
      return {
        bodyHasTitle: t.includes("灰度测试 gray-20261227"),
        titleOccurrences: (t.match(/灰度测试 gray-20261227/g) || []).length,
        folderPage: t.includes("默认素材") && t.includes("2 项") ? "default-folder-opened-or-summary" : "summary",
        visibleImgs: imgs.length,
        loadedImgs: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
        loadedDims: imgs.filter((i) => i.complete && i.naturalWidth > 0).map((i) => `${i.naturalWidth}x${i.naturalHeight}`),
        bodyHasAssetPanelLabel: t.includes("我的资产"),
        bodySnippet: t.replace(/\s+/g, " ").slice(0, 520),
        previewRequests: [],
      };
    });
    await waitFor(async () => session.network.apiRequests.some((r) => /\/api\/assets\/previews\//.test(r.path) && r.status !== null), { timeout: 8000, interval: 200, label: `${label} preview request observed` }).catch(() => null);
    stats.previewRequests = session.network.apiRequests.filter((r) => /\/api\/assets\/previews\//.test(r.path)).map((r) => ({ seq: r.seq, method: r.method, path: r.path, status: r.status }));
    const relevantPreviews = stats.previewRequests.filter((r) => r.path.includes(encodeURIComponent(EXPECTED_IMAGE_KEY)));
    const previewOk = relevantPreviews.length >= 1 && relevantPreviews.every((r) => r.status === 200);
    ev.check(`${label}.assets.entryVisible`, stats.bodyHasTitle && stats.titleOccurrences >= 1, { expected: "generated asset entry visible on /assets", actual: { titleOccurrences: stats.titleOccurrences, bodySnippet: stats.bodySnippet } });
    ev.check(`${label}.assets.previewRequest200`, previewOk, { expected: `GET /api/assets/previews/${EXPECTED_IMAGE_KEY} -> 200`, actual: stats.previewRequests });
    ev.check(`${label}.assets.imageCoverLoaded`, stats.loadedImgs >= 1 && stats.visibleImgs >= 1, { expected: "visible asset cover <img> loaded (complete & naturalWidth>0)", actual: { visibleImgs: stats.visibleImgs, loadedImgs: stats.loadedImgs, loadedDims: stats.loadedDims } });
    ev.check(`${label}.zeroBadResponses`, session.network.badResponses.length === 0, { expected: 0, actual: { count: session.network.badResponses.length, sample: session.network.badResponses.slice(0, 8) } });
    ev.check(`${label}.zeroConsoleErrors`, session.network.consoleErrors.length === 0, { expected: 0, actual: session.network.consoleErrors.slice(0, 8) });
    ev.check(`${label}.zeroPageErrors`, session.network.pageErrors.length === 0, { expected: 0, actual: session.network.pageErrors.slice(0, 8) });
    ev.check(`${label}.zeroRequestFailures`, session.network.requestFailures.length === 0, { expected: 0, actual: session.network.requestFailures.slice(0, 8) });
    await ev.screenshot(session.page, `${label}-assets-page.png`);
    ev.writeJson(`${label}-assets-ui.json`, stats);
    return stats;
  };

  // Normal desktop launch at /canvas, then navigate via the real sidebar. This
  // matches user restart behavior; the test-only IC_START_PATH=/assets deep
  // launch was found to race with the app's URL bootstrap and is recorded as
  // a QA observation in the final report, not used as the user restart path.
  session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
  try {
    ev.check("runtime.boot.health", session.health?.ok === true, { expected: "health ok", actual: session.health });
    const procs = getCanvasProcesses().filter((p) => (p.cmd || "").includes(root));
    const server = procs.find((p) => /--data-dir/.test(p.cmd || "") && /--port/.test(p.cmd || ""));
    const explicitCoreUsed = Boolean(server && server.cmd.toLowerCase().includes(path.join(root, "core", "versions").toLowerCase()));
    const bundledUsed = Boolean(server && server.cmd.toLowerCase().includes("public-staging"));
    ev.check("runtime.server.usesExplicitNewRootCore", explicitCoreUsed && !bundledUsed, { expected: "server process command uses root-q02/core/versions/... (not bundled old slot)", actual: { explicitCoreUsed, bundledUsed, serverPid: server?.pid || null, serverProcessCmdSanitized: server ? server.cmd.replace(/token[^ ]*/gi, "<redacted>").slice(0, 360) : null } });
    ev.check("runtime.health.protocol", session.health?.protocolVersion === 12, { expected: 12, actual: session.health?.protocolVersion });
    const beforeResp = await verifyAssetsPage("q02.beforeRestart");
    // Re-test generated image after preview fallback in QA canvas under the new runtime.
    await session.goto(`/canvas/${encodeURIComponent(state.qaProjectId)}`);
    await session.uiWait(1700);
    const canvasStats = await session.page.evaluate(() => {
      const imgs = [...document.querySelectorAll("img")].filter((i) => i.offsetParent !== null);
      return { bodyChars: document.body.innerText.length, imgLoaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).map((i) => `${i.naturalWidth}x${i.naturalHeight}`), playButtons: [...document.querySelectorAll("button")].filter((b) => b.offsetParent !== null && (b.innerText || "").trim() === "播放视频").length };
    });
    ev.check("q02.qaCanvas.imageStillLoaded", canvasStats.imgLoaded.includes("1024x1024"), { expected: "1024x1024 generated image node still loads", actual: canvasStats });
    if (canvasStats.playButtons > 0) {
      const btn = session.page.getByRole("button", { name: "播放视频", exact: true }).filter({ visible: true }).first();
      await btn.click();
      const vi = await waitFor(async () => {
        const x = await session.page.evaluate(async () => {
          const v = [...document.querySelectorAll("video[data-canvas-video]")].find((v) => v.readyState >= 2 && v.videoWidth > 0);
          if (!v) return null;
          try { await v.play(); } catch { /* ignore */ }
          await new Promise((r) => setTimeout(r, 1200));
          return { readyState: v.readyState, videoWidth: v.videoWidth, videoHeight: v.videoHeight, duration: Number.isFinite(v.duration) ? v.duration : null, currentTime: v.currentTime, paused: v.paused };
        });
        return x;
      }, { timeout: 25000, interval: 350, label: "new-runtime generated video playback" });
      ev.check("q02.qaCanvas.videoStillPlayable", Boolean(vi && vi.readyState >= 2 && vi.videoWidth > 0 && vi.duration > 4 && (vi.currentTime > 0.2 || !vi.paused)), { expected: "generated video still plays under Q-02 runtime (readyState>=2, 1344x768, duration ~4.458)", actual: vi });
      await ev.screenshot(session.page, "q02-qa-canvas-image-and-video.png");
      await session.page.evaluate(() => { for (const v of document.querySelectorAll("video")) try { v.pause(); } catch { /* ignore */ } });
    } else {
      ev.check("q02.qaCanvas.videoStillPlayable", false, { expected: "generated video node 播放视频 visible", actual: canvasStats.playButtons });
    }
    const direct = await (async () => {
      const enc = encodeURIComponent(EXPECTED_IMAGE_KEY);
      const p = `/api/assets/previews/${enc}`;
      const ok = await session.apiFetch(p);
      const sha = ok.buffer ? sha256Buffer(ok.buffer) : null;
      const noToken = await session.apiFetch(p, { includeToken: false });
      const wrongToken = await session.apiFetch(p, { includeToken: false, headers: { "x-desktop-token": "wrong-token-q02-probe" } });
      const wrongOrigin = await fetch(`${session.base}${p}`, { headers: { "x-desktop-token": session.token || "", Origin: "http://evil.example" }, signal: AbortSignal.timeout(5000) }).catch(() => null);
      const missingPreview = await session.apiFetch(`/api/assets/previews/${encodeURIComponent(`image:qa-missing-${runId}`)}`);
      const missingNonPreview = await session.apiFetch(`/api/assets/images/${encodeURIComponent(`image:qa-missing-${runId}`)}`);
      const badHost = await rawGet(port, p, { Host: "evil.example", "x-desktop-token": session.token || "" });
      return { ok: { status: ok.status, contentType: ok.contentType || null, bytes: ok.buffer?.length || 0, sha256: sha, equalsOriginalAsset: sha === EXPECTED_IMAGE_SHA }, noToken: noToken.status, wrongToken: wrongToken.status, wrongOrigin: wrongOrigin ? wrongOrigin.status : 0, missingPreview: missingPreview.status, missingNonPreview: missingNonPreview.status, badHost: badHost.status };
    })();
    ev.writeJson("q02-direct-api-probes.json", direct);
    ev.check("q02.preview.fallback.200.image", direct.ok.status === 200 && /^image\//i.test(direct.ok.contentType || "") && direct.ok.bytes > 0 && direct.ok.equalsOriginalAsset, { expected: `200 image/* body identical to original generated asset SHA-256 (${EXPECTED_IMAGE_SHA})`, actual: direct.ok });
    ev.check("q02.preview.auth.required", direct.noToken === 401 && direct.wrongToken === 403 && direct.wrongOrigin === 403 && (direct.badHost === 403 || direct.badHost === 401), { expected: "no-token 401, wrong-token 403, wrong-Origin 403, bad-Host rejected (401/403)", actual: { noToken: direct.noToken, wrongToken: direct.wrongToken, wrongOrigin: direct.wrongOrigin, badHost: direct.badHost } });
    ev.check("q02.missing.404.retained", direct.missingPreview === 404 && direct.missingNonPreview === 404, { expected: "missing preview with no original -> 404; missing non-preview asset -> 404", actual: { missingPreview: direct.missingPreview, missingNonPreview: direct.missingNonPreview } });
    ev.writeJson("network-before-restart.sanitized.json", session.networkSummary());
    const c1 = await session.closeGracefully(); session = null;
    ev.check("q02.close.clean", Boolean(c1 && c1.mainExited && c1.mainAlive === false && c1.serverAlive === false && c1.portFree), { expected: "normal close clean", actual: c1 });
    // Relaunch and confirm fixed behavior persists and no errors reappear.
    session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
    await verifyAssetsPage("q02.afterRestart");
    ev.writeJson("network-after-restart.sanitized.json", session.networkSummary());
    const c2 = await session.closeGracefully(); session = null;
    ev.check("q02.postRestart.close.clean", Boolean(c2 && c2.mainExited && c2.serverAlive === false && c2.portFree), { expected: "normal close clean after restart verification", actual: c2 });
    const secrets = loadSecretsForScan({ dataRoot: path.join(root, "data-v11"), runtimeDir: path.join(root, "runtime") });
    const scan = scanPathsForSecrets([path.join(ARTIFACTS_ROOT, `qa-${runId}`), path.join(root, "v11-user-data"), path.join(root, "logs")], secrets, { label: "q02-canary" });
    ev.check("q02.canary.noPlaintextSecrets", scan.hitFiles === 0 && scan.secretCandidates >= 1, { expected: "0 actual Key/token hits in new-run artifacts/profile/logs", actual: { secretsCandidates: scan.secretCandidates, scannedFiles: scan.scannedFiles, hitFiles: scan.hitFiles, hits: scan.hits } });
    ev.writeJson("canary-scan.json", scan);
    ev.check("Q-02.status.retest", true, { expected: "preview fallback fixed and verified by 200 image/* original bytes, UI cover loaded, auth/missing-404 retained, restart clean", actual: { key: EXPECTED_IMAGE_KEY, cliSha256: cliSha, identity } });
    void beforeResp;
  } finally {
    if (session && !session._closed) await session.closeGracefully().catch(() => undefined);
  }
}

async function main() {
  const args = parseArgs();
  if (args.help || !args["run-id"] || !args.root) {
    console.log("Usage: node scripts/qa/gray-q02.cjs --run-id <gray-...> --root <...root-q02> --ui-port 17964 --sut-exe <exe>");
    process.exit(args.help ? 0 : 2);
  }
  const runId = assertRunId(String(args["run-id"]));
  const ev = new CaseEvidence({ runId, caseId: "Q-02" });
  let status = "FAIL";
  try {
    await run(args, ev);
    status = ev.checks.every((c) => c.passed || c.severity !== "required") ? "PASS" : "FAIL";
  } catch (error) {
    ev.log("error", "case.fatal", { message: redactText(error.message || error).slice(0, 800) });
    ev.check("case.noFatalError", false, { expected: "no fatal exception", actual: redactText(error.message || error).slice(0, 600) });
    status = "FAIL";
  } finally {
    ev.finish(status, { note: "Zero-paid Q-02 retest on new runtime; no media generation performed." });
    process.exit(status === "PASS" ? 0 : 1);
  }
}
main();
