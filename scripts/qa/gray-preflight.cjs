#!/usr/bin/env node
"use strict";

/**
 * Zero-cost gray preflight. Reads files and probes DNS/TCP reachability of
 * configured provider hosts only. It NEVER calls an upstream API, never sends
 * credentials upstream, never generates media and never writes the formal root.
 *
 * Exit code: 0 when a report was produced (even if gating issues remain).
 * Use --strict to exit 2 when gating issues / hard failures exist.
 */
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawnSync } = require("node:child_process");
const {
  DESKTOP_ROOT,
  FORMAL_ROOT,
  FORMAL_EXE,
  DEFAULT_CANDIDATE_EXE,
  ARTIFACTS_ROOT,
  parseArgs,
  makeRunId,
  assertRunId,
  ensureDir,
  writeJson,
  getCanvasProcesses,
  summarizeProcesses,
  isRootInUse,
  getDiskFree,
  readJson,
  safeHostname,
  samePath,
  redactText,
} = require("./lib/common.cjs");
const { inspectCandidate, inspectRoot } = require("./lib/isolation.cjs");
const { manifestTree } = require("./lib/common.cjs");
const { ffprobeVersion, ffmpegVersion } = require("./lib/media.cjs");

function probeTcp(rawUrl, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(rawUrl); } catch { resolve({ reachable: false, error: "INVALID_URL" }); return; }
    if (!/^(https?|tcp):$/.test(u.protocol)) { resolve({ reachable: false, error: "UNSUPPORTED_SCHEME" }); return; }
    const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
    const host = u.hostname;
    const started = Date.now();
    let done = false;
    const socket = net.connect({ host, port });
    const finish = (value) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve({ ...value, host, port, ms: Date.now() - started });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish({ reachable: true }));
    socket.once("timeout", () => finish({ reachable: false, error: "TCP_TIMEOUT" }));
    socket.once("error", (err) => finish({ reachable: false, error: String(err.code || "TCP_ERROR") }));
  });
}

