#!/usr/bin/env node
"use strict";

/**
 * Q-03 zero-paid regression after commit 8cfba2c:
 * explicit new runtime answers preview/image probes for video:/audio: keys
 * with 204 while real media stays 200 (original bytes). Uses the real node
 * search/focus side panel on restored project 问月2 and plays the old video.
 * Never generates media; never edits product source or the formal root.
 */
const fs = require("node:fs");
const path = require("node:path");
const {
  parseArgs, assertRunId, readJson, writeJson, sha256File, sha256Buffer, sleep, waitFor,
  redactText, isInside, WORK_ROOT, ARTIFACTS_ROOT, getCanvasProcesses, readChannelsRaw, registerSecrets,
} = require("./lib/common.cjs");
const { DesktopSession } = require("./lib/desktop.cjs");
const { CaseEvidence } = require("./lib/evidence.cjs");
const { resolveAssetBinary } = require("./lib/media.cjs");

const EXPECTED_RUNTIME_CLI_SHA = "eb7af82eaf5d67c3d6e88b2b3a51d50bf7650c22bc274d21715002344ec28c42";
const EXPECTED_IMAGE_KEY = "image:df4aab54-f42c-4640-a786-56247a86e145";
const EXPECTED_IMAGE_SHA = "de9e6d6b31695d86b1d633c2275095fc407b07b08e0cb554f75b6877dc9c8da8";
const PROJECT_ID = "DENFIFAdCNlSBvpDuE49g";
const TARGET_VIDEO_ID = "RjKyRsPjV4v26BGf3RhyP";
const TARGET_TITLE = "苗族小女孩的角色参考图片1";
const TARGET_VIDEO_KEY = "video:TZjG5Y_bHTYok_fCbt8n3";

