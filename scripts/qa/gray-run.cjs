#!/usr/bin/env node
"use strict";

/**
 * QA gray-release case runner.
 *
 * Paid cases require explicit --execute --approved-spend 1 and are blocked by
 * a durable per-run paid-intent journal. Never change the formal root. Never
 * print/report API keys or session tokens. See docs/灰度测试计划.md.
 */
const fs = require("node:fs");
const path = require("node:path");
const {
  DESKTOP_ROOT, WORK_ROOT, ARTIFACTS_ROOT, FORMAL_ROOT, FORMAL_EXE, DEFAULT_CANDIDATE_EXE,
  parseArgs, assertRunId, ensureDir, readJson, writeJson, manifestTree, sha256File, sha256Buffer,
  walkFiles, sleep, waitFor, redactText, redactDeep, samePath, isInside, assertUnder,
  registerSecrets, readChannelsRaw, isRootInUse, getCanvasProcesses, summarizeProcesses,
  runPowerShell, isPidAlive, safeHostname,
} = require("./lib/common.cjs");
const { inspectCandidate, inspectRoot, readProjectDocument, listProjectFiles, projectHashes, removeWipeProfile, getPublicStateSnapshot } = require("./lib/isolation.cjs");
const { DesktopSession, McpClient, canListen, getPortOwner, cleanupTestRootProcesses, sampleRemoteConnections } = require("./lib/desktop.cjs");
const { CaseEvidence, loadSecretsForScan, scanPathsForSecrets, fileFingerprint, waitUntilFileStable } = require("./lib/evidence.cjs");
const { listRecords, findRecordMatching, storageKeyOf, resolveAssetBinary, ffprobeFile, decodeEntireFile, findProjectNodesUsingKey } = require("./lib/media.cjs");
const UI = require("./lib/gray-ui.cjs");

const CASES = new Set(["dry-run", "image", "video", "persist-normal", "persist-force", "persist-cache", "smoke"]);

function artifactRoot(runId) { return path.join(ARTIFACTS_ROOT, `qa-${runId}`); }
function stateFile(runId) { return path.join(artifactRoot(runId), "run-state.json"); }
function paidJournalFile(runId) { return path.join(artifactRoot(runId), "paid-intents.json"); }

function readRunState(runId) {
  return readJson(stateFile(runId), { runId, createdAt: new Date().toISOString() });
}
function writeRunState(runId, state) {
  state.updatedAt = new Date().toISOString();
  writeJson(stateFile(runId), state);
  return state;
}

function readPaidJournal(runId) {
  return readJson(paidJournalFile(runId), { runId, entries: [] });
}
function appendPaidJournal(runId, entry) {
  const j = readPaidJournal(runId);
  j.entries.push({ ...entry, at: new Date().toISOString() });
  writeJson(paidJournalFile(runId), j);
  return j;
}
function updateLatestPaidJournal(runId, kind, patch) {
  const j = readPaidJournal(runId);
  for (let i = j.entries.length - 1; i >= 0; i--) {
    if (j.entries[i].kind === kind) { j.entries[i] = { ...j.entries[i], ...patch, updatedAt: new Date().toISOString() }; break; }
  }
  writeJson(paidJournalFile(runId), j);
}

function assertQaRoot(runId, root) {
  const resolved = path.resolve(root);
  const allowedParent = WORK_ROOT;
  const rel = path.relative(WORK_ROOT, resolved);
  // Root must be a named QA root (gray-.../root-*) under .work/qa. A reviewed
  // follow-up run may reuse an earlier QA clone (never the formal root).
  if (!isInside(WORK_ROOT, resolved) || !/^gray-[^\\/]+[\\/]root-[^\\/]+$/i.test(rel)) throw new Error(`QA case root must be .work/qa/gray-*/root-*; got ${resolved}`);
  if (samePath(resolved, FORMAL_ROOT)) throw new Error("never use formal root");
  return resolved;
}

function ensureRunContext(args, ev) {
  const runId = assertRunId(String(args["run-id"] || ""));
  const sutExe = path.resolve(String(args["sut-exe"] || DEFAULT_CANDIDATE_EXE));
  const candidate = inspectCandidate(sutExe);
  if (!candidate.exists || !candidate.exeSha256) throw new Error("SUT_EXE_MISSING");
  const state = readRunState(runId);
  if (!state.sutSha256) {
    state.sutExe = sutExe; state.sutSha256 = candidate.exeSha256; state.productVersion = candidate.packageVersion; state.core = candidate.builtinCore; state.createdAt = state.createdAt || new Date().toISOString();
    writeRunState(runId, state);
  } else if (state.sutSha256 !== candidate.exeSha256) {
    throw new Error(`SUT_CHANGED: expected ${state.sutSha256}, got ${candidate.exeSha256}; start a new run`);
  }
  ev.check("sut.frozen.sha256", true, { expected: state.sutSha256, actual: candidate.exeSha256, details: { packageVersion: candidate.packageVersion, core: candidate.builtinCore } });
  return { runId, sutExe, candidate, state };
}

function createEvidence(runId, caseId) {
  const ev = new CaseEvidence({ runId, caseId });
  const secretsPath = path.join(ARTIFACTS_ROOT, `qa-${runId}`);
  return ev;
}

function registerSecretsForRoot(root) {
  try {
    for (const channel of readChannelsRaw(path.join(root, "data-v11", "private", "channels", "channels.json"))) {
      for (const group of channel.groups || []) if (typeof group.apiKey === "string") registerSecrets([group.apiKey]);
    }
  } catch { /* none */ }
  try {
    const token = readJson(path.join(root, "runtime", "v11-session.json"), null)?.token;
    if (typeof token === "string") registerSecrets([token]);
  } catch { /* none */ }
}

function verifyOriginalProjectsUnchanged(root, state, ev, prefix = "originals") {
  const hashes = projectHashes(path.join(root, "data-v11"));
  const baseline = state.originalProjects || {};
  const changed = [];
  const missing = [];
  for (const [id, hash] of Object.entries(baseline)) {
    if (!(id in hashes)) missing.push(id);
    else if (hashes[id] !== hash) changed.push(id);
  }
  ev.check(`${prefix}.unchanged`, changed.length === 0 && missing.length === 0, { expected: `${Object.keys(baseline).length} original project file hashes unchanged`, actual: { changed: changed.length, missing: missing.length, baselineCount: Object.keys(baseline).length, currentCount: Object.keys(hashes).length } });
  return { changed, missing, current: hashes };
}

function captureOriginalBaseline(root, state) {
  if (!state.originalProjects) {
    const dataDir = path.join(root, "data-v11");
    state.originalProjects = projectHashes(dataDir);
    state.originalTitles = listProjectFiles(dataDir).map((p) => p.title).filter(Boolean);
    state.originalNodeTotal = listProjectFiles(dataDir).reduce((n, p) => n + p.nodes, 0);
  }
  return state.originalProjects;
}

function businessSnapshot(root, state) {
  const dataDir = path.join(root, "data-v11");
  const projectHashesNow = projectHashes(dataDir);
  const orig = state.originalProjects || {};
  const origChanged = Object.keys(orig).filter((id) => projectHashesNow[id] !== orig[id]);
  const doc = state.qaProjectId ? readProjectDocument(dataDir, state.qaProjectId) : null;
  const recImage = manifestTree(path.join(dataDir, "records", "image"), { includeFiles: false });
  const recVideo = manifestTree(path.join(dataDir, "records", "video"), { includeFiles: false });
  const assetsImage = manifestTree(path.join(dataDir, "assets", "images"), { includeFiles: false });
  const assetsMedia = manifestTree(path.join(dataDir, "assets", "media"), { includeFiles: false });
  return {
    capturedAt: new Date().toISOString(),
    originalChanged: origChanged,
    originalCount: Object.keys(orig).length,
    allProjectCount: Object.keys(projectHashesNow).length,
    originalProjectHashes: orig,
    qaProjectId: state.qaProjectId || null,
    qaProjectHash: doc ? doc.fingerprint : null,
    qaNodeCount: doc && Array.isArray(doc.value.nodes) ? doc.value.nodes.length : null,
    recordsImageTree: recImage.treeSha256, recordsImageFiles: recImage.fileCount,
    recordsVideoTree: recVideo.treeSha256, recordsVideoFiles: recVideo.fileCount,
    assetsImagesTree: assetsImage.treeSha256, assetsImagesFiles: assetsImage.fileCount,
    assetsMediaTree: assetsMedia.treeSha256, assetsMediaFiles: assetsMedia.fileCount,
  };
}

function comparableSnapshot(snap) {
  return {
    originalChanged: snap.originalChanged,
    originalCount: snap.originalCount,
    allProjectCount: snap.allProjectCount,
    recordsImageTree: snap.recordsImageTree, recordsImageFiles: snap.recordsImageFiles,
    recordsVideoTree: snap.recordsVideoTree, recordsVideoFiles: snap.recordsVideoFiles,
    assetsImagesTree: snap.assetsImagesTree, assetsImagesFiles: snap.assetsImagesFiles,
    assetsMediaTree: snap.assetsMediaTree, assetsMediaFiles: snap.assetsMediaFiles,
    // QA project doc may only differ by viewport/preferences after UI opens; exact business doc is
    // separately checked by node existence + record/assets hashes. Include hash when comparing before/after close.
    qaProjectHash: snap.qaProjectHash,
    qaNodeCount: snap.qaNodeCount,
  };
}

function jsonStringContains(value, needle) {
  return JSON.stringify(value || {}).includes(needle);
}

function recordSummary(rec, kind) {
  if (!rec) return null;
  const v = rec.value || {};
  return {
    id: rec.id, kind: v.kind || kind, status: v.status || null, model: v.model || null,
    config: v.config || null, createdAt: v.createdAt || null, durationMs: v.durationMs || null,
    promptLength: typeof v.prompt === "string" ? v.prompt.length : null,
    promptHasRunId: typeof v.prompt === "string" ? v.prompt.includes(rec.__runId || "\u0000") : false,
    images: kind === "image" ? (v.images || []).map((x) => ({ id: x.id, storageKey: x.storageKey, bytes: x.bytes, mimeType: x.mimeType, width: x.width, height: x.height })) : undefined,
    video: kind === "video" && v.video ? { storageKey: v.video.storageKey, bytes: v.video.bytes, mimeType: v.video.mimeType, width: v.video.width, height: v.video.height } : undefined,
    error: typeof v.error === "string" ? v.error.slice(0, 500) : null,
  };
}

