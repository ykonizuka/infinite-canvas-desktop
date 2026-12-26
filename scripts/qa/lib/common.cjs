#!/usr/bin/env node
"use strict";

/**
 * QA-only helpers for the gray-release harness.
 *
 * Safety rules:
 * - This harness never edits product source, package versions, or the formal data root.
 * - API keys / session tokens are held in memory only and are never logged or written
 *   into artifacts. Call redactText() on anything that could echo external data.
 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const DESKTOP_ROOT = path.resolve(__dirname, "..", "..", "..");
const WORKSPACE_ROOT = path.resolve(DESKTOP_ROOT, "..");
const WORK_ROOT = path.join(DESKTOP_ROOT, ".work", "qa");
const ARTIFACTS_ROOT = path.join(DESKTOP_ROOT, "artifacts");
const FORMAL_ROOT = path.resolve(process.env.IC_FORMAL_ROOT || path.join(os.homedir(), "AppData", "Local", "InfiniteCanvas"));
const FORMAL_EXE = path.resolve(process.env.IC_FORMAL_EXE || path.join(WORKSPACE_ROOT, "InfiniteCanvas", "InfiniteCanvas.exe"));
const DEFAULT_CANDIDATE_EXE = path.join(DESKTOP_ROOT, "release-public", "win-unpacked", "InfiniteCanvas.exe");
const DEFAULT_FIXTURE_ROOT = path.join(DESKTOP_ROOT, ".work", "v11-m3-final-root");
const BRAND = "infinite-canvas-desktop";

// In-memory secret registry. Only used to scrub output and for canary scans.
const registeredSecrets = new Set();

function registerSecret(value) {
  if (typeof value === "string" && value.length >= 4) registeredSecrets.add(value);
}

function registerSecrets(values) {
  for (const value of values || []) registerSecret(value);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactText(value, secrets = registeredSecrets) {
  let text = String(value == null ? "" : value);
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (!secret) continue;
    text = text.split(secret).join("<redacted>");
  }
  // Common header/credential shapes. Keep this conservative and never print the match.
  text = text.replace(/(Authorization\s*:\s*Bearer\s+)[^\s"']+/gi, "$1<redacted>");
  text = text.replace(/((?:x-desktop-token|api[_-]?key|access[_-]?token|refresh[_-]?token|cookie)\s*[:=]\s*["']?)[^\s"',;}]+/gi, "$1<redacted>");
  return text;
}

function redactDeep(value, secrets = registeredSecrets, depth = 0) {
  if (depth > 12) return "<depth-limit>";
  if (typeof value === "string") return redactText(value, secrets);
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets, depth + 1));
  if (typeof value === "object") {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (/^(authorization|cookie|set-cookie|token|apiKey|password|secret)$/i.test(key)) {
        result[key] = item ? "<redacted>" : "";
      } else {
        result[key] = redactDeep(item, secrets, depth + 1);
      }
    }
    return result;
  }
  return "<unsupported>";
}

function parseArgs(argv = process.argv.slice(2)) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith("--")) {
      out._.push(raw);
      continue;
    }
    const eq = raw.indexOf("=");
    if (eq > 0) {
      out[raw.slice(2, eq)] = raw.slice(eq + 1);
      continue;
    }
    const key = raw.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function asInt(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(`invalid integer: ${name}`);
  return n;
}

function makeRunId(now = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
  return `gray-${stamp}-${crypto.randomBytes(2).toString("hex")}`;
}

function assertRunId(runId) {
  if (typeof runId !== "string" || !/^gray-\d{8}-\d{4}-[a-f0-9]{4}$/.test(runId)) {
    throw new Error("invalid --run-id; expected gray-YYYYMMDD-HHmm-xxxx");
  }
  return runId;
}

function assertSafeName(value, name = "name") {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,80}$/.test(value)) throw new Error(`invalid ${name}`);
  return value;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, { timeout = 15000, interval = 250, label = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  const suffix = lastError ? ` (last error: ${redactText(lastError.message || lastError).slice(0, 200)})` : "";
  throw new Error(`timeout waiting for ${label}${suffix}`);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    if (arguments.length >= 2) return fallback;
    throw new Error(`cannot read JSON: ${file}`);
  }
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(redactDeep(value), null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  return file;
}

function appendJsonl(file, value) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, `${JSON.stringify(redactDeep(value))}\n`, "utf8");
}

function normalizeForCompare(p) {
  return path.resolve(p).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function samePath(a, b) {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function assertUnder(parent, child, label = "path") {
  if (!isInside(parent, child)) throw new Error(`${label} must stay inside ${parent}`);
  return path.resolve(child);
}

function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function walkFiles(root, { excludePrefixes = [], excludeNames = [], followSymlinks = false } = {}) {
  const files = [];
  if (!fs.existsSync(root)) return files;
  const stack = [""];
  while (stack.length) {
    const relDir = stack.pop();
    const dir = path.join(root, relDir);
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of names) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const normalized = rel.replace(/\\/g, "/");
      if (excludeNames.includes(entry.name)) continue;
      if (excludePrefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))) continue;
      const abs = path.join(root, rel);
      if (entry.isDirectory()) {
        stack.push(rel);
      } else if (entry.isFile()) {
        files.push(normalized);
      } else if (followSymlinks && entry.isSymbolicLink()) {
        try {
          if (fs.statSync(abs).isFile()) files.push(normalized);
        } catch {
          /* skip dangling link */
        }
      }
    }
  }
  return files.sort();
}