async function run(args, ev) {
  const runId = assertRunId(String(args["run-id"]));
  const root = path.resolve(String(args.root || ""));
  const sutExe = path.resolve(String(args["sut-exe"]));
  const port = Number(args["ui-port"] || 17964);
  if (!isInside(WORK_ROOT, root) || !/^gray-[^\\/]+[\\/]root-/i.test(path.relative(WORK_ROOT, root))) throw new Error("Q-03 requires an isolated QA root");
  const identity = readJson(path.join(ARTIFACTS_ROOT, `qa-${runId}`, "runtime-identity.json"));
  const versionId = "v1.1.0-8f53e3604398";
  const cliPath = path.join(root, "core", "versions", versionId, "cli", "dist", "index.js");
  ev.check("runtime.explicitCoreSlot.present", fs.existsSync(cliPath), { expected: `explicit new core slot for ${versionId}`, actual: path.relative(root, cliPath) });
  const cliSha = fs.existsSync(cliPath) ? sha256File(cliPath) : null;
  const cliBytes = fs.existsSync(cliPath) ? fs.statSync(cliPath).size : null;
  ev.check("runtime.cli.sha256.bytes", cliSha === EXPECTED_RUNTIME_CLI_SHA && cliBytes === 469341, { expected: "eb7af82e…8c42 / 469341 bytes (commit 8cfba2c Q-03 runtime)", actual: { sha256: cliSha, bytes: cliBytes } });
  ev.check("runtime.identity.recordedMatches", identity.gitHead === "8cfba2c" && identity.explicitRootRuntime.cliSha256 === EXPECTED_RUNTIME_CLI_SHA && identity.builtInRuntime.cliSha256 === EXPECTED_RUNTIME_CLI_SHA, { expected: "identity: HEAD 8cfba2c, explicit slot + bundled core both eb7af82e…8c42", actual: { gitHead: identity.gitHead, explicit: identity.explicitRootRuntime, builtin: identity.builtInRuntime.cliSha256, coreBuiltAt: identity.builtInRuntime.core.builtAt } });
  const active = readJson(path.join(root, "core", "active.json"), null);
  ev.check("runtime.root.activePointer", active?.versionId === versionId && active?.runtime === "local-v11", { expected: `${versionId} local-v11`, actual: active });
  for (const c of readChannelsRaw(path.join(root, "data-v11", "private", "channels", "channels.json"))) for (const g of c.groups || []) if (typeof g.apiKey === "string") registerSecrets([g.apiKey]);

  let session;
  try {
    session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: `/canvas/${PROJECT_ID}` });
    ev.check("runtime.boot.health", session.health?.ok === true && session.health.protocolVersion === 12, { expected: "health ok, protocol 12", actual: session.health });
    const procs = getCanvasProcesses().filter((p) => (p.cmd || "").includes(root));
    const server = procs.find((p) => /--data-dir/.test(p.cmd || "") && /--port/.test(p.cmd || "") && /\bserve\b/.test(p.cmd || ""));
    const slotPath = path.join(root, "core", "versions", versionId);
    const explicitCoreUsed = Boolean(server && server.cmd.toLowerCase().includes(slotPath.toLowerCase()));
    const bundledUsed = Boolean(server && server.cmd.toLowerCase().includes("public-staging"));
    ev.check("runtime.server.usesExplicitNewRootCore", explicitCoreUsed && !bundledUsed, { expected: "server cmd uses root core slot v1.1.0-8f53e3604398 (new eb7af runtime), not bundled path", actual: { explicitCoreUsed, bundledUsed, serverPid: server?.pid || null, serverProcessCmdSanitized: server ? server.cmd.replace(/token[^ ]*/gi, "<redacted>").slice(0, 380) : null } });

    await session.uiWait(3000);
    const projectText = await session.page.evaluate(() => document.body.innerText);
    ev.check("q03.projectQianyue2.opened", projectText.includes("问月2"), { expected: "restored project 问月2 opened", actual: { url: session.page.url(), bodyChars: projectText.length, hasTitle: projectText.includes("问月2") } });
    const openPanel = session.page.getByRole("button", { name: "展开面板", exact: true }).filter({ visible: true }).first();
    if (await openPanel.count()) await openPanel.click();
    await session.uiWait(500);
    const panel = session.page.locator("aside[data-canvas-no-zoom]").first();
    await panel.waitFor({ state: "visible", timeout: 6000 });
    const canvasTab = panel.getByRole("button", { name: "画布", exact: true });
    if (await canvasTab.count()) await canvasTab.click();
    const search = panel.getByPlaceholder("搜索节点");
    await search.waitFor({ state: "visible", timeout: 6000 });
    await search.fill(TARGET_TITLE);
    await session.uiWait(500);
    if (!(await panel.locator("[data-node-item]").count())) {
      const listBtn = panel.getByRole("button", { name: "切换为列表" });
      if (await listBtn.count()) await listBtn.click();
      await session.uiWait(400);
    }
    const matched = await panel.locator("[data-node-item]").count();
    if (!matched) throw new Error("Q-03 node search returned no result for restored video title");
    const item = panel.locator("[data-node-item]").first();
    const itemText = (await item.innerText()).replace(/\s+/g, " ").slice(0, 200);
    await item.click();
    await session.uiWait(1400);
    const focus = await session.page.evaluate(({ id }) => {
      const play = [...document.querySelectorAll("button")].filter((b) => b.offsetParent !== null && (b.innerText || "").trim() === "播放视频");
      const target = document.querySelector(`video[data-canvas-video="${id}"]`);
      return { visiblePlayButtons: play.length, targetPresent: Boolean(target), targetCount: document.querySelectorAll(`video[data-canvas-video="${id}"]`).length, attrs: target ? { readyState: target.readyState, videoWidth: target.videoWidth, srcKind: (target.currentSrc || target.src || "").split(":")[0] } : null };
    }, { id: TARGET_VIDEO_ID });
    ev.writeJson("q03-node-focus.json", { title: TARGET_TITLE, matchedItems: matched, clickedItemText: itemText, focus, targetVideoId: TARGET_VIDEO_ID, targetVideoKey: TARGET_VIDEO_KEY });
    ev.check("q03.node.searchFocus.targetVideo", focus.targetPresent && focus.targetCount >= 1 && focus.visiblePlayButtons >= 1, { expected: "real side-panel search/focus yields target node video[data-canvas-video=RjKy…] and visible 播放视频", actual: { matched, clickedItemText: itemText, focus } });
    await ev.screenshot(session.page, "q03-01-qianyue2-focused-old-video.png");

    const playBtn = session.page.getByRole("button", { name: "播放视频", exact: true }).filter({ visible: true }).first();
    await playBtn.click();
    const playing = await waitFor(async () => {
      const v = await session.page.evaluate(async ({ id }) => {
        const el = document.querySelector(`video[data-canvas-video="${id}"]`);
        if (!el || el.readyState < 2 || !el.videoWidth) return null;
        try { await el.play(); } catch { /* user gesture already clicked play; ignore */ }
        const t1 = el.currentTime;
        await new Promise((r) => setTimeout(r, 1400));
        return {
          targetId: el.getAttribute("data-canvas-video"), readyState: el.readyState, videoWidth: el.videoWidth, videoHeight: el.videoHeight,
          duration: Number.isFinite(el.duration) ? el.duration : null, t1, currentTime: el.currentTime, advanced: el.currentTime - t1,
          paused: el.paused, ended: el.ended, errorCode: el.error ? el.error.code : null, srcKind: (el.currentSrc || el.src || "").split(":")[0],
        };
      }, { id: TARGET_VIDEO_ID });
      return v && v.readyState >= 3 ? v : null;
    }, { timeout: 30000, interval: 350, label: "Q-03 old restored video playback" });
    await session.uiWait(500);
    ev.writeJson("q03-old-video-playback.json", playing);
    ev.check("q03.video.readyState4.dimensions.duration", playing.readyState === 4 && playing.videoWidth === 1344 && playing.videoHeight === 768 && playing.duration >= 12.0 && playing.duration <= 12.5, { expected: "target video readyState 4, 1344x768, duration 12.25s (allow 12.0–12.5)", actual: playing });
    ev.check("q03.video.playbackAdvances", playing.paused === false && playing.ended === false && playing.advanced > 0.2 && playing.currentTime > 0.2 && playing.errorCode === null, { expected: "not paused/ended, no media error, currentTime advances >0.2s", actual: { t1: playing.t1, currentTime: playing.currentTime, advanced: playing.advanced, paused: playing.paused, ended: playing.ended, errorCode: playing.errorCode } });
    await ev.screenshot(session.page, "q03-02-qianyue2-old-video-playing.png");
    await session.page.evaluate(() => { for (const v of document.querySelectorAll("video")) { try { v.pause(); } catch { /* ignore */ } } });

    const videoProbePath = (kind) => `/api/assets/${kind}/${encodeURIComponent(TARGET_VIDEO_KEY)}`;
    const uiVideoRequests = session.network.apiRequests.filter((r) => r.path.includes(encodeURIComponent(TARGET_VIDEO_KEY)));
    const uiPreview = uiVideoRequests.filter((r) => r.path.startsWith("/api/assets/previews/"));
    const uiImages = uiVideoRequests.filter((r) => r.path.startsWith("/api/assets/images/"));
    ev.writeJson("q03-ui-video-key-requests.json", uiVideoRequests);
    // The UI storage client resolves a 204 fetch without reading the empty body;
    // Chromium/Playwright may report that unread-body fetch as ERR_ABORTED even
    // though fetch resolves {ok:true,status:204}. A 4xx/5xx still lands in
    // badResponses. Endpoint status 204 is separately proven below by direct
    // HTTP and in-renderer fetch (with body read).
    const uiProbeOk = (r) => r.status === 204 || (r.status === "failed" && r.failure === "net::ERR_ABORTED");
    const uiProbeArtifacts = uiVideoRequests.filter((r) => r.status === "failed");
    ev.check("q03.ui.previewProbeNo4xx", uiPreview.length >= 1 && uiPreview.every((r) => uiProbeOk(r) && (r.status !== 204 || (r.status >= 200 && r.status < 300))), { expected: "UI GET previews/video:<key>: HTTP 204 or Chromium ERR_ABORTED artifact for unread 204 body; no 4xx", actual: uiPreview.map((r) => ({ seq: r.seq, method: r.method, path: r.path, status: r.status, failure: r.failure || null })) });
    ev.check("q03.ui.imageProbeNo4xx", uiImages.length >= 1 && uiImages.every((r) => uiProbeOk(r) && (r.status !== 204 || (r.status >= 200 && r.status < 300))), { expected: "UI GET images/video:<key>: HTTP 204 or Chromium ERR_ABORTED artifact for unread 204 body; no 4xx", actual: uiImages.map((r) => ({ seq: r.seq, method: r.method, path: r.path, status: r.status, failure: r.failure || null })) });
    ev.check("q03.ui.zeroBadResponses", session.network.badResponses.length === 0, { expected: 0, actual: { count: session.network.badResponses.length, sample: session.network.badResponses.slice(0, 10) } });
    ev.check("q03.ui.zeroConsoleErrors", session.network.consoleErrors.length === 0, { expected: 0, actual: session.network.consoleErrors.slice(0, 10) });
    ev.check("q03.ui.zeroPageErrors", session.network.pageErrors.length === 0, { expected: 0, actual: session.network.pageErrors.slice(0, 10) });
    const onlyUnread204ProbeFailures = session.network.requestFailures.length > 0 && session.network.requestFailures.every((r) => r.failure === "net::ERR_ABORTED" && (r.path === `/api/assets/previews/${encodeURIComponent(TARGET_VIDEO_KEY)}` || r.path === `/api/assets/images/${encodeURIComponent(TARGET_VIDEO_KEY)}`));
    ev.check("q03.ui.requestFailures.onlyUnread204ProbeArtifacts", session.network.requestFailures.length === 0 || onlyUnread204ProbeFailures, { expected: "no real request failures; only optional Chromium ERR_ABORTED artifacts on the two unread 204 video-preview probes (verified 204 below)", actual: { count: session.network.requestFailures.length, failures: session.network.requestFailures.slice(0, 10), onlyUnread204ProbeFailures } });
    ev.check("q03.ui.zeroExternalRendererRequests", session.network.externalRendererRequests.length === 0, { expected: 0, actual: { count: session.network.externalRendererRequests.length, sample: session.network.externalRendererRequests.slice(0, 5) } });
    ev.writeJson("network.sanitized.json", session.networkSummary());

    const diskVideo = resolveAssetBinary(path.join(root, "data-v11"), "video", TARGET_VIDEO_KEY);
    if (!diskVideo.found || !diskVideo.binary) throw new Error("Q-03 fixture video original missing");
    const diskVideoHash = diskVideo.sha256;
    const enc = encodeURIComponent(TARGET_VIDEO_KEY);
    const [p, i, m] = await Promise.all([
      session.apiFetch(`/api/assets/previews/${enc}`),
      session.apiFetch(`/api/assets/images/${enc}`),
      session.apiFetch(`/api/assets/media/${enc}`),
    ]);
    const mediaHash = m.buffer ? sha256Buffer(m.buffer) : null;
    const pNoToken = await session.apiFetch(`/api/assets/previews/${enc}`, { includeToken: false });
    const pWrongToken = await session.apiFetch(`/api/assets/previews/${enc}`, { includeToken: false, headers: { "x-desktop-token": "wrong-token-q03-probe" } });
    const pWrongOrigin = await fetch(`${session.base}${videoProbePath("previews")}`, { headers: { "x-desktop-token": session.token || "", Origin: "http://evil.example" }, signal: AbortSignal.timeout(5000) }).catch(() => null);
    const mNoToken = await session.apiFetch(`/api/assets/media/${enc}`, { includeToken: false });
    const imgPrev = await session.apiFetch(`/api/assets/previews/${encodeURIComponent(EXPECTED_IMAGE_KEY)}`);
    const imgHash = imgPrev.buffer ? sha256Buffer(imgPrev.buffer) : null;
    // In-renderer fetch with body read resolves both 204 responses and avoids
    // the unread-body ERR_ABORTED artifact; capture status/bytes explicitly.
    const browserFetch = await session.page.evaluate(async ({ enc, token }) => {
      const out = {};
      for (const kind of ["previews", "images"]) {
        const r = await fetch(`/api/assets/${kind}/${enc}`, { headers: { "x-desktop-token": token } });
        const blob = await r.blob();
        out[kind] = { ok: r.ok, status: r.status, bodyBytes: blob.size, contentType: r.headers.get("content-type") };
      }
      return out;
    }, { enc, token: session.token });
    const direct = {
      videoKey: TARGET_VIDEO_KEY,
      previews: { status: p.status, contentType: p.contentType || null, bytes: p.buffer?.length || 0, bodyTextLength: typeof p.text === "string" ? p.text.length : null },
      images: { status: i.status, contentType: i.contentType || null, bytes: i.buffer?.length || 0, bodyTextLength: typeof i.text === "string" ? i.text.length : null },
      media: { status: m.status, contentType: m.contentType || null, bytes: m.buffer?.length || 0, sha256: mediaHash, equalsDiskOriginal: mediaHash === diskVideoHash, diskBytes: diskVideo.bytes, diskSha256: diskVideoHash },
      auth: { previewsNoToken: pNoToken.status, previewsWrongToken: pWrongToken.status, previewsWrongOrigin: pWrongOrigin ? pWrongOrigin.status : 0, mediaNoToken: mNoToken.status },
      imageFallbackPreserved: { key: EXPECTED_IMAGE_KEY, status: imgPrev.status, contentType: imgPrev.contentType || null, bytes: imgPrev.buffer?.length || 0, sha256: imgHash, equalsOriginalGeneratedImage: imgHash === EXPECTED_IMAGE_SHA },
      browserFetch,
      uiProbeArtifacts,
      note: "204 responses have empty bodies; no image/video bytes are fabricated for non-media preview probes.",
    };
    ev.writeJson("q03-direct-http-probes.json", direct);
    ev.check("q03.http.previews.video204", direct.previews.status === 204 && direct.previews.bytes === 0 && (!direct.previews.contentType), { expected: "GET /api/assets/previews/video:<key> -> 204, empty body, no image content-type", actual: direct.previews });
    ev.check("q03.http.images.video204", direct.images.status === 204 && direct.images.bytes === 0 && (!direct.images.contentType), { expected: "GET /api/assets/images/video:<key> -> 204, empty body, no image content-type", actual: direct.images });
    ev.check("q03.http.media.video200.originalBytes", direct.media.status === 200 && /^video\//i.test(direct.media.contentType || "") && direct.media.bytes === diskVideo.bytes && direct.media.equalsDiskOriginal, { expected: "GET /api/assets/media/video:<key> -> 200 video/*, bytes + SHA-256 identical to disk original", actual: direct.media });
    ev.check("q03.browserFetch.videoEndpoints204", browserFetch.previews?.ok === true && browserFetch.previews?.status === 204 && browserFetch.previews?.bodyBytes === 0 && browserFetch.previews?.contentType === null && browserFetch.images?.ok === true && browserFetch.images?.status === 204 && browserFetch.images?.bodyBytes === 0 && browserFetch.images?.contentType === null, { expected: "renderer fetch previews+images for video key resolves ok=true, status=204, empty body, no content-type", actual: browserFetch });
    ev.check("q03.http.authRetained", direct.auth.previewsNoToken === 401 && direct.auth.previewsWrongToken === 403 && direct.auth.previewsWrongOrigin === 403 && direct.auth.mediaNoToken === 401, { expected: "preview no token 401, wrong token 403, wrong Origin 403; media no token 401", actual: direct.auth });
    ev.check("q03.http.imageFallbackPreserved", direct.imageFallbackPreserved.status === 200 && /^image\/png/i.test(direct.imageFallbackPreserved.contentType || "") && direct.imageFallbackPreserved.bytes === 772014 && direct.imageFallbackPreserved.equalsOriginalGeneratedImage, { expected: "Q-02 unchanged: generated image preview -> 200 image/png original 772014 bytes SHA de9e6d…c8da8", actual: direct.imageFallbackPreserved });

    const c = await session.closeGracefully(); session = null;
    ev.check("q03.close.clean", Boolean(c && c.mainExited && c.mainAlive === false && c.serverAlive === false && c.portFree && !c.closeError), { expected: "normal close clean (main exited, server stopped, port free, no closeError)", actual: c });
  } finally {
    if (session && !session._closed) await session.closeGracefully().catch(() => undefined);
  }
}

async function main() {
  const args = parseArgs();
  if (args.help || !args["run-id"] || !args.root) {
    console.log("Usage: node scripts/qa/gray-q03.cjs --run-id <gray-...> --root <...root-q03> --ui-port 17964 --sut-exe <exe>");
    process.exit(args.help ? 0 : 2);
  }
  const runId = assertRunId(String(args["run-id"]));
  const ev = new CaseEvidence({ runId, caseId: "Q-03" });
  let status = "FAIL";
  try {
    await run(args, ev);
    status = ev.checks.every((c) => c.passed || c.severity !== "required") ? "PASS" : "FAIL";
  } catch (error) {
    ev.log("error", "case.fatal", { message: redactText(error.message || error).slice(0, 800) });
    ev.check("case.noFatalError", false, { expected: "no fatal exception", actual: redactText(error.message || error).slice(0, 600) });
    status = "FAIL";
  } finally {
    ev.finish(status, { note: "Zero-paid Q-03 verification on commit 8cfba2c explicit new runtime; no media generation performed." });
    process.exit(status === "PASS" ? 0 : 1);
  }
}
main();
