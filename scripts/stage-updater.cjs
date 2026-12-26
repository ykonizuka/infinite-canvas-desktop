#!/usr/bin/env node
/** Stage the self-contained local rebuild toolchain used by main's update worker inside resources/updater. */
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, "resources", "updater");
fs.rmSync(OUT, { recursive: true, force: true });
for (const dir of ["scripts", "src/adapters", "node_modules"]) fs.mkdirSync(path.join(OUT, dir), { recursive: true });
for (const name of ["build-core.cjs", "build-v11-core.cjs", "verify-offline-assets.cjs", "update-core.cjs", "update-smoke.cjs", "update-smoke-v11.cjs", "migrate-v020-to-v11.cjs", "v11-mcp-bridge.cjs"]) fs.copyFileSync(path.join(ROOT, "scripts", name), path.join(OUT, "scripts", name));
fs.cpSync(path.join(ROOT, "src", "adapters"), path.join(OUT, "src", "adapters"), { recursive: true });
const pwSource = fs.realpathSync(path.join(ROOT, "node_modules", "playwright-core"));
fs.cpSync(pwSource, path.join(OUT, "node_modules", "playwright-core"), { recursive: true, dereference: true });
console.log(`[stage-updater] staged ${OUT}`);
