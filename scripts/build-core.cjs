#!/usr/bin/env node
/**
 * T1: reproducible desktop build of the official upstream kernel at a pinned commit.
 * - reads the original repo only with `git archive` (never modifies its worktree, index or git metadata)
 * - builds in desktop/.work/core-build and ships only dist + manifest to desktop/resources/core
 * - applies desktop build injections (adapter alias, local storage shim, offline version/prompt overrides, canvas flush hook)
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { scanDist } = require("./verify-offline-assets.cjs");

const DESKTOP_ROOT = path.resolve(__dirname, "..");
const BASELINE_SHA = "3a6b64b602ad062b29fac66902ed18a7ef5fd9dc";
const args = process.argv.slice(2);
function argValue(name, fallback) {
    const index = args.indexOf(name);
    if (index !== -1) return args[index + 1];
    const eq = args.find((arg) => arg.startsWith(`${name}=`));
    return eq ? eq.slice(name.length + 1) : fallback;
}
const SOURCE = path.resolve(argValue("--source", process.env.INFINITE_CANVAS_UPSTREAM || "G:\\imgstudio\\_ic_repo"));
const requestedTag = argValue("--tag", "v0.20.0");
const requestedSha = argValue("--upstream-sha", argValue("--commit", BASELINE_SHA));
const sha = requestedSha && requestedSha.startsWith(BASELINE_SHA.slice(0, 7)) ? BASELINE_SHA : requestedSha;
const versionOverride = argValue("--version", "");
const sourceDirArg = argValue("--source-dir", "");
const isBaseline = !sourceDirArg && sha === BASELINE_SHA && requestedTag === "v0.20.0";
const normalizedTag = String(requestedTag).replace(/[^A-Za-z0-9._-]/g, "_");
const shortCommit = String(sha || "unknown").slice(0, 12);
const fresh = args.includes("--fresh");
const VENDOR = path.resolve(argValue("--vendor", isBaseline ? path.join(DESKTOP_ROOT, "vendor", "upstream-3a6b64b") : path.join(DESKTOP_ROOT, "vendor", `upstream-${normalizedTag}-${shortCommit}`)));
const WORK = path.resolve(argValue("--work", isBaseline ? path.join(DESKTOP_ROOT, ".work", "core-build") : path.join(DESKTOP_ROOT, ".work", `core-build-${normalizedTag}-${shortCommit}`)));
const OUT = path.resolve(argValue("--out", isBaseline ? path.join(DESKTOP_ROOT, "resources", "core") : path.join(DESKTOP_ROOT, ".work", "core-candidates", `${normalizedTag}-${shortCommit}`, "core")));
const OUT_DIST = path.join(OUT, "dist");
const log = (message) => console.log(`[build:core] ${message}`);

function sha256(data) {
    return crypto.createHash("sha256").update(data).digest("hex");
}
function run(command, commandArgs, options = {}) {
    log(`$ ${command} ${commandArgs.join(" ")}`);
    const shell = options.shell ?? (process.platform === "win32" && command === "pnpm");
    const result = spawnSync(command, commandArgs, { stdio: "inherit", ...options, shell });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} exited with code ${result.status}`);
}

function extractSnapshot() {
    const markerPath = path.join(VENDOR, ".snapshot.json");
    if (!fresh && fs.existsSync(markerPath)) {
        const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
        const layoutOk = fs.existsSync(path.join(VENDOR, "web", "package.json")) || fs.existsSync(path.join(VENDOR, "apps", "web", "package.json"));
        if (marker.commit === sha && layoutOk) {
            log(`reusing isolated snapshot ${VENDOR} @ ${String(sha).slice(0, 12)}`);
            return;
        }
    }
    fs.rmSync(VENDOR, { recursive: true, force: true });
    fs.mkdirSync(VENDOR, { recursive: true });
    if (sourceDirArg) {
        const src = path.resolve(sourceDirArg);
        if (!fs.existsSync(path.join(src, "VERSION"))) throw new Error(`--source-dir has no VERSION: ${src}`);
        log(`copying downloaded upstream snapshot ${src} (read-only) -> ${VENDOR}`);
        fs.cpSync(src, VENDOR, { recursive: true, filter: (p) => !/[\\/]node_modules([\\/]|$)/.test(path.relative(src, p)) });
        const extractedVersion = fs.readFileSync(path.join(VENDOR, "VERSION"), "utf8").trim();
        fs.writeFileSync(markerPath, `${JSON.stringify({ commit: sha, source: src, tag: requestedTag, extractedAt: new Date().toISOString(), version: extractedVersion }, null, 2)}\n`, "utf8");
        if (versionOverride && versionOverride !== extractedVersion) log(`manifest version override: ${versionOverride} (upstream VERSION=${extractedVersion})`);
        return;
    }
    log(`archiving commit ${sha} (${requestedTag}) from ${SOURCE} (read-only)`);
    const archived = spawnSync("git", ["-C", SOURCE, "archive", "--format=tar", sha], { maxBuffer: 256 * 1024 * 1024 });
    if (archived.error) throw archived.error;
    if (archived.status !== 0) throw new Error(`git archive failed: ${archived.stderr?.toString()}`);
    const extracted = spawnSync("tar", ["-xf", "-", "-C", VENDOR], { input: archived.stdout });
    if (extracted.error) throw extracted.error;
    if (extracted.status !== 0) throw new Error(`tar extraction failed: ${extracted.stderr?.toString()}`);
    const commitCheck = spawnSync("git", ["-C", SOURCE, "rev-parse", sha], { encoding: "utf8" });
    if (commitCheck.status !== 0 || !commitCheck.stdout.trim().startsWith(String(sha))) throw new Error("Pinned commit could not be resolved in source repository");
    fs.writeFileSync(markerPath, `${JSON.stringify({ commit: sha, source: SOURCE, tag: requestedTag, extractedAt: new Date().toISOString(), version: fs.readFileSync(path.join(VENDOR, "VERSION"), "utf8").trim() }, null, 2)}\n`, "utf8");
}

function replaceOnce(text, needle, replacement, label) {
    const index = text.indexOf(needle);
    if (index < 0) throw new Error(`Inject patch anchor not found: ${label}`);
    if (text.indexOf(needle, index + 1) !== -1) throw new Error(`Inject patch anchor is not unique: ${label}`);
    return text.slice(0, index) + replacement + text.slice(index + needle.length);
}

function stageAndInject() {
    if (!fs.existsSync(path.join(VENDOR, "web", "package.json")) && fs.existsSync(path.join(VENDOR, "apps", "web", "package.json"))) {
        const requiredOld = ["web/src/pages/canvas/project.tsx", "web/src/components/canvas/canvas-top-bar.tsx", "web/src/stores/canvas/use-canvas-store.ts", "web/src/hooks/use-version-check.ts"];
        throw new Error(`upstream ${requestedTag} uses the v1.1 monorepo layout and is not compatible with the current M1a desktop injections: moved/missing ${requiredOld.join(", ")}; workbench now lives in packages/workbench, canvas store uses StorageAdapter runtime (services/storage) instead of the M1a localforage canvas_store projection, startup/browser initializes browser IndexedDB storage, and version UI uses sonner instead of antd App. Refusing to emit a misleading desktop candidate.`);
    }
    if (fresh) fs.rmSync(WORK, { recursive: true, force: true });
    fs.mkdirSync(WORK, { recursive: true });
    // Copy clean snapshot over WORK but retain WORK/web/node_modules and WORK/web/dist between builds.
    for (const entry of fs.readdirSync(VENDOR)) {
        if (entry === ".snapshot.json") continue;
        fs.cpSync(path.join(VENDOR, entry), path.join(WORK, entry), { recursive: true, force: true });
    }
    const web = path.join(WORK, "web");
    // pnpm 11 requires allowBuilds boolean values. Upstream HEAD carries a placeholder string; controlled build-time fix only.
    fs.writeFileSync(
        path.join(web, "pnpm-workspace.yaml"),
        ['packages:', '  - "."', '', 'allowBuilds:', '  esbuild: true', '  electron: true', ''].join("\n"),
        "utf8",
    );

    const desktopDir = path.join(web, "src", "desktop");
    fs.mkdirSync(desktopDir, { recursive: true });
    const adapterFiles = ["runtime.ts", "local-storage.ts", "localforage.ts", "desktop-bootstrap.ts"];
    for (const file of adapterFiles) {
        fs.copyFileSync(path.join(DESKTOP_ROOT, "src", "adapters", file), path.join(desktopDir, file));
    }
    fs.copyFileSync(path.join(DESKTOP_ROOT, "src", "adapters", "overrides", "use-version-check.ts"), path.join(web, "src", "hooks", "use-version-check.ts"));
    fs.copyFileSync(path.join(DESKTOP_ROOT, "src", "adapters", "overrides", "version-release-modal.tsx"), path.join(web, "src", "components", "layout", "version-release-modal.tsx"));
    fs.copyFileSync(path.join(DESKTOP_ROOT, "src", "adapters", "overrides", "use-prompt-source-scheduler.ts"), path.join(web, "src", "hooks", "use-prompt-source-scheduler.ts"));
    fs.copyFileSync(path.join(DESKTOP_ROOT, "src", "adapters", "overrides", "analytics.ts"), path.join(web, "src", "lib", "analytics.ts"));
    fs.copyFileSync(path.join(DESKTOP_ROOT, "src", "adapters", "overrides", "prompt-source-presets.ts"), path.join(web, "src", "services", "api", "prompt-source-presets.ts"));

    const mainPath = path.join(web, "src", "main.tsx");
    fs.writeFileSync(mainPath, `import "./desktop/desktop-bootstrap";\n${fs.readFileSync(mainPath, "utf8")}`, "utf8");

    const vitePath = path.join(web, "vite.config.ts");
    let vite = fs.readFileSync(vitePath, "utf8").replace(/\r\n/g, "\n");
    vite = replaceOnce(
        vite,
        '            "@": resolve(webDir, "src"),',
        '            "@": resolve(webDir, "src"),\n            localforage: resolve(webDir, "src", "desktop", "localforage.ts"),',
        "vite alias localforage",
    );
    fs.writeFileSync(vitePath, vite, "utf8");

    const storePath = path.join(web, "src", "stores", "canvas", "use-canvas-store.ts");
    let store = fs.readFileSync(storePath, "utf8").replace(/\r\n/g, "\n");
    store = replaceOnce(
        store,
        "let saveTimer: ReturnType<typeof setTimeout> | null = null;\nlet queuedPersistState: PersistedCanvasState | null = null;",
        "let saveTimer: ReturnType<typeof setTimeout> | null = null;\nlet queuedPersistState: PersistedCanvasState | null = null;\nlet pendingPersistValue: StorageValue<CanvasStore> | null = null;\nlet pendingPersistName = \"\";\nlet flushInFlight: Promise<void> | null = null;",
        "canvas store state hooks",
    );
    store = replaceOnce(
        store,
        "        queuedPersistState = nextState;\n        if (saveTimer) clearTimeout(saveTimer);\n        saveTimer = setTimeout(() => {\n            saveTimer = null;\n            void localForageStorage.setItem(name, JSON.stringify(value));\n        }, 400);\n    },",
        "        queuedPersistState = nextState;\n        pendingPersistValue = value;\n        pendingPersistName = name;\n        if (saveTimer) clearTimeout(saveTimer);\n        saveTimer = setTimeout(() => {\n            saveTimer = null;\n            pendingPersistValue = null;\n            const run = Promise.resolve(localForageStorage.setItem(name, JSON.stringify(value)))\n                .then(() => undefined)\n                .catch((error) => {\n                    console.error(\"[desktop] canvas persist failed\", error);\n                });\n            flushInFlight = run.finally(() => {\n                flushInFlight = null;\n            });\n        }, 400);\n    },",
        "canvas store debounce body",
    );
    const exportAnchor = "export const useCanvasStore = create<CanvasStore>()(";
    const flushSupport = [
        "export async function flushCanvasStorage(): Promise<void> {",
        "    if (saveTimer) {",
        "        clearTimeout(saveTimer);",
        "        saveTimer = null;",
        "    }",
        "    if (pendingPersistValue) {",
        "        const value = pendingPersistValue;",
        "        const name = pendingPersistName || CANVAS_STORE_KEY;",
        "        pendingPersistValue = null;",
        "        await localForageStorage.setItem(name, JSON.stringify(value));",
        "    }",
        "    if (flushInFlight) await flushInFlight;",
        "}",
        "if (typeof window !== \"undefined\") {",
        "    (window as unknown as { __flushCanvasStore?: () => Promise<void> }).__flushCanvasStore = flushCanvasStorage;",
        "}",
        "",
        "",
    ].join("\n");
    store = replaceOnce(store, exportAnchor, `${flushSupport}${exportAnchor}`, "canvas store flush export");
    fs.writeFileSync(storePath, store, "utf8");

    // Pinned upstream lock resolves antd 6.6.5, whose ModalStyles type no longer accepts the legacy `content` style key.
    // Remove only that obsolete style key so the pinned baseline passes `tsc --noEmit`; visual props remain unchanged.
    const modalEditorPath = path.join(web, "src", "components", "layout", "model-script-editor.tsx");
    let modalEditor = fs.readFileSync(modalEditorPath, "utf8").replace(/\r\n/g, "\n");
    modalEditor = replaceOnce(
        modalEditor,
        '                content: { height: "100dvh", maxHeight: "100dvh", margin: 0, padding: 0, borderRadius: 0, overflow: "hidden" },\n',
        "",
        "antd 6.6 ModalStyles compatibility",
    );
    fs.writeFileSync(modalEditorPath, modalEditor, "utf8");
    log("applied build injections: adapter alias + localStorage seed shim + offline version/prompt overrides + canvas store flush hook + antd ModalStyles compat");
}

function build() {
    const web = path.join(WORK, "web");
    const env = {
        ...process.env,
        VITE_PLUGIN_REGISTRY_URL: "/plugins/index.json",
        VITE_DOC_URL: "https://docs.canvas.best",
        VITE_ANALYTICS_GA4_ID: "",
        VITE_ANALYTICS_BAIDU_ID: "",
        npm_config_manage_package_manager_versions: "false",
    };
    run("pnpm", ["install", "--frozen-lockfile", "--reporter=append-only"], { cwd: web, env });
    run("pnpm", ["run", "typecheck"], { cwd: web, env });
    run("pnpm", ["run", "build"], { cwd: web, env });
    const dist = path.join(web, "dist");
    const indexPath = path.join(dist, "index.html");
    let html = fs.readFileSync(indexPath, "utf8");
    html = html.replace(/<script>\s*try\s*\{[\s\S]*?localStorage\.getItem\("infinite-canvas:theme_store"\)[\s\S]*?<\/script>\s*/i, "");
    if (html.includes("infinite-canvas:theme_store")) throw new Error("inline theme script still present in built index.html");
    fs.writeFileSync(indexPath, html, "utf8");
    const scan = scanDist(dist);
    if (!scan.ok) {
        for (const finding of scan.findings.slice(0, 30)) console.error(`  FAIL ${finding.file}:${finding.line} [${finding.rule}] ${finding.evidence}`);
        throw new Error(`verify:offline-assets failed with ${scan.findings.length} finding(s)`);
    }
    log(`offline asset scan passed (${scan.fileCount} files, ${scan.warnings.length} passive-link warning(s))`);

    fs.rmSync(OUT, { recursive: true, force: true });
    fs.mkdirSync(OUT, { recursive: true });
    fs.cpSync(dist, OUT_DIST, { recursive: true });
    const files = [];
    const walk = (dir, base = dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full, base);
            else if (entry.isFile()) {
                const data = fs.readFileSync(full);
                files.push({ path: path.relative(base, full).replaceAll("\\", "/"), size: data.length, sha256: sha256(data) });
            }
        }
    };
    walk(OUT_DIST);
    const distTreeSha256 = sha256(files.map((file) => `${file.path}:${file.sha256}`).join("\n"));
    const coreVersion = versionOverride || fs.readFileSync(path.join(VENDOR, "VERSION"), "utf8").trim();
    const manifest = {
        formatVersion: 1,
        coreVersion,
        upstreamCommit: sha,
        builtAt: new Date().toISOString(),
        bridgeApi: "1.0.0",
        contractPassed: false,
        distTreeSha256,
        files,
        buildInjections: [
            "localforage -> src/desktop/localforage.ts (adapter alias)",
            "src/main.tsx imports desktop-bootstrap first (localStorage memory shim + seeds)",
            "P-01(备选 PoC): adapter-side project diff commits; official canvasStorage keeps 400ms debounce + flush hook",
            "use-version-check.ts local-only override (no raw.githubusercontent fetch)",
            "use-prompt-source-scheduler.ts no-op override (online sources disabled by default)",
            "analytics.ts no-op override (no third-party analytics loaders in bundle)",
            "prompt-source-presets.ts: built-in remote prompt presets removed for offline default (empty local library)",
            "pnpm-workspace.yaml allowBuilds placeholder fixed to boolean only in isolated work copy",
            "dist/index.html inline theme script removed (CSP script-src 'self' blob:)",
            "model-script-editor.tsx: removed obsolete Modal styles.content key rejected by antd 6.6.5 types in pinned lockfile",
        ],
    };
    fs.writeFileSync(path.join(OUT, "core.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    fs.mkdirSync(path.join(DESKTOP_ROOT, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(DESKTOP_ROOT, "artifacts", "core-build-report.json"), `${JSON.stringify({ ...manifest, offlineScan: scan }, null, 2)}\n`, "utf8");
    log(`built ${OUT} with ${files.length} dist files; coreVersion=${coreVersion}; distTreeSha256=${distTreeSha256.slice(0, 16)}…`);
}

try {
    extractSnapshot();
    stageAndInject();
    build();
} catch (error) {
    console.error(`[build:core] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
}