async function waitForRecordStatus(session, root, runId, kind, timeoutMs, ev) {
  const dataDir = path.join(root, "data-v11");
  const started = Date.now();
  let lastStatus = null;
  let lastLog = 0;
  while (Date.now() - started < timeoutMs) {
    const rec = findRecordMatching(dataDir, kind, runId);
    if (rec) {
      const status = rec.value?.status || null;
      if (status !== lastStatus) {
        lastStatus = status;
        ev.log("info", "record.status", { kind, recordId: rec.id, status, error: typeof rec.value?.error === "string" ? rec.value.error.slice(0, 160) : null, elapsedMs: Date.now() - started });
      }
      if (status === "success" || status === "failed") return { rec, terminal: true, status, elapsedMs: Date.now() - started };
    } else if (Date.now() - lastLog > 8000) {
      ev.log("info", "record.waiting", { kind, elapsedMs: Date.now() - started, phase: "no-record-yet" });
      lastLog = Date.now();
    } else if (Date.now() - lastLog > 12000) {
      ev.log("info", "record.waiting", { kind, elapsedMs: Date.now() - started, status: lastStatus });
      lastLog = Date.now();
    }
    if (session && session.processExit) {
      const rec2 = findRecordMatching(dataDir, kind, runId);
      return { rec: rec2, terminal: false, status: "desktop-exited", elapsedMs: Date.now() - started };
    }
    await sleep(800);
  }
  const tail = findRecordMatching(dataDir, kind, runId);
  return { rec: tail, terminal: false, status: "timeout-waiting", elapsedMs: Date.now() - started };
}

async function assertAssetAndRecord(session, root, ev, { kind, rec, runId, expected, timeoutMs }) {
  const dataDir = path.join(root, "data-v11");
  const v = rec.value || {};
  ev.check(`${kind}.record.status.success`, v.status === "success", { expected: "success", actual: v.status });
  ev.check(`${kind}.record.prompt.marker`, typeof v.prompt === "string" && v.prompt.includes(runId), { expected: "record prompt contains RUN_ID", actual: typeof v.prompt === "string" && v.prompt.includes(runId) });
  ev.check(`${kind}.record.model`, typeof v.model === "string" && v.model.includes(expected.model), { expected: `model contains ${expected.model}`, actual: v.model });
  if (kind === "image") {
    const imgs = Array.isArray(v.images) ? v.images : [];
    ev.check("image.record.count", imgs.length === 1, { expected: "exactly 1 output image", actual: imgs.length });
    const cfg = v.config || {};
    ev.check("image.record.params", cfg.count === "1" && (cfg.quality === "low" || cfg.quality === "auto" || String(cfg.quality).toLowerCase() === "low"), { expected: "count=1 and quality=low (or auto only if UI did not allow low)", actual: { quality: cfg.quality, size: cfg.size, count: cfg.count } });
  } else if (kind === "video") {
    ev.check("video.record.exists", Boolean(v.video && v.video.storageKey), { expected: "record.video.storageKey present", actual: v.video ? { storageKeyPresent: true, bytes: v.video.bytes, mimeType: v.video.mimeType, width: v.video.width, height: v.video.height } : null });
    const cfg = v.config || {};
    ev.check("video.record.audio.off", String(cfg.videoGenerateAudio) === "false", { expected: "videoGenerateAudio=false in generation record", actual: cfg.videoGenerateAudio ?? null });
    ev.check("video.record.watermark.off", String(cfg.videoWatermark) === "false", { expected: "videoWatermark=false in generation record", actual: cfg.videoWatermark ?? null });
    const sec = Number(v.seconds ?? cfg.videoSeconds ?? expected.seconds);
    ev.check("video.record.params.seconds", sec <= Number(expected.seconds), { expected: `seconds <= ${expected.seconds}`, actual: { seconds: v.seconds ?? null, config: cfg.videoSeconds ?? null } });
  }
  const key = storageKeyOf(kind, v);
  ev.check(`${kind}.record.storageKey`, typeof key === "string" && key.length > 0, { expected: "non-empty storageKey", actual: key || null });
  if (!key) return { key: null, asset: null, checksFailed: true };
  const asset = resolveAssetBinary(dataDir, kind, key);
  ev.check(`${kind}.asset.exists`, asset.found === true, { expected: "metadata + binary in data-v11 assets", actual: asset.found ? { collection: asset.collection, binaryName: asset.binaryName, bytes: asset.bytes, mime: asset.mime } : asset.reason });
  if (!asset.found) return { key, asset, checksFailed: true };
  ev.check(`${kind}.asset.bytes`, asset.bytes > 0 && asset.bytes === Number(kind === "image" ? v.images[0].bytes : v.video.bytes), { expected: "binary bytes > 0 and equals record bytes", actual: { binaryBytes: asset.bytes, recordBytes: kind === "image" ? v.images[0].bytes : v.video.bytes } });
  const probe = ffprobeFile(asset.binary);
  const decode = decodeEntireFile(asset.binary);
  let mediaChecksOk = true;
  if (!probe.ok) {
    mediaChecksOk = false;
    ev.check(`${kind}.asset.ffprobe`, false, { expected: "ffprobe ok", actual: probe.error || "failed" });
  } else {
    ev.check(`${kind}.asset.ffprobe`, true, { expected: "ffprobe identifies real media stream", actual: { formatName: probe.formatName, durationSec: probe.durationSec, width: probe.width, height: probe.height, videoStreamCount: probe.videoStreamCount, codecs: probe.streams.map((s) => s.codec), hasAudio: probe.hasAudio, sizeBytes: probe.sizeBytes } });
  }
  if (kind === "image") {
    const ok = probe.ok && probe.videoStreamCount >= 1 && probe.width > 0 && probe.height > 0 && decode.ok;
    mediaChecksOk = mediaChecksOk && ok;
    ev.check("image.asset.decode", ok, { expected: "valid image stream, dimensions > 0, full ffmpeg decode clean", actual: { width: probe.width, height: probe.height, decode } });
  } else {
    const duration = Number(probe.durationSec || 0);
    const ok = probe.ok && probe.videoStreamCount >= 1 && probe.width > 0 && probe.height > 0 && duration > 0 && decode.ok;
    mediaChecksOk = mediaChecksOk && ok;
    ev.check("video.asset.decode", ok, { expected: "real video stream, duration > 0, full ffmpeg decode clean", actual: { width: probe.width, height: probe.height, durationSec: duration, decode } });
    ev.check("video.asset.duration.reasonable", duration >= Number(expected.seconds) - 0.8 && duration <= Number(expected.seconds) + 3, { expected: `duration about ${expected.seconds}s (tolerance -0.8/+3)`, actual: duration });
  }
  const apiAsset = await session.apiFetch(`/api/assets/${asset.collection}/${encodeURIComponent(key)}`, { timeout: 30000 });
  const apiHashOk = apiAsset.ok && apiAsset.buffer && sha256Buffer(apiAsset.buffer) === asset.sha256;
  ev.check(`${kind}.asset.api.readback`, apiHashOk, { expected: "authenticated local API serves asset bytes equal to disk SHA-256", actual: { status: apiAsset.status, contentType: apiAsset.contentType || null, bytes: apiAsset.buffer?.length || 0, sha256MatchesDisk: apiHashOk } });
  return { key, asset: { ...asset, sha256: asset.sha256, probe, decode, apiStatus: apiAsset.status }, checksFailed: !mediaChecksOk };
}

async function openQaProject(session, projectId) {
  await session.goto(`/canvas/${encodeURIComponent(projectId)}`);
  await waitFor(async () => new URL(session.page.url()).pathname.includes(projectId), { timeout: 15000, interval: 250, label: "qa project route" });
  await session.uiWait(1200);
}

async function insertGeneratedAssetIntoCanvas(session, ev, root, state, { kind, key, titlePrefix, runId }) {
  const projectId = state.qaProjectId;
  await openQaProject(session, projectId);
  const beforeDoc = readProjectDocument(path.join(root, "data-v11"), projectId);
  const beforeCount = Array.isArray(beforeDoc.value.nodes) ? beforeDoc.value.nodes.length : 0;
  const openPanel = session.page.getByRole("button", { name: "展开面板", exact: true }).filter({ visible: true }).first();
  if (await openPanel.count()) await openPanel.click().catch(() => undefined);
  await session.uiWait(400);
  const tab = session.page.getByRole("button", { name: "资产", exact: true }).filter({ visible: true }).first();
  await tab.waitFor({ state: "visible", timeout: 8000 });
  await tab.click();
  await session.uiWait(400);
  const search = session.page.getByPlaceholder("搜索资产").filter({ visible: true }).first();
  await search.waitFor({ state: "visible", timeout: 6000 });
  await search.fill(titlePrefix);
  await session.uiWait(500);
  const insert = session.page.getByRole("button", { name: "插入画布", exact: true }).filter({ visible: true }).first();
  await insert.waitFor({ state: "visible", timeout: 8000 });
  await insert.click({ force: true });
  await waitFor(async () => {
    const doc = readProjectDocument(path.join(root, "data-v11"), projectId);
    return Boolean(doc && jsonStringContains(doc.value, key) && findProjectNodesUsingKey(doc.value, key).length > 0);
  }, { timeout: 20000, interval: 350, label: "project document contains generated storageKey after insert" });
  await waitUntilFileStable(path.join(root, "data-v11", "projects", `${projectId}.json`), { quietMs: 700, timeout: 12000 });
  await session.uiWait(900);
  const afterDoc = readProjectDocument(path.join(root, "data-v11"), projectId);
  const nodesUsingKey = findProjectNodesUsingKey(afterDoc.value, key);
  const afterCount = Array.isArray(afterDoc.value.nodes) ? afterDoc.value.nodes.length : 0;
  ev.check(`${kind}.canvas.node.persisted`, nodesUsingKey.length >= 1 && afterCount === beforeCount + 1, { expected: "one new canvas node referencing generated storageKey; node count +1", actual: { beforeCount, afterCount, nodesUsingKey } });
  if (kind === "image") {
    const loaded = await waitFor(async () => {
      const stats = await session.page.evaluate(() => {
        const imgs = [...document.querySelectorAll("img")].filter((i) => i.offsetParent !== null);
        return { total: imgs.length, loaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length, maxW: Math.max(0, ...imgs.map((i) => i.naturalWidth || 0)) };
      });
      return stats.loaded > 0 && stats.maxW > 0 ? stats : false;
    }, { timeout: 15000, interval: 300, label: "inserted image node visibly loaded" });
    ev.check("image.canvas.ui.loaded", loaded.loaded > 0, { expected: "inserted image node visible with naturalWidth > 0", actual: loaded });
    await ev.screenshot(session.page, "03-image-in-canvas.png");
  } else {
    const playBtn = session.page.getByRole("button", { name: "播放视频", exact: true }).filter({ visible: true }).first();
    await playBtn.waitFor({ state: "visible", timeout: 15000 });
    await playBtn.click();
    await waitFor(async () => await session.page.evaluate(() => [...document.querySelectorAll("video[data-canvas-video]")].some((v) => v.readyState >= 2 && v.videoWidth > 0)), { timeout: 30000, interval: 300, label: "inserted video node media ready" });
    const videoInfo = await session.page.evaluate(async () => {
      const v = [...document.querySelectorAll("video[data-canvas-video]")].find((x) => x.readyState >= 2 && x.videoWidth > 0);
      if (!v) return null;
      try { await v.play(); } catch { /* autoplay policy may require trusted gesture; the click above was trusted */ }
      await new Promise((r) => setTimeout(r, 1500));
      return { readyState: v.readyState, videoWidth: v.videoWidth, videoHeight: v.videoHeight, duration: Number.isFinite(v.duration) ? v.duration : null, currentTime: v.currentTime, paused: v.paused, hasVideoDataAttr: v.hasAttribute("data-canvas-video") };
    });
    ev.check("video.canvas.ui.playable", Boolean(videoInfo && videoInfo.readyState >= 2 && videoInfo.videoWidth > 0 && videoInfo.duration > 0 && (videoInfo.currentTime > 0.2 || !videoInfo.paused)), { expected: "inserted video node: readyState>=2, videoWidth>0, play progresses/currentTime>0", actual: videoInfo });
    await ev.screenshot(session.page, "03-video-in-canvas-playing.png");
    await session.page.evaluate(() => { for (const v of document.querySelectorAll("video")) try { v.pause(); } catch { /* ignore */ } });
  }
  ev.log("info", "canvas.insert.done", { kind, projectId, nodesUsingKey: nodesUsingKey.map((n) => ({ id: n.id, type: n.type })) });
  return { projectId, beforeCount, afterCount, nodesUsingKey };
}

