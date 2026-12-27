#!/usr/bin/env node
/** Build the 0.5.0-beta.2 clean public beta assets without touching the 0.4.0-m3 stable release or formal installation. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync, execSync } = require("node:child_process");
const ROOT = path.resolve(__dirname, "..");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
if (VERSION !== "0.5.0-beta.2") throw new Error("beta release script expects 0.5.0-beta.2, got " + VERSION);
const RUNTIME = path.join(ROOT, ".work", "v11-beta2-build", "core");
const STAGE = path.join(ROOT, "public-staging-beta"); const OUT = path.join(ROOT, "dist-release-beta"); const RELEASE_DIR = path.join(ROOT, "release-public-beta");
const ARCHIVE = `InfiniteCanvas-${VERSION}-x64-payload.zip`; const INSTALLER = `InfiniteCanvas-Setup-Online-${VERSION}.exe`;
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function run(cmd, args, opts = {}) { const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: opts.stdio || "pipe", windowsHide: true, ...opts }); if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status}): ${String(r.stderr || r.stdout || r.error || "").slice(-1600)}`); return r; }
function stage() {
    fs.rmSync(STAGE, { recursive: true, force: true }); fs.mkdirSync(path.join(STAGE, "resources"), { recursive: true });
    fs.cpSync(path.join(ROOT, "dist"), path.join(STAGE, "dist"), { recursive: true });
    if (!fs.existsSync(path.join(RUNTIME, "core.json")) || !fs.existsSync(path.join(RUNTIME, "cli", "dist", "index.js"))) throw new Error("M4 hardened runtime missing");
    fs.cpSync(RUNTIME, path.join(STAGE, "resources", "core"), { recursive: true });
    fs.cpSync(path.join(ROOT, "resources", "updater"), path.join(STAGE, "resources", "updater"), { recursive: true });
    fs.mkdirSync(path.join(STAGE, "resources", "tools"), { recursive: true }); fs.copyFileSync(path.join(ROOT, "resources", "tools", "dpapi-helper.exe"), path.join(STAGE, "resources", "tools", "dpapi-helper.exe"));
    const commit = (() => { try { return execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim(); } catch { return "unknown"; } })();
    const runtimeBundleSha = sha256(path.join(RUNTIME, "cli", "dist", "index.js"));
    fs.writeFileSync(path.join(STAGE, "README-PUBLIC.txt"), [
        `Infinite Canvas Desktop ${VERSION} — public clean BETA build (prerelease)`, "",
        `Source commit at build time: ${commit}`,
        `Bundled hardened v1.1.0 runtime bundle SHA-256: ${runtimeBundleSha} (core/cli/dist/index.js)`,
        "Bundled prebuilt v1.1.0 local runtime: resources/core (runtime local-v11; no npm/pnpm/network build needed on fresh install).",
        "No seed/, resources/seed, channels, personal encrypted config, old project data, logs, cookies or profiles are included.",
        "This beta adds unlimited adaptive HappyWan polling with transient query retry, desktop-only storage relocation, manual channel model entry and the Beta default port 17396.",
        "Install with the tiny online installer, or extract the payload zip and run InfiniteCanvas.exe. To keep stable data separate, launch with --root <your beta data directory>.",
        "Third-party licenses: LICENSE.electron.txt and LICENSES.chromium.html beside the executable.", "",
    ].join("\r\n"), "utf8");
}
function build() {
    fs.rmSync(RELEASE_DIR, { recursive: true, force: true });
    const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false", ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR || "https://npmmirror.com/mirrors/electron-builder-binaries/" }; delete env.ELECTRON_RUN_AS_NODE;
    const builder = path.join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "electron-builder.CMD" : "electron-builder");
    run(builder, ["--win", "dir", "--x64", "--config", "electron-builder-public-beta.yml"], { env, shell: process.platform === "win32", stdio: "inherit" });
}
function packageAll() {
    const unpacked = path.join(RELEASE_DIR, "win-unpacked");
    const check = ["InfiniteCanvas.exe", "resources/app/public-staging-beta/dist/main/main.js", "resources/app/public-staging-beta/dist/main/root-location.js", "resources/app/public-staging-beta/dist/preload/v11-preload.js", "resources/app/public-staging-beta/resources/core/core.json", "resources/app/public-staging-beta/resources/core/cli/dist/index.js", "resources/app/public-staging-beta/resources/updater/scripts/relocate-storage.cjs", "resources/app/public-staging-beta/resources/updater/node_modules/pnpm/bin/pnpm.cjs", "resources/app/public-staging-beta/resources/updater/node_modules/playwright-core/package.json"];
    for (const f of check) if (!fs.existsSync(path.join(unpacked, f))) throw new Error("public beta payload missing " + f);
    for (const f of ["resources/app/public-staging-beta/resources/seed", "resources/app/public-staging-beta/seed", "resources/app/public-staging-beta/resources/services"]) if (fs.existsSync(path.join(unpacked, f))) throw new Error("personal/legacy resource leaked: " + f);
    fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
    const zip = path.join(OUT, ARCHIVE);
    run("powershell", ["-NoProfile", "-Command", `Compress-Archive -Path '${unpacked.replace(/'/g, "''")}\\*' -DestinationPath '${zip.replace(/'/g, "''")}' -CompressionLevel Optimal -Force`], { timeout: 600000 });
    const payloadSha = sha256(zip);
    const installerCs = fs.readFileSync(path.join(ROOT, "scripts", "online-installer", "InfiniteCanvasOnlineInstaller.cs"), "utf8").replaceAll("__IC_VERSION__", VERSION).replaceAll("__IC_PRODUCT_LABEL__", "无限画布 Beta").replaceAll("__IC_UNINSTALL_KEY__", "InfiniteCanvasBeta").replace("__PAYLOAD_SHA256__", payloadSha);
    const tempCs = path.join(ROOT, ".work", "online-installer-build-beta.cs"); fs.writeFileSync(tempCs, installerCs, "utf8");
    const csc = ["C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe", "C:/Windows/Microsoft.NET/Framework/v4.0.30319/csc.exe"].find((p) => fs.existsSync(p)); if (!csc) throw new Error("csc not found");
    run(csc, ["/nologo", "/target:winexe", "/optimize+", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", "/r:System.Core.dll", "/r:System.IO.Compression.dll", "/r:System.IO.Compression.FileSystem.dll", `/out:${path.join(OUT, INSTALLER)}`, tempCs]);
    const runtimeZip = path.join(OUT, "InfiniteCanvas-v1.1.0-runtime-x64.zip");
    run("powershell", ["-NoProfile", "-Command", `Compress-Archive -Path '${RUNTIME.replace(/'/g, "''")}\\*' -DestinationPath '${runtimeZip.replace(/'/g, "''")}' -CompressionLevel Optimal -Force`], { timeout: 300000 });
    const base = `https://github.com/ykonizuka/infinite-canvas-desktop/releases/download/v${VERSION}/`;
    const assets = [{ name: INSTALLER, role: "tiny online installer for 0.5.0-beta.1 (downloads beta payload, SHA-256 verifies, extracts, shortcuts)", url: base + INSTALLER }, { name: ARCHIVE, role: "public clean beta payload (Electron + hardened v1.1 Q-02/Q-03 runtime + M4 updater/relocation helper + HappyWan script; no personal data)", url: base + ARCHIVE }, { name: path.basename(runtimeZip), role: "optional prebuilt hardened v1.1 Q-02/Q-03 runtime archive", url: base + path.basename(runtimeZip) }].map((a) => { const file = path.join(OUT, a.name); return { ...a, path: `dist-release-beta/${a.name}`, bytes: fs.statSync(file).size, sha256: sha256(file) }; });
    const commit = (() => { try { return execSync("git rev-parse HEAD", { cwd: ROOT, encoding: "utf8" }).trim(); } catch { return "unknown"; } })();
    const manifest = { version: VERSION, releaseTag: `v${VERSION}`, prerelease: true, repository: "ykonizuka/infinite-canvas-desktop", sourceCommit: commit, runtimeBundle: { path: "core/cli/dist/index.js", bytes: fs.statSync(path.join(RUNTIME, "cli", "dist", "index.js")).size, sha256: sha256(path.join(RUNTIME, "cli", "dist", "index.js")) }, defaultInstallerDownloadUrl: base + ARCHIVE, assets, publicPayloadChecks: { personalSeedIncluded: false, oldV020CoreIncluded: false, oldCanvasAgentOrProxyIncluded: false, bundledHardenedV11CoreVersion: "v1.1.0", runtimeInstallMode: "resources/core bundled; fresh empty root starts v1.1 UI offline without npm/pnpm", stableReleaseUntouched: "dist-release/ and 0.4.0-m3 remain intact; formal 0.4.0-m3 install/root/port untouched" }, generatedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(OUT, "release-manifest-0.5.0-beta.2.json"), JSON.stringify(manifest, null, 2) + "\n"); console.log(JSON.stringify(manifest, null, 2));
}
stage(); build(); packageAll();
