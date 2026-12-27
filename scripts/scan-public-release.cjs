#!/usr/bin/env node
/** Clean/secrets gate for the public clean release tree and payload zip. No secret values are written to the report. */
const fs = require("node:fs");
const path = require("node:path");
const DESKTOP = path.resolve(__dirname, "..");
const BETA = process.argv.includes("--beta");
const STAGE = BETA ? path.join(DESKTOP, "release-public-beta", "win-unpacked", "resources", "app", "public-staging-beta") : path.join(DESKTOP, "release-public", "win-unpacked", "resources", "app", "public-staging");
const TYPES = new Set([".txt", ".md", ".json", ".js", ".cjs", ".mjs", ".ts", ".tsx", ".html", ".css", ".yml", ".yaml", ".xml", ".svg", ".cmd", ".ps1"]);
const forbiddenName = /(^|[\\/])(seed|resources[\\/]seed|legacy-browser-config|data-v11|channels\.json|v11-bootstrap\.json|cookies|Login Data|Local State|projects|app-config\.enc\.json|\.work|artifacts)([\\/]|$)/i;
function walk(dir, out = []) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isSymbolicLink()) continue; if (e.isDirectory()) walk(p, out); else out.push(p); } return out; }
const files = walk(STAGE).map((p) => ({ abs: p, rel: path.relative(STAGE, p).replace(/\\/g, "/") }));
const forbiddenHits = files.filter((f) => forbiddenName.test(f.rel) && !/node_modules\/.*\/undici\/lib\/web\/cookies\//.test(f.rel)).map((f) => f.rel);
const secrets = []; try { const old = JSON.parse(fs.readFileSync(path.join(DESKTOP, "seed", "legacy-browser-config.json"), "utf8")).entries.ai_config_store.state.config; for (const ch of old.channels || []) if (typeof ch.apiKey === "string" && ch.apiKey.length >= 8) secrets.push(ch.apiKey); } catch { /* optional */ }
const needles = [...secrets, "G:\\imgstudio\\desktop", "C:\\Users\\Administrator", "LOCALAPPDATA%\\InfiniteCanvas\\data-v11"];
const secretHits = []; let textScanned = 0, bytesScanned = 0;
for (const f of files) {
    if (!TYPES.has(path.extname(f.abs).toLowerCase())) continue; const st = fs.statSync(f.abs); if (st.size > 8 * 1024 * 1024) continue;
    const text = fs.readFileSync(f.abs, "utf8"); textScanned += 1; bytesScanned += st.size;
    for (let i = 0; i < needles.length; i++) if (text.includes(needles[i])) secretHits.push({ file: f.rel, kind: i < secrets.length ? "old-api-key-or-credential-value" : "personal-path", match: i < secrets.length ? "(redacted)" : needles[i] });
}
// Payload ZIP central-directory entry names: scan for forbidden personal names without extracting.
const zip = BETA ? path.join(DESKTOP, "dist-release-beta", "InfiniteCanvas-0.5.0-beta.2-x64-payload.zip") : path.join(DESKTOP, "dist-release", "InfiniteCanvas-0.4.0-m3-x64-payload.zip"); const zb = fs.readFileSync(zip); let zipForbidden = 0; const zipNameSamples = [];
const text = zb.toString("latin1"); const re = /PK\x01\x02/g; let m; while ((m = re.exec(text))) { const nameLen = zb.readUInt16LE(m.index + 28); const name = zb.subarray(m.index + 46, m.index + 46 + nameLen).toString("utf8"); if (/seed\/|resources\/seed|legacy-browser-config|channels\.json|app-config\.enc|data-v11\/|projects\/|\.work\/|artifacts\//i.test(name)) { zipForbidden += 1; if (zipNameSamples.length < 5) zipNameSamples.push(name); } }
const report = { generatedAt: new Date().toISOString(), scannedRoot: path.relative(DESKTOP, STAGE), filesTotal: files.length, textFilesScanned: textScanned, textBytesScanned: bytesScanned, credentialValuesChecked: secrets.length, forbiddenPathHits: forbiddenHits, secretOrPersonalPathHits: secretHits, payloadZip: { name: path.basename(zip), bytes: zb.length, forbiddenEntryNames: zipForbidden, samples: zipNameSamples }, required: { hardenedRuntime: fs.existsSync(path.join(STAGE, "resources/core/cli/dist/index.js")) && JSON.parse(fs.readFileSync(path.join(STAGE, "resources/core/core.json"), "utf8")).runtime === "local-v11", updaterPnpm: fs.existsSync(path.join(STAGE, "resources/updater/node_modules/pnpm/bin/pnpm.cjs")), updaterModelScripts: fs.existsSync(path.join(STAGE, "resources/updater/scripts/v11-model-scripts.cjs")), updaterBeta2Patches: fs.existsSync(path.join(STAGE, "resources/updater/scripts/v11-beta2-patches.cjs")), relocationHelper: fs.existsSync(path.join(STAGE, "resources/updater/scripts/relocate-storage.cjs")), seedAbsent: !fs.existsSync(path.join(STAGE, "resources/seed")) && !fs.existsSync(path.join(STAGE, "seed")) }, passed: forbiddenHits.length === 0 && secretHits.length === 0 && zipForbidden === 0 };
fs.writeFileSync(path.join(DESKTOP, "artifacts", BETA ? "public-release-beta2-clean-scan.json" : "public-release-clean-scan.json"), JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify(report, null, 2)); process.exit(report.passed ? 0 : 1);