/**
 * Content manifest. Returns a compact digest plus a per-file list. Do not pass
 * private/ into anything written under artifacts; callers strip it explicitly.
 */
function manifestTree(root, { excludePrefixes = [], excludeNames = [], includeFiles = true } = {}) {
  const files = [];
  let totalBytes = 0;
  const digest = crypto.createHash("sha256");
  for (const rel of walkFiles(root, { excludePrefixes, excludeNames })) {
    const abs = path.join(root, rel);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    const sha256 = sha256File(abs);
    totalBytes += stat.size;
    digest.update(`${rel}\0${stat.size}\0${sha256}\n`);
    if (includeFiles) files.push({ rel, bytes: stat.size, sha256 });
  }
  return { fileCount: files.length || walkFiles(root, { excludePrefixes, excludeNames }).length, totalBytes, treeSha256: digest.digest("hex"), ...(includeFiles ? { files } : {}) };
}

function copyTree(srcRoot, dstRoot, { skipPrefixes = [], skipNames = [] } = {}) {
  ensureDir(dstRoot);
  for (const rel of walkFiles(srcRoot, { excludePrefixes: skipPrefixes, excludeNames: skipNames })) {
    const from = path.join(srcRoot, rel);
    const to = path.join(dstRoot, rel);
    ensureDir(path.dirname(to));
    fs.copyFileSync(from, to);
  }
}

function removeDirSafe(dir, expectedParent) {
  const resolved = path.resolve(dir);
  const parent = path.resolve(expectedParent);
  if (!isInside(parent, resolved)) throw new Error(`refuse to remove outside ${parent}: ${dir}`);
  if (samePath(resolved, FORMAL_ROOT)) throw new Error("refuse to remove formal root");
  fs.rmSync(resolved, { recursive: true, force: true });
}

function safeHostname(url) {
  try {
    const u = new URL(String(url || ""));
    return `${u.hostname}${u.port ? `:${u.port}` : ""}`;
  } catch {
    return "";
  }
}

function safeUrlInfo(url) {
  try {
    const u = new URL(String(url || ""));
    return { protocol: u.protocol, host: u.host, hostname: u.hostname, path: u.pathname };
  } catch {
    return { protocol: "", host: "", hostname: "", path: "" };
  }
}

function cleanChildEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^IC_/i.test(key)) delete env[key];
  }
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  return { ...env, ...extra };
}

function readChannelsRaw(file) {
  const raw = readJson(file);
  const arr = Array.isArray(raw) ? raw : raw && raw.value;
  if (!Array.isArray(arr)) return [];
  return arr;
}

