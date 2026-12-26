#!/usr/bin/env node
/** Read-only fixture scan: verifies supplied dummy secret lines do not occur as plaintext under a root. */
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
let root = null, fixture = null, out = null;
for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--root") root = args[++i];
    else if (args[i] === "--fixture") fixture = args[++i];
    else if (args[i] === "--out") out = args[++i];
    else { console.error("Usage: secret-scan --root <dir> --fixture <dummy-secrets.txt> [--out file]"); process.exit(2); }
}
if (!root || !fixture) { console.error("Missing --root or --fixture"); process.exit(2); }
const needles = fs.readFileSync(path.resolve(fixture), "utf8").split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length >= 8);
const hits = [];
function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        let bytes;
        try { bytes = fs.readFileSync(full); } catch { continue; }
        for (const needle of needles) if (bytes.includes(Buffer.from(needle, "utf8"))) hits.push({ needleIndex: needles.indexOf(needle), file: path.relative(root, full) });
    }
}
walk(path.resolve(root));
const result = { ok: hits.length === 0, root: path.resolve(root), needles: needles.length, hits };
console.log(JSON.stringify(result, null, 2));
if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(path.resolve(out), `${JSON.stringify(result, null, 2)}\n`); }
process.exit(result.ok ? 0 : 1);
