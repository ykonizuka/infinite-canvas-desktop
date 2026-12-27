/**
 * Optional v1.1 local-mode runtime. Only used when the active core manifest says runtime:"local-v11".
 * The old v0.20 service/window path in main.ts is left untouched for rollback and for legacy installs.
 *
 * Security model: every launch generates an in-memory 256-bit desktop token. It is passed to the loopback-only
 * official local server via environment, injected by Electron's network layer into the app's own requests, and
 * stored only in a current-user-restricted runtime session file for the separate --mcp launcher. It is never
 * logged, exposed to renderer JavaScript, or persisted in backups/data.
 */
import { app, BrowserWindow, dialog, ipcMain, session } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

export type V11Manifest = { runtime: "local-v11"; coreVersion?: string; upstreamTag?: string; upstreamCommit?: string; [key: string]: unknown };
export type V11Cli = { uiPort?: number; background: boolean; root?: string };
export type V11Options = { appDir: string; preloadPath: string; packaged: boolean; updateDefaultPointer?: boolean; defaultRoot?: string };
type UpdateStatus = { state?: string; stage?: string; message?: string; bytesReceived?: number; bytesTotal?: number | null; versionId?: string; error?: { code?: string; message?: string } };

const BUILTIN_PROMPT_IDS = ["banana-prompt-quicker", "davidwu-gpt-image2-prompts", "freestylefly-gpt-image-2", "awesome-gpt-image", "awesome-gpt4o-image-prompts", "youmind-gpt-image-2", "youmind-nano-banana-pro"];
const UPDATE_SOURCE_URL = "https://api.github.com/repos/basketikun/infinite-canvas/releases/latest";

export function readV11Manifest(coreRoot: string): V11Manifest | null {
    try {
        const meta = JSON.parse(fs.readFileSync(path.join(coreRoot, "core.json"), "utf8")) as { runtime?: unknown };
        return meta.runtime === "local-v11" ? meta as V11Manifest : null;
    } catch {
        return null;
    }
}

/** A v1.1 core carries the official CLI/local-server bundle under cli/; old cores carry dist/index.html. */
export function isCoreDirComplete(dir: string): boolean {
    try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, "core.json"), "utf8")) as { runtime?: unknown };
        if (meta.runtime === "local-v11") return fs.existsSync(path.join(dir, "cli", "dist", "index.js")) && fs.existsSync(path.join(dir, "cli", "dist", "ui", "index.html"));
        return fs.existsSync(path.join(dir, "dist", "index.html"));
    } catch {
        return false;
    }
}