function registerSecretsFromChannelsFile(file) {
  if (!file || !fs.existsSync(file)) return 0;
  let count = 0;
  try {
    for (const channel of readChannelsRaw(file)) {
      for (const group of channel.groups || []) {
        if (typeof group.apiKey === "string" && group.apiKey.length >= 4) {
          registerSecret(group.apiKey);
          count++;
        }
      }
    }
  } catch {
    /* caller reports malformed config separately */
  }
  return count;
}

function inferDefaultScriptId(name, capability) {
  const n = String(name || "");
  if (capability === "image" && /gemini|nano[-_ ]?banana/i.test(n)) return "gemini-image";
  if (capability === "image" && /grok.*image/i.test(n)) return "grok-image";
  if (capability === "video" && /grok.*video/i.test(n)) return "grok-video-generations";
  if (capability === "audio") return "openai-chat-audio";
  return `openai-${capability}`;
}

/** Channel summary contains no credentials and no base-URL path/query. */
function summarizeChannelsFile(file) {
  let channels;
  try {
    channels = readChannelsRaw(file);
  } catch {
    return { present: fs.existsSync(file), parseError: true, channelCount: 0, groupsWithApiKey: 0, modelCount: 0, channels: [] };
  }
  const out = [];
  let groupsWithApiKey = 0;
  let modelCount = 0;
  channels.forEach((channel, index) => {
    const groups = (channel.groups || []).map((group, gi) => {
      const keyed = typeof group.apiKey === "string" && group.apiKey.length > 0;
      if (keyed) groupsWithApiKey++;
      const models = (group.models || []).map((model) => {
        modelCount++;
        const inferred = inferDefaultScriptId(model.name, model.capability);
        return {
          name: model.name,
          capability: model.capability,
          storedScriptId: typeof model.scriptId === "string" && model.scriptId ? model.scriptId : null,
          inferredDefaultScriptId: inferred,
          effectiveScriptIdIfUnchanged: typeof model.scriptId === "string" && model.scriptId ? model.scriptId : inferred,
          hasStoredScriptId: typeof model.scriptId === "string" && model.scriptId.length > 0,
        };
      });
      return { groupIndex: gi + 1, hasApiKey: keyed, models };
    });
    out.push({ channelIndex: index + 1, host: safeHostname(channel.baseUrl), protocol: (() => { try { return new URL(channel.baseUrl).protocol; } catch { return ""; } })(), groups });
  });
  const videoMissingScriptId = out.flatMap((c) => c.groups.flatMap((g) => g.models.filter((m) => m.capability === "video" && !m.hasStoredScriptId).map((m) => ({ channelIndex: c.channelIndex, model: m.name, inferred: m.inferredDefaultScriptId }))));
  return { present: true, parseError: false, channelCount: channels.length, groupsWithApiKey, modelCount, videoMissingScriptId, channels: out };
}

function readPromptSeed(file) {
  try {
    const raw = readJson(file);
    const text = raw["infinite-canvas-v1:prompt_source_store"];
    const parsed = JSON.parse(text);
    const state = parsed.state || parsed;
    const sources = state.sources || [];
    return {
      sourceCount: sources.length,
      allDisabled: sources.every((s) => !s.enabled),
      intervalMinutes: state.schedule?.intervalMinutes ?? null,
    };
  } catch {
    return null;
  }
}

function defaultModelSummary(file) {
  try {
    const raw = readJson(file);
    const parsed = JSON.parse(raw["infinite-canvas-v1:ai_config_store"]);
    const c = parsed.state?.config || parsed.config || {};
    const out = {};
    for (const key of ["imageModel", "videoModel", "quality", "size", "count", "vquality", "videoSeconds", "videoGenerateAudio", "videoWatermark", "videoMode"]) {
      if (typeof c[key] === "string") out[key] = c[key];
    }
    return out;
  } catch {
    return null;
  }
}

function runPowerShell(script, timeout = 15000) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return { status: result.status, stdout: String(result.stdout || ""), stderr: String(result.stderr || "") };
}

