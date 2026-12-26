#!/usr/bin/env node
/**
 * Build an isolated v1.1 local-mode core from an upstream source snapshot.
 * Output: <out>/cli/{dist/index.js,dist/ui/*,node_modules,...} + <out>/core.json {runtime:"local-v11"}.
 * Requires system `pnpm` and `tar` (same standalone-toolchain boundary as M1b). No user data or keys are read here.
 */
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
function arg(name, fallback) { const i = args.indexOf(name); if (i >= 0) return args[i + 1]; const eq = args.find((a) => a.startsWith(name + "=")); return eq ? eq.slice(name.length + 1) : fallback; }
const TAG = arg("--tag", "v1.1.0"), VERSION = arg("--version", TAG), COMMIT = arg("--commit", ""), SOURCE = path.resolve(arg("--source-dir", "")), OUT = path.resolve(arg("--out", path.join(process.cwd(), "candidate-v11")));
const WORK = path.resolve(arg("--work", path.join(path.dirname(OUT), "work-v11")));
const log = (...a) => console.log("[build-v11]", ...a);
if (!SOURCE || !fs.existsSync(path.join(SOURCE, "apps", "cli", "package.json")) || !fs.existsSync(path.join(SOURCE, "packages", "server", "package.json"))) { console.error("[build-v11] source-dir is not a v1.1 monorepo snapshot"); process.exit(2); }
const WORK_SOURCE = path.join(WORK, "source");
fs.rmSync(WORK, { recursive: true, force: true }); fs.mkdirSync(WORK, { recursive: true });
log(`copying read-only upstream snapshot ${SOURCE} -> ${WORK_SOURCE}`);
fs.cpSync(SOURCE, WORK_SOURCE, { recursive: true, filter: (src) => { const b = path.basename(src); return !["node_modules", ".git"].includes(b) || src === SOURCE; } });
const hookPath = path.join(WORK_SOURCE, "packages", "workbench", "src", "hooks", "use-version-check.ts");
let hook = fs.readFileSync(hookPath, "utf8");
const auto = "    useEffect(() => {\n        const controller = new AbortController();\n        void checkLatestVersion(controller.signal);\n        return () => controller.abort();\n    }, [checkLatestVersion]);\n";
if (hook.includes(auto)) { hook = hook.replace(auto, "    // Desktop offline baseline: do not auto-fetch raw.githubusercontent.com on startup. Explicit update checks belong to the desktop updater.\n"); fs.writeFileSync(hookPath, hook, "utf8"); log("patched offline auto-version-check"); }
else if (!hook.includes("Desktop offline baseline: do not auto-fetch")) { console.error("[build-v11] upstream use-version-check.ts anchor not found; refusing to produce an online-by-default core"); process.exit(3); }
function run(cmd, cmdArgs, cwd, logFile, timeout = 20 * 60 * 1000) {
    const env = { ...process.env, npm_config_manage_package_manager_versions: "false" };
    const r = spawnSync(cmd, cmdArgs, { cwd, env, shell: process.platform === "win32", encoding: "utf8", maxBuffer: 128 * 1024 * 1024, timeout, windowsHide: true });
    fs.writeFileSync(logFile, `${r.stdout || ""}\n${r.stderr || ""}`, "utf8");
    if (r.error || r.status !== 0) { const tail = String(`${r.stdout || ""}\n${r.stderr || ""}`).slice(-1600); console.error(`[build-v11] command failed (${cmd} ${cmdArgs.join(" ")}): ${r.error?.message || ""}\n${tail}`); process.exit(r.status && r.status > 0 ? r.status : 1); }
    return r;
}
log("installing workspace dependencies (frozen lockfile, lifecycle scripts skipped)");
run("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], WORK_SOURCE, path.join(WORK, "pnpm-install.log"));
log("building @basketikun/infinite-canvas CLI+UI");
run("pnpm", ["--filter", "@basketikun/infinite-canvas", "build"], WORK_SOURCE, path.join(WORK, "cli-build.log"));
const cliDist = path.join(WORK_SOURCE, "apps", "cli", "dist");
if (!fs.existsSync(path.join(cliDist, "index.js")) || !fs.existsSync(path.join(cliDist, "ui", "index.html"))) { console.error("[build-v11] CLI build output missing"); process.exit(4); }
const deployDir = path.join(WORK, "deploy-runtime"); fs.rmSync(deployDir, { recursive: true, force: true });
log("deploying production runtime (hoisted node_modules)");
run("pnpm", ["--filter", "@basketikun/infinite-canvas", "deploy", "--prod", "--config.node-linker=hoisted", deployDir], WORK_SOURCE, path.join(WORK, "pnpm-deploy.log"));
for (const f of ["dist/index.js", "dist/ui/index.html", "agent-instructions.md"]) if (!fs.existsSync(path.join(deployDir, f))) { console.error("[build-v11] deployed runtime missing " + f); process.exit(5); }
fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
fs.cpSync(deployDir, path.join(OUT, "cli"), { recursive: true });
fs.writeFileSync(path.join(OUT, "core.json"), JSON.stringify({ schema: 1, runtime: "local-v11", coreVersion: VERSION, upstreamTag: TAG, upstreamCommit: COMMIT, builtAt: new Date().toISOString(), cliEntry: "cli/dist/index.js", product: "infinite-canvas", bundledFrom: "official v1.1.0 monorepo local server + CLI web UI", offlinePatches: ["auto-version-check disabled on startup"] }, null, 2) + "\n");
function size(d) { let n = 0; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isSymbolicLink()) continue; n += e.isDirectory() ? size(p) : fs.statSync(p).size; } return n; }
log(`done: ${OUT} (runtime ${(size(OUT) / 1048576).toFixed(1)} MiB)`);
