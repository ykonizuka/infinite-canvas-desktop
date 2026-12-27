import { app, BrowserWindow, ipcMain, Menu, session, shell, utilityProcess, type UtilityProcess } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { runDoctor } from "../data/verify";
import type { BootstrapSeed } from "../data/data-service";
import { isCoreDirComplete, readV11Manifest, runV11Mcp, runV11Window } from "./v11-runtime";
import { defaultDesktopRoot, resolveDesktopRoot } from "./root-location";

type CliOptions = {
    root?: string;
    dataRoot?: string;
    uiPort?: number;
    doctor: boolean;
    verifyData: boolean;
    safeMode: boolean;
    jsonOut?: string;
    help: boolean;
    version: boolean;
    mcp: boolean;
    background: boolean;
};

const APP_DIR = path.resolve(__dirname, "..", "..");
const BUILTIN_CORE_DIR = path.join(APP_DIR, "resources", "core");
const DATA_ENTRY = path.join(__dirname, "..", "data", "data-service-process.js");
const PRELOAD_ENTRY = path.join(__dirname, "..", "preload", "preload.js");
const DPAPI_HELPER = path.join(APP_DIR, "resources", "tools", "dpapi-helper.exe");

function defaultRoot(): string {
    return defaultDesktopRoot();
}

function parseCli(argv: string[]): { options?: CliOptions; error?: string } {
    const options: CliOptions = { doctor: false, verifyData: false, safeMode: false, help: false, version: false, mcp: false, background: false };
    const valueFlags = new Set(["--root", "--data-root", "--ui-port", "--json-out"]);
    const boolFlags = new Set(["--doctor", "--verify-data", "--safe-mode", "--help", "--version", "--mcp", "--background"]);
    for (let i = 0; i < argv.length; i += 1) {
        const raw = argv[i];
        // Test harness Chromium/Node inspector switches (Playwright _electron), never user CLI options.
        if (raw.startsWith("--inspect") || raw.startsWith("--remote-debugging-port")) continue;
        if (!raw.startsWith("--")) return { error: `Unexpected positional argument: ${raw}` };
        let name = raw;
        let value: string | undefined;
        const eq = raw.indexOf("=");
        if (eq > 0) {
            name = raw.slice(0, eq);
            value = raw.slice(eq + 1);
        }
        if (valueFlags.has(name)) {
            if (value === undefined) {
                value = argv[i + 1];
                i += 1;
            }
            if (value === undefined || value === "") return { error: `Missing value for ${name}` };
            if (name === "--root") options.root = value;
            else if (name === "--data-root") options.dataRoot = value;
            else if (name === "--json-out") options.jsonOut = value;
            else if (name === "--ui-port") {
                if (!/^\d+$/.test(value)) return { error: "--ui-port must be an integer" };
                const port = Number(value);
                if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: "--ui-port out of range" };
                options.uiPort = port;
            }
        } else if (boolFlags.has(name)) {
            if (value !== undefined) return { error: `${name} does not take a value` };
            if (name === "--doctor") options.doctor = true;
            else if (name === "--verify-data") options.verifyData = true;
            else if (name === "--safe-mode") options.safeMode = true;
            else if (name === "--help") options.help = true;
            else if (name === "--version") options.version = true;
            else if (name === "--mcp") options.mcp = true;
            else if (name === "--background") options.background = true;
        } else {
            return { error: `Unknown option: ${name}` };
        }
    }
    if (options.verifyData && !options.doctor) return { error: "--verify-data requires --doctor" };
    if (options.jsonOut && !options.doctor) return { error: "--json-out requires --doctor" };
    if ((options.doctor || options.safeMode) && options.uiPort !== undefined) return { error: "--ui-port is mutually exclusive with --doctor/--safe-mode" };
    if (options.mcp && (options.doctor || options.safeMode || options.help || options.version)) return { error: "--mcp is mutually exclusive with --doctor/--safe-mode/--help/--version" };
    return { options };
}

function printHelp(): void {
    console.log(
        [
            "无限画布桌面版 (M1a vertical slice)",
            "用法：InfiniteCanvas.exe [--root <dir>] [--data-root <dir>] [--ui-port <n>]",
            "       InfiniteCanvas.exe --doctor [--verify-data] [--json-out <file>] [--root <dir>] [--data-root <dir>]",
            "       InfiniteCanvas.exe --safe-mode [--root <dir>] [--data-root <dir>]",
            "       InfiniteCanvas.exe --mcp [--root <dir>]   (stdio MCP launcher -> bundled canvas-agent)",
            "       InfiniteCanvas.exe --help | --version",
        ].join("\n"),
    );
}

let logRoot = "";
function initLogging(root: string): void {
    logRoot = path.join(root, "logs");
    fs.mkdirSync(logRoot, { recursive: true });
}
function writeLog(file: string, level: string, component: string, event: string, fields: Record<string, unknown> = {}): void {
    if (!logRoot) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level, component, event, ...fields });
    try {
        fs.appendFileSync(path.join(logRoot, file), `${line}\n`, "utf8");
    } catch {
        /* logging must never crash the app; stderr is still available */
    }
    if (!app.isPackaged) console.log(`[${component}] ${event}`, Object.keys(fields).length ? JSON.stringify(fields) : "");
}

// Electron dev argv = [electron.exe, appPath, ...userArgs]; packaged exe argv = [InfiniteCanvas.exe, ...userArgs].
const parsed = parseCli(process.argv.slice(app.isPackaged ? 1 : 2));
if (parsed.error || !parsed.options) {
    console.error(parsed.error || "Invalid arguments");
    app.exit(2);
} else {
    void main(parsed.options);
}