function getCanvasProcesses() {
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$p=Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(InfiniteCanvas|electron)\\.exe$' } | Select-Object Name,ProcessId,ParentProcessId,ExecutablePath,CommandLine",
    "if ($p) { $p | ConvertTo-Json -Compress } else { '[]' }",
  ].join("; ");
  const result = runPowerShell(script);
  if (result.status !== 0) return [];
  try {
    const parsed = JSON.parse(result.stdout.trim() || "[]");
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.filter(Boolean).map((p) => ({
      name: p.Name || p.name || "",
      pid: Number(p.ProcessId ?? p.pid),
      ppid: Number(p.ParentProcessId ?? p.ppid),
      exe: p.ExecutablePath || p.executablePath || "",
      cmd: p.CommandLine || p.commandLine || "",
    })).filter((p) => Number.isFinite(p.pid));
  } catch {
    return [];
  }
}

function summarizeProcesses(processes = getCanvasProcesses()) {
  return processes.map((p) => ({ name: p.name, pid: p.pid, ppid: p.ppid, exe: p.exe, isRenderer: /--type=/.test(p.cmd) }));
}

function isProcessRootRelated(p, root) {
  const normalizedRoot = normalizeForCompare(root);
  const cmd = normalizeForCompare(p.cmd || "");
  const exe = normalizeForCompare(p.exe || "");
  const dataRoot = `${normalizedRoot}\\data-v11`;
  return cmd.includes(normalizedRoot) || cmd.includes(dataRoot) || exe.includes(normalizedRoot);
}

function isRootInUse(root, processes = getCanvasProcesses()) {
  if (samePath(root, FORMAL_ROOT)) {
    return processes.some((p) => /InfiniteCanvas\.exe$/i.test(p.name) || samePath(p.exe, FORMAL_EXE));
  }
  return processes.some((p) => isProcessRootRelated(p, root));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function getDiskFree() {
  const r = runPowerShell('Get-PSDrive -PSProvider FileSystem | Where-Object {$_.Name -match "^[A-Z]$"} | Select-Object Name,Free,Used | ConvertTo-Json -Compress');
  if (r.status !== 0) return null;
  try {
    const parsed = JSON.parse(r.stdout.trim() || "[]");
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const out = {};
    for (const d of list) out[d.Name] = { freeGiB: Math.round((Number(d.Free) || 0) / 1073741824 * 10) / 10, usedGiB: Math.round((Number(d.Used) || 0) / 1073741824 * 10) / 10 };
    return out;
  } catch {
    return null;
  }
}

function copyArrayBufferToBuffer(ab) {
  return Buffer.from(ab);
}

module.exports = {
  BRAND,
  DESKTOP_ROOT,
  WORKSPACE_ROOT,
  WORK_ROOT,
  ARTIFACTS_ROOT,
  FORMAL_ROOT,
  FORMAL_EXE,
  DEFAULT_CANDIDATE_EXE,
  DEFAULT_FIXTURE_ROOT,
  registerSecret,
  registerSecrets,
  redactText,
  redactDeep,
  parseArgs,
  asInt,
  makeRunId,
  assertRunId,
  assertSafeName,
  sleep,
  waitFor,
  ensureDir,
  readJson,
  writeJson,
  appendJsonl,
  normalizeForCompare,
  samePath,
  isInside,
  assertUnder,
  sha256Buffer,
  sha256File,
  walkFiles,
  manifestTree,
  copyTree,
  removeDirSafe,
  safeHostname,
  safeUrlInfo,
  cleanChildEnv,
  readChannelsRaw,
  registerSecretsFromChannelsFile,
  inferDefaultScriptId,
  summarizeChannelsFile,
  readPromptSeed,
  defaultModelSummary,
  runPowerShell,
  getCanvasProcesses,
  summarizeProcesses,
  isProcessRootRelated,
  isRootInUse,
  isPidAlive,
  getDiskFree,
  copyArrayBufferToBuffer,
};