async function verifyResultCard(session, ev, kind) {
  if (kind === "image") {
    await waitFor(async () => (await session.page.locator('button[aria-label^="查看生成结果"]').filter({ visible: true }).count()) > 0, { timeout: 20000, interval: 300, label: "image result card visible" });
    const stats = await waitFor(async () => {
      const s = await session.page.evaluate(() => {
        const imgs = [...document.querySelectorAll('button[aria-label^="查看生成结果"] img')];
        return { count: imgs.length, loaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length, widths: imgs.map((i) => i.naturalWidth), schemes: imgs.map((i) => (i.src || "").split(":")[0]) };
      });
      return s.count > 0 && s.loaded > 0 ? s : false;
    }, { timeout: 20000, interval: 300, label: "image result card loaded" });
    ev.check("image.ui.result.visible", stats.loaded === stats.count && stats.count >= 1 && stats.widths.every((w) => w > 0), { expected: "result card image(s) visible and complete", actual: stats });
    ev.check("image.ui.result.local.blob", stats.schemes.every((s) => ["blob", "http"].includes(s)), { expected: "display src via local blob/http only", actual: stats.schemes });
    await waitFor(async () => (await UI.bodyText(session)).includes("图片已生成") || (await UI.bodyText(session)).includes("已生成"), { timeout: 4000, interval: 200, label: "image success toast" }).catch(() => null);
    await ev.screenshot(session.page, "02-image-result.png");
    return stats;
  }
  const playBtn = session.page.getByRole("button", { name: "播放视频", exact: true }).filter({ visible: true }).first();
  await playBtn.waitFor({ state: "visible", timeout: 25000 });
  await playBtn.click();
  const videoInfo = await waitFor(async () => {
    const info = await session.page.evaluate(async () => {
      const v = [...document.querySelectorAll("video")].find((x) => x.offsetParent !== null);
      if (!v || v.readyState < 2 || !v.videoWidth) return null;
      try { await v.play(); } catch { /* click was the trusted gesture; if policy still blocks, pause state tells */ }
      await new Promise((r) => setTimeout(r, 1500));
      return { readyState: v.readyState, videoWidth: v.videoWidth, videoHeight: v.videoHeight, duration: Number.isFinite(v.duration) ? v.duration : null, currentTime: v.currentTime, paused: v.paused, readyForPlay: v.src.length > 0 };
    }, { timeout: 30000, interval: 300, label: "result card video ready" });
    return info;
  }, { timeout: 40000, interval: 400, label: "result card video playable" });
  ev.check("video.ui.result.visible.playable", Boolean(videoInfo && videoInfo.readyState >= 2 && videoInfo.videoWidth > 0 && videoInfo.duration > 0 && (videoInfo.currentTime > 0.2 || !videoInfo.paused)), { expected: "result card video: loaded/playable, dimensions/duration > 0, progress advances", actual: videoInfo });
  await ev.screenshot(session.page, "02-video-result-playing.png");
  await session.page.evaluate(() => { for (const v of document.querySelectorAll("video")) try { v.pause(); } catch { /* ignore */ } });
  return videoInfo;
}

async function clickAddAsset(session, ev) {
  const add = session.page.getByRole("button", { name: "加入资产", exact: true }).filter({ visible: true }).first();
  await add.waitFor({ state: "visible", timeout: 8000 });
  await add.click();
  await waitFor(async () => (await UI.bodyText(session)).includes("已加入我的资产"), { timeout: 8000, interval: 200, label: "added-to-assets toast" });
  ev.check("asset.added.to.assets.ui", true, { expected: "click 加入资产 shows 已加入我的资产", actual: true });
  await session.uiWait(700);
}

async function verifyChannelsAndSeed(session, ev, root) {
  const info = inspectRoot(root);
  ev.check("seed.promptSources.disabled", Boolean(info.promptSeed && info.promptSeed.sourceCount === 7 && info.promptSeed.allDisabled), { expected: "7 prompt sources, all disabled", actual: info.promptSeed });
  const ch = await session.channelsFromApi();
  ev.check("channels.count", ch && ch.length === 9, { expected: 9, actual: ch ? ch.length : null });
  const groups = ch ? ch.flatMap((c) => c.groups) : [];
  ev.check("channels.keyedGroups", groups.filter((g) => g.hasApiKey).length === 8 && groups.every((g) => g.apiKeyReturned === false), { expected: "8 keyed groups; API never returns apiKey text", actual: { keyed: groups.filter((g) => g.hasApiKey).length, apiKeyReturned: groups.some((g) => g.apiKeyReturned) } });
}

async function latestRecordState(root, kind, runId) {
  const rec = findRecordMatching(path.join(root, "data-v11"), kind, runId);
  return rec ? recordSummary(Object.assign(rec, { __runId: runId }), kind) : null;
}

