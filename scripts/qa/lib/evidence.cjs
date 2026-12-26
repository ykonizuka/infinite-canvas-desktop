"use strict";

/**
 * Artifact writer for gray-release runs.
 * Every JSON/text output passes through redactDeep/redactText before touching disk.
 * Never pass raw HTTP headers, raw cookies, profile dumps, DOM innerHTML of settings
 * dialogs, or channels.json contents into this module.
 */
const fs = require("node:fs");
const path = require("node:path");
const {
  ARTIFACTS_ROOT,
  ensureDir,
  readJson,
  writeJson,
  appendJsonl,
  redactText,
  redactDeep,
  sha256File,
  walkFiles,
  sleep,
} = require("./common.cjs");

class CaseEvidence {
  constructor({ runId, caseId, workRoot = null }) {
    this.runId = runId;
    this.caseId = caseId;
    this.startedAt = new Date().toISOString();
    this.runDir = ensureDir(path.join(ARTIFACTS_ROOT, `qa-${runId}`));
    this.caseDir = ensureDir(path.join(this.runDir, "cases", caseId));
    this.checks = [];
    this.steps = [];
    this.meta = {};
    this.closed = false;
  }

  log(level, event, data) {
    const line = { ts: new Date().toISOString(), level, caseId: this.caseId, event, ...(data === undefined ? {} : { data }) };
    const safe = redactDeep(line);
    fs.appendFileSync(path.join(this.caseDir, "events.log"), `${JSON.stringify(safe)}\n`, "utf8");
    const suffix = data === undefined ? "" : ` ${JSON.stringify(safe.data).slice(0, 400)}`;
    console.log(`[QA][${this.caseId}][${level}] ${event}${suffix}`);
    return safe;
  }

  step(name, data) {
    const entry = redactDeep({ ts: new Date().toISOString(), step: name, ...(data === undefined ? {} : { data }) });
    this.steps.push(entry);
    this.log("info", `step.${name}`, data);
  }

  check(id, passed, { expected, actual, severity = "required", details } = {}) {
    const entry = redactDeep({
      id,
      caseId: this.caseId,
      passed: Boolean(passed),
      severity,
      expected: expected ?? null,
      actual: actual ?? null,
      ...(details === undefined ? {} : { details }),
      ts: new Date().toISOString(),
    });
    this.checks.push(entry);
    appendJsonl(path.join(this.runDir, "checks.jsonl"), entry);
    this.log(passed ? "info" : (severity === "required" ? "error" : "warn"), passed ? "check.pass" : "check.fail", { id, expected: entry.expected, actual: entry.actual, severity });
    return Boolean(passed);
  }

  writeJson(rel, value) {
    const file = path.join(this.caseDir, rel);
    writeJson(file, value);
    return file;
  }

  writeText(rel, text) {
    const file = path.join(this.caseDir, rel);
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, redactText(String(text)), "utf8");
    return file;
  }

  async screenshot(page, name, { locator = null, fullPage = false, safe = true } = {}) {
    if (!safe) throw new Error("refuse to capture a screenshot marked not safe for credentials");
    const file = path.join(this.caseDir, name.endsWith(".png") ? name : `${name}.png`);
    ensureDir(path.dirname(file));
    if (locator) await locator.screenshot({ path: file });
    else await page.screenshot({ path: file, fullPage });
    this.log("info", "screenshot.saved", { file: path.relative(this.runDir, file).replace(/\\/g, "/") });
    return file;
  }

  finish(status, extra = {}) {
    const required = this.checks.filter((c) => c.severity === "required");
    const failed = required.filter((c) => !c.passed).map((c) => c.id);
    const report = redactDeep({
      runId: this.runId,
      caseId: this.caseId,
      status,
      startedAt: this.startedAt,
      finishedAt: new Date().toISOString(),
      failedRequiredChecks: failed,
      checks: this.checks,
      steps: this.steps,
      ...this.meta,
      ...extra,
    });
    writeJson(path.join(this.caseDir, "case.json"), report);
    this.closed = true;
    console.log(`[QA][${this.caseId}] status=${status} passed=${required.filter((c) => c.passed).length}/${required.length} failed=${failed.join(",") || "none"}`);
    return report;
  }
}