function log(root: string, event: string, fields: Record<string, unknown> = {}) {
    try { fs.mkdirSync(path.join(root, "logs"), { recursive: true }); fs.appendFileSync(path.join(root, "logs", "desktop.log"), JSON.stringify({ ts: new Date().toISOString(), level: event.includes("failed") ? "error" : "info", component: "main-v11", event, ...fields }) + "\n", "utf8"); } catch { /* diagnostics only */ }
}
function paths(root: string) {
    return { root, dataDir: path.join(root, "data-v11"), homeDir: path.join(root, "v11-home"), runtimeDir: path.join(root, "runtime"), infoFile: path.join(root, "runtime", "v11-server.json"), sessionFile: path.join(root, "runtime", "v11-session.json"), bootstrap: path.join(root, "runtime", "v11-bootstrap.json"), logsDir: path.join(root, "logs") };
}
function portFor(cli: V11Cli, infoPort?: number): number {
    const beta = /-beta/i.test(app.getVersion());
    const defaultPort = beta ? 17396 : 17395;
    // Prerelease shells must never reuse the stable default 17395 from a stale info/session file.
    const savedPort = beta && infoPort === 17395 ? undefined : infoPort;
    const raw = process.env.IC_V11_PORT || cli.uiPort || savedPort || defaultPort;
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("INVALID_V11_PORT");
    return port;
}
function restrictFileAcl(file: string) {
    if (process.platform !== "win32") { try { fs.chmodSync(file, 0o600); } catch { /* best effort */ } return; }
    try { const user = process.env.USERNAME || ""; if (user) spawnSync("icacls", [file, "/inheritance:r", "/grant:r", `${user}:F`], { stdio: "ignore", windowsHide: true, timeout: 5000 }); } catch { /* best effort */ }
}
function writeSession(root: string, data: { token: string; port: number; url: string; pid: number; childPid: number | null; coreVersion: string }) {
    const p = paths(root); fs.mkdirSync(p.runtimeDir, { recursive: true });
    fs.writeFileSync(p.sessionFile, JSON.stringify({ ...data, createdAt: new Date().toISOString() }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 }); restrictFileAcl(p.sessionFile);
}
function readSession(root: string): { token?: string; port?: number; url?: string; pid?: number; childPid?: number | null; coreVersion?: string } | null {
    try { return JSON.parse(fs.readFileSync(paths(root).sessionFile, "utf8")); } catch { return null; }
}
async function healthy(url: string): Promise<boolean> {
    try { const res = await fetch(`${url.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(900) }); if (!res.ok) return false; const body = await res.json() as { ok?: unknown; protocolVersion?: unknown }; return body.ok === true && typeof body.protocolVersion === "number"; } catch { return false; }
}
async function authorized(url: string, token: string): Promise<boolean> {
    try { const res = await fetch(`${url.replace(/\/+$/, "")}/api/storage/projects`, { headers: { "x-desktop-token": token }, signal: AbortSignal.timeout(1200) }); return res.status === 200; } catch { return false; }
}
function writeInfo(root: string, data: Record<string, unknown>) {
    const p = paths(root); fs.mkdirSync(p.runtimeDir, { recursive: true }); fs.writeFileSync(p.infoFile, JSON.stringify(data, null, 2) + "\n", "utf8");
}
function readInfo(root: string): { port?: number; url?: string; childPid?: number; pid?: number } | null {
    try { return JSON.parse(fs.readFileSync(paths(root).infoFile, "utf8")); } catch { return null; }
}
/** Fallback seed for a brand-new root: seven built-in prompt sources are retained but disabled (no external refresh at startup). */
function ensureBootstrap(root: string) {
    const p = paths(root);
    if (fs.existsSync(p.bootstrap)) return;
    const store = { state: { sources: BUILTIN_PROMPT_IDS.map((id) => ({ id, name: id, url: "", homepage: "", enabled: false, builtIn: true })), schedule: { intervalMinutes: 0, lastFetchedAt: "" } }, version: 0 };
    fs.mkdirSync(p.runtimeDir, { recursive: true });
    fs.writeFileSync(p.bootstrap, JSON.stringify({ "infinite-canvas-v1:prompt_source_store": JSON.stringify(store) }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
}

async function startServer(root: string, coreRoot: string, port: number, token: string): Promise<{ url: string; child?: ChildProcess; reused: boolean }> {
    const p = paths(root); const url = `http://127.0.0.1:${port}`;
    if (await healthy(url)) {
        if (await authorized(url, token)) return { url, reused: true };
        throw new Error("V11_PORT_IN_USE");
    }
    const entry = path.join(coreRoot, "cli", "dist", "index.js");
    if (!fs.existsSync(entry)) throw new Error("V11_SERVER_ENTRY_MISSING");
    fs.mkdirSync(p.dataDir, { recursive: true }); fs.mkdirSync(p.homeDir, { recursive: true }); fs.mkdirSync(p.logsDir, { recursive: true });
    fs.mkdirSync(p.runtimeDir, { recursive: true }); ensureBootstrap(root);
    const out = fs.openSync(path.join(p.logsDir, "v11-server.log"), "a");
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1", USERPROFILE: p.homeDir, HOME: p.homeDir, INFINITE_CANVAS_DESKTOP_TOKEN: token };
    const child = spawn(process.execPath, [entry, "serve", "--data-dir", p.dataDir, "--port", String(port), "--skip-plugins"], { cwd: path.dirname(entry), env, stdio: ["ignore", out, out], windowsHide: true });
    fs.closeSync(out);
    let exited: number | null = null; child.once("exit", (code) => { exited = code ?? 1; });
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) { if (await authorized(url, token)) return { url, child, reused: false }; if (exited !== null) throw new Error("V11_SERVER_EXITED_" + exited); await new Promise((r) => setTimeout(r, 250)); }
    try { child.kill(); } catch { /* ignore */ }
    throw new Error("V11_SERVER_START_TIMEOUT");
}

function semverParts(value: string): number[] | null { const m = String(value || "").trim().match(/^v?(\d+)\.(\d+)\.(\d+)/); return m ? m.slice(1).map(Number) : null; }
function isNewerSemver(latest: string, current: string): boolean { const a = semverParts(latest), b = semverParts(current); if (!a || !b) return false; for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i]; return false; }
async function performCheck(version: string, coreVersion: string) {
    const source = process.env.IC_UPDATE_SOURCE_URL || UPDATE_SOURCE_URL;
    try {
        const response = await fetch(source, { headers: { Accept: "application/vnd.github+json", "User-Agent": "InfiniteCanvas-Desktop/" + version }, signal: AbortSignal.timeout(12000), redirect: "follow" });
        if (!response.ok) return { ok: false, currentVersion: coreVersion, appVersion: version, latestVersion: null, hasUpdate: false, releaseNotes: "", error: { code: response.status === 403 || response.status === 429 ? "RATE_LIMITED" : "HTTP_ERROR", message: `更新服务返回 HTTP ${response.status}` }, checkedAt: new Date().toISOString(), source };
        const raw = await response.json() as { tag_name?: unknown; name?: unknown; body?: unknown; html_url?: unknown; published_at?: unknown };
        if (!raw || typeof raw.tag_name !== "string" || !raw.tag_name.trim()) return { ok: false, currentVersion: coreVersion, appVersion: version, latestVersion: null, hasUpdate: false, releaseNotes: "", error: { code: "RESPONSE_INVALID", message: "更新服务响应格式异常" }, checkedAt: new Date().toISOString(), source };
        const latestVersion = raw.tag_name.trim();
        return { ok: true, currentVersion: coreVersion, appVersion: version, latestVersion, hasUpdate: isNewerSemver(latestVersion, coreVersion), releaseName: typeof raw.name === "string" ? raw.name : "", releaseNotes: typeof raw.body === "string" ? raw.body.slice(0, 8000) : "", releaseUrl: typeof raw.html_url === "string" ? raw.html_url : "", publishedAt: typeof raw.published_at === "string" ? raw.published_at : "", checkedAt: new Date().toISOString(), source };
    } catch (e) { return { ok: false, currentVersion: coreVersion, appVersion: version, latestVersion: null, hasUpdate: false, releaseNotes: "", error: { code: "NETWORK", message: "无法连接更新服务，请检查网络后重试" }, checkedAt: new Date().toISOString(), source }; }
}