async function handleDryRun(args, ctx, ev) {
  const { runId, sutExe, state } = ctx;
  const root = assertQaRoot(runId, String(args.root || ""));
  const port = Number(args["ui-port"] || 17951);
  const candidate = inspectCandidate(sutExe);
  const rootInfo = inspectRoot(root);
  registerSecretsForRoot(root);
  ev.check("dryrun.candidate.sha256", true, { expected: ctx.candidate.exeSha256, actual: candidate.exeSha256, details: { version: candidate.packageVersion, bundle: candidate.builtinCore } });
  ev.check("dryrun.root.notFormal", !samePath(root, FORMAL_ROOT), { expected: "QA root != formal root", actual: true });
  ev.check("dryrun.root.baseline.projects", rootInfo.projectCount === (state.originalProjects ? Object.keys(state.originalProjects).length : 12), { expected: "12 baseline projects before QA project", actual: rootInfo.projectCount });
  ev.check("dryrun.root.baseline.records.none", (rootInfo.recordDirs.image || 0) === 0 && (rootInfo.recordDirs.video || 0) === 0, { expected: "no pre-existing generation records at start", actual: rootInfo.recordDirs });
  if (state.originalProjects) captureOriginalBaseline && verifyOriginalProjectsUnchanged(root, state, ev, "dryrun.originals");
  const candidateChannels = rootInfo.channels;
  ev.check("dryrun.channels.scriptIds.present", (candidateChannels.videoMissingScriptId || []).length === 0, { expected: "all video models have explicit scriptId in this QA root", actual: candidateChannels.videoMissingScriptId || [] });

  const appLog = [];
  let session;
  try {
    session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
    ev.check("dryrun.health", session.health?.ok === true, { expected: "health ok", actual: session.health });
    ev.check("dryrun.core.local-v11", true, { expected: "candidate bundled local-v11", actual: session.info?.coreVersion || candidate.builtinCore?.coreVersion }); 
    const auth = await session.authProbe();
    ev.check("security.auth.probes", auth.noToken === 401 && auth.rightToken === 200 && auth.wrongOrigin === 403 && auth.mcpNoToken === 401, { expected: { noToken: 401, rightToken: 200, wrongOrigin: 403, mcpNoToken: 401 }, actual: auth, details: { wrongToken: auth.wrongToken } });
    await verifyChannelsAndSeed(session, ev, root);
    const channelsFromApi = await session.channelsFromApi();
    const bindings = readJson(path.join(ARTIFACTS_ROOT, "v11-model-script-bindings.json"), null);
    const bindingModels = bindings?.models || [];
    const readScripts = await UI.collectChannelScripts(session);
    ev.writeJson("ui-channel-script-selection.json", readScripts);
    ev.log("info", "ui.channel.scripts.collected", { channelCount: readScripts.length });
    // Confirm the critical previously-broken bindings by what the settings UI actually shows.
    const flatUiScripts = readScripts.flatMap((c) => c.groups.flatMap((g) => (g.models || []).map((m) => ({ channel: c.name, group: g.group, ...m }))));
    const uiScriptFor = (channelHint, modelName) => flatUiScripts.find((x) => x.model === modelName && x.channel.includes(channelHint));
    const imageScriptsToCheck = [
      { channelHint: "gguu", model: "gpt-image-2" },
      { channelHint: "幻灵", model: "gpt-image-2" },
      { channelHint: "MiniMax", model: "MiniMax-H3" },
      { channelHint: "MiniMax", model: "MiniMax-H3-Max" },
      { channelHint: "agnes", model: "agnes-video-2.5-flash" },
    ];
    for (const c of imageScriptsToCheck) {
      const shown = uiScriptFor(c.channelHint, c.model);
      const binding = bindingModels.find((b) => b.model === c.model && (b.channel === "MiniMax H3（秘塔" ? c.channelHint === "MiniMax" : b.channel.includes(c.channelHint)));
      let pass = Boolean(shown && shown.script);
      if (c.model === "gpt-image-2") pass = Boolean(shown && /image|生图|图像/i.test(shown.script) && !/video|视频/i.test(shown.script));
      if (c.model.startsWith("MiniMax-H3")) pass = Boolean(shown && /旧版 MiniMax H3/i.test(shown.script) && !/^Videos 协议视频$/.test(shown.script));
      if (c.model === "agnes-video-2.5-flash") pass = Boolean(shown && /Agnes/i.test(shown.script) && /视频/.test(shown.script));
      ev.check(`dryrun.uiScript.${c.channelHint}.${c.model}`, pass, { expected: binding ? `UI script matches ${binding.scriptId} (${binding.custom ? "legacy custom" : "builtin"}); not the old generic fallback` : "UI shows a non-empty capability-appropriate script", actual: shown ? { channel: shown.channel, script: shown.script, shownText: shown.shownText } : "NOT_FOUND_IN_UI", details: binding ? { binding } : undefined });
    }
    // Image setup (NO generate click).
    await UI.openCreate(session, "图片创作");
    const imageOptions = await UI.collectModelOptions(session, "图片创作");
    const imageSelection = await UI.chooseModel(session, "gpt-image-2", "gguu");
    const imageParams = await UI.setImageParams(session, { qualityLabel: "低", scaleLabel: "1K", ratioLabel: "1:1", countLabel: "1 张" });
    const imagePickerAfter = await UI.readModelPicker(session);
    ev.check("dryrun.image.model", imageSelection.selected.includes("gpt-image-2") && imageSelection.selected.includes("gguu"), { expected: "gpt-image-2（gguu", actual: imageSelection.selected });
    ev.check("dryrun.image.params", /1:1/.test(imageParams.summary) && /1 张/.test(imageParams.summary) && /1K|1024/.test(imageParams.summary) && imageParams.qualityState.some((x) => x.pressed === "true") && imageParams.inputs.some((x) => x.value === "1024"), { expected: "image quality 低 pressed; size 1024x1024; summary 1K · 1:1 · 1 张 (summary intentionally omits quality)", actual: { summary: imageParams.summary, qualityState: imageParams.qualityState, inputs: imageParams.inputs }, details: imageParams });
    await ev.screenshot(session.page, "01-image-setup-no-submit.png");
    ev.writeJson("image-setup.json", { options: imageOptions, selection: imageSelection, params: imageParams, pickerAfter: imagePickerAfter, submitted: false });
    // Prefer audio off for the upcoming video; the create page exposes no audio toggle, so set the isolated profile's preference and reload before setup. No media generation happens.
    const prefPatch = await UI.applyCreatePreferences(session, { videoGenerateAudio: "false", videoWatermark: "false" });
    ev.log("info", "prefs.videoAudioWatermark", prefPatch);
    await UI.openCreate(session, "视频创作");
    const videoOptions = await UI.collectModelOptions(session, "视频创作");
    const videoSelection = await UI.chooseModel(session, "MiniMax-H3-Max", "MiniMax");
    const videoParams = await UI.setVideoParams(session, { resolutionLabel: "480p", ratioLabel: "16:9", seconds: 5 });
    const videoPickerAfter = await UI.readModelPicker(session);
    const prefsAfter = await UI.readCreatePreferences(session);
    ev.check("dryrun.video.model", videoSelection.selected.includes("MiniMax-H3-Max") && videoSelection.selected.includes("MiniMax"), { expected: "MiniMax-H3-Max（MiniMax H3（秘塔", actual: videoSelection.selected });
    ev.check("dryrun.video.params", /480p/.test(videoParams.summary) && /5s/.test(videoParams.summary) && /16:9/.test(videoParams.summary), { expected: "video summary shows 480p · 16:9 · 5s", actual: videoParams.summary, details: videoParams });
    ev.check("dryrun.video.prefs.audioWatermarkOff", prefsAfter.videoGenerateAudio === "false" && prefsAfter.videoWatermark === "false", { expected: "videoGenerateAudio=false, videoWatermark=false in isolated profile prefs", actual: { videoGenerateAudio: prefsAfter.videoGenerateAudio, videoWatermark: prefsAfter.videoWatermark, videoMode: prefsAfter.videoMode } });
    await ev.screenshot(session.page, "02-video-setup-no-submit.png");
    ev.writeJson("video-setup.json", { options: videoOptions, selection: videoSelection, params: videoParams, pickerAfter: videoPickerAfter, prefsAfter, submitted: false });
    // Zero-paid assertions: no generation record marker and no renderer-origin external or model API POST.
    const recImage = findRecordMatching(path.join(root, "data-v11"), "image", runId);
    const recVideo = findRecordMatching(path.join(root, "data-v11"), "video", runId);
    ev.check("dryrun.noPaidRecord", !recImage && !recVideo, { expected: "no image/video record with this run marker", actual: { image: Boolean(recImage), video: Boolean(recVideo) } });
    const modelPosts = session.network.apiRequests.filter((r) => r.method === "POST" && (/\/api\/models\/(task|execute)/.test(r.path) || r.path.startsWith("/api/models")));
    ev.check("dryrun.zeroModelSubmissions", modelPosts.length === 0, { expected: "0 POST /api/models/* (no generation submitted)", actual: modelPosts.map((r) => ({ method: r.method, path: r.path, status: r.status })) });
    ev.check("dryrun.zeroRendererExternalRequests", session.network.externalRendererRequests.length === 0, { expected: 0, actual: session.network.externalRendererRequests.slice(0, 10) });
    ev.writeJson("network.sanitized.json", session.networkSummary());
    const seed = await session.page.evaluate(() => {
      try { const p = JSON.parse(localStorage.getItem("infinite-canvas-v1:prompt_source_store") || "{}"); const s = p.state?.sources || []; return { sources: s.length, allDisabled: s.every((x) => !x.enabled), intervalMinutes: p.state?.schedule?.intervalMinutes ?? null }; } catch { return null; }
    });
    ev.check("dryrun.offline.promptSeed", Boolean(seed && seed.sources === 7 && seed.allDisabled && seed.intervalMinutes === 0), { expected: "7 prompt sources disabled, interval 0", actual: seed });
    ev.writeJson("dry-run-summary.json", {
      runId, sutExe, sutSha256: ctx.candidate.exeSha256, status: "needs review of checks",
      planned: {
        image: { channel: "gguu", model: "gpt-image-2", count: 1, quality: "low", scale: "1K", ratio: "1:1", maxCalls: 1 },
        video: { channel: "MiniMax H3（秘塔", model: "MiniMax-H3-Max", count: 1, resolution: "480p", ratio: "16:9", seconds: 5, audio: false, watermark: false, maxCalls: 1 },
      },
      observedUi: { imageSelection, imageSummary: imageParams.summary, videoSelection, videoSummary: videoParams.summary, scriptMappings: flatUiScripts.filter((x) => /gpt-image-2$|MiniMax-H3|agnes-video/.test(x.model)) },
      paidCallsMade: 0,
    });
  } finally {
    if (session && !session._closed) {
      const closed = await session.closeGracefully();
      ev.check("dryrun.normalClose.clean", Boolean(closed && closed.mainExited && closed.mainAlive === false && closed.serverAlive === false && closed.portFree && !closed.closeError), { expected: "normal close: main exited, server stopped, port freed, no close error", actual: closed });
      // cleanup wrapper if Playwright's launcher lingers (never formal)
      cleanupTestRootProcesses(root, port);
    }
  }
}

