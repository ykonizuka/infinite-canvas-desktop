"use strict";

/**
 * QA isolation helpers: inspect a candidate, create a disposable root from a
 * proof-of-stability fixture/copy, clone it for persistence cases, and keep
 * its permissions restricted. Nothing here writes to FORMAL_ROOT.
 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const {
  DESKTOP_ROOT,
  WORK_ROOT,
  FORMAL_ROOT,
  ensureDir,
  readJson,
  writeJson,
  manifestTree,
  copyTree,
  sha256File,
  samePath,
  isInside,
  assertRunId,
  assertSafeName,
  assertUnder,
  isRootInUse,
  getCanvasProcesses,
  summarizeChannelsFile,
  readPromptSeed,
  defaultModelSummary,
  safeHostname,
} = require("./common.cjs");

function resolveFromApp(baseDir, rel) {
  const candidate = path.resolve(baseDir, rel);
  return isInside(baseDir, candidate) || samePath(baseDir, candidate) ? candidate : null;
}

function inspectCandidate(exePath) {
  const exe = path.resolve(String(exePath || ""));
  const result = {
    exe,
    exists: fs.existsSync(exe),
    exeSha256: null,
    exeBytes: 0,
    appDir: null,
    packageVersion: null,
    packageMain: null,
    builtinCoreDir: null,
    builtinCore: null,
    bundlesLocalV11: false,
    candidateReadyForV11: false,
    errors: [],
  };
  if (!result.exists) {
    result.errors.push("SUT_EXE_MISSING");
    return result;
  }
  const st = fs.statSync(exe);
  result.exeBytes = st.size;
  try {
    result.exeSha256 = sha256File(exe);
  } catch {
    result.errors.push("SUT_EXE_UNREADABLE");
  }
  const exeDir = path.dirname(exe);
  if (path.basename(exe).toLowerCase() !== "infinitecanvas.exe") {
    result.errors.push("SUT_MUST_BE_PACKAGED_INFINITECANVAS_EXE");
  }
  result.appDir = path.join(exeDir, "resources", "app");
  const pkgPath = path.join(result.appDir, "package.json");
  if (!fs.existsSync(pkgPath)) {
    result.errors.push("PACKAGED_APP_PACKAGE_JSON_MISSING");
    return result;
  }
  try {
    const pkg = readJson(pkgPath);
    result.packageVersion = pkg.version || null;
    result.packageMain = pkg.main || null;
    if (!pkg.main || typeof pkg.main !== "string") {
      result.errors.push("PACKAGED_APP_MAIN_MISSING");
      return result;
    }
    const mainDir = path.dirname(path.resolve(result.appDir, pkg.main));
    const appBase = path.resolve(mainDir, "..", "..");
    const coreCandidates = [
      path.join(appBase, "resources", "core"),
      path.join(exeDir, "resources", "core"),
    ];
    result.builtinCoreDir = coreCandidates.find((p) => fs.existsSync(path.join(p, "core.json"))) || null;
    if (result.builtinCoreDir) {
      const core = readJson(path.join(result.builtinCoreDir, "core.json"), null);
      if (core) {
        result.builtinCore = {
          runtime: core.runtime || null,
          coreVersion: core.coreVersion || null,
          upstreamTag: core.upstreamTag || null,
          upstreamCommit: core.upstreamCommit || null,
          builtAt: core.builtAt || null,
          cliEntry: core.cliEntry || null,
          desktopHardening: core.desktopHardening || null,
        };
        result.bundlesLocalV11 = core.runtime === "local-v11" && fs.existsSync(path.join(result.builtinCoreDir, core.cliEntry || "cli/dist/index.js"));
      }
    }
  } catch {
    result.errors.push("PACKAGED_APP_METADATA_UNREADABLE");
  }
  // Candidate may also be a m2-like shell pointing at a v1.1 core slot under the test root.
  result.candidateReadyForV11 = Boolean(result.bundlesLocalV11) || result.packageVersion !== null;
  return result;
}

function inspectRoot(root) {
  const resolved = path.resolve(root);
  const dataDir = path.join(resolved, "data-v11");
  let customScripts = [];
  let scriptStateParseError = false;
  try {
    const raw = readJson(path.join(dataDir, "scripts", "state.json"), null);
    // FsStorage record envelope: { key, value: { state: { scripts, pluginScripts, removedBuiltinIds }, version } }.
    const state = raw?.value?.state || raw?.state || {};
    const combined = [...(Array.isArray(state.scripts) ? state.scripts : []), ...(Array.isArray(state.pluginScripts) ? state.pluginScripts : [])];
    customScripts = combined.map((s) => ({ id: s.id || null, name: s.name || null, capability: s.capability || null })).filter((s) => s.id);
  } catch {
    scriptStateParseError = true;
  }
  const out = {
    root: resolved,
    dataDir,
    dataExists: fs.existsSync(dataDir),
    projectCount: 0,
    assetFileCount: 0,
    recordDirs: {},
    channels: summarizeChannelsFile(path.join(dataDir, "private", "channels", "channels.json")),
    scriptState: { customScriptCount: customScripts.length, customScripts, parseError: scriptStateParseError },
    promptSeed: readPromptSeed(path.join(resolved, "runtime", "v11-bootstrap.json")),
    defaultModels: defaultModelSummary(path.join(resolved, "runtime", "v11-bootstrap.json")),
    activeCore: null,
    sessionPresent: false,
    infoPresent: false,
  };
  if (out.dataExists) {
    for (const p of fs.readdirSync(path.join(dataDir, "projects"), { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".json"))) out.projectCount++;
    out.assetFileCount = ["assets/images", "assets/media", "assets/previews"].reduce((sum, rel) => {
      try { return sum + fs.readdirSync(path.join(dataDir, rel), { withFileTypes: true }).filter((e) => e.isFile()).length; } catch { return sum; }
    }, 0);
    for (const kind of ["image", "video", "audio"]) {
      try { out.recordDirs[kind] = fs.readdirSync(path.join(dataDir, "records", kind), { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".json")).length; } catch { out.recordDirs[kind] = 0; }
    }
  }
  const customIds = new Set(customScripts.map((s) => s.id));
  out.boundCustomScriptsMissing = [];
  if (out.channels && out.channels.channels) {
    for (const c of out.channels.channels) {
      for (const g of c.groups || []) {
        for (const m of g.models || []) {
          if (m.effectiveScriptIdIfUnchanged && m.effectiveScriptIdIfUnchanged.startsWith("legacy-") && !customIds.has(m.effectiveScriptIdIfUnchanged)) {
            out.boundCustomScriptsMissing.push({ channelIndex: c.channelIndex, model: m.name, scriptId: m.effectiveScriptIdIfUnchanged });
          }
        }
      }
    }
  }
  try {
    const active = readJson(path.join(resolved, "core", "active.json"), null);
    out.activeCore = active ? { versionId: active.versionId || null, runtime: active.runtime || null, version: active.version || null } : null;
  } catch { /* ignore */ }
  out.sessionPresent = fs.existsSync(path.join(resolved, "runtime", "v11-session.json"));
  out.infoPresent = fs.existsSync(path.join(resolved, "runtime", "v11-server.json"));
  return out;
}