function registerUpdateIpc(root: string, version: string, manifest: V11Manifest, options: V11Options, serverUrl: string, getWindow: () => BrowserWindow | undefined) {
    const updaterWorkspace = process.env.IC_UPDATE_WORKSPACE || (options.packaged ? path.join(options.appDir, "resources", "updater") : options.appDir);
    const updateWorker = path.join(updaterWorkspace, "scripts", "update-core.cjs"); const statusFile = path.join(root, "updates", "update-status.json");
    let lastCheck: { ok?: boolean; latestVersion?: string | null; hasUpdate?: boolean; latestCommit?: string } | null = null; let running = false;
    const trusted = (event: Electron.IpcMainInvokeEvent) => { const url = event.senderFrame?.url || ""; const win = getWindow(); return Boolean(win && event.sender.id === win.webContents.id && url.startsWith(serverUrl + "/")); };
    const readStatus = (): UpdateStatus => { try { return JSON.parse(fs.readFileSync(statusFile, "utf8")); } catch { return { state: "idle", stage: "idle", message: "尚未开始更新" }; } };
    const runWorker = (args: string[]) => new Promise<{ ok: boolean; status: UpdateStatus; exitCode: number | null; stderrTail: string }>((resolve) => {
        const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1", IC_UPDATE_WORKSPACE: updaterWorkspace }; delete env.ELECTRON_NO_ATTACH_CONSOLE;
        const child = spawn(process.execPath, [updateWorker, ...args], { cwd: updaterWorkspace, env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true }); let err = "";
        child.stderr?.on("data", (c: Buffer) => { err = (err + String(c)).slice(-3000); });
        child.once("error", (e) => resolve({ ok: false, status: readStatus(), exitCode: null, stderrTail: e.message.slice(-500) }));
        child.once("exit", (code) => { const status = readStatus(); resolve({ ok: code === 0 && status.state === "done", status, exitCode: code, stderrTail: err.slice(-600) }); });
    });
    ipcMain.handle("desktop:v11-update-state", (event) => { if (!trusted(event)) return { currentVersion: manifest.coreVersion || "v1.1.0", appVersion: version }; return { currentVersion: manifest.coreVersion || "v1.1.0", appVersion: version, lastCheck: lastCheck ? { latestVersion: lastCheck.latestVersion, hasUpdate: Boolean(lastCheck.hasUpdate) } : null }; });
    ipcMain.handle("desktop:v11-update-check", async (event) => {
        if (!trusted(event)) return { ok: false, currentVersion: manifest.coreVersion || "v1.1.0", appVersion: version, latestVersion: null, hasUpdate: false, error: { code: "FORBIDDEN", message: "更新检查只能由桌面内核页面发起" } };
        const result = await performCheck(version, manifest.coreVersion || "v1.1.0"); lastCheck = result;
        log(root, "update.check.result", { ok: result.ok, currentVersion: result.currentVersion, latestVersion: result.latestVersion, hasUpdate: result.hasUpdate, errorCode: (result as { error?: { code?: string } }).error?.code || null, checkedAt: result.checkedAt });
        return result;
    });
    ipcMain.handle("desktop:v11-update-apply", async (event) => {
        if (!trusted(event)) return { ok: false, error: { code: "FORBIDDEN", message: "更新只能由桌面内核页面发起" } };
        if (running) return { ok: false, error: { code: "IN_PROGRESS", message: "已有内核更新任务正在运行" } };
        if (!lastCheck?.ok || !lastCheck.hasUpdate || !lastCheck.latestVersion) return { ok: false, error: { code: "NO_UPDATE_CHECKED", message: "请先检查更新并确认存在新版本" } };
        if (!fs.existsSync(updateWorker)) return { ok: false, error: { code: "UPDATER_UNAVAILABLE", message: "当前安装未包含内核重建工具" } };
        running = true;
        try {
            fs.mkdirSync(path.join(root, "updates"), { recursive: true }); fs.writeFileSync(statusFile, JSON.stringify({ state: "running", stage: "queued", message: "更新任务已排队", version: lastCheck.latestVersion, startedAt: new Date().toISOString() }, null, 2) + "\n", "utf8");
            const args = ["--root", root, "--workspace", updaterWorkspace, "--updates-dir", path.join(root, "updates"), "--version", lastCheck.latestVersion]; if (lastCheck.latestCommit) args.push("--commit", lastCheck.latestCommit); if (process.env.IC_UPDATE_ARCHIVE) args.push("--archive", process.env.IC_UPDATE_ARCHIVE);
            const result = await runWorker(args); log(root, result.ok ? "update.apply.result" : "update.apply.result.failed", { ok: result.ok, exitCode: result.exitCode, state: result.status.state, stage: result.status.stage, message: String(result.status.message || "").slice(0, 300), versionId: result.status.versionId || null });
            return { ...result, restartRequired: Boolean(result.ok) };
        } finally { running = false; }
    });
    ipcMain.handle("desktop:v11-update-status", (event) => trusted(event) ? readStatus() : { state: "forbidden", stage: "forbidden", message: "只能由桌面内核页面读取更新状态" });
    ipcMain.handle("desktop:v11-restart", (event) => { if (!trusted(event)) return { ok: false }; setTimeout(() => { try { app.relaunch(); } catch { /* ignore */ } app.quit(); }, 150); return { ok: true }; });
}

