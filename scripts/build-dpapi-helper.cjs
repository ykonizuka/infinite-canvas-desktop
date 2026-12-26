#!/usr/bin/env node
/** Compile the tiny native DPAPI stdin/stdout helper at build time using Windows' built-in .NET Framework csc.exe. Runtime never invokes PowerShell. */
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const ROOT = path.resolve(__dirname, "..");
const candidates = ["C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe", "C:/Windows/Microsoft.NET/Framework/v4.0.30319/csc.exe"];
const csc = candidates.find((p) => fs.existsSync(p));
if (!csc) { console.error("csc.exe (.NET Framework 4.x) not found"); process.exit(2); }
const outDir = path.join(ROOT, "resources", "tools");
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, "dpapi-helper.exe");
const r = spawnSync(csc, ["/nologo", "/target:winexe", "/optimize+", "/r:System.Security.dll", `/out:${out}`, path.join(ROOT, "scripts", "dpapi-helper.cs")], { encoding: "utf8", windowsHide: true });
if (r.status !== 0 || !fs.existsSync(out)) { console.error("csc failed", r.stdout, r.stderr); process.exit(1); }
console.log(`[build-dpapi-helper] built ${out} (${fs.statSync(out).size} bytes)`);