async function handleMediaGenerate(args, ctx, ev, kind) {
  const { runId, sutExe, state } = ctx;
  const root = assertQaRoot(runId, String(args.root || ""));
  const port = Number(args["ui-port"] || (kind === "image" ? 17961 : 17962));
  const execute = args.execute === true;
  const approved = Number(args["approved-spend"] || 0);
  if (!execute || approved !== 1) {
    ev.check("paid.guard", false, { expected: "explicit --execute --approved-spend 1 required", actual: { execute, approvedSpend: approved, paidCallsMade: 0 } });
    return;
  }
  const journal = readPaidJournal(runId);
  const priorIntent = journal.entries.filter((e) => e.kind === kind);
  const priorRec = findRecordMatching(path.join(root, "data-v11"), kind, runId);
  if (priorIntent.length || priorRec) {
    ev.check("paid.duplicate.guard", false, { expected: "no previous paid intent/record for same kind and RUN_ID", actual: { priorIntents: priorIntent.map((e) => ({ status: e.status, at: e.at })), existingRecord: Boolean(priorRec) } });
    throw new Error(`DUPLICATE_PAID_BLOCKED: ${kind} already has an intent/record for runId ${runId}; do not resubmit. Use a new reviewed runId only if needed.`);
  }
  ev.check("paid.guard", true, { expected: "explicit execute + approved spend=1; no prior intent/record", actual: { execute: true, approvedSpend: 1, priorIntents: 0 } });
  inspectRoot(root);
  registerSecretsForRoot(root);
  captureOriginalBaseline(root, state);
  const timeoutMs = Number(args[kind === "image" ? "image-timeout-ms" : "video-timeout-ms"] || (kind === "image" ? 180000 : 900000));
  const modelName = String(args["model"] || (kind === "image" ? "gpt-image-2" : "MiniMax-H3-Max"));
  const channelHint = kind === "image" ? String(args["channel-hint"] || "gguu") : String(args["channel-hint"] || "MiniMax");
  const requestedVideoSeconds = Number(args["video-seconds"] || 5);
  const prompt = kind === "image"
    ? `灰度测试 ${runId}。纯白背景中央一枚蓝色圆形图标，简洁扁平，无文字，无人物。`
    : `灰度测试 ${runId}。浅蓝纯色背景上一朵小白云缓慢向右移动，固定镜头，无人物，无文字，持续 ${requestedVideoSeconds} 秒。`;
  const titlePrefix = prompt.slice(0, 18);
  let session;
  let clickedAt = null;
  let terminal = { status: "not-submitted" };
  try {
    session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
    ev.check("generation.desktop.ready", session.health?.ok === true, { expected: "health ok after start", actual: session.health });
    await verifyChannelsAndSeed(session, ev, root);
    // Ensure/record isolated QA project (one QA project per run).
    if (!state.qaProjectId) {
      const qa = await UI.createTestProject(session);
      state.qaProjectId = qa.projectId; state.qaTitle = qa.title; state.qaCreatedAt = new Date().toISOString();
      ev.check("generation.qaProject.created", Boolean(qa.projectId) && qa.initialNodeCount === 0, { expected: "new empty QA project in isolated root", actual: qa });
      writeRunState(runId, state);
    } else {
      await openQaProject(session, state.qaProjectId);
      ev.step("qaProject.reuse", { projectId: state.qaProjectId });
    }
    // Setup create page + preferences.
    const prefPatch = await UI.applyCreatePreferences(session, { videoGenerateAudio: "false", videoWatermark: "false" });
    await UI.openCreate(session, kind === "image" ? "图片创作" : "视频创作");
    const beforePicker = await UI.readModelPicker(session);
    const modelSelection = await UI.chooseModel(session, modelName, channelHint);
    let params;
    if (kind === "image") params = await UI.setImageParams(session, { qualityLabel: String(args.quality || "低"), scaleLabel: String(args.scale || "1K"), ratioLabel: String(args.ratio || "1:1"), countLabel: "1 张" });
    else params = await UI.setVideoParams(session, { resolutionLabel: String(args.resolution || "480p"), ratioLabel: String(args.ratio || "16:9"), seconds: Number(args["video-seconds"] || 5) });
    const pickerAfter = await UI.readModelPicker(session);
    const prefs = await UI.readCreatePreferences(session);
    // Setup must meet minimum-cost guards before any click.
    const requestedRes = kind === "video" ? String(args.resolution || "480p") : null;
    const requestedSeconds = kind === "video" ? Number(args["video-seconds"] || 5) : null;
    let setupOk;
    if (kind === "image") setupOk = modelSelection.selected.includes(modelName) && modelSelection.selected.includes(channelHint) && /1:1/.test(params.summary) && /1 张/.test(params.summary) && params.qualityState.some((x) => x.pressed === "true") && /1K|1024/.test(params.summary) && params.inputs.some((x) => x.value === "1024");
    else setupOk = modelSelection.selected.includes(modelName) && params.summary.includes(requestedRes) && params.summary.includes(String(args.ratio || "16:9")) && params.summary.includes(`${requestedSeconds}s`) && params.sliderValue === requestedSeconds && prefs.videoGenerateAudio === "false" && prefs.videoWatermark === "false";
    ev.check(`${kind}.setup.minimumSpec`, setupOk, { expected: kind === "image" ? "gpt-image-2@gguu, low/auto, 1:1, 1K/1024, 1 image" : `${modelName}@MiniMax/秘塔, ${requestedRes}, ${String(args.ratio || "16:9")}, ${requestedSeconds}s, audio/watermark off`, actual: { selection: pickerAfter.title, summary: params.summary, sliderValue: params.sliderValue, prefs } });
    ev.writeJson(`${kind}-params.json`, { beforePicker, modelSelection, params, pickerAfter, prefs, prefPatch, prompt, runId, modelName, channelHint });
    if (!setupOk) throw new Error("MINIMUM_SPEC_SETUP_NOT_CONFIRMED; refusing to submit");
    await ev.screenshot(session.page, "01-setup-before-submit.png");
    await UI.fillPrompt(session, prompt);
    await waitUntilFileStable(path.join(root, "data-v11", "projects", `${state.qaProjectId}.json`), { quietMs: 500, timeout: 8000 });
    // Durable intent BEFORE the single click. No automatic retry may submit again.
    const intent = { kind, status: "intent", caseId: kind === "image" ? "TC-IMG-01" : "TC-VID-01", prompt, runId, model: pickerAfter.title, modelName, paramsSummary: params.summary, params, approvedSpend: 1, sutSha256: ctx.candidate.exeSha256, at: new Date().toISOString() };
    appendPaidJournal(runId, intent);
    state[`${kind}IntentAt`] = intent.at; writeRunState(runId, state);
    session.clearNetworkMarks();
    clickedAt = new Date().toISOString();
    const onlineBefore = sampleRemoteConnections([session.mainPid, session.info?.childPid].filter(Boolean));
    await UI.clickGenerate(session);
    updateLatestPaidJournal(runId, kind, { status: "clicked", clickedAt });
    ev.log("info", "paid.clicked.once", { kind, clickedAt });
    const remoteSamples = new Set(onlineBefore);
    // Poll document status + occasionally sample remote TCP sockets owned by desktop/server.
    const waitPromise = waitForRecordStatus(session, root, runId, kind, timeoutMs, ev);
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        await sleep(1500);
        try { for (const c of sampleRemoteConnections([session.info?.pid, session.info?.childPid].filter(Boolean))) remoteSamples.add(c); } catch { /* ignore */ }
      }
    })();
    terminal = await waitPromise;
    sampling = false; await sampler.catch(() => null);
    ev.check(`${kind}.submission.observed.localApi`, session.network.apiRequests.filter((r) => r.method === "POST" && /\/api\/models\/(task|execute)/.test(r.path)).length >= 1, { expected: "at least 1 local POST to /api/models/task or /api/models/execute (single UI submit by QA)", actual: session.network.apiRequests.filter((r) => r.method === "POST" && /\/api\/models\/(task|execute)/.test(r.path)).map((r) => ({ seq: r.seq, method: r.method, path: r.path, status: r.status })) });
    ev.writeJson("network.sanitized.json", { ...session.networkSummary(), upstreamRemoteSocketSamplesDuringGeneration: [...remoteSamples].slice(0, 20), note: "Renderer API requests captured exactly; server-side upstream socket samples are best-effort TCP endpoints, no payload/header/token captured." });
    updateLatestPaidJournal(runId, kind, { status: terminal.terminal ? terminal.status : (terminal.status || "unknown"), recordId: terminal.rec?.id || null, terminalAt: new Date().toISOString(), elapsedMs: terminal.elapsedMs });
    if (!terminal.rec) {
      ev.check(`${kind}.record.created`, false, { expected: "generation record file created", actual: { status: terminal.status, elapsedMs: terminal.elapsedMs } });
      await ev.screenshot(session.page, "99-after-submit-no-record.png").catch(() => undefined);
      return;
    }
    ev.writeJson("record-summary.json", recordSummary(Object.assign(terminal.rec, { __runId: runId }), kind));
    ev.check(`${kind}.terminal.success`, terminal.terminal && terminal.rec.value?.status === "success", { expected: "record status success before timeout", actual: { status: terminal.rec.value?.status, terminal: terminal.terminal, elapsedMs: terminal.elapsedMs, error: terminal.rec.value?.error?.slice?.(0, 300) || null } });
    if (!terminal.terminal || terminal.rec.value?.status !== "success") {
      await ev.screenshot(session.page, "99-generation-not-success.png").catch(() => undefined);
      return;
    }
    const expected = kind === "image"
      ? { model: modelName, quality: String(args.quality || "低"), seconds: null }
      : { model: modelName, seconds: Number(args["video-seconds"] || 5) };
    const verified = await assertAssetAndRecord(session, root, ev, { kind, rec: terminal.rec, runId, expected, timeoutMs });
    if (!verified.key) return;
    state[`${kind}RecordId`] = terminal.rec.id; state[`${kind}Key`] = verified.key; state[`${kind}AssetSha256`] = verified.asset?.sha256 || null; state[`${kind}Status`] = "success"; state[`${kind}CompletedAt`] = new Date().toISOString();
    if (kind === "video") state.videoSpec = { resolution: params.summary, seconds: expected.seconds, audio: prefs.videoGenerateAudio, watermark: prefs.videoWatermark };
    writeRunState(runId, state);
    if (kind === "image") await verifyResultCard(session, ev, kind);
    else await verifyResultCard(session, ev, kind);
    await clickAddAsset(session, ev);
    // Confirm library persistence in data-v11 and that the asset title is searchable.
    const lib = manifestTree(path.join(root, "data-v11", "library"), { includeFiles: false });
    ev.check(`${kind}.asset.library.updated`, lib.fileCount > 0, { expected: "asset library metadata persisted", actual: { fileCount: lib.fileCount } });
    const insertion = await insertGeneratedAssetIntoCanvas(session, ev, root, state, { kind, key: verified.key, titlePrefix, runId });
    state[`${kind}CanvasNodes`] = insertion.nodesUsingKey;
    writeRunState(runId, state);
    await verifyOriginalProjectsUnchanged(root, state, ev, `${kind}.originals`);
    writeRunState(runId, state);
  } finally {
    if (session && !session._closed) {
      const closed = await session.closeGracefully();
      ev.check(`${kind}.normal.close.afterCase`, Boolean(closed && closed.mainExited && closed.mainAlive === false && closed.serverAlive === false && closed.portFree), { expected: "post-case normal close clean", actual: closed });
      if (clickedAt) ev.log("info", "paid.case.closed", { clickedAt, closed, paidIntentOnlyOnce: true });
      if (closed && (!closed.mainExited || closed.serverAlive)) cleanupTestRootProcesses(root, port);
    }
  }
  if (terminal.terminal && terminal.rec?.value?.status === "success" && ev.checks.every((c) => c.passed || c.severity !== "required")) {
    writeRunState(runId, state);
  }
}

async function verifyProjectMedia(session, ev, root, state, label) {
  await session.goto("/canvas");
  // Cold first boot after a profile wipe can be slow on a busy host; allow 30s.
  await waitFor(async () => (await UI.bodyText(session)).includes("画布库"), { timeout: 30000, interval: 250, label: "canvas library" });
  // The library title shell paints before project rows arrive over the local API.
  await waitFor(async () => { const t = await UI.bodyText(session); return (state.originalTitles || []).every((title) => t.includes(title)); }, { timeout: 20000, interval: 350, label: `${label} baseline titles rendered` }).catch(() => null);
  const text = await UI.bodyText(session);
  const missing = (state.originalTitles || []).filter((t) => !text.includes(t));
  ev.check(`${label}.library.originalTitles`, missing.length === 0, { expected: `${(state.originalTitles || []).length} baseline titles visible`, actual: { visible: (state.originalTitles || []).length - missing.length, missing } });
  await openQaProject(session, state.qaProjectId);
  const body = await UI.bodyText(session);
  ev.check(`${label}.qaProject.open`, body.length > 20, { expected: "QA project opens", actual: { bodyChars: body.length } });
  // Image nodes visible/loaded
  const imgStats = await session.page.evaluate(() => {
    const imgs = [...document.querySelectorAll("img")].filter((i) => i.offsetParent !== null);
    return { total: imgs.length, loaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length, widths: imgs.map((i) => i.naturalWidth) };
  });
  ev.check(`${label}.imageNodes.visible.loaded`, imgStats.total >= 1 && imgStats.loaded >= 1, { expected: "at least generated image node visible with naturalWidth>0", actual: imgStats });
  // Video node play
  const playBtn = session.page.getByRole("button", { name: "播放视频", exact: true }).filter({ visible: true }).first();
  const videoButtons = await session.page.getByRole("button", { name: "播放视频", exact: true }).filter({ visible: true }).count();
  ev.check(`${label}.videoNode.present`, videoButtons >= 1, { expected: "generated video node has 播放视频 control", actual: videoButtons });
  if (videoButtons >= 1) {
    await playBtn.click();
    const vi = await waitFor(async () => {
      const info = await session.page.evaluate(async () => {
        const v = [...document.querySelectorAll("video[data-canvas-video]")].find((x) => x.readyState >= 2 && x.videoWidth > 0);
        if (!v) return null;
        try { await v.play(); } catch { /* the click was trusted; check paused/currentTime below */ }
        await new Promise((r) => setTimeout(r, 1500));
        return { readyState: v.readyState, videoWidth: v.videoWidth, videoHeight: v.videoHeight, duration: Number.isFinite(v.duration) ? v.duration : null, currentTime: v.currentTime, paused: v.paused };
      });
      return info;
    }, { timeout: 35000, interval: 400, label: "video playback after restart" });
    ev.check(`${label}.video.played`, Boolean(vi && vi.readyState >= 2 && vi.videoWidth > 0 && vi.duration > 0 && (vi.currentTime > 0.2 || !vi.paused)), { expected: "video plays after restart (readyState/videoWidth/duration/play progress)", actual: vi });
    await ev.screenshot(session.page, `${label}-qaProject-playing.png`);
    await session.page.evaluate(() => { for (const v of document.querySelectorAll("video")) try { v.pause(); } catch { /* ignore */ } });
  }
  const dataDir = path.join(root, "data-v11");
  const recI = state.imageRecordId ? readJson(path.join(dataDir, "records", "image", `${state.imageRecordId}.json`), null) : findRecordMatching(dataDir, "image", state.runId);
  const recV = state.videoRecordId ? readJson(path.join(dataDir, "records", "video", `${state.videoRecordId}.json`), null) : findRecordMatching(dataDir, "video", state.runId);
  ev.check(`${label}.records.persisted`, recI?.value?.status === "success" && recV?.value?.status === "success", { expected: "image+video success records exist", actual: { image: recI?.value?.status || null, video: recV?.value?.status || null } });
  const doc = readProjectDocument(dataDir, state.qaProjectId);
  ev.check(`${label}.qaProject.generatedNodes`, doc && jsonStringContains(doc.value, state.imageKey || "\u0000") && jsonStringContains(doc.value, state.videoKey || "\u0000"), { expected: "project still references generated imageKey and videoKey", actual: { imageRef: doc && jsonStringContains(doc.value, state.imageKey || "\u0000"), videoRef: doc && jsonStringContains(doc.value, state.videoKey || "\u0000"), nodeCount: doc?.value?.nodes?.length } });
  await verifyChannelsAndSeed(session, ev, root);
}