type RelocationError = { code: string; message: string };
type RelocationValidation = { ok: true; from: string; to: string; existsEmpty: boolean; plannedBytes: number; files: number; dirs: number; freeBytes: number | null; requiredBytes: number } | { ok: false; error: RelocationError };
function registerStorageIpc(root: string, options: V11Options, serverUrl: string, getWindow: () => BrowserWindow | undefined, getServerPid: () => number | null, uiPort: number) {
    const updaterWorkspace = process.env.IC_UPDATE_WORKSPACE || (options.packaged ? path.join(options.appDir, "resources", "updater") : options.appDir);
    const helperPath = path.join(updaterWorkspace, "scripts", "relocate-storage.cjs");
    const statusFile = path.join(root, "runtime", "relocation-status.json");
    const trusted = (event: Electron.IpcMainInvokeEvent) => { const url = event.senderFrame?.url || ""; const win = getWindow(); return Boolean(win && event.sender.id === win.webContents.id && url.startsWith(serverUrl + "/")); };
    const readStatus = () => { try { return JSON.parse(fs.readFileSync(statusFile, "utf8")) as Record<string, unknown>; } catch { return null; } };
    const validate = (target: string): RelocationValidation => { try { const mod = require(helperPath) as { validateTarget: (root: string, target: string) => RelocationValidation }; return mod.validateTarget(root, target); } catch (e) { return { ok: false, error: { code: "HELPER_UNAVAILABLE", message: "当前安装缺少存储迁移组件，请重新安装完整版本：" + String((e as Error).message || e).slice(0, 160) } }; } };
    ipcMain.handle("desktop:v11-storage-state", (event) => {
        if (!trusted(event)) return { available: false, error: { code: "FORBIDDEN", message: "只能由桌面内核页面读取存储位置信息" } };
        let files = 0, bytes = 0; try { const mod = require(helperPath) as { walk: (r: string) => { files: unknown[]; bytes: number } }; const plan = mod.walk(root); files = plan.files.length; bytes = plan.bytes; } catch { /* state still readable */ }
        return { available: true, currentRoot: root, plannedBytes: bytes, plannedFiles: files, status: readStatus() };
    });
    ipcMain.handle("desktop:v11-storage-choose", async (event) => {
        if (!trusted(event)) return { ok: false, error: { code: "FORBIDDEN", message: "只能由桌面内核页面选择存储位置" } };
        const win = getWindow(); if (!win) return { ok: false, error: { code: "WINDOW_UNAVAILABLE", message: "桌面窗口不可用，请重试。" } };
        try {
            const picked = await dialog.showOpenDialog(win, { title: "选择新的存储位置（应为独立空文件夹）", buttonLabel: "选择此文件夹", defaultPath: path.dirname(root), properties: ["openDirectory", "createDirectory"] });
            if (picked.canceled || !picked.filePaths[0]) return { ok: true, canceled: true };
            const target = path.resolve(picked.filePaths[0]); const v = validate(target); if (!v.ok) return { ok: false, error: v.error };
            return { ok: true, canceled: false, target };
        } catch (e) { return { ok: false, error: { code: "DIALOG_FAILED", message: "无法打开目录选择窗口：" + String((e as Error).message || e).slice(0, 160) } }; }
    });
    ipcMain.handle("desktop:v11-storage-relocate", async (event, target: unknown) => {
        if (!trusted(event)) return { ok: false, error: { code: "FORBIDDEN", message: "只能由桌面内核页面发起存储迁移" } };
        if (typeof target !== "string") return { ok: false, error: { code: "INVALID_PATH", message: "请选择新的存储位置。" } };
        const v = validate(target); if (!v.ok) return { ok: false, error: v.error };
        if (!fs.existsSync(helperPath)) return { ok: false, error: { code: "HELPER_UNAVAILABLE", message: "当前安装缺少存储迁移组件，请重新安装完整版本。" } };
        try {
            const jobId = randomBytes(8).toString("hex"); const runtimeDir = path.join(root, "runtime"); fs.mkdirSync(runtimeDir, { recursive: true });
            const jobFile = path.join(runtimeDir, "relocation-request.json");
            const job = { schema: 1, id: jobId, fromRoot: root, targetRoot: v.to, defaultRoot: options.defaultRoot || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "InfiniteCanvas"), updateDefaultPointer: Boolean(options.updateDefaultPointer), mainPid: process.pid, serverPid: getServerPid(), appExe: process.execPath, appPath: app.getAppPath(), dev: !app.isPackaged, uiPort, requestedAt: new Date().toISOString() };
            fs.writeFileSync(jobFile, JSON.stringify(job, null, 2) + "\n", "utf8");
            const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" }; delete env.IC_V11_DESKTOP_TOKEN; delete env.IC_BACKGROUND; delete env.IC_CORE_CANDIDATE_DIR; delete env.IC_CORE_CANDIDATE_ID; delete env.ELECTRON_NO_ATTACH_CONSOLE;
            const child = spawn(process.execPath, [helperPath, "--job", jobFile], { cwd: path.dirname(helperPath), env, detached: true, stdio: "ignore", windowsHide: true }); child.unref();
            log(root, "storage.relocate.requested", { jobId, toRoot: v.to, plannedBytes: v.plannedBytes, files: v.files });
            setTimeout(() => { try { app.quit(); } catch { /* ignore */ } }, 450);
            return { ok: true, pending: true, jobId, targetRoot: v.to };
        } catch (e) { log(root, "storage.relocate.request.failed", { error: String((e as Error).message || e).slice(0, 200) }); return { ok: false, error: { code: "REQUEST_FAILED", message: "无法启动存储迁移：" + String((e as Error).message || e).slice(0, 160) } }; }
    });
    ipcMain.handle("desktop:v11-storage-status", (event) => trusted(event) ? { ok: true, status: readStatus() } : { ok: false, error: { code: "FORBIDDEN", message: "只能由桌面内核页面读取迁移状态" } });
    ipcMain.handle("desktop:v11-storage-dismiss", (event) => { if (!trusted(event)) return { ok: false }; try { fs.rmSync(statusFile, { force: true }); } catch { /* ignore */ } return { ok: true }; });
}

