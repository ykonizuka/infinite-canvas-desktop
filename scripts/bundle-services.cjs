#!/usr/bin/env node
/** Bundle pinned canvas-agent 0.6.0 (+P-06 dist hotfixes on the bundled copy) and canvas-proxy 0.1.0 into desktop resources. */
const fs = require("node:fs");
const path = require("node:path");
const DESKTOP = path.resolve(__dirname, "..");
const OUT = path.join(DESKTOP, "resources", "services");
const AGENT_SRC = "G:/imgstudio/tools/canvas-agent";
const PROXY_SRC = "G:/imgstudio/_ic_repo/canvas-proxy";
const agentOut = path.join(OUT, "canvas-agent");
const proxyOut = path.join(OUT, "canvas-proxy");
fs.mkdirSync(OUT, { recursive: true });
if (!fs.existsSync(path.join(agentOut, "node_modules", "@basketikun", "canvas-agent", "dist", "config.js"))) {
    fs.rmSync(agentOut, { recursive: true, force: true });
    fs.mkdirSync(agentOut, { recursive: true });
    fs.copyFileSync(path.join(AGENT_SRC, "package.json"), path.join(agentOut, "package.json"));
    fs.cpSync(path.join(AGENT_SRC, "node_modules"), path.join(agentOut, "node_modules"), { recursive: true, force: false });
}
const pkgDir = path.join(agentOut, "node_modules", "@basketikun", "canvas-agent");
function patch(rel, replacements) {
    const file = path.join(pkgDir, rel);
    let text = fs.readFileSync(file, "utf8");
    for (const [from, to] of replacements) {
        if (!text.includes(from)) throw new Error(`P-06 anchor missing in ${rel}: ${from.slice(0, 40)}`);
        text = text.split(from).join(to);
    }
    fs.writeFileSync(file, text, "utf8");
}
patch("dist/config.js", [[
    'export const CONFIG_DIR = path.join(os.homedir(), ".infinite-canvas");',
    'export const CONFIG_DIR = process.env.INFINITE_CANVAS_HOME ? path.resolve(process.env.INFINITE_CANVAS_HOME) : path.join(os.homedir(), ".infinite-canvas");',
]]);
// P-06 security additions found in CTO review R1: no token echo in logs, no automatic npm registry version checks.
for (const rel of ["dist/server/http.js", "dist/http-server.js"]) {
    const file = path.join(pkgDir, rel);
    if (!fs.existsSync(file)) continue;
    let text = fs.readFileSync(file, "utf8");
    text = text.replace(/^[ \t]*console\.log\(`Connect token: \$\{config\.token\}`\);[ \t]*\r?\n?/gm, "");
    text = text.replace(/^[ \t]*checkVersions\(\);[ \t]*\r?\n?/gm, "");
    fs.writeFileSync(file, text, "utf8");
}
fs.rmSync(proxyOut, { recursive: true, force: true });
fs.mkdirSync(proxyOut, { recursive: true });
for (const name of ["index.js", "package.json", "README.md"]) {
    if (fs.existsSync(path.join(PROXY_SRC, name))) fs.copyFileSync(path.join(PROXY_SRC, name), path.join(proxyOut, name));
}
const files = [];
(function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (/dist\/(config|index|http-server|server\/http)\.js$|^canvas-proxy\/index\.js$|^canvas-proxy\/package\.json$/.test(path.relative(OUT, p).replaceAll("\\", "/"))) files.push({ path: path.relative(OUT, p).replaceAll("\\", "/"), bytes: fs.statSync(p).size }); } })(OUT);
fs.mkdirSync(path.join(DESKTOP, "artifacts"), { recursive: true });
fs.writeFileSync(path.join(DESKTOP, "artifacts", "services-bundle.json"), JSON.stringify({ agent: { version: "0.6.0", patched: ["P-06 config root", "P-06 token output removed", "P-06 npm version check disabled"] }, proxy: "0.1.0 local patch", keyFiles: files }, null, 2));
console.log(`[bundle-services] canvas-agent and canvas-proxy staged at ${OUT}`);
