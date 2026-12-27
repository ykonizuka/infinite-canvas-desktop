#!/usr/bin/env node
/**
 * Standalone storage relocation helper (run with Electron-as-node by the desktop main process).
 * It waits for the old desktop/server to exit, copies business data into a sibling staging directory,
 * verifies size+SHA-256, swaps the target atomically, writes location.json pointers, then restarts the app.
 * On failure it leaves the old root intact, removes partial output, records a readable error and restarts old root.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const os = require("node:os");
const { spawn, spawnSync } = require("node:child_process");

const LOCATION_FILE = "location.json";
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SKIP_TOP = new Set(["v11-user-data", "logs"]);
const SKIP_REL = new Set(["runtime/v11-server.json", "runtime/v11-session.json", "runtime/relocation-request.json", "runtime/relocation-status.json", "runtime/relocation-helper.log"]);

function shouldSkip(rel) {
    const norm = rel.replace(/\\/g, "/");
    if (!norm) return false;
    if (SKIP_TOP.has(norm.split("/")[0])) return true;
    if (norm === LOCATION_FILE) return true;
    if (SKIP_REL.has(norm)) return true;
    const base = path.posix.basename(norm);
    return base === ".canvas.lock" || base === ".canvas.url";
}
function walk(root) {
    const files = []; let dirs = 0, bytes = 0;
    const visit = (rel) => {
        if (shouldSkip(rel)) return;
        const abs = path.join(root, rel); const st = fs.lstatSync(abs);
        if (st.isSymbolicLink()) throw new Error("存储目录包含符号链接，无法安全迁移：" + rel);
        if (st.isDirectory()) { if (rel) dirs += 1; for (const name of fs.readdirSync(abs)) visit(rel ? path.join(rel, name) : name); }
        else if (st.isFile()) { files.push({ rel: rel.replace(/\\/g, "/"), bytes: st.size, mtimeMs: st.mtimeMs }); bytes += st.size; }
        else throw new Error("存储目录包含不支持的特殊文件：" + rel);
    };
    visit(""); return { files, dirs, bytes };
}
function formatBytes(n) { return `${(n / 1024 / 1024).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1)} MiB`; }
function validateDrive(target) {
    if (process.platform !== "win32") return null;
    const m = /^([A-Za-z]):[\\/]/.exec(target); if (!m) return { code: "INVALID_PATH", message: "目标必须是带盘符的 Windows 绝对本地路径。" };
    const drive = m[1].toUpperCase() + ":"; const r = spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${drive}'" -ErrorAction SilentlyContinue | Select-Object -First 1).DriveType`], { encoding: "utf8", timeout: 10000, windowsHide: true });
    const type = String(r.stdout || "").trim(); if (type !== "3") return { code: "NON_LOCAL_DRIVE", message: `目标盘 ${drive} 不是本地固定磁盘（类型 ${type || "未知"}）；不支持网络盘、可移动盘或无法访问的盘符。` }; return null;
}
function validateTarget(root, target, options = {}) {
    const from = path.resolve(root);
    if (typeof target !== "string" || !target.trim()) return { ok: false, error: { code: "INVALID_PATH", message: "请选择新的存储位置。" } };
    const raw = target.trim();
    if (raw.startsWith("\\\\") || raw.startsWith("//")) return { ok: false, error: { code: "NETWORK_PATH", message: "不能选择网络路径（UNC）；请选择本地磁盘上的文件夹。" } };
    if (!path.isAbsolute(raw)) return { ok: false, error: { code: "NOT_ABSOLUTE", message: "新的存储位置必须是绝对路径。" } };
    const to = path.resolve(raw);
    if (to.toLowerCase() === from.toLowerCase()) return { ok: false, error: { code: "SAME_ROOT", message: "新位置不能与当前存储位置相同。" } };
    const relToSource = path.relative(from, to); if (relToSource && !relToSource.startsWith("..") && !path.isAbsolute(relToSource)) return { ok: false, error: { code: "INSIDE_CURRENT_ROOT", message: "新位置不能在当前存储位置内部，请选择独立的文件夹。" } };
    if (process.platform === "win32") { if (!/^[A-Za-z]:[\\/]/.test(to)) return { ok: false, error: { code: "INVALID_PATH", message: "目标必须是带盘符的本地绝对路径。" } }; const driveErr = validateDrive(to); if (driveErr) return { ok: false, error: driveErr }; }
    const parent = path.dirname(to); if (parent === to) return { ok: false, error: { code: "INVALID_PATH", message: "不能选择磁盘根目录作为存储位置。" } };
    let parentIsDir = false; try { parentIsDir = fs.statSync(parent).isDirectory(); } catch { /* */ }
    if (!parentIsDir) return { ok: false, error: { code: "PARENT_MISSING", message: "新位置的上级目录不存在，请先选择或创建上级文件夹。" } };
    let existsEmpty = false;
    if (fs.existsSync(to)) { let st; try { st = fs.lstatSync(to); } catch { return { ok: false, error: { code: "TARGET_UNREADABLE", message: "无法检查新位置，请确认权限后重试。" } }; } if (!st.isDirectory()) return { ok: false, error: { code: "NOT_DIRECTORY", message: "新位置已存在但不是文件夹；请选择一个空文件夹或尚未存在的位置。" } }; if (fs.readdirSync(to).length > 0) return { ok: false, error: { code: "TARGET_NOT_EMPTY", message: "所选文件夹不是空目录。为避免覆盖数据，请选择一个空文件夹或新文件夹。" } }; existsEmpty = true; }
    // Writability probe in target (if existing empty) or parent.
    const probe = path.join(existsEmpty ? to : parent, `.infinitecanvas-write-test-${process.pid}-${Date.now()}`);
    try { fs.writeFileSync(probe, "probe", { flag: "wx" }); fs.rmSync(probe, { force: true }); } catch { try { fs.rmSync(probe, { force: true }); } catch { /* */ } return { ok: false, error: { code: "TARGET_NOT_WRITABLE", message: "目标位置不可写，请检查文件夹权限后重试。" } }; }
    let plan; try { plan = walk(from); } catch (e) { return { ok: false, error: { code: "SOURCE_UNREADABLE", message: "无法读取当前数据目录：" + String(e.message || e) } }; }
    const required = plan.bytes + Math.max(1024 * 1024 * 1024, Math.ceil(plan.bytes * 0.1));
    let freeBytes = null; try { const st = fs.statfsSync(parent); freeBytes = Number(st.bavail) * Number(st.bsize); } catch { /* optional */ }
    if (freeBytes !== null && freeBytes < required) return { ok: false, error: { code: "INSUFFICIENT_SPACE", message: `目标磁盘可用空间不足：需要约 ${formatBytes(required)}（数据 ${formatBytes(plan.bytes)} + 安全余量），当前可用 ${formatBytes(freeBytes)}。` } };
    return { ok: true, from, to, existsEmpty, plannedBytes: plan.bytes, files: plan.files.length, dirs: plan.dirs, freeBytes, requiredBytes: required };
}
function sha256(file) { return new Promise((resolve, reject) => { const h = crypto.createHash("sha256"); const s = fs.createReadStream(file); s.on("error", reject); s.on("data", (c) => h.update(c)); s.on("end", () => resolve(h.digest("hex"))); }); }
async function copyAndVerify(from, staging, plan, oldRoot, options) {
    fs.mkdirSync(staging, { recursive: true });
    // Recreate directories even if empty (e.g. empty updates/ or backups/).
    const visitDir = (rel) => { if (shouldSkip(rel)) return; const abs = path.join(from, rel); for (const e of fs.readdirSync(abs, { withFileTypes: true })) { const r = rel ? path.join(rel, e.name) : e.name; if (shouldSkip(r)) continue; const a = path.join(abs, e.name), d = path.join(staging, r); if (e.isDirectory()) { fs.mkdirSync(d, { recursive: true }); visitDir(r); } } };
    visitDir("");
    let copied = 0, copiedBytes = 0, lastReport = Date.now();
    for (const f of plan.files) {
        if (process.env.IC_RELOCATE_TEST_FAIL === "copy" && copied >= Math.min(2, plan.files.length)) throw new Error("TEST_INJECTED_COPY_FAILURE");
        const src = path.join(from, f.rel), dst = path.join(staging, f.rel); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst);
        try { fs.utimesSync(dst, new Date(), new Date(f.mtimeMs)); } catch { /* best effort */ }
        copied += 1; copiedBytes += f.bytes;
        if (Date.now() - lastReport > 15000) { lastReport = Date.now(); writeStatus(oldRoot, { state: "running", stage: "copying", message: `正在复制 ${copied}/${plan.files.length} 个文件（${formatBytes(copiedBytes)}）`, fromRoot: from, toRoot: staging, updatedAt: new Date().toISOString() }); }
    }
    if (process.env.IC_RELOCATE_TEST_FAIL === "verify") throw new Error("TEST_INJECTED_VERIFY_FAILURE");
    let verified = 0, verifiedBytes = 0;
    for (const f of plan.files) {
        const src = path.join(from, f.rel), dst = path.join(staging, f.rel);
        if (!fs.existsSync(dst)) throw new Error("迁移校验失败：目标缺少文件 " + f.rel);
        const s1 = fs.statSync(src), s2 = fs.statSync(dst); if (s1.size !== s2.size) throw new Error("迁移校验失败：文件大小不一致 " + f.rel);
        const [h1, h2] = await Promise.all([sha256(src), sha256(dst)]); if (h1 !== h2) throw new Error("迁移校验失败：SHA-256 不一致 " + f.rel);
        verified += 1; verifiedBytes += s2.size;
    }
    return { copied, copiedBytes, verified, verifiedBytes };
}
function writeJsonAtomic(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); const tmp = `${file}.tmp-${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8"); fs.renameSync(tmp, file); }
function writeStatus(root, status) { try { writeJsonAtomic(path.join(root, "runtime", "relocation-status.json"), { ...status, updatedAt: new Date().toISOString() }); } catch { /* best effort */ } }
function appendLog(root, line) { try { fs.mkdirSync(path.join(root, "runtime"), { recursive: true }); fs.appendFileSync(path.join(root, "runtime", "relocation-helper.log"), `${new Date().toISOString()} ${line}\n`, "utf8"); } catch { /* best effort */ } }
function pidAlive(pid) { if (!pid || !Number.isInteger(pid)) return false; try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === "EPERM"; } }
async function waitForExit(job) { const deadline = Date.now() + 40000; while (Date.now() < deadline) { if (!pidAlive(job.mainPid) && !pidAlive(job.serverPid)) return true; await new Promise((r) => setTimeout(r, 200)); } return false; }
function launchApp(job, root) {
    const env = { ...process.env }; for (const k of ["ELECTRON_RUN_AS_NODE", "ELECTRON_NO_ATTACH_CONSOLE", "IC_BACKGROUND", "IC_V11_DESKTOP_TOKEN", "IC_CORE_CANDIDATE_DIR", "IC_CORE_CANDIDATE_ID", "IC_UPDATE_ARCHIVE", "IC_RELOCATE_TEST_FAIL"]) delete env[k];
    const args = [...(job.dev ? [job.appPath] : []), "--root", root, ...(job.uiPort ? ["--ui-port", String(job.uiPort)] : [])]; const cwd = job.dev ? job.appPath : path.dirname(job.appExe);
    const child = spawn(job.appExe, args, { cwd, env, detached: true, stdio: "ignore", windowsHide: true }); child.unref();
}
function readPointerPrev(file) { try { return fs.readFileSync(file, "utf8"); } catch { return null; } }
function restorePointer(file, previous) { try { if (previous === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, previous, "utf8"); } catch { /* */ } }
async function run(job) {
    const started = Date.now(); const from = path.resolve(job.fromRoot), to = path.resolve(job.targetRoot); const id = String(job.id || ""); if (!ID_RE.test(id)) throw new Error("无效的迁移任务编号");
    appendLog(from, `job=${id} waiting for old desktop (${job.mainPid}/${job.serverPid}) to exit`);
    if (!(await waitForExit(job))) throw new Error("等待旧应用退出超时，未开始复制；请关闭旧应用后重试。");
    const validation = validateTarget(from, to); if (!validation.ok) { const e = new Error(validation.error.message); e.code = validation.error.code; throw e; }
    appendLog(from, `validated target=${to} files=${validation.files} bytes=${validation.bytes ?? validation.plannedBytes} free=${validation.freeBytes}`);
    const plan = walk(from); const staging = path.join(path.dirname(to), `.infinitecanvas-relocating-${id}`); let replaced = false; const prevPointers = new Map();
    try {
        fs.rmSync(staging, { recursive: true, force: true });
        writeStatus(from, { state: "running", stage: "copying", message: "正在复制本地数据并校验", fromRoot: from, toRoot: to, startedAt: new Date().toISOString() });
        const result = await copyAndVerify(from, staging, plan, from, job);
        if (process.env.IC_RELOCATE_TEST_FAIL === "pointer") throw new Error("TEST_INJECTED_POINTER_FAILURE");
        if (fs.existsSync(to)) { if (fs.readdirSync(to).length) throw new Error("目标文件夹在迁移期间不再为空，已中止。"); fs.rmdirSync(to); }
        fs.renameSync(staging, to); replaced = true;
        const pointerData = { schema: 1, target: to, from, migratedAt: new Date().toISOString(), jobId: id };
        const targets = [path.join(from, LOCATION_FILE)]; const fixedDefault = path.resolve(job.defaultRoot || ""); if (job.updateDefaultPointer && fixedDefault && fixedDefault.toLowerCase() !== from.toLowerCase()) targets.push(path.join(fixedDefault, LOCATION_FILE));
        for (const file of targets) { prevPointers.set(file, readPointerPrev(file)); writeJsonAtomic(file, pointerData); }
        const status = { state: "success", stage: "done", message: `已迁移到新位置：${to}`, fromRoot: from, toRoot: to, files: result.verified, bytes: result.verifiedBytes, verifiedFiles: result.verified, verifiedBytes: result.verifiedBytes, copiedFiles: result.copied, copiedBytes: result.copiedBytes, durationMs: Date.now() - started, skipped: ["v11-user-data (Chromium 缓存/配置)", "logs (日志)", "runtime/v11-server.json", "runtime/v11-session.json (临时会话，不含密钥复制)", "location.json", "*.lock / .canvas.url"], oldRootPreserved: true, completedAt: new Date().toISOString() };
        writeJsonAtomic(path.join(to, "runtime", "relocation-status.json"), status); appendLog(to, `SUCCESS job=${id} files=${result.verified} bytes=${result.verifiedBytes} durationMs=${status.durationMs}`);
        launchApp(job, to); return { ok: true, status };
    } catch (e) {
        for (const [file, prev] of prevPointers) restorePointer(file, prev);
        if (replaced) { try { fs.rmSync(to, { recursive: true, force: true }); if (validation.existsEmpty) fs.mkdirSync(to, { recursive: true }); } catch { /* */ } }
        try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* */ }
        throw e;
    }
}
async function main() {
    const args = process.argv.slice(2); const i = args.indexOf("--job"); const jobFile = i >= 0 ? args[i + 1] : ""; const job = JSON.parse(fs.readFileSync(jobFile, "utf8")); const from = path.resolve(job.fromRoot);
    try { await run(job); process.exit(0); }
    catch (e) {
        const message = String((e && e.message) || e || "迁移失败").slice(0, 600); appendLog(from, `FAILED job=${job.id} ${message}`);
        writeStatus(from, { state: "failed", stage: "failed", message: "存储位置迁移失败：" + message.replace(/^TEST_INJECTED_[A-Z_]+$/, "模拟失败注入（测试）") + " 原位置数据未改动，已重新打开旧位置。", error: { code: e && e.code || "MIGRATION_FAILED", detail: message }, fromRoot: from, toRoot: job.targetRoot, failedAt: new Date().toISOString() });
        try { if (job.appExe && job.appPath) launchApp(job, from); } catch { /* */ }
        process.exit(1);
    }
}
module.exports = { validateTarget, shouldSkip, walk, copyAndVerify };
if (require.main === module) void main();
