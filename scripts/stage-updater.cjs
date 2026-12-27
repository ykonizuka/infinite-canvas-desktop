#!/usr/bin/env node
/** Stage the self-contained local rebuild toolchain used by main's update worker inside resources/updater. */
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, "resources", "updater");
fs.rmSync(OUT, { recursive: true, force: true });
for (const dir of ["scripts", "src/adapters", "node_modules"]) fs.mkdirSync(path.join(OUT, dir), { recursive: true });
for (const name of ["build-core.cjs", "build-v11-core.cjs", "v11-patches.cjs", "v11-m4-patches.cjs", "v11-beta2-patches.cjs", "v11-model-scripts.cjs", "relocate-storage.cjs", "verify-offline-assets.cjs", "update-core.cjs", "update-smoke.cjs", "update-smoke-v11.cjs", "migrate-v020-to-v11.cjs", "v11-mcp-bridge.cjs"]) fs.copyFileSync(path.join(ROOT, "scripts", name), path.join(OUT, "scripts", name));
fs.cpSync(path.join(ROOT, "src", "adapters"), path.join(OUT, "src", "adapters"), { recursive: true });
const pwSource = fs.realpathSync(path.join(ROOT, "node_modules", "playwright-core"));
fs.cpSync(pwSource, path.join(OUT, "node_modules", "playwright-core"), { recursive: true, dereference: true });
// Generated .bin shims contain absolute build-machine paths; public payloads must not embed them.
(function stripBin(dir) { if (!fs.existsSync(dir)) return; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) { if (e.name === ".bin") fs.rmSync(p, { recursive: true, force: true }); else stripBin(p); } } })(path.join(OUT, "node_modules", "playwright-core"));
// Bundle the JS CLI of pnpm so update rebuilds do not depend on a globally installed pnpm (worker runs it with Electron-as-node).
const pnpmSource = process.env.IC_PNPM_SOURCE || path.join(process.env.APPDATA || "", "npm", "node_modules", "pnpm");
if (!fs.existsSync(path.join(pnpmSource, "bin", "pnpm.cjs"))) throw new Error("pnpm package not found for bundling: " + pnpmSource);
fs.cpSync(pnpmSource, path.join(OUT, "node_modules", "pnpm"), { recursive: true, dereference: true });
// The bundled pnpm must be usable offline/without global package-manager switching. Disable its packageManager
// self-switch (it would try to download/execute pnpm@12.6; Electron-as-node has no pnpm.exe shim in the store).
const pnpmMjs = path.join(OUT, "node_modules", "pnpm", "dist", "pnpm.mjs");
if (fs.existsSync(pnpmMjs)) {
    const text = fs.readFileSync(pnpmMjs, "utf8");
    const marker = "bundled updater: never self-switch";
    const anchor = "function switchCliVersion(config2, context) {\n  const pm2 = context.wantedPackageManager;\n  if (pm2 == null || pm2.name !== \"pnpm\" || pm2.version == null)\n    return;";
    if (!text.includes(marker)) {
        if (!text.includes(anchor)) throw new Error("bundled pnpm self-switch anchor missing");
        fs.writeFileSync(pnpmMjs, text.replace(anchor, `function switchCliVersion(config2, context) {\n  return; // ${marker}; use the bundled pnpm CLI.`), "utf8");
    }
}
console.log(`[stage-updater] staged ${OUT}`);
