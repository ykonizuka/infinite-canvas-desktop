#!/usr/bin/env node
/**
 * Desktop core-update worker: download official release archive -> verify -> extract -> rebuild via build-core ->
 * validate -> copy candidate into <root>/core/versions/<id> -> atomic active pointer switch.
 * Failure at any stage leaves the active pointer untouched. Rollback: --rollback (previous id from active.json).
 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const https = require("node:https");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
function arg(name, fallback) { const i = args.indexOf(name); if (i >= 0) return args[i + 1]; const eq = args.find((a) => a.startsWith(name + "=")); return eq ? eq.slice(name.length + 1) : fallback; }
const ROOT = path.resolve(arg("--root", path.join(process.env.LOCALAPPDATA || os.homedir(), "InfiniteCanvas")));
const WORKSPACE = path.resolve(arg("--workspace", path.resolve(__dirname, "..")));
const UPDATES = path.resolve(arg("--updates-dir", path.join(ROOT, "updates")));
const STATUS_FILE = path.join(ROOT, "updates", "update-status.json");
const API = "https://api.github.com/repos/basketikun/infinite-canvas";
const now = () => new Date().toISOString();
let state = { state: "starting", stage: "starting", message: "准备更新", version: null, commit: null, startedAt: now(), updatedAt: now(), log: [] };
function persist(next) {
    Object.assign(state, next, { updatedAt: now() });
    fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
    fs.writeFileSync(STATUS_FILE, JSON.stringify(state, null, 2) + "\n");
    console.error(`[update-core] ${state.state}/${state.stage}: ${state.message}`);
}
try {
    fs.mkdirSync(UPDATES, { recursive: true });
    if (args.includes("--rollback")) {
        const activeFile = path.join(ROOT, "core", "active.json");
        const active = fs.existsSync(activeFile) ? JSON.parse(fs.readFileSync(activeFile, "utf8")) : null;
        const previous = active && active.previousVersionId;
        const valid = previous && /^[A-Za-z0-9._-]{1,80}$/.test(previous) && fs.existsSync(path.join(ROOT, "core", "versions", previous, "dist", "index.html"));
        if (!valid) { persist({ state: "failed", stage: "rollback", message: "没有可回滚的上一内核版本" }); process.exit(1); }
        const tmp = activeFile + ".tmp"; fs.writeFileSync(tmp, JSON.stringify({ versionId: previous, rolledBackAt: now(), previousVersionId: active.versionId }, null, 2) + "\n"); fs.renameSync(tmp, activeFile);
        persist({ state: "done", stage: "rollback", message: `已回滚到 ${previous}，重启应用后生效`, rolledBackTo: previous });
        process.exit(0);
    }
    const version = arg("--version", ""); if (!/^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) throw Object.assign(new Error("无效目标版本"), { code: "INVALID_VERSION" });
    persist({ state: "running", stage: "metadata", version, message: `解析 ${version} 发布元数据` });
    function httpsJson(url) { return new Promise((resolve, reject) => { const req = https.get(url, { headers: { "User-Agent": "InfiniteCanvas-Desktop-updater", Accept: "application/vnd.github+json" }, timeout: 20000 }, (res) => { if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); httpsJson(res.headers.location).then(resolve, reject); return; } let body = ""; res.on("data", (c) => { body += c; }); res.on("end", () => { try { resolve(JSON.parse(body)); } catch { reject(Object.assign(new Error(`HTTP ${res.statusCode} 元数据无效`), { code: "METADATA_INVALID" })); } }); }); req.on("timeout", () => req.destroy(Object.assign(new Error("元数据请求超时"), { code: "TIMEOUT" }))); req.on("error", reject); }); }
    async function main() {
        let meta = null; for (let attempt = 1; attempt <= 3; attempt += 1) { try { meta = await httpsJson(`${API}/releases/tags/${encodeURIComponent(version)}`); break; } catch (e) { if (attempt === 3) throw Object.assign(new Error("GitHub Release API 请求失败：" + e.message), { code: "DOWNLOAD_FAILED" }); await new Promise((r) => setTimeout(r, 1200 * attempt)); } }
        if (!meta || meta.tag_name !== version) throw Object.assign(new Error("Release tag 不匹配"), { code: "METADATA_INVALID" });
        let commit = arg("--commit", ""); if (!/^[a-f0-9]{40}$/.test(commit)) { const ref = await httpsJson(`${API}/commits/${encodeURIComponent(version)}`); commit = String(ref.sha || ""); } if (!/^[a-f0-9]{40}$/.test(commit)) throw Object.assign(new Error("无法解析目标 commit SHA"), { code: "METADATA_INVALID" });
        const id = `${version}-${commit.slice(0, 12)}`; const cache = path.join(UPDATES, id); fs.mkdirSync(cache, { recursive: true });
        persist({ version, commit, versionId: id, stage: "metadata", message: `目标 ${version} @ ${commit.slice(0, 12)}；发布 ${meta.published_at || ""}` });
        const archive = path.join(cache, "source.tar.gz"); const part = archive + ".part"; const url = meta.tarball_url || `https://api.github.com/repos/basketikun/infinite-canvas/tarball/${encodeURIComponent(version)}`;
        const seeded = arg("--archive", ""); if (seeded && fs.existsSync(seeded)) { fs.copyFileSync(seeded, archive); }
        if (!fs.existsSync(archive) || fs.statSync(archive).size < 1000) {
            if (fs.existsSync(archive)) fs.rmSync(archive);
            for (let attempt = 1; attempt <= 4; attempt += 1) {
                try { await download(url, part, archive); break; } catch (e) { if (attempt === 4) throw e; persist({ stage: "downloading", message: `下载中断（${e.message}），从 ${fs.existsSync(part) ? fs.statSync(part).size : 0} 字节断点续传（第 ${attempt + 1} 次）` }); await new Promise((r) => setTimeout(r, 1500 * attempt)); }
            }
        }
        const archiveBytes = fs.statSync(archive).size; const archiveSha = await sha256File(archive);
        persist({ stage: "downloading", message: `下载/缓存完成 ${archiveBytes} 字节，sha256=${archiveSha.slice(0, 16)}…`, archive: { path: archive, bytes: archiveBytes, sha256: archiveSha, sourceUrl: url } });
        // Verify archive can be listed and extract into an isolated directory (idempotent if already extracted).
        const sourceDir = path.join(cache, "source"); const marker = path.join(sourceDir, ".extracted.json");
        if (!fs.existsSync(marker) || !fs.existsSync(path.join(sourceDir, "VERSION"))) {
            fs.rmSync(sourceDir, { recursive: true, force: true }); fs.mkdirSync(sourceDir, { recursive: true });
            persist({ stage: "extracting", message: "解压官方源码归档" });
            const tarList = spawnSync("tar", ["-tzf", archive], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 90000 }); if (tarList.status !== 0) throw Object.assign(new Error("tar 列表/CRC 校验失败: " + String(tarList.stderr || "").slice(0, 200)), { code: "ARCHIVE_INVALID" });
            const top = String(tarList.stdout).split(/\r?\n/).find(Boolean); if (!top) throw Object.assign(new Error("归档为空"), { code: "ARCHIVE_INVALID" });
            const x = spawnSync("tar", ["-xzf", archive, "-C", sourceDir], { encoding: "utf8", timeout: 120000 }); if (x.status !== 0) throw Object.assign(new Error("解压失败: " + String(x.stderr || "").slice(0, 200)), { code: "ARCHIVE_INVALID" });
            const topDir = path.join(sourceDir, top.replace(/\/$/, "")); if (!fs.existsSync(path.join(topDir, "VERSION"))) throw Object.assign(new Error("归档缺少根 VERSION"), { code: "ARCHIVE_INVALID" });
            fs.writeFileSync(marker, JSON.stringify({ topDir, archiveSha }), "utf8"); var extractedRoot = topDir;
        } else { var extractedRoot = JSON.parse(fs.readFileSync(marker, "utf8")).topDir; }
        const actualVersion = fs.readFileSync(path.join(extractedRoot, "VERSION"), "utf8").trim(); if (actualVersion !== version) throw Object.assign(new Error(`源码 VERSION=${actualVersion} 与目标 ${version} 不符`), { code: "VERSION_MISMATCH" });
        fs.writeFileSync(path.join(cache, "download.json"), JSON.stringify({ tag: version, commit, archive: { path: archive, bytes: archiveBytes, sha256: archiveSha, sourceUrl: url }, downloadedAt: now(), versionId: id }, null, 2) + "\n");
        const buildCore = path.join(WORKSPACE, "scripts", "build-core.cjs"); if (!fs.existsSync(buildCore)) throw Object.assign(new Error("未找到重建工具 build-core.cjs"), { code: "BUILD_TOOL_MISSING" });
        const candidateRoot = path.join(cache, "candidate"); const candidateCore = path.join(candidateRoot, "core"); fs.rmSync(candidateRoot, { recursive: true, force: true }); fs.mkdirSync(candidateRoot, { recursive: true });
        persist({ stage: "building", message: `开始重编译 ${version}（${commit.slice(0, 12)}；typecheck → build → 离线扫描）` });
        const buildLog = path.join(cache, "build.log");
        const buildResult = runNode(buildCore, ["--tag", version, "--version", version, "--commit", commit, "--source-dir", extractedRoot, "--out", candidateCore, "--vendor", path.join(cache, "vendor"), "--work", path.join(cache, "work")], buildLog);
        const logTail = tailFile(buildLog, 2500); if (buildResult.status !== 0) throw Object.assign(new Error("v1.1.0 构建失败（详见 build.log）：" + lastNonEmpty(logTail)), { code: "BUILD_FAILED", buildLog, logTail });
        persist({ stage: "validating", message: "构建完成，校验候选内核清单与资源" });
        const manifest = JSON.parse(fs.readFileSync(path.join(candidateCore, "core.json"), "utf8")); const indexPath = path.join(candidateCore, "dist", "index.html");
        if (!fs.existsSync(indexPath) || manifest.upstreamCommit !== commit || manifest.coreVersion !== version) throw Object.assign(new Error("候选内核清单校验失败（版本/commit/入口不一致）"), { code: "CANDIDATE_INVALID" });
        const smoke = path.join(WORKSPACE, "scripts", "update-smoke.cjs"); const smokeEvidence = path.join(cache, "smoke.json");
        if (!fs.existsSync(smoke)) throw Object.assign(new Error("缺少候选 smoke 校验器 update-smoke.cjs，拒绝自动切换"), { code: "SMOKE_UNAVAILABLE" });
        persist({ stage: "smoking", message: "候选 smoke：启动桌面加载候选内核，验证画布/设置/MCP" });
        const smokeResult = runNode(smoke, ["--root", ROOT, "--candidate", candidateCore, "--version", version, "--commit", commit, "--out", smokeEvidence], path.join(cache, "smoke.log"));
        if (smokeResult.status !== 0) throw Object.assign(new Error("候选 smoke 未通过（active 保持不变）：" + lastNonEmpty(tailFile(path.join(cache, "smoke.log"), 1800))), { code: "SMOKE_FAILED", smokeLog: path.join(cache, "smoke.log") });
        const versionId = id; const versionsDir = path.join(ROOT, "core", "versions"); const target = path.join(versionsDir, versionId); fs.mkdirSync(versionsDir, { recursive: true });
        const staging = target + ".staging-" + process.pid; fs.rmSync(staging, { recursive: true, force: true }); fs.mkdirSync(staging, { recursive: true }); fs.cpSync(candidateCore, staging, { recursive: true }); fs.writeFileSync(path.join(staging, "install.json"), JSON.stringify({ version, commit, versionId, installedAt: now(), archive: state.archive, smokeEvidence }, null, 2) + "\n");
        persist({ stage: "activating", message: "候选通过，写入版本槽并原子切换 active" });
        fs.rmSync(target, { recursive: true, force: true }); fs.renameSync(staging, target);
        const activeFile = path.join(ROOT, "core", "active.json"); let previousId = null; try { previousId = JSON.parse(fs.readFileSync(activeFile, "utf8")).versionId || null; } catch {}
        const pointer = { versionId, version, commit, builtAt: manifest.builtAt, activatedAt: now(), previousVersionId: previousId, archiveSha256: archiveSha, smokePassed: true };
        const tmp = activeFile + ".tmp-" + process.pid; fs.writeFileSync(tmp, JSON.stringify(pointer, null, 2) + "\n"); fs.renameSync(tmp, activeFile);
        persist({ state: "done", stage: "done", message: `已切换内核 ${version}（${versionId}），重启应用后生效`, status: "done", versionId, previousVersionId: previousId, restartRequired: true, archiveSha256: archiveSha, candidate, smokeEvidence, appliedAt: now() });
    }
    function runNode(script, scriptArgs, logFile) {
        const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" }; delete env.npm_config_manage_package_manager_versions; env.npm_config_manage_package_manager_versions = "false";
        const r = spawnSync(process.execPath, [script, ...scriptArgs], { cwd: WORKSPACE, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30 * 60 * 1000 });
        fs.writeFileSync(logFile, `${r.stdout || ""}\n${r.stderr || ""}`, "utf8");
        if (r.error) fs.appendFileSync(logFile, `\nworker spawn error: ${r.error.message}\n`, "utf8");
        return r;
    }
    function download(url, part, final) {
        return new Promise((resolve, reject) => {
            const existing = fs.existsSync(part) ? fs.statSync(part).size : 0; const headers = { "User-Agent": "InfiniteCanvas-Desktop-updater" }; if (existing > 0) headers.Range = `bytes=${existing}-`;
            const req = https.get(url, { headers, timeout: 30000 }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); dir = ""; resolve(download(res.headers.location, part, final)); return; }
                if (res.statusCode === 416 && fs.existsSync(part)) { res.resume(); fs.renameSync(part, final); resolve(); return; }
                if (!(res.statusCode === 200 || res.statusCode === 206)) { res.resume(); reject(Object.assign(new Error(`下载 HTTP ${res.statusCode}`), { code: "DOWNLOAD_FAILED" })); return; }
                const append = res.statusCode === 206 && existing > 0; const out = fs.createWriteStream(part, { flags: append ? "a" : "w" });
                let received = append ? existing : 0; const total = res.headers["content-range"] ? Number(String(res.headers["content-range"]).split("/").pop()) : res.headers["content-length"] ? received + Number(res.headers["content-length"]) : 0; let lastReport = Date.now(); let lastBytes = received;
                res.on("data", (chunk) => { received += chunk.length; if (Date.now() - lastReport > 1500) { const sec = (Date.now() - lastReport) / 1000; const speed = (received - lastBytes) / sec; persist({ stage: "downloading", bytesReceived: received, bytesTotal: total || null, message: `下载源码 ${(received / 1048576).toFixed(2)} MB${total ? ` / ${(total / 1048576).toFixed(2)} MB` : ""}，${(speed / 1024).toFixed(0)} KiB/s` }); lastReport = Date.now(); lastBytes = received; } });
                res.pipe(out); out.on("finish", () => { out.close(() => { if (total && fs.statSync(part).size < total) reject(Object.assign(new Error("下载不完整"), { code: "DOWNLOAD_INCOMPLETE" })); else { fs.renameSync(part, final); resolve(); } }); }); out.on("error", reject); res.on("error", reject);
            }); req.on("timeout", () => req.destroy(Object.assign(new Error("下载超时"), { code: "TIMEOUT" }))); req.on("error", reject);
        });
    }
    var dir = "";
    main().then(() => process.exit(0)).catch((e) => { const tail = state.log || []; persist({ state: "failed", message: e.message || String(e), error: { code: e.code || "UPDATE_FAILED", message: e.message || String(e) }, activePreserved: true }); process.exit(1); });
} catch (e) { persist({ state: "failed", stage: state.stage || "starting", message: e.message || String(e), error: { code: e.code || "UPDATE_FAILED", message: e.message || String(e) }, activePreserved: true }); process.exit(1); }
function sha256File(file) { return new Promise((resolve, reject) => { const h = crypto.createHash("sha256"); const s = fs.createReadStream(file); s.on("data", (d) => h.update(d)); s.on("end", () => resolve(h.digest("hex"))); s.on("error", reject); }); }
function tailFile(file, max) { try { const text = fs.readFileSync(file, "utf8"); return text.length > max ? text.slice(-max) : text; } catch { return ""; } }
function lastNonEmpty(text) { const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean); return lines.slice(-3).join(" | ").slice(0, 900); }
