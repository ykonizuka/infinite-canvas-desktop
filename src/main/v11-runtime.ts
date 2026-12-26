/**
 * Optional v1.1 local-mode runtime. Only used when the active core manifest says runtime:"local-v11".
 * The old v0.20 service/window path in main.ts is left untouched for rollback and for M1b installs.
 */
import { app, BrowserWindow } from "electron";
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

export type V11Manifest = { runtime: "local-v11"; coreVersion?: string; upstreamTag?: string; upstreamCommit?: string; [key: string]: unknown };
export type V11Cli = { uiPort?: number; background: boolean; root?: string };
export type V11Options = { appDir: string; preloadPath: string; packaged: boolean };

const BUILTIN_PROMPT_IDS = ["banana-prompt-quicker", "davidwu-gpt-image2-prompts", "freestylefly-gpt-image-2", "awesome-gpt-image", "awesome-gpt4o-image-prompts", "youmind-gpt-image-2", "youmind-nano-banana-pro"];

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
    return { root, dataDir: path.join(root, "data-v11"), homeDir: path.join(root, "v11-home"), runtimeDir: path.join(root, "runtime"), infoFile: path.join(root, "runtime", "v11-server.json"), bootstrap: path.join(root, "runtime", "v11-bootstrap.json"), logsDir: path.join(root, "logs") };
}
function portFor(cli: V11Cli, infoPort?: number): number {
    const raw = process.env.IC_V11_PORT || infoPort || cli.uiPort || 17395;
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("INVALID_V11_PORT");
    return port;
}
async function healthy(url: string): Promise<boolean> {
    try { const res = await fetch(`${url.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(900) }); if (!res.ok) return false; const body = await res.json() as { ok?: unknown; protocolVersion?: unknown }; return body.ok === true && typeof body.protocolVersion === "number"; } catch { return false; }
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

async function startServer(root: string, coreRoot: string, port: number): Promise<{ url: string; child?: ChildProcess; reused: boolean }> {
    const p = paths(root); const url = `http://127.0.0.1:${port}`;
    if (await healthy(url)) return { url, reused: true };
    const entry = path.join(coreRoot, "cli", "dist", "index.js");
    if (!fs.existsSync(entry)) throw new Error("V11_SERVER_ENTRY_MISSING");
    fs.mkdirSync(p.dataDir, { recursive: true }); fs.mkdirSync(p.homeDir, { recursive: true }); fs.mkdirSync(p.logsDir, { recursive: true });
    fs.mkdirSync(p.runtimeDir, { recursive: true }); ensureBootstrap(root);
    const out = fs.openSync(path.join(p.logsDir, "v11-server.log"), "a");
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1", USERPROFILE: p.homeDir, HOME: p.homeDir };
    const child = spawn(process.execPath, [entry, "serve", "--data-dir", p.dataDir, "--port", String(port), "--skip-plugins"], { cwd: path.dirname(entry), env, stdio: ["ignore", out, out], windowsHide: true });
    fs.closeSync(out);
    let exited: number | null = null; child.once("exit", (code) => { exited = code ?? 1; });
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) { if (await healthy(url)) return { url, child, reused: false }; if (exited !== null) throw new Error("V11_SERVER_EXITED_" + exited); await new Promise((r) => setTimeout(r, 250)); }
    try { child.kill(); } catch { /* ignore */ }
    throw new Error("V11_SERVER_START_TIMEOUT");
}

export async function runV11Window(cli: V11Cli, root: string, version: string, coreRoot: string, manifest: V11Manifest, options: V11Options): Promise<void> {
    const p = paths(root); const userData = path.join(root, "v11-user-data");
    for (const d of [root, p.dataDir, p.runtimeDir, p.logsDir, userData, p.homeDir, path.join(root, "core")]) fs.mkdirSync(d, { recursive: true });
    app.setPath("userData", userData); app.setPath("sessionData", userData);
    // Root-scoped lock: v1.1 candidate smoke can run alongside the old app (whose lock uses the default profile path).
    if (!app.requestSingleInstanceLock()) { app.exit(0); return; }
    const background = Boolean(cli.background || process.env.IC_BACKGROUND === "1");
    await app.whenReady();
    let server: { url: string; child?: ChildProcess; reused: boolean };
    try { const port = portFor(cli); server = await startServer(root, coreRoot, port); writeInfo(root, { pid: process.pid, childPid: server.child?.pid ?? null, port, url: server.url, root, coreVersion: manifest.coreVersion || "v1.1.0", reused: server.reused, startedAt: new Date().toISOString() }); log(root, "v11.server.ready", { url: server.url, reused: server.reused, childPid: server.child?.pid ?? null, coreVersion: manifest.coreVersion }); }
    catch (e) { log(root, "v11.server.ready.failed", { error: String((e as Error).message || e).slice(0, 200) }); app.exit(1); return; }
    let win: BrowserWindow | undefined;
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
    app.on("before-quit", () => { try { const info = readInfo(root); if (info?.pid === process.pid) fs.rmSync(p.infoFile, { force: true }); } catch { /* ignore */ } if (server.child && !server.child.killed) server.child.kill(); });
    app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
}

/** DSH still invokes the same desktop exe with --mcp. For an active v1.1 core, stdio is bridged to the official /mcp endpoint. */
export async function runV11Mcp(cli: V11Cli, root: string, manifest: V11Manifest, options: V11Options): Promise<void> {
    const p = paths(root); const info = readInfo(root); let port: number;
    try { port = portFor(cli, info?.port); } catch (e) { console.error("[mcp-v11] " + (e as Error).message); app.exit(2); return; }
    const url = `http://127.0.0.1:${port}`;
    if (!(await healthy(url))) {
        const appArgs = options.packaged ? ["--root", root, "--ui-port", String(port), "--background"] : [app.getAppPath(), "--root", root, "--ui-port", String(port), "--background"];
        const bgEnv: NodeJS.ProcessEnv = { ...process.env, IC_BACKGROUND: "1" }; delete bgEnv.ELECTRON_RUN_AS_NODE;
        const bg = spawn(process.execPath, appArgs, { cwd: options.packaged ? path.dirname(process.execPath) : app.getAppPath(), detached: true, stdio: "ignore", windowsHide: true, env: bgEnv }); bg.unref();
        const deadline = Date.now() + 45000; let up = false;
        while (!up && Date.now() < deadline) { await new Promise((r) => setTimeout(r, 300)); up = await healthy(url); }
        if (!up) { console.error(`[mcp-v11] v1.1 local server did not become healthy at ${url}`); app.exit(1); return; }
    }
    const bridge = options.packaged ? path.join(options.appDir, "resources", "updater", "scripts", "v11-mcp-bridge.cjs") : path.join(options.appDir, "scripts", "v11-mcp-bridge.cjs");
    if (!fs.existsSync(bridge)) { console.error("[mcp-v11] stdio bridge is missing"); app.exit(1); return; }
    log(root, "v11.mcp.bridge.start", { url, coreVersion: manifest.coreVersion });
    const child = spawn(process.execPath, [bridge, "--url", url + "/mcp"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit", windowsHide: true });
    child.on("exit", (code) => app.exit(code === null ? 1 : code));
}