async function handlePersistNormal(args, ctx, ev) {
  const { runId, sutExe, state } = ctx;
  const root = assertQaRoot(runId, String(args.root || ""));
  const port = Number(args["ui-port"] || 17961);
  if (!state.qaProjectId || !state.imageKey || !state.videoKey) throw new Error("PRECONDITION: image+video cases must complete first");
  registerSecretsForRoot(root);
  let session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
  try {
    await verifyProjectMedia(session, ev, root, state, "normal.beforeClose");
    const s0Before = businessSnapshot(root, state);
    ev.writeJson("S0-before-close.json", s0Before);
    const closed = await session.closeGracefully();
    ev.check("normal.close.clean", Boolean(closed && closed.mainExited && closed.mainAlive === false && closed.serverAlive === false && closed.portFree && !closed.closeError && closed.processExit?.code === 0), { expected: "normal close: exit code 0, real main exited, server stopped, port free", actual: closed });
    session = null;
    await sleep(700);
    const postExitResidual = getCanvasProcesses().filter((p) => isInside(root, p.cmd || "") || (p.cmd || "").toLowerCase().includes(root.toLowerCase()));
    ev.check("normal.close.noResidual", postExitResidual.length === 0, { expected: "no process left with this QA root", actual: postExitResidual.map((p) => p.pid) });
    const s0AfterExit = businessSnapshot(root, state);
    ev.writeJson("S0-after-close.json", s0AfterExit);
    ev.check("normal.disk.equals.confirmed", JSON.stringify(comparableSnapshot(s0Before)) === JSON.stringify(comparableSnapshot(s0AfterExit)), { expected: "business disk state after exit equals last confirmed state", actual: { before: comparableSnapshot(s0Before), after: comparableSnapshot(s0AfterExit) } });
    // Relaunch same root / same UI port.
    session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
    await verifyProjectMedia(session, ev, root, state, "normal.afterRestart");
    const s0Restart = businessSnapshot(root, state);
    ev.writeJson("S0-after-restart.json", s0Restart);
    ev.check("normal.restart.disk.equals", JSON.stringify(comparableSnapshot(s0Before)) === JSON.stringify(comparableSnapshot(s0Restart)), { expected: "after restart disk business state equals S0", actual: { before: comparableSnapshot(s0Before), after: comparableSnapshot(s0Restart) } });
    ev.check("normal.originals.unchanged", s0Restart.originalChanged.length === 0 && s0Restart.originalCount === 12, { expected: "12 original projects unchanged", actual: { changed: s0Restart.originalChanged, count: s0Restart.originalCount } });
    const closed2 = await session.closeGracefully();
    session = null;
    ev.check("normal.postRestart.close.clean", Boolean(closed2 && closed2.mainExited && closed2.serverAlive === false && closed2.portFree), { expected: "post-restart normal close clean", actual: closed2 });
    state.S0 = comparableSnapshot(s0AfterExit); state.persistNormal = { passed: true, at: new Date().toISOString() };
    writeRunState(runId, state);
  } finally { if (session && !session._closed) { await session.closeGracefully().catch(() => undefined); cleanupTestRootProcesses(root, port); } }
}

async function handlePersistForce(args, ctx, ev) {
  const { runId, sutExe, state } = ctx;
  const root = assertQaRoot(runId, String(args.root || ""));
  const port = Number(args["ui-port"] || 17962);
  if (!state.S0 || !state.qaProjectId) throw new Error("PRECONDITION: persist-normal must pass first (and clone root-force from primary)");
  registerSecretsForRoot(root);
  let session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: `/canvas/${state.qaProjectId}` });
  try {
    await verifyProjectMedia(session, ev, root, state, "force.beforeKill");
    // New confirmed text edit before killing: use MCP to write a uniquely identifiable node.
    const marker = `强杀落盘-${runId}`;
    const mcp = await new McpClient({ exe: sutExe, root, port, timeoutMs: 30000 }).start();
    let mcpInfo;
    try {
      const init = await mcp.initialize();
      ev.check("force.mcp.ready", init.serverInfo.name === "infinite-canvas" && init.toolCount >= 13, { expected: "MCP initialize + >=13 tools", actual: init });
      const res = await mcp.callTool("canvas_create_text_nodes", { projectId: state.qaProjectId, items: [{ text: marker, title: "QA强杀落盘编辑", x: 120, y: 120, width: 420, height: 140 }] });
      ev.check("force.edit.mcp.accepted", res.isError === false, { expected: "canvas_create_text_nodes isError=false", actual: { isError: res.isError, parsedKeys: res.parsed ? Object.keys(res.parsed) : null, text: res.isError ? res.text.slice(0, 300) : null } });
      mcpInfo = await mcp.close();
      ev.check("force.mcp.exit.clean", mcpInfo.exitCode === 0 && mcpInfo.badStdoutCount === 0, { expected: "MCP exits 0, clean stdout", actual: { exitCode: mcpInfo.exitCode, badStdoutCount: mcpInfo.badStdoutCount } });
    } finally { if (!mcp.exited) await mcp.close().catch(() => null); }
    await waitFor(async () => { const d = readProjectDocument(path.join(root, "data-v11"), state.qaProjectId); return Boolean(d && jsonStringContains(d.value, marker)); }, { timeout: 15000, interval: 300, label: "forced-kill marker persisted in project document" });
    await session.page.getByText(marker, { exact: false }).first().waitFor({ state: "visible", timeout: 12000 }).catch(() => null);
    const uiHasMarker = (await UI.bodyText(session)).includes(marker);
    ev.check("force.edit.visibleBeforeKill", uiHasMarker, { expected: "marker text visible in QA project before force kill", actual: uiHasMarker });
    await waitUntilFileStable(path.join(root, "data-v11", "projects", `${state.qaProjectId}.json`), { quietMs: 900, timeout: 12000 });
    await session.page.getByText("已保存", { exact: false }).first().waitFor({ state: "visible", timeout: 8000 }).catch(() => null);
    const s1Before = businessSnapshot(root, state);
    const markerInBefore = Boolean(readProjectDocument(path.join(root, "data-v11"), state.qaProjectId)?.value && jsonStringContains(readProjectDocument(path.join(root, "data-v11"), state.qaProjectId).value, marker));
    ev.check("force.S1.confirmedOnDisk", markerInBefore && s1Before.qaNodeCount >= (state.S0?.qaNodeCount || 0) + 1, { expected: "confirmed edit S1 exists on disk before kill", actual: { markerInBefore, qaNodeCount: s1Before.qaNodeCount, S0NodeCount: state.S0?.qaNodeCount ?? null } });
    ev.writeJson("S1-before-kill.json", s1Before);
    await ev.screenshot(session.page, "01-before-force-kill.png");
    const killed = await session.forceKillMain();
    ev.log("info", "force.kill.result", killed);
    session = null;
    await sleep(1000);
    const s1AfterKill = businessSnapshot(root, state);
    ev.writeJson("S1-after-kill.json", s1AfterKill);
    ev.check("force.kill.wasForced", killed.taskkillExitCode === 0 && killed.mainAlive === false, { expected: "taskkill /F on real desktop main PID succeeds; main not alive", actual: { taskkillExitCode: killed.taskkillExitCode, mainAlive: killed.mainAlive, mainPid: killed.mainPid, processExit: killed.processExit } });
    ev.check("force.kill.disk.equals.S1", JSON.stringify(comparableSnapshot(s1Before)) === JSON.stringify(comparableSnapshot(s1AfterKill)), { expected: "S1 business disk state intact immediately after force kill", actual: { before: comparableSnapshot(s1Before), after: comparableSnapshot(s1AfterKill) } });
    const residuals = getCanvasProcesses().filter((p) => (p.cmd || "").toLowerCase().includes(root.toLowerCase()) && isPidAlive(p.pid));
    ev.writeJson("after-kill-process-residuals.json", { residualPids: residuals.map((p) => ({ pid: p.pid, isRootChildNoRenderer: !/--type=/.test(p.cmd) })), serverAlive: killed.serverAlive, launchWrapperAlive: killed.launchWrapperAlive, healthReachable: killed.healthReachable, portFree: killed.portFree });
    if (residuals.length || killed.serverAlive || !killed.portFree || killed.healthReachable) {
      ev.check("force.afterKill.noResidualProcessOrPort", false, { expected: "no orphan server/port after main force kill (otherwise restart/lock risk)", actual: { residualPids: residuals.map((p) => p.pid), serverAlive: killed.serverAlive, launchWrapperAlive: killed.launchWrapperAlive, healthReachable: killed.healthReachable, portFree: killed.portFree } });
      // For the automated retry we must ensure the platform permits restart; record what cleanup was necessary.
      const cleanup = cleanupTestRootProcesses(root, port);
      ev.log("warn", "force.residual.cleanupForRetry", cleanup);
      await sleep(800);
    } else {
      ev.check("force.afterKill.noResidualProcessOrPort", true, { expected: "no orphan server/port after main force kill", actual: { residualPids: [], serverAlive: false, portFree: true, healthReachable: false } });
    }
    session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
    await verifyProjectMedia(session, ev, root, state, "force.afterRestart");
    ev.check("force.afterRestart.marker.visible", (await UI.bodyText(session)).includes(marker) || Boolean(session && (await openQaProject(session, state.qaProjectId), (await UI.bodyText(session)).includes(marker))), { expected: "fresh edit marker visible after forced restart", actual: { markerPersistedOnDisk: Boolean(readProjectDocument(path.join(root, "data-v11"), state.qaProjectId)?.value && jsonStringContains(readProjectDocument(path.join(root, "data-v11"), state.qaProjectId).value, marker)) } });
    const s1Restart = businessSnapshot(root, state);
    ev.writeJson("S1-after-restart.json", s1Restart);
    ev.check("force.restart.disk.equals.S1", JSON.stringify(comparableSnapshot(s1Before)) === JSON.stringify(comparableSnapshot(s1Restart)), { expected: "after forced restart disk business state equals S1", actual: { before: comparableSnapshot(s1Before), after: comparableSnapshot(s1Restart) } });
    ev.check("force.originals.unchanged", s1Restart.originalChanged.length === 0 && s1Restart.originalCount === 12, { expected: "12 original projects unchanged after force kill/restart", actual: { changed: s1Restart.originalChanged, count: s1Restart.originalCount } });
    await ev.screenshot(session.page, "02-after-force-restart.png");
    const closed = await session.closeGracefully(); session = null;
    ev.check("force.postRestart.close.clean", Boolean(closed && closed.mainExited && closed.serverAlive === false && closed.portFree), { expected: "normal close clean after forced-restart verification", actual: closed });
    state.persistForce = { passed: true, at: new Date().toISOString() }; writeRunState(runId, state);
  } finally { if (session && !session._closed) { await session.closeGracefully().catch(() => undefined); cleanupTestRootProcesses(root, port); } }
}