export async function runV11Window(cli: V11Cli, root: string, version: string, coreRoot: string, manifest: V11Manifest, options: V11Options): Promise<void> {
    const p = paths(root); const userData = path.join(root, "v11-user-data");
    for (const d of [root, p.dataDir, p.runtimeDir, p.logsDir, userData, p.homeDir, path.join(root, "core")]) fs.mkdirSync(d, { recursive: true });
    // Root-scoped lock: v1.1 candidate smoke/another root can run alongside a different installation.
    app.setPath("userData", userData); app.setPath("sessionData", userData);
    if (!app.requestSingleInstanceLock()) { app.exit(0); return; }
    const background = Boolean(cli.background || process.env.IC_BACKGROUND === "1");
    await app.whenReady();
    const token = process.env.IC_V11_DESKTOP_TOKEN || randomBytes(32).toString("hex");
    let server: { url: string; child?: ChildProcess; reused: boolean };
    try { const port = portFor(cli); server = await startServer(root, coreRoot, port, token); writeInfo(root, { pid: process.pid, childPid: server.child?.pid ?? null, port, url: server.url, root, coreVersion: manifest.coreVersion || "v1.1.0", reused: server.reused, startedAt: new Date().toISOString() }); writeSession(root, { token, port, url: server.url, pid: process.pid, childPid: server.child?.pid ?? null, coreVersion: manifest.coreVersion || "v1.1.0" }); log(root, "v11.server.ready", { url: server.url, reused: server.reused, childPid: server.child?.pid ?? null, coreVersion: manifest.coreVersion, auth: "desktop-token" }); }
    catch (e) { log(root, "v11.server.ready.failed", { error: String((e as Error).message || e).slice(0, 200) }); app.exit(1); return; }
    let win: BrowserWindow | undefined;
    registerUpdateIpc(root, version, manifest, options, server.url, () => win);
    registerStorageIpc(root, options, server.url, () => win, () => server.child?.pid ?? null, new URL(server.url).port ? Number(new URL(server.url).port) : portFor(cli));
    // Network-layer token injection: the renderer's JS/CSS never receives the token; navigation, fetch, SSE and asset
    // requests to our loopback server all carry it. Requests to any other origin are untouched.
    const filter = { urls: [`http://127.0.0.1:${new URL(server.url).port}/*`] };
    session.defaultSession.webRequest.onBeforeSendHeaders(filter, (details, callback) => { details.requestHeaders["x-desktop-token"] = token; callback({ requestHeaders: details.requestHeaders }); });
    const createWindow = () => {
        win = new BrowserWindow({ width: 1440, height: 940, show: false, title: "无限画布", backgroundColor: "#0b0d12", webPreferences: { preload: options.preloadPath, additionalArguments: [`--v11-bootstrap=${p.bootstrap}`], contextIsolation: true, nodeIntegration: false, sandbox: false } });
        win.once("ready-to-show", () => { if (!background) win?.show(); });
        win.on("closed", () => { win = undefined; });
        win.webContents.on("did-fail-load", (_e, code, desc) => log(root, "v11.window.did-fail-load", { code, desc: String(desc).slice(0, 120) }));
        win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url) && !url.startsWith(server.url)) void import("electron").then(({ shell }) => shell.openExternal(url)); return { action: "deny" }; });
        void win.loadURL(server.url + (process.env.IC_START_PATH || "/"));
    };
    createWindow();
    app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
    app.on("activate", () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
    app.on("before-quit", () => { try { const info = readInfo(root); if (info?.pid === process.pid) fs.rmSync(p.infoFile, { force: true }); } catch { /* ignore */ } try { const sess = readSession(root); if (sess?.pid === process.pid) fs.rmSync(p.sessionFile, { force: true }); } catch { /* ignore */ } try { session.defaultSession.webRequest.onBeforeSendHeaders(null); } catch { /* ignore */ } if (server.child && !server.child.killed) server.child.kill(); });
    app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
}