async function main(cli: CliOptions): Promise<void> {
    const version = app.getVersion();
    if (cli.help) {
        printHelp();
        app.exit(0);
        return;
    }
    if (cli.version) {
        console.log(version);
        app.exit(0);
        return;
    }
    // Prerelease builds never use the stable root implicitly: without --root they use a separate beta default.
    const betaDefaultRoot = /-beta/i.test(version) ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "InfiniteCanvasBeta") : undefined;
    const locatedRoot = resolveDesktopRoot(cli.root, betaDefaultRoot);
    const root = locatedRoot.root;
    const coreRoot = resolveCoreDir(root);
    const v11Manifest = readV11Manifest(coreRoot);
    if (v11Manifest) {
        const v11Options = { appDir: APP_DIR, preloadPath: path.join(__dirname, "..", "preload", "v11-preload.js"), packaged: app.isPackaged, updateDefaultPointer: locatedRoot.updateDefaultPointer, defaultRoot: locatedRoot.defaultRoot };
        if (cli.mcp) {
            await runV11Mcp(cli, root, v11Manifest, v11Options);
            return;
        }
        if (!cli.doctor && !cli.safeMode) {
            await runV11Window(cli, root, version, coreRoot, v11Manifest, v11Options);
            return;
        }
    }
    const dataRoot = path.resolve(cli.dataRoot || path.join(root, "data"));
    const coreDistDir = path.join(coreRoot, "dist");
    if (cli.mcp) {
        const agentEntry = path.join(APP_DIR, "resources", "services", "canvas-agent", "node_modules", "@basketikun", "canvas-agent", "dist", "index.js");
        if (!fs.existsSync(agentEntry)) {
            console.error("[mcp] bundled canvas-agent entry is missing");
            app.exit(1);
            return;
        }
        const agentPort = Number(process.env.IC_AGENT_PORT || 17371);
        const proxyPort = Number(process.env.IC_PROXY_PORT || 23210);
        const uiPort = cli.uiPort || 17380;
        const healthUrl = `http://127.0.0.1:${agentPort}/health`;
        const probeHealth = async (): Promise<boolean> => {
            try {
                const response = await fetch(healthUrl, { signal: AbortSignal.timeout(900) });
                return response.ok;
            } catch {
                return false;
            }
        };
        let healthy = false;
        for (let attempt = 0; attempt < 2 && !healthy; attempt += 1) {
            healthy = await probeHealth();
            if (!healthy) await new Promise((resolve) => setTimeout(resolve, 250));
        }
        if (!healthy) {
            // DSH invokes this launcher while the desktop is closed: start the same bundled desktop hidden/background.
            // Electron's app-level single-instance lock arbitrates concurrent MCP launchers; --background keeps duplicate
            // candidates from raising or focusing the window.
            const appArgs = app.isPackaged
                ? ["--root", root, "--ui-port", String(uiPort), "--background"]
                : [app.getAppPath(), "--root", root, "--ui-port", String(uiPort), "--background"];
            const bgEnv: NodeJS.ProcessEnv = { ...process.env, IC_BACKGROUND: "1" };
            delete bgEnv.ELECTRON_RUN_AS_NODE;
            const background = spawn(process.execPath, appArgs, {
                cwd: app.isPackaged ? path.dirname(process.execPath) : app.getAppPath(),
                detached: true,
                stdio: "ignore",
                windowsHide: true,
                env: bgEnv,
            });
            background.unref();
            try {
                fs.mkdirSync(path.join(root, "runtime"), { recursive: true });
                fs.writeFileSync(path.join(root, "runtime", "mcp-autostart.json"), `${JSON.stringify({ launcherPid: process.pid, candidatePid: background.pid, root, agentPort, proxyPort, uiPort, startedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
            } catch {
                /* non-fatal diagnostics only */
            }
            const deadline = Date.now() + 45000;
            while (!healthy && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 300));
                healthy = await probeHealth();
            }
        }
        if (!healthy) {
            console.error(`[mcp] desktop background services did not become healthy at ${healthUrl}`);
            app.exit(1);
            return;
        }
        const agentHome = path.join(root, "agent-home");
        fs.mkdirSync(agentHome, { recursive: true });
        const child = spawn(process.execPath, [agentEntry, "mcp"], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", INFINITE_CANVAS_HOME: agentHome },
            stdio: "inherit",
            windowsHide: true,
        });
        child.on("exit", (code) => app.exit(code === null ? 1 : code));
        return;
    }
    if (cli.doctor || cli.safeMode) {
        await app.whenReady();
        const result = await runDoctor({
            root,
            dataRoot,
            appVersion: version,
            coreDistDir,
            verifyData: cli.verifyData,
            platform: `${process.platform}-${process.arch}`,
            nodeVersion: process.versions.node,
            electronVersion: process.versions.electron,
        });
        console.log(`[doctor] mode=${result.report.mode} safe-mode=${cli.safeMode} ok=${result.report.ok} exitCode=${result.exitCode}`);
        for (const check of result.report.checks) console.log(`[${check.status}] ${check.id}: ${check.message}`);
        if (cli.jsonOut) {
            try {
                fs.mkdirSync(path.dirname(path.resolve(cli.jsonOut)), { recursive: true });
                fs.writeFileSync(path.resolve(cli.jsonOut), `${JSON.stringify(result.report, null, 2)}\n`, "utf8");
            } catch (error) {
                console.error(`[doctor] failed to write --json-out: ${(error as Error).message}`);
                app.exit(1);
                return;
            }
        }
        app.exit(result.exitCode);
        return;
    }

    if (!app.requestSingleInstanceLock()) {
        // Second launch: the first instance receives second-instance; this process exits 0 without creating a writer or window.
        app.exit(0);
        return;
    }

    const uiPort = cli.uiPort || 17380;
    const agentPort = Number(process.env.IC_AGENT_PORT || 17371);
    const proxyPort = Number(process.env.IC_PROXY_PORT || 23210);
    const backgroundMode = Boolean(cli.background || process.env.IC_BACKGROUND === "1");
    if (backgroundMode) {
        try {
            fs.mkdirSync(path.join(root, "runtime"), { recursive: true });
            fs.writeFileSync(path.join(root, "runtime", "background.json"), `${JSON.stringify({ pid: process.pid, root, startedAt: new Date().toISOString(), reason: "mcp-autostart" }, null, 2)}\n`, "utf8");
        } catch {
            /* diagnostics only */
        }
    }
    const userDataDir = path.join(root, "user-data");
    const sessionDir = path.join(root, "user-data");
    // Electron's safeStorage on Windows keeps its os_crypt wrapping key inside the userData/Local State.
    // That key must survive deleting the disposable Chromium browsing profile, so userData points at a durable
    // keyring directory while sessionData (cookies/cache/IndexedDB) stays in the wipeable <root>\user-data.
    const keyringDir = path.join(root, "runtime", "electron-keyring");
    const logsDir = path.join(root, "logs");
    for (const dir of [root, dataRoot, userDataDir, keyringDir, logsDir, path.join(root, "agent-home"), path.join(root, "runtime"), path.join(root, "backups"), path.join(root, "core"), path.join(root, "updates"), path.join(userDataDir, "Crashpad")]) {
        fs.mkdirSync(dir, { recursive: true });
    }
    // Windows safeStorage's Chromium Local State (the DPAPI-wrapped os_crypt key) lives in the sessionData directory.
    // Keep a durable copy under runtime\electron-keyring so wiping the disposable Chromium profile never destroys the
    // ability to decrypt config. Before Chromium initializes, the durable copy is restored into the profile location.
    const durableLocalState = path.join(keyringDir, "Local State");
    const sessionLocalState = path.join(userDataDir, "Local State");
    if (fs.existsSync(durableLocalState)) {
        try {
            fs.copyFileSync(durableLocalState, sessionLocalState);
        } catch (error) {
            writeLog("desktop.log", "warn", "main", "safeStorage.keyring.restoreFailed", { message: error instanceof Error ? error.message : String(error) });
        }
    }
    // Redirect Chromium/Electron state BEFORE app is ready (ADR-0001 B-01 / v0.2 §5.2).
    app.setPath("userData", keyringDir);
    app.setPath("sessionData", sessionDir);
    app.setPath("logs", logsDir);
    app.setPath("crashDumps", path.join(userDataDir, "Crashpad"));
    app.setName("InfiniteCanvas");
    initLogging(root);
    const sessionToken = randomBytes(32).toString("hex");
    const csrfToken = randomBytes(24).toString("hex");
    const baseUrl = `http://127.0.0.1:${uiPort}`;

    let mainWindow: BrowserWindow | null = null;
    let dataChild: UtilityProcess | null = null;
    let agentChild: ChildProcess | null = null;
    let proxyChild: ChildProcess | null = null;
    let seedCache: BootstrapSeed | null = null;
    let lastUpdateCheck: { ok?: boolean; hasUpdate?: boolean; latestVersion?: string | null; latestCommit?: string | null } | null = null;
    let updateApplyRunning = false;
    let allowClose = false;
    let shutdownPromise: Promise<void> | null = null;
    let dataStoppedResolve: (() => void) | null = null;
    const dataStopped = new Promise<void>((resolve) => {
        dataStoppedResolve = resolve;
    });
    const rpcPending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

    const rpc = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> =>
        new Promise<T>((resolve, reject) => {
            if (!dataChild) {
                reject(new Error("Data service is not running"));
                return;
            }
            const id = randomBytes(8).toString("hex");
            const timer = setTimeout(() => {
                if (rpcPending.delete(id)) reject(new Error(`Data service RPC timed out: ${method}`));
            }, 15000);
            rpcPending.set(id, {
                resolve: (value) => {
                    clearTimeout(timer);
                    resolve(value as T);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            dataChild.postMessage({ type: "rpc", id, method, params });
        });

    // T4 PoC finding: Electron 40 safeStorage in this unpackaged/relocated-profile setup produces v10 ciphertext
    // that cannot be decrypted in a later process (and profile deletion removes any key state). For the M1a data
    // contract we use Windows DPAPI (ProtectedData, CurrentUser) directly through a main-process-only helper.
    // Only base64 ASCII crosses the helper boundary; plaintext never appears on a command line or in a log.
    const dpapi = (operation: "protect" | "unprotect", input: string): string => dpapiNative(operation, input);
    const handleSecretRequest = (message: { id?: string; op?: string; value?: unknown }) => {
        if (!message.id || !dataChild) return;
        try {
            if (!["encrypt", "decrypt"].includes(message.op || "")) throw new Error("Unsupported secret operation");
            if (message.op === "encrypt") {
                if (typeof message.value !== "string") throw new Error("encrypt requires plaintext string");
                const input = Buffer.from(message.value, "utf8").toString("base64");
                const ciphertext = dpapi("protect", input);
                if (!ciphertext) throw new Error("DPAPI returned empty ciphertext");
                dataChild.postMessage({ type: "secret-result", id: message.id, ok: true, value: ciphertext });
            } else {
                if (typeof message.value !== "string") throw new Error("decrypt requires ciphertext string");
                const plaintext = Buffer.from(dpapi("unprotect", message.value), "base64").toString("utf8");
                dataChild.postMessage({ type: "secret-result", id: message.id, ok: true, value: plaintext });
            }
        } catch (error) {
            dataChild.postMessage({ type: "secret-result", id: message.id, ok: false, error: { message: error instanceof Error ? error.message : String(error) } });
        }
    };

    const startDataService = (): Promise<{ port: number; pid: number; lock: string }> =>
        new Promise((resolve, reject) => {
        const env = {
            ...process.env,
            IC_ROOT: root,
            IC_DATA_ROOT: dataRoot,
            IC_BACKUP_ROOT: path.join(root, "backups"),
            IC_CORE_DIST: coreDistDir,
            IC_UI_PORT: String(uiPort),
            IC_SESSION_TOKEN: sessionToken,
            IC_CSRF_TOKEN: csrfToken,
        };
        const child = utilityProcess.fork(DATA_ENTRY, [], { env, serviceName: "InfiniteCanvasDataService", stdio: "pipe" });
        dataChild = child;
        child.stdout?.on("data", (chunk: Buffer) => writeLog("data-service.log", "info", "data-service", "stdout", { text: String(chunk).replace(/[\r\n]+/g, " ").slice(0, 800) }));
        child.stderr?.on("data", (chunk: Buffer) => writeLog("data-service.log", "warn", "data-service", "stderr", { text: String(chunk).replace(/[\r\n]+/g, " ").slice(0, 800) }));
        child.on("message", (raw: unknown) => {
            const message = raw as { type?: string; [key: string]: unknown };
            if (!message || typeof message !== "object") return;
            if (message.type === "ready") resolve(message as unknown as { port: number; pid: number; lock: string });
            else if (message.type === "fatal") reject(new Error(`Data service failed to start: ${JSON.stringify(message.error)}`));
            else if (message.type === "log") {
                const entry = (message.entry || {}) as Record<string, unknown>;
                writeLog("data-service.log", String(entry.level || "info"), "data-service", String(entry.event || "log"), entry);
            } else if (message.type === "secret-request") handleSecretRequest(message as { id?: string; op?: string; value?: unknown });
            else if (message.type === "seed-updated") seedCache = message.seed as BootstrapSeed;
            else if (message.type === "rpc-result") {
                const id = String(message.id || "");
                const pending = rpcPending.get(id);
                if (!pending) return;
                rpcPending.delete(id);
                if (message.ok) pending.resolve(message.result);
                else {
                    const error = message.error as { message?: string; code?: string } | undefined;
                    pending.reject(new Error(error?.message || error?.code || "Data service RPC failed"));
                }
            } else if (message.type === "stopped") dataStoppedResolve?.();
        });
        child.once("exit", (code) => {
            writeLog("desktop.log", "info", "main", "data-service.exit", { code });
            dataStoppedResolve?.();
            for (const [id, pending] of rpcPending) {
                rpcPending.delete(id);
                pending.reject(new Error("Data service exited"));
            }
            reject(new Error(`Data service exited before ready (code ${code})`));
        });
        });

    await app.whenReady();
    try {
        const ready = await startDataService();
        writeLog("desktop.log", "info", "main", "app.data-service.ready", { port: ready.port, pid: ready.pid, lock: ready.lock });
        try {
            let legacyPayload: unknown = null;
            const explicitPlain = process.env.IC_LEGACY_CONFIG_IMPORT;
            const encryptedSeedPath = path.join(APP_DIR, "resources", "seed", "legacy-browser-config.seed.enc");
            const devPlainSeedPath = path.join(APP_DIR, "seed", "legacy-browser-config.json");
            if (explicitPlain && fs.existsSync(explicitPlain)) {
                legacyPayload = JSON.parse(fs.readFileSync(explicitPlain, "utf8")) as unknown;
            } else if (fs.existsSync(encryptedSeedPath)) {
                const envelope = JSON.parse(fs.readFileSync(encryptedSeedPath, "utf8")) as { format?: string; formatVersion?: number; ciphertext?: string };
                if (envelope.format !== "infinite-canvas.desktop.seed.enc" || envelope.formatVersion !== 1 || typeof envelope.ciphertext !== "string") throw new Error("Unsupported encrypted seed envelope");
                const plain = dpapiUnprotectUtf8(envelope.ciphertext);
                legacyPayload = JSON.parse(plain) as unknown;
            } else if (!app.isPackaged && fs.existsSync(devPlainSeedPath)) {
                legacyPayload = JSON.parse(fs.readFileSync(devPlainSeedPath, "utf8")) as unknown;
            }
            if (legacyPayload) {
                const summary = await rpc<Record<string, unknown>>("importLegacyConfig", { payload: legacyPayload });
                writeLog("desktop.log", "info", "main", "legacyConfig.import.result", summary);
            }
        } catch (error) {
            writeLog("desktop.log", "error", "main", "legacyConfig.import.failed", { message: error instanceof Error ? error.message : String(error) });
        }
        seedCache = await rpc<BootstrapSeed>("getBootstrapSeed");
        // Bundled services are owned by the desktop main process; users never start ports or processes by hand.
        const serviceEnv = {
            ...process.env,
            ELECTRON_RUN_AS_NODE: "1",
            INFINITE_CANVAS_HOME: path.join(root, "agent-home"),
            PORT: String(agentPort),
        };
        const agentDir = path.join(APP_DIR, "resources", "services", "canvas-agent");
        const agentEntry = path.join(agentDir, "node_modules", "@basketikun", "canvas-agent", "dist", "index.js");
        if (fs.existsSync(agentEntry)) {
            const agentHome = path.join(root, "agent-home");
            const agentConfigFile = path.join(agentHome, "canvas-agent.json");
            const uiOrigin = `http://127.0.0.1:${uiPort}`;
            try {
                fs.mkdirSync(agentHome, { recursive: true });
                let config: { url?: string; token?: string; origins?: string[] } = {};
                if (fs.existsSync(agentConfigFile)) config = JSON.parse(fs.readFileSync(agentConfigFile, "utf8")) as typeof config;
                if (!config.token) config.token = randomBytes(18).toString("hex");
                if (!config.url) config.url = `http://127.0.0.1:${agentPort}`;
                const origins = new Set([...(Array.isArray(config.origins) ? config.origins : []), uiOrigin, `http://localhost:${uiPort}`]);
                config.origins = [...origins];
                fs.writeFileSync(agentConfigFile, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
            } catch (error) {
                writeLog("desktop.log", "warn", "main", "canvas-agent.config.prepareFailed", { message: error instanceof Error ? error.message : String(error) });
            }
            agentChild = spawn(process.execPath, [agentEntry], { cwd: path.dirname(agentEntry), env: serviceEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
            agentChild.stdout?.on("data", (chunk: Buffer) => writeLog("canvas-agent.log", "info", "canvas-agent", "stdout", { line: String(chunk).replace(/[\r\n]+/g, " ").slice(0, 1200) }));
            agentChild.stderr?.on("data", (chunk: Buffer) => writeLog("canvas-agent.log", "warn", "canvas-agent", "stderr", { line: String(chunk).replace(/[\r\n]+/g, " ").slice(0, 1200) }));
            agentChild.once("exit", (code) => writeLog("desktop.log", "warn", "main", "canvas-agent.exit", { code }));
            writeLog("desktop.log", "info", "main", "canvas-agent.started", { pid: agentChild.pid });
        }
        const proxyDir = path.join(APP_DIR, "resources", "services", "canvas-proxy");
        const proxyEntry = path.join(proxyDir, "index.js");
        if (fs.existsSync(proxyEntry)) {
            proxyChild = spawn(process.execPath, [proxyEntry, "--host", "127.0.0.1", "--port", String(proxyPort)], { cwd: proxyDir, env: serviceEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
            proxyChild.stdout?.on("data", (chunk: Buffer) => writeLog("canvas-proxy.log", "info", "canvas-proxy", "stdout", { line: String(chunk).replace(/[\r\n]+/g, " ").slice(0, 1200) }));
            proxyChild.stderr?.on("data", (chunk: Buffer) => writeLog("canvas-proxy.log", "warn", "canvas-proxy", "stderr", { line: String(chunk).replace(/[\r\n]+/g, " ").slice(0, 1200) }));
            proxyChild.once("exit", (code) => writeLog("desktop.log", "warn", "main", "canvas-proxy.exit", { code }));
            writeLog("desktop.log", "info", "main", "canvas-proxy.started", { pid: proxyChild.pid });
        }
        const waitLocal = async (url: string, label: string, timeoutMs = 15000): Promise<boolean> => {
            const started = Date.now();
            while (Date.now() - started < timeoutMs) {
                try {
                    const response = await fetch(url, { signal: AbortSignal.timeout(900) });
                    if (response.ok) {
                        writeLog("desktop.log", "info", "main", "service.health.ok", { service: label, url });
                        return true;
                    }
                } catch {
                    /* retry until timeout */
                }
                await new Promise((resolve) => setTimeout(resolve, 200));
            }
            writeLog("desktop.log", "warn", "main", "service.health.failed", { service: label, url });
            return false;
        };
        // Do not open the official UI before auto-hosted services answer: early EventSource retries would log avoidable errors.
        if (agentChild) await waitLocal(`http://127.0.0.1:${agentPort}/health`, "canvas-agent");
        if (proxyChild) await waitLocal(`http://127.0.0.1:${proxyPort}/`, "canvas-proxy");
        if (agentChild && seedCache) {
            const agentConfigFile = path.join(root, "agent-home", "canvas-agent.json");
            for (let i = 0; i < 60 && !fs.existsSync(agentConfigFile); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
            try {
                const agentConfig = JSON.parse(fs.readFileSync(agentConfigFile, "utf8")) as { url?: string; token?: string };
                if (typeof agentConfig.token === "string" && agentConfig.token) {
                    seedCache.localStorage["canvas-agent-url"] = typeof agentConfig.url === "string" ? agentConfig.url : `http://127.0.0.1:${agentPort}`;
                    seedCache.localStorage["canvas-agent-token"] = agentConfig.token;
                    writeLog("desktop.log", "info", "main", "canvas-agent.memorySeed.ready", { url: seedCache.localStorage["canvas-agent-url"] });
                }
            } catch (error) {
                writeLog("desktop.log", "warn", "main", "canvas-agent.config.unreadable", { message: error instanceof Error ? error.message : String(error) });
            }
        }
        const defaultSession = session.defaultSession;
        await defaultSession.cookies.set({ url: baseUrl, name: "ic_session", value: sessionToken, httpOnly: true, sameSite: "strict", path: "/" });
        await defaultSession.clearCache().catch(() => undefined);
        // Deny permission prompts by default in M1a; no camera/mic/notifications are needed for the vertical slice.
        defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));

        ipcMain.on("desktop:seed", (event) => {
            try {
                const senderUrl = event.senderFrame?.url || "";
                if (!senderUrl.startsWith(baseUrl + "/") || !seedCache) {
                    event.returnValue = { localStorage: {}, csrfToken: "", appVersion: version, coreVersion: readCoreVersion(root) };
                    return;
                }
                event.returnValue = { localStorage: seedCache.localStorage, csrfToken, appVersion: version, coreVersion: readCoreVersion(root) };
            } catch {
                event.returnValue = { localStorage: {}, csrfToken: "", appVersion: version, coreVersion: readCoreVersion(root) };
            }
        });
        ipcMain.handle("desktop:update-check", async (event) => {
            const senderUrl = event.senderFrame?.url || "";
            if (!senderUrl.startsWith(baseUrl + "/")) {
                return { ok: false, currentVersion: readCoreVersion(root), appVersion: version, latestVersion: null, hasUpdate: false, releaseNotes: "", releaseUrl: "", publishedAt: "", checkedAt: new Date().toISOString(), error: { code: "FORBIDDEN", message: "更新检查只能由桌面页面发起" } };
            }
            const result = await performUpdateCheck(version, root);
            lastUpdateCheck = result;
            writeLog("desktop.log", "info", "main", "update.check.result", { ok: result.ok, currentVersion: result.currentVersion, latestVersion: result.latestVersion, hasUpdate: result.hasUpdate, errorCode: (result as { error?: { code?: string } }).error?.code || null, checkedAt: result.checkedAt });
            return result;
        });
        const updaterWorkspace = process.env.IC_UPDATE_WORKSPACE || (app.isPackaged ? path.join(APP_DIR, "resources", "updater") : APP_DIR);
        const updateWorker = path.join(updaterWorkspace, "scripts", "update-core.cjs");
        const updateStatusFile = path.join(root, "updates", "update-status.json");
        const readUpdateStatus = () => {
            try { return JSON.parse(fs.readFileSync(updateStatusFile, "utf8")); } catch { return { state: "idle", stage: "idle", message: "尚未开始更新" }; }
        };
        const runUpdateWorker = (workerArgs: string[]): Promise<{ ok: boolean; status: Record<string, unknown>; exitCode: number | null; stderrTail: string }> =>
            new Promise((resolve) => {
                const workerEnv: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1", IC_UPDATE_WORKSPACE: updaterWorkspace };
                delete workerEnv.ELECTRON_NO_ATTACH_CONSOLE;
                const child = spawn(process.execPath, [updateWorker, ...workerArgs], { cwd: updaterWorkspace, env: workerEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
                let stderr = "";
                child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + String(chunk)).slice(-4000); });
                child.stdout?.on("data", () => undefined);
                child.once("error", (error) => resolve({ ok: false, status: readUpdateStatus(), exitCode: null, stderrTail: String(error.message).slice(-500) }));
                child.once("exit", (code) => {
                    const status = readUpdateStatus();
                    resolve({ ok: code === 0 && status.state === "done", status, exitCode: code, stderrTail: stderr.slice(-800) });
                });
            });
        ipcMain.handle("desktop:update-apply", async (event) => {
            const senderUrl = event.senderFrame?.url || "";
            if (!senderUrl.startsWith(baseUrl + "/")) return { ok: false, error: { code: "FORBIDDEN", message: "更新只能由桌面页面发起" } };
            if (updateApplyRunning) return { ok: false, error: { code: "IN_PROGRESS", message: "已有内核更新任务正在运行" } };
            if (!lastUpdateCheck?.ok || !lastUpdateCheck.hasUpdate || !lastUpdateCheck.latestVersion) return { ok: false, error: { code: "NO_UPDATE_CHECKED", message: "请先检查更新并确认存在新版本" } };
            if (!fs.existsSync(updateWorker)) return { ok: false, error: { code: "UPDATER_UNAVAILABLE", message: "当前安装未包含内核重建工具（resources/updater）" } };
            updateApplyRunning = true;
            try {
                fs.mkdirSync(path.join(root, "updates"), { recursive: true });
                fs.writeFileSync(updateStatusFile, `${JSON.stringify({ state: "running", stage: "queued", message: "更新任务已排队", version: lastUpdateCheck.latestVersion, startedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
                const workerArgs = ["--root", root, "--workspace", updaterWorkspace, "--updates-dir", path.join(root, "updates"), "--version", lastUpdateCheck.latestVersion];
                if (lastUpdateCheck.latestCommit) workerArgs.push("--commit", lastUpdateCheck.latestCommit);
                if (process.env.IC_UPDATE_ARCHIVE) workerArgs.push("--archive", process.env.IC_UPDATE_ARCHIVE);
                const result = await runUpdateWorker(workerArgs);
                writeLog("desktop.log", result.ok ? "info" : "warn", "main", "update.apply.result", { ok: result.ok, exitCode: result.exitCode, state: result.status.state, stage: result.status.stage, message: String(result.status.message || "").slice(0, 300), versionId: result.status.versionId || null });
                return { ...result, restartRequired: Boolean(result.ok) };
            } finally {
                updateApplyRunning = false;
            }
        });
        ipcMain.handle("desktop:update-status", async () => readUpdateStatus());
        ipcMain.handle("desktop:update-rollback", async (event) => {
            const senderUrl = event.senderFrame?.url || "";
            if (!senderUrl.startsWith(baseUrl + "/")) return { ok: false, error: { code: "FORBIDDEN", message: "回滚只能由桌面页面发起" } };
            if (!fs.existsSync(updateWorker)) return { ok: false, error: { code: "UPDATER_UNAVAILABLE", message: "当前安装未包含内核重建工具" } };
            const result = await runUpdateWorker(["--root", root, "--rollback"]);
            writeLog("desktop.log", result.ok ? "info" : "warn", "main", "update.rollback.result", { ok: result.ok, exitCode: result.exitCode, state: result.status.state, message: String(result.status.message || "").slice(0, 300) });
            return { ...result, restartRequired: Boolean(result.ok) };
        });

        const createWindow = () => {
            mainWindow = new BrowserWindow({
                width: 1440,
                height: 920,
                minWidth: 960,
                minHeight: 640,
                show: false,
                title: "无限画布",
                backgroundColor: "#0b0b0c",
                webPreferences: {
                    preload: PRELOAD_ENTRY,
                    contextIsolation: true,
                    nodeIntegration: false,
                    sandbox: true,
                    webSecurity: true,
                    allowRunningInsecureContent: false,
                    devTools: false,
                    spellcheck: false,
                },
            });
            const localOrigin = new URL(baseUrl).origin;
            mainWindow.webContents.setWindowOpenHandler(({ url }) => {
                if (/^https?:\/\//i.test(url)) {
                    void shell.openExternal(url);
                    writeLog("desktop.log", "info", "main", "externalLink.opened", { host: safeHost(url) });
                } else {
                    writeLog("desktop.log", "warn", "main", "window.open.blocked", { scheme: safeScheme(url) });
                }
                return { action: "deny" };
            });
            mainWindow.webContents.on("will-navigate", (event, url) => {
                try {
                    const target = new URL(url);
                    if (target.origin === localOrigin) return;
                    event.preventDefault();
                    if (target.protocol === "http:" || target.protocol === "https:") {
                        void shell.openExternal(url);
                        writeLog("desktop.log", "info", "main", "willNavigate.external.opened", { host: safeHost(url) });
                    } else {
                        writeLog("desktop.log", "warn", "main", "willNavigate.blocked", { scheme: target.protocol });
                    }
                } catch {
                    event.preventDefault();
                }
            });
            mainWindow.webContents.on("render-process-gone", (_event, details) => {
                writeLog("desktop.log", "error", "main", "renderer.gone", { reason: details.reason, exitCode: details.exitCode });
            });
            mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
                writeLog("desktop.log", "error", "main", "renderer.did-fail-load", { errorCode, errorDescription, url: validatedURL });
            });
            mainWindow.on("close", (event) => {
                if (allowClose) return;
                event.preventDefault();
                void gracefulShutdown("window-close");
            });
            mainWindow.once("ready-to-show", () => {
                if (!backgroundMode) mainWindow?.show();
                else writeLog("desktop.log", "info", "main", "window.background.hidden", { pid: process.pid });
            });
            void mainWindow.loadURL(baseUrl + (process.env.IC_START_PATH || "/"));
            writeLog("desktop.log", "info", "main", "window.created", { port: uiPort });
        };
        createWindow();

        app.on("second-instance", (_event, commandLine) => {
            if (Array.isArray(commandLine) && commandLine.includes("--background")) {
                writeLog("desktop.log", "info", "main", "singleInstance.backgroundDuplicate");
                return;
            }
            writeLog("desktop.log", "info", "main", "singleInstance.focus");
            if (!mainWindow) return;
            if (mainWindow.isMinimized()) mainWindow.restore();
            if (!mainWindow.isVisible()) mainWindow.show();
            mainWindow.focus();
        });
        app.on("activate", () => {
            if (BrowserWindow.getAllWindows().length === 0) createWindow();
        });
        app.on("before-quit", (event) => {
            if (allowClose) return;
            event.preventDefault();
            void gracefulShutdown("before-quit");
        });
        app.on("window-all-closed", () => {
            if (allowClose) app.quit();
        });
    } catch (error) {
        writeLog("desktop.log", "error", "main", "app.start.failed", { message: error instanceof Error ? error.message : String(error) });
        await stopDataService();
        app.exit(1);
    }

    async function flushRenderer(): Promise<void> {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        try {
            const result = await Promise.race([
                mainWindow.webContents.executeJavaScript(
                    "(async () => { try { if (typeof window.__flushCanvasStore === 'function') await window.__flushCanvasStore(); if (window.__desktopAdapter && typeof window.__desktopAdapter.flush === 'function') await window.__desktopAdapter.flush(); return { ok: true }; } catch (error) { return { ok: false, error: String(error) }; } })()",
                    true,
                ),
                new Promise<{ ok: false; error: string }>((resolve) => setTimeout(() => resolve({ ok: false, error: "flush timeout" }), 10000)),
            ]);
            writeLog("desktop.log", result && (result as { ok?: boolean }).ok ? "info" : "warn", "main", "app.flush.result", { result: result as Record<string, unknown> });
        } catch (error) {
            writeLog("desktop.log", "warn", "main", "app.flush.failed", { message: error instanceof Error ? error.message : String(error) });
        }
    }

    async function stopDataService(): Promise<void> {
        if (!dataChild) return;
        const child = dataChild;
        try {
            child.postMessage({ type: "shutdown" });
        } catch {
            /* already gone */
        }
        await Promise.race([dataStopped, new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
        if (dataChild && dataChild.pid) {
            try {
                dataChild.kill();
            } catch {
                /* already exited */
            }
        }
        dataChild = null;
    }

    async function gracefulShutdown(reason: string): Promise<void> {
        if (shutdownPromise) return shutdownPromise;
        shutdownPromise = (async () => {
            writeLog("desktop.log", "info", "main", "app.quit.requested", { reason });
            allowClose = false;
            await flushRenderer();
            for (const [name, child] of [["canvas-agent", agentChild], ["canvas-proxy", proxyChild]] as const) {
                if (child && child.exitCode === null) {
                    try {
                        if (process.platform === "win32" && child.pid) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 5000 });
                        else child.kill();
                        writeLog("desktop.log", "info", "main", "service.stopped", { service: name });
                    } catch {
                        /* child already stopped */
                    }
                }
            }
            if (process.env.IC_NO_EXIT_BACKUP !== "1") {
                try {
                    const backup = await rpc<{ backupId: string; fileCount: number }>("createBackup");
                    writeLog("desktop.log", "info", "main", "backup.onExit.ok", { backupId: backup.backupId, fileCount: backup.fileCount });
                } catch (error) {
                    writeLog("desktop.log", "warn", "main", "backup.onExit.failed", { message: error instanceof Error ? error.message : String(error) });
                }
            }
            await stopDataService();
            try {
                // Chromium may materialize Local State lazily; mirror the keyring material again at clean shutdown.
                if (fs.existsSync(sessionLocalState)) {
                    fs.mkdirSync(keyringDir, { recursive: true });
                    fs.copyFileSync(sessionLocalState, durableLocalState);
                }
            } catch {
                /* never block shutdown on the mirror; data/config were already flushed above */
            }
            const workspacePath = path.join(dataRoot, "workspace.json");
            try {
                writeLog("desktop.log", "info", "main", "app.exit", { clean: true, workspacePresent: fs.existsSync(workspacePath) });
            } catch {
                /* ignore */
            }
            allowClose = true;
            // All user-visible close semantics and flushes are complete; exit directly so bundled child pipes cannot hold the shell open.
            app.exit(0);
        })();
        return shutdownPromise;
    }
}

function safeHost(raw: string): string {
    try {
        return new URL(raw).host;
    } catch {
        return "invalid-url";
    }
}
function safeScheme(raw: string): string {
    try {
        return new URL(raw).protocol;
    } catch {
        return "invalid";
    }
}

/** Main-process-only DPAPI unprotect for the build-encrypted legacy seed (same CurrentUser scope as config encryption). */
function dpapiUnprotectUtf8(ciphertextBase64: string): string {
    return Buffer.from(dpapiNative("unprotect", ciphertextBase64), "base64").toString("utf8");
}

/** Native winexe DPAPI helper: base64 stdin/stdout only, no console/PowerShell process is started at runtime. */
function dpapiNative(operation: "protect" | "unprotect", input: string): string {
    if (!fs.existsSync(DPAPI_HELPER)) throw new Error("Bundled DPAPI helper is missing");
    const result = spawnSync(DPAPI_HELPER, [operation], {
        input,
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Windows DPAPI ${operation} failed (exit ${String(result.status)})`);
    return String(result.stdout || "").trim();
}

const UPDATE_SOURCE_URL = "https://api.github.com/repos/basketikun/infinite-canvas/releases/latest";

function candidateCoreDir(root: string, versionId: string): string | null {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(versionId)) return null;
    const dir = path.join(root, "core", "versions", versionId);
    return isCoreDirComplete(dir) ? dir : null;
}

/** Resolve the active core from <root>/core/active.json; malformed/missing active state safely falls back to the bundled core. */
function resolveCoreDir(root: string): string {
    // Candidate smoke only: an updater-spawned process may load an uncommitted candidate directory explicitly.
    const candidateDir = process.env.IC_CORE_CANDIDATE_DIR;
    if (candidateDir && isCoreDirComplete(candidateDir)) return path.resolve(candidateDir);
    try {
        const active = JSON.parse(fs.readFileSync(path.join(root, "core", "active.json"), "utf8")) as { versionId?: unknown };
        if (typeof active.versionId === "string") {
            const candidate = candidateCoreDir(root, active.versionId);
            if (candidate) return candidate;
        }
    } catch {
        /* no active pointer or invalid JSON */
    }
    return BUILTIN_CORE_DIR;
}

function readCoreVersion(root?: string): string {
    try {
        const override = process.env.IC_CORE_CANDIDATE_ID;
        const base = root ? (override && candidateCoreDir(root, override)) || resolveCoreDir(root) : BUILTIN_CORE_DIR;
        const meta = JSON.parse(fs.readFileSync(path.join(base, "core.json"), "utf8")) as { coreVersion?: unknown };
        return typeof meta.coreVersion === "string" ? meta.coreVersion : "v0.0.0";
    } catch {
        return "v0.0.0";
    }
}

function semverParts(value: string): number[] | null {
    const match = String(value || "").trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
    return match ? match.slice(1).map(Number) : null;
}

function isNewerSemver(latest: string, current: string): boolean {
    const a = semverParts(latest);
    const b = semverParts(current);
    if (!a || !b) return false;
    for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i];
    return false;
}

/** Real update check via main-process HTTPS (GitHub Releases API; supports env mirror override). No raw.githubusercontent dependency. */
async function performUpdateCheck(appVersion: string, root?: string) {
    const source = process.env.IC_UPDATE_SOURCE_URL || UPDATE_SOURCE_URL;
    const coreVersion = readCoreVersion(root);
    let lastError: { code: string; message: string; httpStatus?: number } = { code: "NETWORK", message: "Update endpoint unreachable" };
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        try {
            const response = await fetch(source, { method: "GET", headers: { Accept: "application/vnd.github+json", "User-Agent": "InfiniteCanvas-Desktop/" + appVersion }, signal: controller.signal, redirect: "follow" });
            if (!response.ok) {
                const httpStatus = response.status;
                if (httpStatus === 403 || httpStatus === 429) return { ok: false, currentVersion: coreVersion, appVersion, latestVersion: null, hasUpdate: false, releases: [], releaseNotes: "", releaseUrl: "", publishedAt: "", checkedAt: new Date().toISOString(), source, error: { code: "RATE_LIMITED", message: `更新服务限流或拒绝访问（HTTP ${httpStatus}）`, httpStatus } };
                lastError = { code: "HTTP_ERROR", message: `更新服务返回 HTTP ${httpStatus}`, httpStatus };
                if (httpStatus < 500) break;
                if (attempt < 2) { await new Promise((resolve) => setTimeout(resolve, 800)); continue; }
                break;
            }
            const raw = (await response.json()) as { tag_name?: unknown; name?: unknown; body?: unknown; html_url?: unknown; published_at?: unknown };
            if (raw && typeof raw.tag_name === "string" && raw.tag_name.trim()) {
                const latestVersion = raw.tag_name.trim();
                const notes = typeof raw.body === "string" ? raw.body.slice(0, 8000) : "";
                return {
                    ok: true,
                    currentVersion: coreVersion,
                    appVersion,
                    latestVersion,
                    hasUpdate: isNewerSemver(latestVersion, coreVersion),
                    releaseName: typeof raw.name === "string" ? raw.name : "",
                    releaseNotes: notes,
                    releaseUrl: typeof raw.html_url === "string" ? raw.html_url : "",
                    publishedAt: typeof raw.published_at === "string" ? raw.published_at : "",
                    checkedAt: new Date().toISOString(),
                    source,
                };
            }
            lastError = { code: "INVALID_RESPONSE", message: "更新服务返回了无法识别的内容" };
        } catch (error) {
            const name = (error as { name?: string })?.name || "";
            lastError = name === "AbortError" || name === "TimeoutError" ? { code: "TIMEOUT", message: "更新检查超时，请稍后重试" } : { code: "NETWORK", message: "无法连接更新服务，请检查网络后重试" };
        } finally {
            clearTimeout(timer);
        }
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 800));
    }
    return { ok: false, currentVersion: coreVersion, appVersion, latestVersion: null, hasUpdate: false, releases: [], releaseNotes: "", releaseUrl: "", publishedAt: "", checkedAt: new Date().toISOString(), source, error: lastError };
}