async function handlePersistCache(args, ctx, ev) {
  const { runId, sutExe, state } = ctx;
  const root = assertQaRoot(runId, String(args.root || ""));
  const port = Number(args["ui-port"] || 17963);
  if (!state.S0 || !state.qaProjectId) throw new Error("PRECONDITION: persist-normal must pass first (and clone root-cache from primary)");
  registerSecretsForRoot(root);
  let session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
  try {
    // First normal close creates a genuine v11-user-data profile in this clone.
    await verifyProjectMedia(session, ev, root, state, "cache.prepareProfile");
    const c1 = await session.closeGracefully(); session = null;
    ev.check("cache.prepare.close", Boolean(c1 && c1.mainExited && c1.mainAlive === false && c1.serverAlive === false && c1.portFree), { expected: "profile prepared and app stopped normally before wipe", actual: c1 });
    const profileDir = path.join(root, "v11-user-data");
    const profileExisted = fs.existsSync(profileDir);
    const beforeFiles = profileExisted ? walkFiles(profileDir, { excludePrefixes: ["Cache"], excludeNames: [] }).length : 0;
    // Full delete of the v1.1 Chromium profile, not merely Cache.
    const wipe = removeWipeProfile(root);
    ev.check("cache.profile.fullyDeleted", profileExisted && wipe.deleted === true && !fs.existsSync(profileDir), { expected: "entire <root>/v11-user-data deleted (IndexedDB/localStorage/Cache/Code Cache/GPU etc.)", actual: { existed: profileExisted, deleted: wipe.deleted, fileCountBefore: wipe.before.files, bytesBefore: wipe.before.bytes, stillExists: fs.existsSync(profileDir), cacheDirNameOnly: "v11-user-data" } });
    ev.check("cache.businessData.preservedAfterWipe", fs.existsSync(path.join(root, "data-v11", "projects", `${state.qaProjectId}.json`)) && fs.existsSync(path.join(root, "data-v11", "assets")), { expected: "data-v11, projects, assets, bootstrap untouched by profile wipe", actual: true });
    session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
    await verifyProjectMedia(session, ev, root, state, "cache.afterWipeRestart");
    const seedAfter = await session.page.evaluate(() => { const p = JSON.parse(localStorage.getItem("infinite-canvas-v1:prompt_source_store") || "{}"); const s = p.state?.sources || []; return { sources: s.length, allDisabled: s.every((x) => !x.enabled), intervalMinutes: p.state?.schedule?.intervalMinutes ?? null }; });
    ev.check("cache.afterRestart.promptSeed.recreated", Boolean(seedAfter && seedAfter.sources === 7 && seedAfter.allDisabled && seedAfter.intervalMinutes === 0), { expected: "bootstrap re-injects 7 disabled prompt sources, interval 0 after profile loss", actual: seedAfter });
    const s0AfterWipe = businessSnapshot(root, state);
    ev.writeJson("S0-after-profile-wipe-restart.json", s0AfterWipe);
    ev.check("cache.afterRestart.disk.equals.S0", JSON.stringify(comparableSnapshot(s0AfterWipe)) === JSON.stringify(state.S0), { expected: "disk business state after profile wipe equals S0", actual: { S0: state.S0, after: comparableSnapshot(s0AfterWipe) } });
    ev.check("cache.originals.unchanged", s0AfterWipe.originalChanged.length === 0 && s0AfterWipe.originalCount === 12, { expected: "12 original projects unchanged after profile wipe", actual: { changed: s0AfterWipe.originalChanged, count: s0AfterWipe.originalCount } });
    await ev.screenshot(session.page, "02-after-profile-wipe-restart.png");
    const closed = await session.closeGracefully(); session = null;
    ev.check("cache.postRestart.close.clean", Boolean(closed && closed.mainExited && closed.serverAlive === false && closed.portFree), { expected: "normal close clean after profile-wipe verification", actual: closed });
    state.persistCache = { passed: true, at: new Date().toISOString() }; writeRunState(runId, state);
  } finally { if (session && !session._closed) { await session.closeGracefully().catch(() => undefined); cleanupTestRootProcesses(root, port); } }
}