function gitState() {
  try {
    const r = spawnSync("git", ["-C", DESKTOP_ROOT, "status", "--porcelain"], { encoding: "utf8", timeout: 10000, windowsHide: true });
    if (r.status !== 0) return { available: false, dirty: null };
    const lines = String(r.stdout || "").split(/\r?\n/).filter(Boolean);
    const modified = lines.filter((l) => !l.startsWith("?? ")).length;
    const untracked = lines.filter((l) => l.startsWith("?? ")).length;
    // QA-only untracked docs/scripts are not part of the packaged SUT. Tracked edits do gate.
    const qaOnlyUntracked = lines.filter((l) => l.startsWith("?? ") && /^\?\? (?:"?docs\/|scripts\/qa\/)/.test(l)).length;
    const productUntracked = untracked - qaOnlyUntracked;
    return { available: true, dirty: modified > 0 || productUntracked > 0, modified, untracked, qaOnlyUntracked, productUntracked, entries: lines.length };
  } catch {
    return { available: false, dirty: null };
  }
}

function releaseManifestInfo() {
  const dir = path.join(DESKTOP_ROOT, "dist-release");
  if (!fs.existsSync(dir)) return { present: false };
  const name = fs.readdirSync(dir).find((n) => /^release-manifest-.+\.json$/.test(n));
  if (!name) return { present: false };
  try {
    const m = readJson(path.join(dir, name));
    return {
      present: true,
      file: `dist-release/${name}`,
      version: m.version || null,
      releaseTag: m.releaseTag || null,
      assets: (m.assets || []).map((a) => ({ name: a.name, path: a.path, bytes: a.bytes, sha256: a.sha256 })),
    };
  } catch {
    return { present: false };
  }
}

function installedPackageVersion() {
  try {
    const exeDir = path.dirname(FORMAL_EXE);
    const pkg = readJson(path.join(exeDir, "resources", "app", "package.json"), null);
    return pkg?.version || null;
  } catch {
    return null;
  }
}

function inspectFormalSnapshot(processes) {
  const root = inspectRoot(FORMAL_ROOT);
  return {
    formalRoot: FORMAL_ROOT,
    inUse: isRootInUse(FORMAL_ROOT, processes),
    installedPackageVersion: installedPackageVersion(),
    installedExe: FORMAL_EXE,
    installedExeExists: fs.existsSync(FORMAL_EXE),
    activeCore: root.activeCore,
    projectCount: root.projectCount,
    assetFileCount: root.assetFileCount,
    recordDirs: root.recordDirs,
    channels: root.channels,
    promptSeed: root.promptSeed,
    defaultModels: root.defaultModels,
    sessionPresent: root.sessionPresent,
    infoPresent: root.infoPresent,
    dataExists: root.dataExists,
  };
}

async function main() {
  const args = parseArgs();
  if (args.help) {
    console.log("node scripts/qa/gray-preflight.cjs [--sut-exe <exe>] [--source-root <root>] [--run-id <gray-...>] [--strict] [--skip-network] [--out <file>]");
    process.exit(0);
  }
  const runId = args["run-id"] ? assertRunId(String(args["run-id"])) : makeRunId();
  const sutExe = path.resolve(String(args["sut-exe"] || DEFAULT_CANDIDATE_EXE));
  const sourceRoot = path.resolve(String(args["source-root"] || FORMAL_ROOT));
  const outFile = path.resolve(String(args.out || path.join(ARTIFACTS_ROOT, `qa-${runId}`, "preflight.json")));
  if (!outFile.toLowerCase().startsWith(ARTIFACTS_ROOT.toLowerCase())) throw new Error("preflight --out must stay under desktop/artifacts/qa-<runId>/");
  const processes = getCanvasProcesses();
  const candidate = inspectCandidate(sutExe);
  const sourceRootInspection = inspectRoot(sourceRoot);
  const sourceInUse = isRootInUse(sourceRoot, processes);
  const isFormalSource = samePath(sourceRoot, FORMAL_ROOT);
  const formalSnapshot = inspectFormalSnapshot(processes);
  const releaseManifest = releaseManifestInfo();
  const git = gitState();
  const hardFailures = [];
  const gatingIssues = [];
  const advisories = [];

  if (!candidate.exists) hardFailures.push({ code: "SUT_EXE_MISSING", detail: sutExe });
  for (const e of candidate.errors) {
    if (e === "SUT_EXE_MISSING") continue;
    if (e === "SUT_MUST_BE_PACKAGED_INFINITECANVAS_EXE") hardFailures.push({ code: e });
    else gatingIssues.push({ code: e });
  }
  if (candidate.exists && candidate.packageVersion && releaseManifest.present && releaseManifest.version && candidate.packageVersion !== releaseManifest.version) {
    advisories.push({ code: "CANDIDATE_VERSION_DIFFERS_FROM_RELEASE_MANIFEST", candidate: candidate.packageVersion, manifest: releaseManifest.version });
  }
  if (!candidate.bundlesLocalV11) {
    advisories.push({ code: "CANDIDATE_HAS_NO_BUNDLED_LOCAL_V11", detail: "gray-run copy mode needs a copied v1.1 core slot (or a newer candidate); empty-root would fail" });
  }
  if (!sourceRootInspection.dataExists) hardFailures.push({ code: "SOURCE_DATA_V11_MISSING", detail: sourceRoot });
  if (sourceInUse) {
    (isFormalSource ? gatingIssues : hardFailures).push({ code: "SOURCE_ROOT_IN_USE_DO_NOT_COPY", detail: sourceRoot });
  }
  if (isFormalSource && !formalSnapshot.installedExeExists) advisories.push({ code: "FORMAL_INSTALLED_EXE_MISSING" });
  if (git.available && git.dirty) gatingIssues.push({ code: "SUT_WORKTREE_NOT_FROZEN", modified: git.modified, productUntracked: git.productUntracked, entries: git.entries });
  if (formalSnapshot.inUse) advisories.push({ code: "FORMAL_INSTANCE_CURRENTLY_RUNNING", detail: "Do not hot-copy, kill, or point QA cases at the formal root." });
  if (!candidate.bundlesLocalV11 && !sourceRootInspection.activeCore) gatingIssues.push({ code: "NO_LOCAL_V11_RUNTIME_AVAILABLE" });

  const sourceChannels = sourceRootInspection.channels;
  if (!sourceChannels.present || sourceChannels.parseError) hardFailures.push({ code: "SOURCE_CHANNELS_UNREADABLE" });
  if (sourceChannels.channelCount === 0) gatingIssues.push({ code: "NO_CONFIGURED_CHANNELS" });
  if (sourceChannels.groupsWithApiKey === 0) gatingIssues.push({ code: "NO_CHANNEL_WITH_API_KEY" });
  const imageCapable = (sourceChannels.channels || []).filter((c) => c.groups.some((g) => g.hasApiKey && g.models.some((m) => m.capability === "image")));
  const videoCapable = (sourceChannels.channels || []).filter((c) => c.groups.some((g) => g.hasApiKey && g.models.some((m) => m.capability === "video")));
  if (!imageCapable.length) gatingIssues.push({ code: "NO_KEYED_IMAGE_CAPABLE_CHANNEL" });
  if (!videoCapable.length) gatingIssues.push({ code: "NO_KEYED_VIDEO_CAPABLE_CHANNEL" });
  if (sourceChannels.videoMissingScriptId?.length) {
    gatingIssues.push({
      code: "VIDEO_MODEL_SCRIPT_CONTRACT_REQUIRES_UI_CONFIRMATION",
      detail: "Model entries without explicit scriptId fall through to the default inferred openai-<capability> script. Confirm the selected call protocol in the UI before any paid submission; Agnes/MiniMax native scripts may differ.",
      models: sourceChannels.videoMissingScriptId,
    });
  }
  if (sourceRootInspection.scriptState?.customScriptCount === 0 && sourceChannels.channels?.some((c) => c.groups.some((g) => g.models.some((m) => m.effectiveScriptIdIfUnchanged?.startsWith("legacy-"))))) {
    gatingIssues.push({ code: "BOUND_CUSTOM_SCRIPTS_MISSING", detail: "channels reference legacy-* scriptIds but data-v11/scripts/state.json has no custom scripts", missing: sourceRootInspection.boundCustomScriptsMissing });
  }
  if (sourceRootInspection.boundCustomScriptsMissing?.length && sourceRootInspection.scriptState?.customScriptCount > 0) {
    gatingIssues.push({ code: "BOUND_CUSTOM_SCRIPTS_MISSING", missing: sourceRootInspection.boundCustomScriptsMissing });
  }
  const defaults = sourceRootInspection.defaultModels || {};
  if (defaults.imageModel && /sunburst|flare|2\.5|4k/i.test(defaults.imageModel)) advisories.push({ code: "DEFAULT_IMAGE_MODEL_MAY_BE_EXPENSIVE", model: defaults.imageModel });
  if (defaults.quality === "high" || defaults.quality === "xhigh" || /2048|4096|4k/i.test(defaults.size || "")) gatingIssues.push({ code: "DEFAULT_IMAGE_QUALITY_OR_SIZE_NOT_MINIMAL", quality: defaults.quality || null, size: defaults.size || null });
  if (defaults.videoSeconds && Number(defaults.videoSeconds) > 4) gatingIssues.push({ code: "DEFAULT_VIDEO_SECONDS_NOT_MINIMAL", seconds: defaults.videoSeconds });
  if (String(defaults.videoGenerateAudio).toLowerCase() === "true") gatingIssues.push({ code: "DEFAULT_VIDEO_AUDIO_NOT_OFF", detail: "Set generateAudio off in the UI before paying." });
  if (sourceRootInspection.promptSeed && !sourceRootInspection.promptSeed.allDisabled) gatingIssues.push({ code: "PROMPT_SOURCES_ENABLED_IN_DEFAULT_SEED", promptSeed: sourceRootInspection.promptSeed });

  // Tooling
  const tools = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    ffprobe: ffprobeVersion(),
    ffmpeg: ffmpegVersion(),
    playwrightCore: (() => { try { return require(path.join(DESKTOP_ROOT, "node_modules", "playwright-core", "package.json")).version; } catch { return null; } })(),
    electron: (() => { try { return require(path.join(DESKTOP_ROOT, "node_modules", "electron", "package.json")).version; } catch { return null; } })(),
    disk: getDiskFree(),
  };
  if (!tools.ffprobe || !tools.ffmpeg) hardFailures.push({ code: "FFMPEG_FFPROBE_UNAVAILABLE" });
  if (!tools.playwrightCore) hardFailures.push({ code: "PLAYWRIGHT_CORE_UNAVAILABLE" });
  if (!tools.electron) advisories.push({ code: "DEV_ELECTRON_PACKAGE_MISSING" });
  if (tools.disk) {
    for (const [drive, info] of Object.entries(tools.disk)) if (drive !== "C" && info.freeGiB < 3) advisories.push({ code: "LOW_DISK_SPACE", drive, freeGiB: info.freeGiB });
  }

  // Provider reachability: TCP handshake only, no HTTP, no credentials, no API calls.
  const probes = [];
  if (!args["skip-network"] && sourceChannels.channels) {
    for (const ch of sourceChannels.channels) {
      const raw = (() => { try { return require("./lib/common.cjs").readChannelsRaw(require("node:path").join(sourceRoot, "data-v11", "private", "channels", "channels.json"))[ch.channelIndex - 1]?.baseUrl || ""; } catch { return ""; } })();
      if (!ch.protocol || !/^https?:$/.test(ch.protocol)) continue;
      if (ch.host.startsWith("127.0.0.1") || ch.host.startsWith("localhost")) {
        const result = await probeTcp(raw, 1500);
        probes.push({ channelIndex: ch.channelIndex, host: result.host || ch.host, port: result.port || null, reachable: result.reachable, ms: result.ms ?? null, error: result.error || null });
      } else {
        const result = await probeTcp(raw, Number(args["probe-timeout-ms"] || 3000));
        probes.push({ channelIndex: ch.channelIndex, host: result.host || ch.host, port: result.port || null, reachable: result.reachable, ms: result.ms ?? null, error: result.error || null });
      }
    }
    const unreachable = probes.filter((p) => !p.reachable);
    if (unreachable.length) advisories.push({ code: "SOME_PROVIDER_HOSTS_TCP_UNREACHABLE", detail: "TCP/DNS probe only; not an API call and not proof the channel or key works.", hosts: unreachable });
  }

  const report = redactText(JSON.stringify({
    runId,
    checkedAt: new Date().toISOString(),
    status: hardFailures.length ? "FAIL" : (gatingIssues.length ? "BLOCKED_FOR_PAID" : "READY_FOR_DRY_RUN"),
    paidCallsMade: 0,
    formalRootWritten: false,
    checksNote: "Preflight only. No upstream API call, no credential sent, no media generated, no source/channel changed.",
    sut: { exe: sutExe, ...candidate },
    sourceRoot: {
      path: sourceRoot,
      kind: isFormalSource ? "formal" : (sourceRoot.toLowerCase().includes(`${path.sep}.work${path.sep}`) ? "fixture-or-work-root" : "custom-copy"),
      inUse: sourceInUse,
      copyAllowedByHarness: !sourceInUse && (!isFormalSource || Boolean(args["allow-formal-source"])),
      dataExists: sourceRootInspection.dataExists,
      projectCount: sourceRootInspection.projectCount,
      assetFileCount: sourceRootInspection.assetFileCount,
      recordDirs: sourceRootInspection.recordDirs,
      channels: sourceChannels,
      scriptState: sourceRootInspection.scriptState,
      boundCustomScriptsMissing: sourceRootInspection.boundCustomScriptsMissing,
      promptSeed: sourceRootInspection.promptSeed,
      defaultModels: sourceRootInspection.defaultModels,
      activeCore: sourceRootInspection.activeCore,
    },
    formalSnapshot,
    releaseManifest,
    gitWorktree: git,
    tools,
    providerTcpProbes: probes,
    hardFailures,
    gatingIssues,
    advisories,
    disclaimer: "TCP reachability success does not prove credentials, quota, model capability, or end-to-end generation; actual paid gray test must still be explicitly approved.",
  }, null, 2) + "\n");
  ensureDir(path.dirname(outFile));
  writeJson(outFile, JSON.parse(report));
  console.log(`[QA][preflight] runId=${runId} status=${JSON.parse(report).status} hard=${hardFailures.length} gating=${gatingIssues.length} advisories=${advisories.length}`);
  console.log(`[QA][preflight] report=${outFile}`);
  for (const g of [...hardFailures, ...gatingIssues]) console.log(`[QA][preflight] issue ${g.code}${g.models ? ` (${g.models.map((m) => `${m.model}->${m.inferred}`).join(", ")})` : ""}`);
  if (args.strict && (hardFailures.length || gatingIssues.length)) process.exitCode = 2;
}

main().catch((error) => {
  console.error(`[QA][preflight] fatal: ${redactText(error.message || error).slice(0, 600)}`);
  process.exit(1);
});
