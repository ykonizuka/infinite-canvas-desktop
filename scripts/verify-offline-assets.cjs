#!/usr/bin/env node
/**
 * Build-time offline asset scan (initial M1a implementation, ADR-0001 B-03/AC-28 seed).
 * Flags executable/style/font/plugin manifests or known third-party loader hosts in the shipped dist.
 * Human-facing doc links (e.g. docs.canvas.best) are allowed because they are never loaded as resources;
 * runtime network-zero is verified separately by the M1a E2E harness (network request log).
 */
const fs = require("node:fs");
const path = require("node:path");

const FORBIDDEN_HOSTS = [
    "cdn.jsdelivr.net",
    "unpkg.com",
    "cdnjs.cloudflare.com",
    "fonts.googleapis.com",
    "fonts.gstatic.com",
    "googletagmanager.com",
    "google-analytics.com",
    "hm.baidu.com",
    "raw.githubusercontent.com",
    "registry.npmjs.org",
    "registry.npmmirror.com",
];

function walk(dir, base = dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, base, out);
        else if (entry.isFile()) out.push(path.relative(base, full).replaceAll("\\", "/"));
    }
    return out;
}

function lineOf(text, index) {
    return text.slice(0, index).split("\n").length;
}

function scanDist(distDir) {
    const root = path.resolve(distDir);
    const findings = [];
    const warnings = [];
    const files = walk(root).sort();
    const pushFinding = (file, rule, match, text, index) => {
        findings.push({ file, line: lineOf(text, index), rule, evidence: String(match).slice(0, 180).replace(/\s+/g, " ") });
    };

    for (const rel of files) {
        const full = path.join(root, rel);
        const ext = path.extname(rel).toLowerCase();
        if (![".html", ".htm", ".js", ".mjs", ".cjs", ".css", ".json", ".svg"].includes(ext)) continue;
        const text = fs.readFileSync(full, "utf8");
        if (ext === ".html" || ext === ".htm") {
            const tagRe = /<(script|link|img|source|video|audio|iframe|object|embed)\b[^>]*?\b(src|href|data)\s*=\s*["']([^"']+)["'][^>]*>/gi;
            let match;
            while ((match = tagRe.exec(text))) {
                const value = match[3].trim();
                if (/^(https?:)?\/\//i.test(value)) pushFinding(rel, "html-external-resource", match[0], text, match.index);
                else if (/^(javascript|data:text\/html|file):/i.test(value)) pushFinding(rel, "html-unsafe-resource-scheme", match[0], text, match.index);
                else if (!value.startsWith("/") && !value.startsWith("#") && !value.startsWith("data:")) {
                    const resolved = path.resolve(root, path.dirname(rel), value.split("?")[0]);
                    if (!fs.existsSync(resolved)) pushFinding(rel, "html-local-reference-missing", value, text, match.index);
                } else if (value.startsWith("/")) {
                    const resolved = path.resolve(root, value.split("?")[0].slice(1));
                    if (!fs.existsSync(resolved)) pushFinding(rel, "html-local-reference-missing", value, text, match.index);
                }
            }
            const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
            while ((match = scriptRe.exec(text))) {
                const attrs = match[1] || "";
                const content = (match[2] || "").trim();
                if (!/\bsrc\s*=/i.test(attrs) && content && !/type\s*=\s*["']application\/(ld\+)?json["']/i.test(attrs)) {
                    pushFinding(rel, "html-inline-script", match[0], text, match.index);
                }
            }
        }
        if (ext === ".css") {
            const re = /(?:url\(\s*["']?|@import\s+(?:url\(\s*)?["']?)(https?:)?\/\/[^"')\s]+/gi;
            let match;
            while ((match = re.exec(text))) pushFinding(rel, "css-external-resource", match[0], text, match.index);
        }
        if ([".js", ".mjs", ".cjs"].includes(ext)) {
            const loaderRe = [
                /\bfetch\s*\(\s*[`"'](?:https?:)?\/\//g,
                /new\s+EventSource\s*\(\s*[`"'](?:https?:)?\/\//g,
                /new\s+WebSocket\s*\(\s*[`"'](?:wss?:)?\/\//g,
                /\bimport\s*\(\s*[`"'](?:https?:)?\/\//g,
                /\bimportScripts\s*\(\s*[`"'](?:https?:)?\/\//g,
                /\.open\s*\(\s*[`"'][A-Z]+[`"']\s*,\s*[`"'](?:https?:)?\/\//g,
                /\baxios\.(?:get|post|put|request)\s*\(\s*[`"'](?:https?:)?\/\//g,
                /\.src\s*=\s*[`"'](?:https?:)?\/\//g,
            ];
            for (const re of loaderRe) {
                re.lastIndex = 0;
                let match;
                while ((match = re.exec(text))) pushFinding(rel, "js-direct-external-loader", match[0], text, match.index);
            }
            for (const host of FORBIDDEN_HOSTS) {
                let from = 0;
                while (true) {
                    const idx = text.indexOf(host, from);
                    if (idx === -1) break;
                    pushFinding(rel, `forbidden-host:${host}`, text.slice(Math.max(0, idx - 40), idx + host.length + 50), text, idx);
                    from = idx + host.length;
                }
            }
        }
        if (ext === ".json" && rel.startsWith("plugins/")) {
            // Local plugin manifests are allowed, but any plugin URL list containing remote locations is not part of the offline baseline.
            const re = /https?:\/\/[^"\s]+/g;
            let match;
            while ((match = re.exec(text))) pushFinding(rel, "plugin-manifest-external", match[0], text, match.index);
        }
        if (ext === ".svg") {
            const re = /(?:href|xlink:href)\s*=\s*["'](?:https?:)?\/\//gi;
            let match;
            while ((match = re.exec(text))) pushFinding(rel, "svg-external-resource", match[0], text, match.index);
        }
    }

    // Passive external links are not loaded by the app; record a bounded summary for reviewers.
    const passiveDocsHost = "docs.canvas.best";
    for (const rel of files) {
        const ext = path.extname(rel).toLowerCase();
        if (![".js", ".mjs", ".html"].includes(ext)) continue;
        const text = fs.readFileSync(path.join(root, rel), "utf8");
        if (text.includes(passiveDocsHost)) warnings.push({ rule: "passive-doc-link-constant", file: rel, note: "docs link is opened only by explicit user click via shell.openExternal" });
    }
    return { ok: findings.length === 0, distDir: root, fileCount: files.length, findings, warnings };
}

module.exports = { scanDist, FORBIDDEN_HOSTS };

if (require.main === module) {
    const args = process.argv.slice(2);
    let dist = path.join(__dirname, "..", "resources", "core", "dist");
    let jsonOut = null;
    let failOnExternal = false;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === "--dist") dist = args[++i];
        else if (arg.startsWith("--dist=")) dist = arg.slice("--dist=".length);
        else if (arg === "--json-out") jsonOut = args[++i];
        else if (arg === "--fail-on-external") failOnExternal = true;
        else {
            console.error(`Unknown argument: ${arg}`);
            process.exit(2);
        }
    }
    if (!fs.existsSync(dist)) {
        console.error(`verify:offline-assets: dist not found: ${dist}`);
        process.exit(2);
    }
    const result = scanDist(dist);
    console.log(`[verify:offline-assets] files=${result.fileCount} findings=${result.findings.length} warnings=${result.warnings.length} ok=${result.ok}`);
    for (const finding of result.findings.slice(0, 50)) console.log(`  FAIL ${finding.file}:${finding.line} [${finding.rule}] ${finding.evidence}`);
    for (const warning of result.warnings) console.log(`  WARN [${warning.rule}] ${warning.file}: ${warning.note}`);
    if (jsonOut) {
        fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
        fs.writeFileSync(path.resolve(jsonOut), `${JSON.stringify(result, null, 2)}\n`, "utf8");
    }
    if (failOnExternal && !result.ok) process.exit(1);
}
