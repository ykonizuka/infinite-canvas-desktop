#!/usr/bin/env node
/** Reproducible minimal desktop patches for the downloaded official v1.1.0 monorepo snapshot. */
const fs = require("node:fs");
const path = require("node:path");
const { applyM4Patches } = require("./v11-m4-patches.cjs");
const { applyBeta2Patches } = require("./v11-beta2-patches.cjs");

function replaceOnce(file, anchor, replacement, label) {
    const text = fs.readFileSync(file, "utf8");
    if (text.includes(replacement)) return;
    if (!text.includes(anchor)) throw new Error(`v1.1 patch anchor missing: ${label || path.basename(file)}`);
    fs.writeFileSync(file, text.replace(anchor, replacement), "utf8");
}

function applyV11Patches(sourceRoot, overrideDir) {
    const serverHttp = path.join(sourceRoot, "packages", "server", "src", "server", "http.ts");
    replaceOnce(serverHttp,
        'import { canvasToolError } from "@infinite-canvas/shared/canvas/tools/errors";\n',
        'import { canvasToolError } from "@infinite-canvas/shared/canvas/tools/errors";\nimport { timingSafeEqual } from "node:crypto";\n\nconst DESKTOP_TOKEN = process.env.INFINITE_CANVAS_DESKTOP_TOKEN || "";\nfunction desktopTokenMatches(supplied: string, expected: string) {\n    if (!supplied || !expected) return false;\n    const a = Buffer.from(supplied, "utf8"); const b = Buffer.from(expected, "utf8");\n    return a.length === b.length && timingSafeEqual(a, b);\n}\n',
        "server token helpers");
    replaceOnce(serverHttp,
        '    app.disable("x-powered-by");\n    app.use((req, res, next) => {\n        if (!["127.0.0.1", "localhost", "[::1]"].includes(req.hostname))',
        '    app.disable("x-powered-by");\n    app.use((req, res, next) => {\n        // Electron desktop hardening: per-launch token required for every route except /health when the desktop\n        // launcher provides INFINITE_CANVAS_DESKTOP_TOKEN. Standalone `serve` without a token keeps upstream behavior.\n        if (DESKTOP_TOKEN) {\n            const localPort = (req.socket as { localPort?: number }).localPort;\n            const host = String(req.headers.host || "");\n            const allowedHosts = new Set([`127.0.0.1:${localPort}`, `localhost:${localPort}`, `[::1]:${localPort}`]);\n            if (!allowedHosts.has(host)) return void res.status(403).json({ ok: false, error: "DESKTOP_HOST_FORBIDDEN" });\n            const origin = req.headers.origin;\n            if (origin && origin !== `http://${host}`) return void res.status(403).json({ ok: false, error: "DESKTOP_ORIGIN_FORBIDDEN" });\n            if (req.path !== "/health") {\n                const auth = String(req.headers.authorization || "");\n                const supplied = String(req.headers["x-desktop-token"] || "") || (auth.startsWith("Bearer ") ? auth.slice(7) : "");\n                if (!supplied) return void res.status(401).json({ ok: false, error: "DESKTOP_TOKEN_REQUIRED" });\n                if (!desktopTokenMatches(supplied, DESKTOP_TOKEN)) return void res.status(403).json({ ok: false, error: "DESKTOP_TOKEN_FORBIDDEN" });\n            }\n            res.setHeader("Cache-Control", "no-store");\n            res.setHeader("X-Content-Type-Options", "nosniff");\n            return next();\n        }\n        if (!["127.0.0.1", "localhost", "[::1]"].includes(req.hostname))',
        "server token middleware");
    const cli = path.join(sourceRoot, "apps", "cli", "src", "cli.ts");
    replaceOnce(cli, 'open: { type: "boolean" }, "skip-plugins": { type: "boolean" }, help:', 'open: { type: "boolean" }, "skip-plugins": { type: "boolean" }, "desktop-token": { type: "string" }, help:', "cli desktop-token option");
    replaceOnce(cli, '        if (values.help) {', '        if (typeof values["desktop-token"] === "string" && values["desktop-token"]) process.env.INFINITE_CANVAS_DESKTOP_TOKEN = values["desktop-token"];\n        if (values.help) {', "cli desktop-token activation");
    const serverStorage = path.join(sourceRoot, "packages", "server", "src", "server", "storage.ts");
    const assetRouteOriginal = '    app.get("/api/assets/:collection/:key", async (req, res) => {\n        const asset = await storage.openAsset(assetCollection(req.params.collection), req.params.key);\n        if (!asset) return void res.sendStatus(404);\n        await sendAsset(res, asset);\n    });';
    const assetRoutePatched = '    app.get("/api/assets/:collection/:key", async (req, res) => {\n        // Desktop Q-02/Q-03 compatibility: image previews may be missing for freshly generated or legacy video keys.\n        // Image: serve original as preview fallback. Video/audio: answer 204 for image-preview probes (not fake images);\n        // real playback still uses /api/assets/media/<key> and a missing media file remains 404.\n        const collection = assetCollection(req.params.collection), key = req.params.key;\n        const isMediaKey = key.startsWith("video:") || key.startsWith("audio:");\n        let asset = await storage.openAsset(collection, key);\n        if (!asset && isMediaKey && (collection === "previews" || collection === "images")) return void res.sendStatus(204);\n        if (!asset && collection === "previews") asset = await storage.openAsset("images", key);\n        if (!asset) return void res.sendStatus(404);\n        await sendAsset(res, asset);\n    });';
    const serverStorageText = fs.readFileSync(serverStorage, "utf8");
    if (!serverStorageText.includes(assetRoutePatched)) {
        if (serverStorageText.includes(assetRouteOriginal)) fs.writeFileSync(serverStorage, serverStorageText.replace(assetRouteOriginal, assetRoutePatched), "utf8");
        else if (serverStorageText.includes("Serve the original image as the preview fallback instead of returning 404")) {
            const start = serverStorageText.indexOf('    app.get("/api/assets/:collection/:key"'); const end = serverStorageText.indexOf("\n    });", start) + "\n    });".length;
            fs.writeFileSync(serverStorage, serverStorageText.slice(0, start) + assetRoutePatched + serverStorageText.slice(end), "utf8");
        } else throw new Error("v1.1 patch anchor missing: preview fallback to original image");
    }
    const hook = path.join(sourceRoot, "packages", "workbench", "src", "hooks", "use-version-check.ts");
    if (!fs.readFileSync(hook, "utf8").includes("Desktop offline baseline: do not auto-fetch")) {
        replaceOnce(hook,
            "    useEffect(() => {\n        const controller = new AbortController();\n        void checkLatestVersion(controller.signal);\n        return () => controller.abort();\n    }, [checkLatestVersion]);\n",
            "    // Desktop offline baseline: do not auto-fetch raw.githubusercontent.com on startup. Explicit update checks belong to the desktop updater.\n",
            "use-version-check auto fetch");
    }
    const presets = path.join(sourceRoot, "packages", "workbench", "src", "services", "api", "prompt-source-presets.ts");
    replaceOnce(presets, "        enabled: source?.enabled ?? true,", "        enabled: source?.enabled ?? false,", "prompt create default");
    replaceOnce(presets, "homepage, enabled: true, builtIn: true };", "homepage, enabled: false, builtIn: true };", "prompt registry default");
    const builtinNodes = path.join(sourceRoot, "packages", "workbench", "src", "components", "canvas", "nodes", "builtin-nodes.tsx");
    replaceOnce(builtinNodes, 'import { GroupContent } from "./group";\n', 'import { GroupContent } from "./group";\nimport { LegacyConfigContent } from "./legacy-config-node";\n', "legacy config import");
    replaceOnce(builtinNodes, "    registerNodeDefinitions(BUILTIN_DEFINITIONS);\n", '    registerNodeDefinitions(BUILTIN_DEFINITIONS);\n    // Desktop v1.1 compatibility: v0.20 projects contain read-only "config" nodes. Keep them visible instead of\n    // showing "missing plugin"; they are not executable generation controls in v1.1.\n    registerNodeDefinitions([{ type: "config", title: "旧版配置（只读）", description: "v0.20 旧版生成配置", icon: <FileText className={iconClass} />, Content: LegacyConfigContent, defaultSize: { width: 320, height: 220 }, defaultMetadata: {} } as CanvasNodeDefinition]);\n', "legacy config registration");
    fs.copyFileSync(path.join(overrideDir, "version-release-modal.tsx"), path.join(sourceRoot, "packages", "workbench", "src", "components", "layout", "version-release-modal.tsx"));
    fs.copyFileSync(path.join(overrideDir, "legacy-config-node.tsx"), path.join(sourceRoot, "packages", "workbench", "src", "components", "canvas", "nodes", "legacy-config-node.tsx"));
    applyM4Patches(sourceRoot, overrideDir, replaceOnce);
    applyBeta2Patches(sourceRoot, replaceOnce);
}
module.exports = { applyV11Patches };
