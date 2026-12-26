#!/usr/bin/env node
/** Encrypt the developer-only legacy seed with Windows DPAPI (CurrentUser) for packaging. Plaintext never leaves memory or goes into args/logs. */
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const ROOT = path.resolve(__dirname, "..");
const src = path.join(ROOT, "seed", "legacy-browser-config.json");
const outDir = path.join(ROOT, "resources", "seed");
const out = path.join(outDir, "legacy-browser-config.seed.enc");
if (!fs.existsSync(src)) { console.error("Missing seed/legacy-browser-config.json (developer-provided sensitive source)"); process.exit(2); }
const plainB64 = fs.readFileSync(src).toString("base64");
const script = "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $p=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($p))";
const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { input: plainB64, encoding: "utf8", windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 });
if (result.error || result.status !== 0 || !String(result.stdout || "").trim()) { console.error("DPAPI seed encryption failed", result.error?.message || `exit ${result.status}`); process.exit(1); }
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(out, `${JSON.stringify({ format: "infinite-canvas.desktop.seed.enc", formatVersion: 1, alg: "dpapi-CurrentUser", createdAt: new Date().toISOString(), ciphertext: String(result.stdout).trim() }, null, 2)}\n`, "utf8");
const raw = fs.readFileSync(out);
const seed = JSON.parse(fs.readFileSync(src, "utf8"));
const keys = seed.entries.ai_config_store.state.config.channels.map((c) => c.apiKey).filter((k) => typeof k === "string" && k.length > 0);
if (keys.some((k) => raw.includes(Buffer.from(k, "utf8")))) { console.error("plaintext key found in encrypted seed"); process.exit(1); }
console.log(`[encrypt-seed] wrote DPAPI ciphertext (${raw.length} bytes); no plaintext API keys present`);
