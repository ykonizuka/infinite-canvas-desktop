#!/usr/bin/env node
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const ROOT = path.resolve(__dirname, "..");
const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false", ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR || "https://npmmirror.com/mirrors/electron-builder-binaries/" };
delete env.ELECTRON_RUN_AS_NODE;
const builder = path.join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "electron-builder.CMD" : "electron-builder");
const r = spawnSync(builder, ["--win", "nsis", "--x64", "--config", "electron-builder.yml"], { cwd: ROOT, env, stdio: "inherit", shell: process.platform === "win32" });
if (r.status !== 0) process.exit(r.status || 1);
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const installer = path.join(ROOT, "release", `InfiniteCanvas-Setup-${pkg.version}-x64.exe`);
if (!fs.existsSync(installer)) { console.error("installer not produced"); process.exit(1); }
fs.mkdirSync(path.join(ROOT, "artifacts"), { recursive: true });
fs.copyFileSync(installer, path.join(ROOT, "artifacts", path.basename(installer)));
console.log(`[package-installer] copied ${installer} -> artifacts`);