function restrictAcl(root) {
  const resolved = path.resolve(root);
  if (samePath(resolved, FORMAL_ROOT)) throw new Error("refuse to change ACL on formal root");
  if (!isInside(WORK_ROOT, resolved)) throw new Error("ACL change only allowed inside QA work root");
  const user = process.env.USERNAME || os.userInfo().username;
  if (!user) return { ok: false, error: "USERNAME_UNAVAILABLE", code: null };
  // First restore inheritable defaults so an interrupted prior restriction can be repaired.
  // Then break inheritance ONLY on the root and grant inheritable FullControl to the
  // current user + SYSTEM. Do NOT combine /inheritance:r with /T: that strips inherited
  // ACEs on every leaf file and leaves files with no effective read ACE for the user.
  const reset = spawnSync("icacls.exe", [resolved, "/reset", "/T", "/C", "/Q"], { windowsHide: true, encoding: "buffer", timeout: 60000 });
  if (reset.status !== 0) return { ok: false, error: "ICACLS_RESET_FAILED", code: reset.status };
  const args = [
    resolved,
    "/inheritance:r",
    "/grant:r", `${user}:(OI)(CI)F`,
    "/grant:r", "*S-1-5-18:(OI)(CI)F",
    "/C", "/Q",
  ];
  const res = spawnSync("icacls.exe", args, { windowsHide: true, encoding: "buffer", timeout: 60000 });
  if (res.status !== 0) {
    return { ok: false, error: "ICACLS_FAILED", code: res.status, stderr: String(res.stderr || "").slice(0, 300) };
  }
  return { ok: true, user, principals: [user, "SYSTEM"], recursive: true };
}

function getPublicStateSnapshot(dataDir) {
  const manifest = manifestTree(dataDir, {
    excludePrefixes: ["private"],
    excludeFiles: undefined,
    excludeNames: [".canvas.lock", ".canvas.url"],
  });
  return {
    dataDir,
    capturedAt: new Date().toISOString(),
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    treeSha256: manifest.treeSha256,
    files: manifest.files,
    note: "private/ excluded from evidence by design (contains plaintext channels config)",
  };
}

