#!/usr/bin/env node
/**
 * Build the clean public release variant:
 *  - public-staging/ contains ONLY dist + hardened v1.1 runtime (as resources/core) + updater + dpapi helper.
 *    No seed/, resources/seed, personal encrypted config, old data, logs, cookies or absolute local paths.
 *  - electron-builder packages it into release-public/win-unpacked (version 0.4.0-m3).
 *  - payload zip + tiny C# online installer are written to dist-release/ with a machine-readable manifest.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const ROOT = path.resolve(__dirname, "..");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
if (VERSION !== "0.4.0-m3") throw new Error("public release script expects version 0.4.0-m3, got " + VERSION);
const RUNTIME = path.join(ROOT, ".work", "v11-m3-build", "core");
const STAGE = path.join(ROOT, "public-staging");
const OUT = path.join(ROOT, "dist-release");
const ARCHIVE = `InfiniteCanvas-${VERSION}-x64-payload.zip`;
const INSTALLER = `InfiniteCanvas-Setup-Online-${VERSION}.exe`;
const OFFLINE = `InfiniteCanvas-Setup-Offline-${VERSION}-x64.exe`;
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function run(cmd, args, opts = {}) { const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: opts.stdio || "pipe", windowsHide: true, ...opts }); if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status}): ${String(r.stderr || r.stdout || r.error || "").slice(-1200)}`); return r; }
function stage() {
    fs.rmSync(STAGE, { recursive: true, force: true }); fs.mkdirSync(path.join(STAGE, "resources"), { recursive: true });
    fs.cpSync(path.join(ROOT, "dist"), path.join(STAGE, "dist"), { recursive: true });
    if (!fs.existsSync(path.join(RUNTIME, "core.json")) || !fs.existsSync(path.join(RUNTIME, "cli", "dist", "index.js"))) throw new Error("hardened v1.1 runtime is missing; build v11-m3-build/core first");
    fs.cpSync(RUNTIME, path.join(STAGE, "resources", "core"), { recursive: true });
    fs.cpSync(path.join(ROOT, "resources", "updater"), path.join(STAGE, "resources", "updater"), { recursive: true });
    fs.mkdirSync(path.join(STAGE, "resources", "tools"), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "resources", "tools", "dpapi-helper.exe"), path.join(STAGE, "resources", "tools", "dpapi-helper.exe"));
    const commit = (() => { try { return require("node:child_process").execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim(); } catch { return "unknown"; } })();
    const runtimeBundleSha = sha256(path.join(RUNTIME, "cli", "dist", "index.js"));
    fs.writeFileSync(path.join(STAGE, "README-PUBLIC.txt"), [
        `Infinite Canvas Desktop ${VERSION} (public clean build)`, "",
        `Source commit: ${commit}`,
        `Bundled hardened v1.1.0 runtime bundle SHA-256: ${runtimeBundleSha} (core/cli/dist/index.js)`,
        "Bundled prebuilt v1.1.0 local runtime: resources/core (runtime: local-v11, no npm/pnpm required for fresh install).",
        "No seed/, resources/seed, channels, personal encrypted config, old project data, logs, cookies or profiles are included.", "",
        "Install with the tiny online installer (downloads the payload from the GitHub Release), run the full offline NSIS installer,",
        "or extract the payload zip and run InfiniteCanvas.exe. Third-party licenses: LICENSE.electron.txt and LICENSES.chromium.html beside the executable.",
        "Public release assets are generated under dist-release/.", "",
    ].join("\r\n"), "utf8");
}
function build() {
    fs.rmSync(path.join(ROOT, "release-public"), { recursive: true, force: true });
    const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false", ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR || "https://npmmirror.com/mirrors/electron-builder-binaries/" }; delete env.ELECTRON_RUN_AS_NODE;
    const builder = path.join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "electron-builder.CMD" : "electron-builder");
    run(builder, ["--win", "--x64", "--config", "electron-builder-public.yml"], { env, shell: process.platform === "win32", stdio: "inherit" });
}
function packageAll() {
    const unpacked = path.join(ROOT, "release-public", "win-unpacked");
    const check = ["InfiniteCanvas.exe", "resources/app/public-staging/dist/main/main.js", "resources/app/public-staging/dist/preload/v11-preload.js", "resources/app/public-staging/resources/core/core.json", "resources/app/public-staging/resources/core/cli/dist/index.js", "resources/app/public-staging/resources/core/cli/dist/ui/index.html", "resources/app/public-staging/resources/updater/scripts/update-core.cjs", "resources/app/public-staging/resources/updater/node_modules/pnpm/bin/pnpm.cjs", "resources/app/public-staging/resources/updater/node_modules/playwright-core/package.json"];
    for (const f of check) if (!fs.existsSync(path.join(unpacked, f))) throw new Error("public payload missing " + f);
    // Forbidden personal/development files must never exist in the public payload.
    const forbidden = ["resources/app/public-staging/resources/seed", "resources/app/public-staging/seed", "resources/app/public-staging/resources/services"];
    for (const f of forbidden) if (fs.existsSync(path.join(unpacked, f))) throw new Error("personal/legacy resource leaked into public payload: " + f);
    fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
    const zip = path.join(OUT, ARCHIVE);
    run("powershell", ["-NoProfile", "-Command", `Compress-Archive -Path '${unpacked.replace(/'/g, "''")}\\*' -DestinationPath '${zip.replace(/'/g, "''")}' -CompressionLevel Optimal -Force`], { timeout: 600000 });
    const payloadSha = sha256(zip);
    const offlineSource = path.join(ROOT, "release-public", OFFLINE);
    if (!fs.existsSync(offlineSource)) throw new Error("offline public NSIS installer missing: " + OFFLINE);
    fs.copyFileSync(offlineSource, path.join(OUT, OFFLINE));
    const installerCs = fs.readFileSync(path.join(ROOT, "scripts", "online-installer", "InfiniteCanvasOnlineInstaller.cs"), "utf8").replaceAll("__IC_VERSION__", VERSION).replaceAll("__IC_PRODUCT_LABEL__", "无限画布").replaceAll("__IC_UNINSTALL_KEY__", "InfiniteCanvasDesktop").replace("__PAYLOAD_SHA256__", payloadSha);
    const tempCs = path.join(ROOT, ".work", "online-installer-build.cs"); fs.writeFileSync(tempCs, installerCs, "utf8");
    const csc = ["C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe", "C:/Windows/Microsoft.NET/Framework/v4.0.30319/csc.exe"].find((p) => fs.existsSync(p)); if (!csc) throw new Error("csc.exe not found");
    const installerPath = path.join(OUT, INSTALLER);
    run(csc, ["/nologo", "/target:winexe", "/optimize+", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", "/r:System.Core.dll", "/r:System.IO.Compression.dll", "/r:System.IO.Compression.FileSystem.dll", `/out:${installerPath}`, tempCs]);
    // Optional self-contained runtime asset for reference/cache pre-seeding; not required for installation.
    const runtimeZip = path.join(OUT, "InfiniteCanvas-v1.1.0-runtime-x64.zip");
    run("powershell", ["-NoProfile", "-Command", `Compress-Archive -Path '${RUNTIME.replace(/'/g, "''")}\\*' -DestinationPath '${runtimeZip.replace(/'/g, "''")}' -CompressionLevel Optimal -Force`], { timeout: 300000 });
    const base = `https://github.com/ykonizuka/infinite-canvas-desktop/releases/download/v${VERSION}/`;
    const assets = [{ name: INSTALLER, role: "tiny online installer (downloads payload, SHA-256 verifies, extracts, shortcuts)", url: base + INSTALLER }, { name: ARCHIVE, role: "public clean app payload (Electron + prebuilt hardened v1.1 Q-02/Q-03 runtime + updater; no personal data)", url: base + ARCHIVE }, { name: OFFLINE, role: "complete offline NSIS installer of the public clean variant (no personal data)", url: base + OFFLINE }, { name: path.basename(runtimeZip), role: "optional prebuilt hardened v1.1 Q-02/Q-03 runtime archive", url: base + path.basename(runtimeZip) }].map((a) => { const file = path.join(OUT, a.name); return { ...a, path: `dist-release/${a.name}`, bytes: fs.statSync(file).size, sha256: sha256(file) }; });
    const commit = (() => { try { return require("node:child_process").execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim(); } catch { return "unknown"; } })();
    const manifest = { version: VERSION, releaseTag: `v${VERSION}`, repository: "ykonizuka/infinite-canvas-desktop", sourceCommit: commit, runtimeBundle: { path: "core/cli/dist/index.js", bytes: fs.statSync(path.join(RUNTIME, "cli", "dist", "index.js")).size, sha256: sha256(path.join(RUNTIME, "cli", "dist", "index.js")) }, updaterV11PatchesSha256: sha256(path.join(STAGE, "resources", "updater", "scripts", "v11-patches.cjs")), defaultInstallerDownloadUrl: base + ARCHIVE, assets, publicPayloadChecks: { forbiddenPathsChecked: forbidden, personalSeedIncluded: false, oldV020CoreIncluded: false, oldCanvasAgentOrProxyIncluded: false, bundledHardenedV11CoreVersion: "v1.1.0", bundledRuntimeManifest: JSON.parse(fs.readFileSync(path.join(RUNTIME, "core.json"), "utf8")), runtimeInstallMode: "resources/core is bundled (runtime local-v11); fresh install launches v1.1 with an empty workspace, no network build needed" }, generatedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(OUT, "release-manifest-0.4.0-m3.json"), JSON.stringify(manifest, null, 2) + "\n");
    console.log(JSON.stringify(manifest, null, 2));
}
stage(); build(); packageAll();