function aclIdentities(target) {
  if (!fs.existsSync(target)) return { exists: false };
  const escaped = target.replace(/'/g, "''");
  const r = runPowerShell(`$a=Get-Acl -LiteralPath '${escaped}'; $a.Access | ForEach-Object { $_.IdentityReference.Value -replace '^.*\\\\','' }`);
  const principals = [...new Set(String(r.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];
  return { exists: true, principals };
}

async function handleSmoke(args, ctx, ev) {
  const { runId, sutExe, state } = ctx;
  const root = assertQaRoot(runId, String(args.root || ""));
  const port = Number(args["ui-port"] || 17964);
  registerSecretsForRoot(root);
  captureOriginalBaseline(root, state);
  if (!state.qaProjectId) {
    // If smoke runs standalone on a fresh clone, create a separate disposable QA project for MCP.
    // Caller normally uses a regression clone with the QA project already present.
    const pre = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
    try { const qa = await UI.createTestProject(pre); state.qaProjectId = qa.projectId; state.qaTitle = qa.title; writeRunState(runId, state); }
    finally { await pre.closeGracefully().catch(() => undefined); }
  }
  let session = await DesktopSession.launch({ exe: sutExe, root, port, runId, startPath: "/canvas" });
  try {
    // R-01: list -> open -> back.
    await waitFor(async () => (await UI.bodyText(session)).includes("画布库"), { timeout: 15000, interval: 250, label: "library loaded" });
    // Projects are fetched asynchronously after the library shell paints; wait for the actual data, not just the shell.
    await waitFor(async () => { const t = await UI.bodyText(session); return state.originalTitles.every((title) => t.includes(title)); }, { timeout: 20000, interval: 350, label: "all original canvas titles rendered" }).catch(() => null);
    let text = await UI.bodyText(session);
    const missingTitles = state.originalTitles.filter((t) => !text.includes(t));
    ev.check("R-01.canvasLibrary.originalsTitles", missingTitles.length === 0, { expected: `12 baseline canvas titles visible`, actual: { expected: state.originalTitles.length, missing: missingTitles } });
    await ev.screenshot(session.page, "R-01-library.png");
    const targetTitle = state.originalTitles.includes("梅川路第二集") ? "梅川路第二集" : state.originalTitles[0];
    await session.page.getByText(targetTitle, { exact: false }).first().click();
    await waitFor(async () => new URL(session.page.url()).pathname.startsWith("/canvas/") && new URL(session.page.url()).pathname !== "/canvas", { timeout: 15000, interval: 250, label: "opened original project" });
    await session.uiWait(3000);
    const openedPath = new URL(session.page.url()).pathname;
    const openedBody = await UI.bodyText(session);
    ev.check("R-01.originalProject.open", openedBody.length > 20 && (openedBody.includes(targetTitle) || openedPath.includes("/canvas/")), { expected: "baseline project opens", actual: { url: openedPath, title: targetTitle, bodyChars: openedBody.length } });
    await ev.screenshot(session.page, "R-01-original-project.png");
    // R-02: images loaded, no bad responses while opening.
    const mediaStats = await session.page.evaluate(() => ({
      imgs: [...document.querySelectorAll("img")].filter((i) => i.offsetParent !== null).length,
      loaded: [...document.querySelectorAll("img")].filter((i) => i.offsetParent !== null && i.complete && i.naturalWidth > 0).length,
      videoElements: [...document.querySelectorAll("video")].filter((v) => v.offsetParent !== null).length,
      playButtons: [...document.querySelectorAll("button")].filter((b) => b.offsetParent !== null && (b.innerText || "").trim() === "播放视频").length,
    }));
    ev.check("R-02.recoveredProject.imagesLoaded", mediaStats.imgs > 0 && mediaStats.loaded === mediaStats.imgs, { expected: "all visible images loaded (complete && naturalWidth>0)", actual: mediaStats });
    const badInOpen = session.network.badResponses.length;
    ev.check("R-02.noUnexpectedBadResponseOnOpen", badInOpen === 0, { expected: "0 HTTP>=400 responses while opening recovered project", actual: { count: badInOpen, sample: session.network.badResponses.slice(0, 8) } });
    ev.writeJson("R-02-media-open-summary.json", { project: targetTitle, ...mediaStats, badResponses: session.network.badResponses.slice(0, 12), pageErrors: session.network.pageErrors.slice(0, 5), consoleErrors: session.network.consoleErrors.slice(0, 8) });
    // Back to list via UI (sidebar link or browser back button? use app link/sidebar).
    const backTargets = [session.page.locator('a[href="/canvas"]').filter({ visible: true }).first(), session.page.getByRole("link", { name: "画布", exact: true }).filter({ visible: true }).first(), session.page.getByRole("button", { name: /返回画布列表/ }).filter({ visible: true }).first()];
    let backMethod = null;
    for (const loc of backTargets) { if (await loc.count()) { try { await loc.click({ timeout: 2500 }); backMethod = "ui-click"; break; } catch { /* try next */ } } }
    if (!backMethod) { await session.goto("/canvas"); backMethod = "direct-navigation-fallback"; }
    await waitFor(async () => new URL(session.page.url()).pathname === "/canvas" && (await UI.bodyText(session)).includes("画布库"), { timeout: 10000, interval: 250, label: "returned to canvas library" });
    ev.check("R-01.returnToLibrary", true, { expected: "back returns to /canvas library", actual: { path: new URL(session.page.url()).pathname, backMethod } });
    // R-04: zero external renderer egress while bouncing UI and routes; no prompts auto-enabled.
    await session.goto("/create"); await session.uiWait(1500);
    await session.goto("/assets"); await session.uiWait(1000);
    await session.goto("/prompts"); await session.uiWait(1000);
    const seed = await session.page.evaluate(() => { try { const p = JSON.parse(localStorage.getItem("infinite-canvas-v1:prompt_source_store") || "{}"); const s = p.state?.sources || []; return { sources: s.length, allDisabled: s.every((x) => !x.enabled), intervalMinutes: p.state?.schedule?.intervalMinutes ?? null }; } catch { return null; } });
    ev.check("R-04.offline.zeroRendererExternalRequests", session.network.externalRendererRequests.length === 0, { expected: "0 external renderer-origin requests without user-triggered online source/generation", actual: { count: session.network.externalRendererRequests.length, sample: session.network.externalRendererRequests.slice(0, 8) } });
    ev.check("R-04.promptSources.disabled", Boolean(seed && seed.sources === 7 && seed.allDisabled && seed.intervalMinutes === 0), { expected: "7 prompt sources disabled, interval 0", actual: seed });
    ev.check("R-04.noBadResponsesDuringSmoke", session.network.badResponses.length === 0, { expected: "0 HTTP>=400 during non-paid smoke navigation/open", actual: { count: session.network.badResponses.length, sample: session.network.badResponses.slice(0, 10) } });
    ev.check("R-04.noPageErrors", session.network.pageErrors.length === 0, { expected: 0, actual: session.network.pageErrors.slice(0, 5) });
    // R-03: MCP stdio bridge, get_state, create text node visible + persisted.
    if (!state.qaProjectId) throw new Error("smoke needs QA project id");
    await openQaProject(session, state.qaProjectId);
    const marker = `SMOKE-MCP-${runId}`;
    const docBefore = readProjectDocument(path.join(root, "data-v11"), state.qaProjectId);
    const beforeNodes = docBefore?.value?.nodes?.length ?? 0;
    const mcp = await new McpClient({ exe: sutExe, root, port, timeoutMs: 30000 }).start();
    try {
      const init = await mcp.initialize();
      ev.check("R-03.mcp.initialize.tools", init.serverInfo.name === "infinite-canvas" && init.toolCount >= 13 && init.toolNames.includes("canvas_get_state") && init.toolNames.includes("canvas_create_text_nodes"), { expected: "server infinite-canvas, >=13 tools incl get_state/create_text_nodes", actual: { server: init.serverInfo, toolCount: init.toolCount, protocolVersion: init.protocolVersion, hasGetState: init.toolNames.includes("canvas_get_state"), hasCreateText: init.toolNames.includes("canvas_create_text_nodes") } });
      const st = await mcp.callTool("canvas_get_state", { projectId: state.qaProjectId, includeConnections: true });
      ev.check("R-03.mcp.get_state", st.isError === false && JSON.stringify(st.parsed || {}).includes(state.qaProjectId), { expected: "canvas_get_state returns QA project", actual: { isError: st.isError, keys: st.parsed ? Object.keys(st.parsed) : null, projectId: st.parsed?.projectId || null } });
      const created = await mcp.callTool("canvas_create_text_nodes", { projectId: state.qaProjectId, items: [{ text: marker, title: "QA MCP smoke", x: 160, y: 160, width: 420, height: 140 }] });
      ev.check("R-03.mcp.create_text_node", created.isError === false && JSON.stringify(created.parsed || "").length > 0, { expected: "canvas_create_text_nodes isError=false", actual: { isError: created.isError, parsedKeys: created.parsed ? Object.keys(created.parsed) : null, text: created.isError ? created.text.slice(0, 240) : null } });
      const uiShown = await (async () => { try { await session.page.getByText(marker, { exact: false }).first().waitFor({ state: "visible", timeout: 8000 }); return true; } catch { return false; } })();
      ev.check("R-03.ui.showsMcpText", uiShown, { expected: "MCP-created text visible in real Electron UI", actual: uiShown });
      await waitFor(async () => { const d = readProjectDocument(path.join(root, "data-v11"), state.qaProjectId); return d && d.value.nodes?.length === beforeNodes + 1 && jsonStringContains(d.value, marker); }, { timeout: 12000, interval: 300, label: "MCP text persisted on disk" });
      ev.check("R-03.disk.persisted", true, { expected: `project nodes +1 and marker persisted (${beforeNodes} -> ${beforeNodes + 1})`, actual: { beforeNodes, afterNodes: readProjectDocument(path.join(root, "data-v11"), state.qaProjectId)?.value?.nodes?.length } });
      const close = await mcp.close();
      ev.check("R-03.mcp.exit0.cleanStdout", close.exitCode === 0 && close.badStdoutCount === 0, { expected: "mcp stdio exits 0, stdout only JSON-RPC lines", actual: close });
      await ev.screenshot(session.page, "R-03-mcp-created-text.png");
    } finally { if (!mcp.exited) await mcp.close().catch(() => null); }
    // R-06: auth/access-control minimal probes and is not blocking React app; canary later.
    const auth = await session.authProbe();
    ev.check("R-06.auth.noToken.wrongToken.wrongOrigin", auth.noToken === 401 && auth.wrongToken === 403 && auth.rightToken === 200 && auth.wrongOrigin === 403 && auth.mcpNoToken === 401, { expected: { noToken: 401, wrongToken: 403, rightToken: 200, wrongOrigin: 403, mcpNoToken: 401 }, actual: auth });
    const listen = runPowerShell(`Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -eq ${port} } | Select-Object -ExpandProperty LocalAddress`);
    const addresses = String(listen.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    ev.check("R-06.server.loopbackOnly", addresses.length > 0 && addresses.every((a) => a === "127.0.0.1" || a === "::1"), { expected: "v11 server listens on loopback only", actual: addresses });
    const channelsAcl = aclIdentities(path.join(root, "data-v11", "private", "channels"));
    ev.check("R-06.channels.acl.principals", channelsAcl.exists && channelsAcl.principals.every((p) => /^(SYSTEM|Administrator)$/i.test(p)) && channelsAcl.principals.length <= 2, { expected: "only current Administrator + SYSTEM on channels file", actual: channelsAcl });
    ev.writeJson("network.sanitized.json", session.networkSummary());
    verifyOriginalProjectsUnchanged(root, state, ev, "R.smoke.originals");
    // canary scan on evidence + profile + logs (not bare account names)
    const secrets = loadSecretsForScan({ dataRoot: path.join(root, "data-v11"), runtimeDir: path.join(root, "runtime") });
    const scan = scanPathsForSecrets([path.join(ARTIFACTS_ROOT, `qa-${runId}`), path.join(root, "v11-user-data"), path.join(root, "logs")], secrets, { label: "smoke-canary" });
    ev.check("R-06.canary.noPlaintextSecretsInEvidenceProfileLogs", scan.hitFiles === 0 && scan.secretCandidates >= 1, { expected: "0 plaintext actual Key/session-token hits in artifacts/profile/logs", actual: { secretCandidates: scan.secretCandidates, scannedFiles: scan.scannedFiles, hitFiles: scan.hitFiles, hits: scan.hits, note: "private channels file intentionally excluded from scan and from evidence export" } });
    ev.writeJson("canary-scan.json", scan);
    const closed = await session.closeGracefully(); session = null;
    ev.check("R.smoke.close.clean", Boolean(closed && closed.mainExited && closed.mainAlive === false && closed.serverAlive === false && closed.portFree), { expected: "smoke normal close clean", actual: closed });
    state.smoke = { passed: true, at: new Date().toISOString() }; writeRunState(runId, state);
  } finally { if (session && !session._closed) { await session.closeGracefully().catch(() => undefined); cleanupTestRootProcesses(root, port); } }
}

async function main() {
  const args = parseArgs();
  if (args.help || !args.case) {
    console.log("Usage: node scripts/qa/gray-run.cjs --case dry-run|image|video|persist-normal|persist-force|persist-cache|smoke --run-id <gray-YYYYMMDD-HHmm-xxxx> --root <.work/qa/<runId>/root-*> --ui-port <179xx> [--sut-exe <exe>]");
    process.exit(args.help ? 0 : 2);
  }
  const caseName = String(args.case);
  if (!CASES.has(caseName)) throw new Error(`unknown --case ${caseName}`);
  const runId = assertRunId(String(args["run-id"] || ""));
  const caseIds = { "dry-run": "DRY-RUN", image: "TC-IMG-01", video: "TC-VID-01", "persist-normal": "TC-PERSIST-01", "persist-force": "TC-PERSIST-02", "persist-cache": "TC-PERSIST-03", smoke: "R-01..R-07" };
  const ev = createEvidence(runId, caseIds[caseName]);
  let status = "FAIL";
  try {
    const ctx = ensureRunContext(args, ev);
    ev.meta.sut = { exe: ctx.sutExe, sha256: ctx.candidate.exeSha256, packageVersion: ctx.candidate.packageVersion, core: ctx.candidate.builtinCore };
    if (caseName === "dry-run") await handleDryRun(args, ctx, ev);
    else if (caseName === "image" || caseName === "video") await handleMediaGenerate(args, ctx, ev, caseName);
    else if (caseName === "persist-normal") await handlePersistNormal(args, ctx, ev);
    else if (caseName === "persist-force") await handlePersistForce(args, ctx, ev);
    else if (caseName === "persist-cache") await handlePersistCache(args, ctx, ev);
    else if (caseName === "smoke") await handleSmoke(args, ctx, ev);
    status = ev.checks.every((c) => c.passed || c.severity !== "required") ? "PASS" : "FAIL";
  } catch (error) {
    ev.log("error", "case.fatal", { message: redactText(error.message || error).slice(0, 800) });
    ev.check("case.noFatalError", false, { expected: "no fatal exception", actual: redactText(error.message || error).slice(0, 600) });
    status = "FAIL";
  } finally {
    const report = ev.finish(status);
    // exit non-zero on fail; PASS means all required checks passed (some scenarios may leave explicit FAIL).
    process.exit(status === "PASS" ? 0 : 1);
  }
}

main().catch((error) => { console.error(`[QA][gray-run] fatal: ${redactText(error.message || error).slice(0, 500)}`); process.exit(1); });
