#!/usr/bin/env node
/**
 * Build an isolated v1.1 local-mode core from an upstream source snapshot.
 * Output: <out>/cli/{dist/index.js,dist/ui/*,node_modules,...} + <out>/core.json {runtime:"local-v11"}.
 * Requires system `pnpm` and `tar` (same standalone-toolchain boundary as M1b). No user data or keys are read here.
 */
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { applyV11Patches } = require("./v11-patches.cjs");
const args = process.argv.slice(2);
function arg(name, fallback) { const i = args.indexOf(name); if (i >= 0) return args[i + 1]; const eq = args.find((a) => a.startsWith(name + "=")); return eq ? eq.slice(name.length + 1) : fallback; }
const TAG = arg("--tag", "v1.1.0"), VERSION = arg("--version", TAG), COMMIT = arg("--commit", ""), SOURCE = path.resolve(arg("--source-dir", "")), OUT = path.resolve(arg("--out", path.join(process.cwd(), "candidate-v11")));
const WORK = path.resolve(arg("--work", path.join(path.dirname(OUT), "work-v11")));
const REUSE_WORK = args.includes("--reuse-work");
const REINSTALL = args.includes("--reinstall");
const REBUILD_CLI = args.includes("--rebuild-cli");
const log = (...a) => console.log("[build-v11]", ...a);
if (!SOURCE || !fs.existsSync(path.join(SOURCE, "apps", "cli", "package.json")) || !fs.existsSync(path.join(SOURCE, "packages", "server", "package.json"))) { console.error("[build-v11] source-dir is not a v1.1 monorepo snapshot"); process.exit(2); }
const WORK_SOURCE = path.join(WORK, "source");
if (!(REUSE_WORK && fs.existsSync(WORK_SOURCE))) {
    fs.rmSync(WORK, { recursive: true, force: true }); fs.mkdirSync(WORK, { recursive: true });
    log(`copying read-only upstream snapshot ${SOURCE} -> ${WORK_SOURCE}`);
    fs.cpSync(SOURCE, WORK_SOURCE, { recursive: true, filter: (src) => { const b = path.basename(src); return !["node_modules", ".git"].includes(b) || src === SOURCE; } });
    applyV11Patches(WORK_SOURCE, path.resolve(__dirname, "..", "src", "adapters", "v11"));
    log("applied desktop hardening: server token/Host/Origin, v1.1 update panel IPC bridge, read-only legacy config nodes, offline prompt/version defaults");
} else { log("reusing prepared workspace source (--reuse-work)"); }
const hookPath = path.join(WORK_SOURCE, "packages", "workbench", "src", "hooks", "use-version-check.ts");
let hook = fs.readFileSync(hookPath, "utf8");
const auto = "    useEffect(() => {\n        const controller = new AbortController();\n        void checkLatestVersion(controller.signal);\n        return () => controller.abort();\n    }, [checkLatestVersion]);\n";
if (hook.includes(auto)) { hook = hook.replace(auto, "    // Desktop offline baseline: do not auto-fetch raw.githubusercontent.com on startup. Explicit update checks belong to the desktop updater.\n"); fs.writeFileSync(hookPath, hook, "utf8"); log("patched offline auto-version-check"); }
else if (!hook.includes("Desktop offline baseline: do not auto-fetch")) { console.error("[build-v11] upstream use-version-check.ts anchor not found; refusing to produce an online-by-default core"); process.exit(3); }
function run(cmd, cmdArgs, cwd, logFile, timeout = 20 * 60 * 1000) {
    const env = { ...process.env, npm_config_manage_package_manager_versions: "false" };
    let executable = cmd, args = cmdArgs, useShell = process.platform === "win32";
    const bundledPnpm = process.env.IC_PNPM_ENTRY || path.join(__dirname, "..", "node_modules", "pnpm", "bin", "pnpm.cjs");
    if (cmd === "pnpm" && fs.existsSync(bundledPnpm)) {
        // Run the bundled pnpm JS CLI with the current Electron/Node executable; no global pnpm or system Node needed.
        executable = process.execPath; args = [bundledPnpm, ...cmdArgs]; useShell = false; env.ELECTRON_RUN_AS_NODE = "1";
        if (process.platform === "win32") {
            const shim = path.join(WORK, "node-shim"); fs.mkdirSync(shim, { recursive: true });
            fs.writeFileSync(path.join(shim, "node.cmd"), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" %*\r\n`, "utf8");
            env.IC_NODE_EXE = process.execPath; env.PATH = `${shim};${env.PATH || env.Path || ""}`; env.Path = env.PATH;
        }
    }
    const r = spawnSync(executable, args, { cwd, env, shell: useShell, encoding: "utf8", maxBuffer: 128 * 1024 * 1024, timeout, windowsHide: true });
    fs.writeFileSync(logFile, `${r.stdout || ""}\n${r.stderr || ""}`, "utf8");
    if (r.error || r.status !== 0) {
        // pnpm 11's legacy deploy can finish all file writes and then print an Electron libuv shutdown message on Windows.
        // Treat only that known post-completion warning as non-fatal; the caller verifies the deployed artifacts immediately.
        if (cmd === "pnpm" && cmdArgs.includes("deploy") && !r.error && String(r.stderr || "").includes("PostQueuedCompletionStatus")) { log("deploy completed with Electron-as-node shutdown warning; verifying output artifacts"); return r; }
        const tail = String(`${r.stdout || ""}\n${r.stderr || ""}`).slice(-1600); console.error(`[build-v11] command failed (${cmd} ${cmdArgs.join(" ")}): ${r.error?.message || ""}\n${tail}`); process.exit(r.status && r.status > 0 ? r.status : 1);
    }
    return r;
}
if (!(REUSE_WORK && fs.existsSync(path.join(WORK_SOURCE, "node_modules")) && !REINSTALL)) {
    log("installing workspace dependencies (frozen lockfile, lifecycle scripts skipped)");
    run("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], WORK_SOURCE, path.join(WORK, "pnpm-install.log"));
} else { log("reusing installed workspace dependencies"); }
const cliDist = path.join(WORK_SOURCE, "apps", "cli", "dist");
if (!(REUSE_WORK && fs.existsSync(path.join(cliDist, "index.js")) && !REBUILD_CLI)) {
    log("building @basketikun/infinite-canvas CLI+UI");
    run("pnpm", ["--filter", "@basketikun/infinite-canvas", "build"], WORK_SOURCE, path.join(WORK, "cli-build.log"));
} else { log("reusing built CLI+UI artifacts"); }
if (!fs.existsSync(path.join(cliDist, "index.js")) || !fs.existsSync(path.join(cliDist, "ui", "index.html"))) { console.error("[build-v11] CLI build output missing"); process.exit(4); }
const deployDir = path.join(WORK, "deploy-runtime"); fs.rmSync(deployDir, { recursive: true, force: true });
log("deploying production runtime (hoisted node_modules)");
run("pnpm", ["--filter", "@basketikun/infinite-canvas", "deploy", "--prod", "--legacy", "--config.node-linker=hoisted", deployDir], WORK_SOURCE, path.join(WORK, "pnpm-deploy.log"));
for (const f of ["dist/index.js", "dist/ui/index.html", "agent-instructions.md"]) if (!fs.existsSync(path.join(deployDir, f))) { console.error("[build-v11] deployed runtime missing " + f); process.exit(5); }
fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
fs.cpSync(deployDir, path.join(OUT, "cli"), { recursive: true });
fs.writeFileSync(path.join(OUT, "core.json"), JSON.stringify({ schema: 1, runtime: "local-v11", coreVersion: VERSION, upstreamTag: TAG, upstreamCommit: COMMIT, builtAt: new Date().toISOString(), cliEntry: "cli/dist/index.js", product: "infinite-canvas", bundledFrom: "official v1.1.0 monorepo local server + CLI web UI + desktop patches", desktopHardening: "per-launch token (x-desktop-token/Bearer), loopback Host/Origin checks, /api*/mcp/page protected", offlinePatches: ["auto-version-check disabled on startup", "prompt sources disabled by default", "v1.1 version panel uses desktop update bridge", "legacy config nodes render read-only"] }, null, 2) + "\n");
function size(d) { let n = 0; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isSymbolicLink()) continue; n += e.isDirectory() ? size(p) : fs.statSync(p).size; } return n; }
log(`done: ${OUT} (runtime ${(size(OUT) / 1048576).toFixed(1)} MiB)`);