/** DSH still invokes the same desktop exe with --mcp. For an active v1.1 core, stdio is bridged to /mcp with the launch token. */
export async function runV11Mcp(cli: V11Cli, root: string, manifest: V11Manifest, options: V11Options): Promise<void> {
    const p = paths(root); const info = readInfo(root); const saved = readSession(root); let port: number;
    try { port = portFor(cli, info?.port ?? saved?.port); } catch (e) { console.error("[mcp-v11] " + (e as Error).message); app.exit(2); return; }
    const url = `http://127.0.0.1:${port}`; let token = saved?.token || process.env.IC_V11_DESKTOP_TOKEN || "";
    if (!token) token = randomBytes(32).toString("hex");
    if (!(await authorized(url, token))) {
        // Cold start: the MCP launcher owns the launch token and passes it to the hidden background desktop via env.
        const appArgs = options.packaged ? ["--root", root, "--ui-port", String(port), "--background"] : [app.getAppPath(), "--root", root, "--ui-port", String(port), "--background"];
        const bgEnv: NodeJS.ProcessEnv = { ...process.env, IC_BACKGROUND: "1", IC_V11_DESKTOP_TOKEN: token }; delete bgEnv.ELECTRON_RUN_AS_NODE;
        const bg = spawn(process.execPath, appArgs, { cwd: options.packaged ? path.dirname(process.execPath) : app.getAppPath(), detached: true, stdio: "ignore", windowsHide: true, env: bgEnv }); bg.unref();
        const deadline = Date.now() + 45000; let up = false;
        while (!up && Date.now() < deadline) { await new Promise((r) => setTimeout(r, 300)); up = await authorized(url, token); }
        if (!up) { const latest = readSession(root); if (latest?.token && await authorized(url, latest.token)) { token = latest.token; up = true; } }
        if (!up) { console.error(`[mcp-v11] v1.1 local server did not become ready at ${url}`); app.exit(1); return; }
    }
    const bridge = options.packaged ? path.join(options.appDir, "resources", "updater", "scripts", "v11-mcp-bridge.cjs") : path.join(options.appDir, "scripts", "v11-mcp-bridge.cjs");
    if (!fs.existsSync(bridge)) { console.error("[mcp-v11] stdio bridge is missing"); app.exit(1); return; }
    log(root, "v11.mcp.bridge.start", { url, coreVersion: manifest.coreVersion, auth: "desktop-token" });
    // Token is passed by environment (not argv) so it is not visible in process command lines or logs.
    const child = spawn(process.execPath, [bridge, "--url", url + "/mcp"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", IC_V11_TOKEN: token }, stdio: "inherit", windowsHide: true });
    child.on("exit", (code) => app.exit(code === null ? 1 : code));
}
