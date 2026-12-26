#!/usr/bin/env node
/**
 * Incrementally restore validated missing media into an existing v1.1 data root through the official local HTTP API.
 * Old v0.20 data is never read/written here. Only keys in the manifest (byte+dimension/duration validated, same-hash
 * duplicates collapsed) are restored; remaining unresolved keys stay honest placeholders.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const SERVER = arg("--server", "http://127.0.0.1:17804").replace(/\/+$/, "");
const MANIFEST = path.resolve(arg("--manifest", path.resolve(__dirname, "..", "artifacts", "v11-recovered-media-manifest.json")));
const REPORT = path.resolve(arg("--report", path.resolve(__dirname, "..", "artifacts", "v11-media-recovery-report.json")));
const TOKEN = process.env.INFINITE_CANVAS_DESKTOP_TOKEN || arg("--token", ""); const CLIENT = "recover-media-" + crypto.randomUUID();
const auth = TOKEN ? { "x-desktop-token": TOKEN } : {};
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
async function request(pathname, init = {}) { const r = await fetch(SERVER + pathname, { ...init, headers: { ...auth, ...(init.headers || {}) } }); const text = await r.text(); let body; try { body = text ? JSON.parse(text) : null; } catch { body = text.slice(0, 200); } return { ok: r.ok, status: r.status, body }; }
(async () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8")); const report = { startedAt: new Date().toISOString(), server: SERVER, manifestKeys: manifest.entries.length, assetsWritten: 0, previewsWritten: 0, projectsUpdated: 0, nodesRestored: 0, slotsRestored: 0, restoredKeys: [], missingAssetFiles: [], remaining: {}, errors: [] };
    const byKey = new Map();
    for (const e of manifest.entries) {
        if (!fs.existsSync(e.file)) { report.missingAssetFiles.push(e.key); continue; }
        const bytes = fs.readFileSync(e.file); if (sha256(bytes) !== e.sha256 || bytes.length !== e.bytes) { report.errors.push({ key: e.key, error: "source file changed since validation" }); continue; }
        const collection = e.kind === "image" ? "images" : "media";
        const up = await request(`/api/assets/${collection}/${encodeURIComponent(e.key)}`, { method: "PUT", headers: { "content-type": e.mime, "x-canvas-client-id": CLIENT }, body: bytes }); if (!up.ok) { report.errors.push({ key: e.key, error: "asset HTTP " + up.status }); continue; }
        report.assetsWritten += 1;
        if (e.kind === "image") { const pv = await request(`/api/assets/previews/${encodeURIComponent(e.key)}`, { method: "PUT", headers: { "content-type": e.mime, "x-canvas-client-id": CLIENT }, body: bytes }); if (!pv.ok) { report.errors.push({ key: e.key, error: "preview HTTP " + pv.status }); continue; } report.previewsWritten += 1; }
        byKey.set(e.key, e); report.restoredKeys.push(e.key);
    }
    const list = await request("/api/storage/projects"); if (!list.ok || !Array.isArray(list.body)) throw new Error("cannot list projects HTTP " + list.status);
    function restore(meta, entry, isSlot) {
        if (!meta || !meta.legacyUnresolvedStorageKey) return false; const e = byKey.get(meta.legacyUnresolvedStorageKey); if (!e) return false;
        meta.storageKey = meta.legacyUnresolvedStorageKey; delete meta.legacyUnresolvedStorageKey;
        if (meta.content === "" && e.kind !== "image") delete meta.legacyUnresolvedContentKind;
        if (typeof e.mime === "string") meta.mimeType = meta.mimeType || e.mime;
        if (typeof meta.bytes !== "number" || !meta.bytes) meta.bytes = e.bytes;
        if (typeof meta.naturalWidth !== "number") meta.naturalWidth = e.w; if (typeof meta.naturalHeight !== "number") meta.naturalHeight = e.h;
        if (meta.status === "idle" && e.kind === "image") meta.status = "success";
        if (isSlot) report.slotsRestored += 1; else report.nodesRestored += 1;
        return true;
    }
    for (const rec of list.body) {
        const p = rec?.value; if (!p || !Array.isArray(p.nodes)) continue; let changed = false;
        for (const node of p.nodes) {
            const m = node.metadata; if (!m) continue;
            if (restore(m, byKey.get(m.legacyUnresolvedStorageKey), false)) changed = true;
            if (Array.isArray(m.images)) for (const slot of m.images) if (restore(slot, byKey.get(slot.legacyUnresolvedStorageKey), true)) changed = true;
        }
        if (changed) {
            const put = await request(`/api/storage/projects/${encodeURIComponent(rec.key)}`, { method: "PUT", headers: { "content-type": "application/json", "x-canvas-client-id": CLIENT }, body: JSON.stringify({ value: p, clientId: CLIENT }) });
            if (!put.ok) report.errors.push({ projectId: rec.key, error: "project PUT HTTP " + put.status }); else report.projectsUpdated += 1;
        }
    }
    const after = await request("/api/storage/projects"); let unresolvedSlots = 0, unresolvedNodes = 0; const remainingKeys = new Set();
    for (const rec of (after.body || [])) for (const n of rec?.value?.nodes || []) { const m = n.metadata || {}; if (m.legacyUnresolvedStorageKey) { unresolvedNodes += 1; remainingKeys.add(m.legacyUnresolvedStorageKey); } for (const slot of m.images || []) if (slot.legacyUnresolvedStorageKey) { unresolvedSlots += 1; remainingKeys.add(slot.legacyUnresolvedStorageKey); } }
    report.remaining = { unresolvedNodes, unresolvedSlots, unresolvedUniqueKeys: remainingKeys.size };
    report.ok = report.errors.length === 0 && report.restoredKeys.length === manifest.entries.length;
    report.finishedAt = new Date().toISOString(); fs.writeFileSync(REPORT, JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify(report, null, 2)); process.exit(report.ok ? 0 : 1);
})().catch((e) => { console.error(String(e.stack || e).slice(0, 500)); process.exit(1); });