function loadSecretsForScan({ dataRoot, runtimeDir }) {
  const secrets = [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataRoot, "private", "channels", "channels.json"), "utf8"));
    const arr = Array.isArray(raw) ? raw : raw.value;
    for (const channel of arr || []) {
      for (const group of channel.groups || []) {
        if (typeof group.apiKey === "string" && group.apiKey.length >= 4) secrets.push(group.apiKey);
      }
    }
  } catch {
    /* unavailable */
  }
  try {
    const sess = JSON.parse(fs.readFileSync(path.join(runtimeDir, "v11-session.json"), "utf8"));
    if (typeof sess.token === "string" && sess.token.length >= 4) secrets.push(sess.token);
  } catch {
    /* app may be stopped */
  }
  return [...new Set(secrets)];
}

function scanPathsForSecrets(paths, secrets, { label = "scan" } = {}) {
  // Never return secret values. Only counts and non-sensitive relative file labels.
  const hits = [];
  let scannedFiles = 0;
  let scannedBytes = 0;
  const unique = [...new Set(secrets.filter((s) => typeof s === "string" && s.length >= 6))];
  if (!unique.length) return { label, secretCandidates: 0, scannedFiles: 0, scannedBytes: 0, hitFiles: 0, hits: [] };
  for (const target of paths) {
    if (!target || !fs.existsSync(target)) continue;
    const stat = fs.statSync(target);
    const files = stat.isDirectory()
      ? walkFiles(target, { excludePrefixes: ["data-v11/private", "private", "channels"], excludeNames: [".canvas.lock"] }).map((rel) => path.join(target, rel))
      : [target];
    for (const file of files) {
      let buf;
      try {
        const s = fs.statSync(file);
        if (!s.isFile() || s.size > 200 * 1024 * 1024) continue;
        buf = fs.readFileSync(file);
      } catch {
        continue;
      }
      scannedFiles++;
      scannedBytes += buf.length;
      let matched = false;
      for (const secret of unique) {
        const needle = Buffer.from(secret, "utf8");
        if (needle.length >= 6 && buf.includes(needle)) {
          matched = true;
          break;
        }
      }
      if (matched) {
        const rel = path.relative(ARTIFACTS_ROOT, file).replace(/\\/g, "/");
        hits.push(rel.startsWith("..") ? path.basename(file) : rel);
      }
    }
  }
  return { label, secretCandidates: unique.length, scannedFiles, scannedBytes, hitFiles: hits.length, hits: hits.slice(0, 30) };
}

function writeRunMetadata({ runId, caseId, data, artifactsDir = null }) {
  const runDir = artifactsDir || path.join(ARTIFACTS_ROOT, `qa-${runId}`);
  ensureDir(runDir);
  const stateFile = path.join(runDir, "run.json");
  const current = readJson(stateFile, { runId, createdAt: new Date().toISOString(), cases: {} });
  current.updatedAt = new Date().toISOString();
  if (data) current.data = redactDeep({ ...(current.data || {}), ...data });
  if (caseId) current.cases = { ...(current.cases || {}), [caseId]: { updatedAt: new Date().toISOString(), ...(data && data.caseSummary ? data.caseSummary : {}) } };
  writeJson(stateFile, current);
  return stateFile;
}

function fileFingerprint(file) {
  try {
    const st = fs.statSync(file);
    return { exists: true, bytes: st.size, mtimeMs: st.mtimeMs, sha256: st.size <= 50 * 1024 * 1024 ? sha256File(file) : null };
  } catch {
    return { exists: false, bytes: 0, mtimeMs: 0, sha256: null };
  }
}

async function waitUntilFileStable(file, { quietMs = 700, timeout = 10000 } = {}) {
  const deadline = Date.now() + timeout;
  let previous = null;
  let stableSince = 0;
  while (Date.now() < deadline) {
    const fp = fileFingerprint(file);
    if (fp.exists && previous && fp.bytes === previous.bytes && fp.mtimeMs === previous.mtimeMs) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince >= quietMs) return fp;
    } else {
      stableSince = 0;
    }
    previous = fp;
    await sleep(150);
  }
  return fileFingerprint(file);
}

module.exports = {
  CaseEvidence,
  loadSecretsForScan,
  scanPathsForSecrets,
  writeRunMetadata,
  fileFingerprint,
  waitUntilFileStable,
};
