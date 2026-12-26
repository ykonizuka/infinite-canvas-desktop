#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { verifyDataDirectory } = require("../dist/data/verify.js");
const args = process.argv.slice(2);
let dataRoot = null;
let out = null;
for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--data-root") dataRoot = args[++i];
    else if (args[i] === "--out") out = args[++i];
    else if (args[i].startsWith("--data-root=")) dataRoot = args[i].slice(12);
    else { console.error("Usage: verify:dataset --data-root <dir> [--out file]"); process.exit(2); }
}
if (!dataRoot) { console.error("Missing --data-root"); process.exit(2); }
const result = verifyDataDirectory(path.resolve(dataRoot));
const summary = { ok: result.ok, dataRoot: path.resolve(dataRoot), projects: result.projects, issues: result.issues, revisionFiles: result.revisionFiles, revisionBytes: result.revisionBytes, blobFiles: result.blobFiles, blobBytes: result.blobBytes, assetCount: result.assetCount };
console.log(JSON.stringify(summary, null, 2));
if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(path.resolve(out), `${JSON.stringify(summary, null, 2)}\n`); }
process.exit(result.ok ? 0 : 1);