function projectHashes(dataDir) {
  const dir = path.join(dataDir, "projects");
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    try { out[name.slice(0, -5)] = sha256File(path.join(dir, name)); } catch { out[name.slice(0, -5)] = null; }
  }
  return out;
}

function listProjectFiles(dataDir) {
  const dir = path.join(dataDir, "projects");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => n.endsWith(".json")).map((name) => {
    const row = readJson(path.join(dir, name), null);
    const v = row && row.value ? row.value : {};
    return { id: String(v.id || name.slice(0, -5)), title: v.title || "", nodes: Array.isArray(v.nodes) ? v.nodes.length : 0, connections: Array.isArray(v.connections) ? v.connections.length : 0, file: name };
  });
}

function readProjectDocument(dataDir, projectId) {
  const safeId = assertSafeName(projectId, "projectId");
  const file = path.join(dataDir, "projects", `${safeId}.json`);
  if (!fs.existsSync(file)) return null;
  const row = readJson(file);
  return { file, row, value: row.value || {}, fingerprint: sha256File(file) };
}

/**
 * Prepare a disposable QA root.
 * mode="copy": copy ONLY data-v11 + runtime/v11-bootstrap.json (+ core slot when needed).
 * mode="empty": create an empty root; candidate must bundle local-v11.
 * Refuses copying from an in-use root. Formal source additionally needs explicit
 * --allow-formal-source (only after Lead has confirmed the formal app was stopped).
 */
function prepareIsolatedRoot({ runId, sutExe, sourceRoot = null, mode = "copy", rootName = "root-primary", allowFormalSource = false, copyCore = "auto", quiet = false }) {
  assertRunId(runId);
  assertSafeName(rootName, "rootName");
  const candidate = inspectCandidate(sutExe);
  if (!candidate.exists) throw new Error(`SUT exe not found: ${candidate.exe}`);
  if (candidate.errors.includes("SUT_MUST_BE_PACKAGED_INFINITECANVAS_EXE")) throw new Error("SUT must be a packaged InfiniteCanvas.exe");
  const workDir = path.join(WORK_ROOT, runId);
  ensureDir(workDir);
  const dest = assertUnder(workDir, path.join(workDir, rootName), "rootName");
  if (fs.existsSync(dest) && fs.readdirSync(dest).length > 0) throw new Error(`isolation root already exists and is not empty: ${dest}`);
  ensureDir(dest);
  const info = {
    runId,
    rootName,
    dest,
    mode,
    createdAt: new Date().toISOString(),
    candidate: { exe: candidate.exe, exeSha256: candidate.exeSha256, packageVersion: candidate.packageVersion, bundle: candidate.builtinCore },
  };

  if (mode === "copy") {
    if (!sourceRoot) throw new Error("--source-root is required for copy mode");
    const source = path.resolve(sourceRoot);
    if (!fs.existsSync(path.join(source, "data-v11"))) throw new Error(`source root has no data-v11: ${source}`);
    const processes = getCanvasProcesses();
    if (isRootInUse(source, processes)) throw new Error("SOURCE_IN_USE: source root has running app/service processes; wait for a clean stop / do not hot-copy");
    const isFormal = samePath(source, FORMAL_ROOT);
    if (isFormal && !allowFormalSource) {
      throw new Error("FORMAL_SOURCE_REQUIRES_CONFIRMATION: wait for Lead confirmation and pass --allow-formal-source; never hot-copy a running formal root");
    }
    const runtimeSrc = path.join(source, "runtime");
    copyTree(path.join(source, "data-v11"), path.join(dest, "data-v11"), {
      skipNames: [".canvas.lock", ".canvas.url"],
    });
    ensureDir(path.join(dest, "runtime"));
    const bootstrap = path.join(runtimeSrc, "v11-bootstrap.json");
    if (fs.existsSync(bootstrap)) fs.copyFileSync(bootstrap, path.join(dest, "runtime", "v11-bootstrap.json"));

    const needsCore = copyCore === "force" || (copyCore === "auto" && !candidate.bundlesLocalV11);
    if (needsCore) {
      const activePath = path.join(source, "core", "active.json");
      const active = readJson(activePath, null);
      const versionId = active && typeof active.versionId === "string" ? active.versionId : null;
      if (!active || !versionId) throw new Error("SOURCE_CORE_ACTIVE_MISSING: candidate has no bundled local-v11 core and source has no core/active.json");
      assertSafeName(versionId, "core versionId");
      const versionSrc = path.join(source, "core", "versions", versionId);
      if (!fs.existsSync(path.join(versionSrc, "core.json"))) throw new Error(`SOURCE_CORE_SLOT_INCOMPLETE: ${versionId}`);
      const versionsDst = path.join(dest, "core", "versions", versionId);
      ensureDir(versionsDst);
      fs.copyFileSync(activePath, path.join(dest, "core", "active.json"));
      copyTree(versionSrc, versionsDst);
      info.copiedCore = { active: readJson(activePath), versionId };
      const copiedCoreMeta = readJson(path.join(versionDstSafe(versionsDst), "core.json"), null);
      if (!copiedCoreMeta || copiedCoreMeta.runtime !== "local-v11") throw new Error("COPIED_CORE_IS_NOT_LOCAL_V11");
    }
    if (candidate.bundlesLocalV11 && copyCore !== "force") info.copiedCore = null;
    info.sourceRoot = source;
    info.sourceKind = isFormal ? "formal" : (source.toLowerCase().includes(`${path.sep}.work${path.sep}`) ? "fixture-or-work-root" : "custom-copy");
    info.sourceTreeSha256 = null;
  } else if (mode === "empty") {
    if (!candidate.bundlesLocalV11) throw new Error("EMPTY_ROOT_REQUIRES_CANDIDATE_BUNDLED_LOCAL_V11");
    ensureDir(path.join(dest, "runtime"));
  } else {
    throw new Error("unsupported isolation mode");
  }

  ensureDir(path.join(dest, "logs"));
  ensureDir(path.join(dest, "runtime"));
  const acl = restrictAcl(dest);
  if (!acl.ok) throw new Error(`ISOLATION_ACL_FAILED: ${acl.error} code=${acl.code}`);
  info.acl = acl;
  info.baseline = mode === "empty"
    ? { dataExists: false, files: [], treeSha256: null, fileCount: 0, totalBytes: 0 }
    : (() => {
        const rootInfo = inspectRoot(dest);
        const state = getPublicStateSnapshot(path.join(dest, "data-v11"));
        return {
          projects: rootInfo.projectCount,
          assets: rootInfo.assetFileCount,
          channels: rootInfo.channels.channelCount,
          keyedGroups: rootInfo.channels.groupsWithApiKey,
          models: rootInfo.channels.modelCount,
          promptSeed: rootInfo.promptSeed,
          treeSha256: state.treeSha256,
          fileCount: state.fileCount,
          totalBytes: state.totalBytes,
        };
      })();
  const artifactRoot = path.join(DESKTOP_ROOT, "artifacts", `qa-${runId}`);
  const prepReport = {
    ...info,
    dest: dest,
    acl: { ok: true, principals: acl.principals },
    baseline: info.baseline,
  };
  writeJson(path.join(artifactRoot, "roots", `${rootName}-prepared.json`), prepReport);
  if (!quiet) console.log(`[QA][isolation] prepared ${rootName}: mode=${mode} projects=${info.baseline.projects ?? "n/a"} source=${info.sourceKind || "empty"}`);
  return info;
}

function versionDstSafe(p) {
  // identity helper kept to make the destination explicit in the copied-core sanity check
  return p;
}

function cloneIsolatedRoot({ runId, sutExe, fromRootName, toRootName }) {
  assertRunId(runId);
  assertSafeName(fromRootName, "fromRootName");
  assertSafeName(toRootName, "toRootName");
  const from = assertUnder(path.join(WORK_ROOT, runId), path.join(WORK_ROOT, runId, fromRootName), "fromRootName");
  if (!fs.existsSync(path.join(from, "data-v11"))) throw new Error(`clone source root not prepared: ${from}`);
  return prepareIsolatedRoot({
    runId,
    sutExe,
    sourceRoot: from,
    mode: "copy",
    rootName: toRootName,
    allowFormalSource: false,
    copyCore: "auto",
  });
}

function removeWipeProfile(root) {
  const resolved = path.resolve(root);
  if (!isInside(WORK_ROOT, resolved)) throw new Error("profile wipe only allowed for QA work roots");
  if (!resolved.toLowerCase().includes(`${path.sep}gray-`)) throw new Error("profile wipe target is not a gray-run root");
  const profile = path.join(resolved, "v11-user-data");
  let before = { exists: false, files: 0, bytes: 0 };
  if (fs.existsSync(profile)) {
    const m = manifestTree(profile, { includeFiles: false });
    before = { exists: true, files: m.fileCount, bytes: m.totalBytes };
    fs.rmSync(profile, { recursive: true, force: true });
  }
  return { profile, before, deleted: before.exists };
}

module.exports = {
  inspectCandidate,
  inspectRoot,
  restrictAcl,
  getPublicStateSnapshot,
  projectHashes,
  listProjectFiles,
  readProjectDocument,
  prepareIsolatedRoot,
  cloneIsolatedRoot,
  removeWipeProfile,
};
