#!/usr/bin/env node
/**
 * M2→v1.1 local migration. Old v0.20 data is read-only. Writes through the official v1.1 local HTTP API:
 * PUT /api/storage/projects|preferences, PUT /api/assets/images|media, PUT /api/channels.
 * Also emits a non-secret localStorage seed for v1.1 UI preferences/prompt sources (prompt auto-refresh disabled).
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { buildChannelBindings } = require("./v11-model-scripts.cjs");
const DESKTOP = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
function arg(name, fallback) { const i = args.indexOf(name); if (i >= 0) return args[i + 1]; const eq = args.find((a) => a.startsWith(name + "=")); return eq ? eq.slice(name.length + 1) : fallback; }
const SERVER = arg("--server", "http://127.0.0.1:17891").replace(/\/+$/, "");
const OLD_ROOT = path.resolve(arg("--old-root", path.join(process.env.LOCALAPPDATA || "", "InfiniteCanvas")));
const OLD_DATA = path.resolve(arg("--old-data", path.join(OLD_ROOT, "data")));
const REPORT_PATH = path.resolve(arg("--report", path.join(DESKTOP, "artifacts", "v11-migration-report.json")));
const LOCALSTORAGE_OUT = path.resolve(arg("--localstorage-out", path.join(DESKTOP, ".work", "v11-browser-seed.json")));
const DPAPI_HELPER = path.resolve(arg("--dpapi-helper", path.join(DESKTOP, "resources", "tools", "dpapi-helper.exe")));
const SEED_FILE = arg("--seed-file", path.join(DESKTOP, "seed", "legacy-browser-config.json"));
const CLIENT = "migrate-v020-" + crypto.randomUUID();
const DESKTOP_TOKEN = process.env.INFINITE_CANVAS_DESKTOP_TOKEN || "";
const TOKEN_HEADERS = DESKTOP_TOKEN ? { "x-desktop-token": DESKTOP_TOKEN } : {};
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const report = { startedAt: new Date().toISOString(), server: SERVER, oldData: OLD_DATA, oldDataReadOnly: true, projects: [], assets: { originalsImported: 0, previewsImported: 0, originalsVerified: 0, fallbackInlineImages: 0, fallbackNewKeys: 0, unresolvedNodeResourcesNeutralized: 0, originalMissing: [], errors: [] }, config: {}, prompts: {}, issues: [], counts: {} };
function jsonBody(b64) { try { return JSON.parse(Buffer.from(b64 || "", "base64").toString("utf8")); } catch { return null; } }
async function api(pathname, init = {}) { const res = await fetch(SERVER + pathname, { ...init, headers: { ...TOKEN_HEADERS, ...(init.headers || {}) } }); const text = await res.text(); let body; try { body = text ? JSON.parse(text) : null; } catch { body = text.slice(0, 300); } return { status: res.status, ok: res.ok, body }; }
async function putJson(pathname, value) { return api(pathname, { method: "PUT", headers: { "content-type": "application/json", "x-canvas-client-id": CLIENT }, body: JSON.stringify({ value, clientId: CLIENT }) }); }
function validStatus(s) { return ["idle", "success", "loading", "error"].includes(s) ? s : "idle"; }
function finite(n, fallback = 0) { return typeof n === "number" && Number.isFinite(n) ? n : fallback; }
function refKind(key, mimeByKey) { if (key.startsWith("image:")) return "image"; if (key.startsWith("video:")) return "video"; if (key.startsWith("audio:")) return "audio"; const mime = mimeByKey.get(key) || ""; if (mime.startsWith("video/")) return "video"; if (mime.startsWith("audio/")) return "audio"; return "image"; }
function convertRef(ref, mimeByKey) {
    if (typeof ref === "string") {
        if (/^(https?:|data:|blob:)/.test(ref)) { const mime = ref.startsWith("data:") ? ref.slice(5, ref.indexOf(";")) : ""; const kind = mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "audio" : /\.(mp4|webm|mov|mkv)(\?|$)/i.test(ref) ? "video" : /\.(mp3|wav|ogg|m4a)(\?|$)/i.test(ref) ? "audio" : "image"; return { kind, url: ref }; }
        return { kind: refKind(ref, mimeByKey), storageKey: ref };
    }
    if (ref && typeof ref === "object") {
        if (typeof ref.storageKey === "string" && ref.storageKey) return { kind: ["image", "video", "audio"].includes(ref.kind) ? ref.kind : refKind(ref.storageKey, mimeByKey), storageKey: ref.storageKey };
        if (typeof ref.url === "string" && ref.url) return { kind: ["image", "video", "audio"].includes(ref.kind) ? ref.kind : refKind(ref.url, mimeByKey), url: ref.url };
    }
    return null;
}
function convertNode(node, projectId, mimeByKey) {
    const m = structuredClone(node.metadata || {});
    if (m.status !== undefined) m.status = validStatus(m.status);
    if (Array.isArray(m.references)) m.references = m.references.map((r) => convertRef(r, mimeByKey)).filter(Boolean);
    if (Array.isArray(m.images)) {
        m.images = m.images.map((im, index) => ({
            id: typeof im?.id === "string" && im.id ? im.id : `${node.id}-legacy-image-${index}`,
            status: validStatus(im?.status),
            ...(typeof im?.errorDetails === "string" ? { errorDetails: im.errorDetails } : {}),
            content: typeof im?.content === "string" ? im.content : "",
            ...(typeof im?.storageKey === "string" && im.storageKey ? { storageKey: im.storageKey } : {}),
            naturalWidth: finite(im?.naturalWidth), naturalHeight: finite(im?.naturalHeight), bytes: finite(im?.bytes), mimeType: typeof im?.mimeType === "string" && im.mimeType ? im.mimeType : "image/png",
        }));
        if (m.primaryImageId === undefined && m.images.length) m.primaryImageId = m.images[0].id;
    }
    return { id: node.id, type: node.type, title: typeof node.title === "string" ? node.title : "", position: { x: finite(node.position?.x), y: finite(node.position?.y) }, width: finite(node.width, 320) > 0 ? finite(node.width, 320) : 320, height: finite(node.height, 240) > 0 ? finite(node.height, 240) : 240, metadata: m };
}
function parseDataUrl(s) { if (typeof s !== "string" || !s.startsWith("data:")) return null; const comma = s.indexOf(","); if (comma < 0) return null; const head = s.slice(5, comma); const mime = head.split(";")[0] || "image/png"; const isB64 = /;base64/i.test(head); try { const buf = isB64 ? Buffer.from(s.slice(comma + 1), "base64") : Buffer.from(decodeURIComponent(s.slice(comma + 1)), "utf8"); return buf.length ? { mime, bytes: buf } : null; } catch { return null; } }
function oldConfig() {
    const p = path.join(OLD_DATA, "config", "app-config.enc.json");
    if (!fs.existsSync(p)) throw new Error("old encrypted config not found");
    const env = JSON.parse(fs.readFileSync(p, "utf8"));
    const helper = DPAPI_HELPER;
    const r = spawnSync(helper, ["unprotect"], { input: env.ciphertext, encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
    if (r.status !== 0) throw new Error("old config DPAPI unprotect failed");
    const parsed = JSON.parse(Buffer.from(String(r.stdout || "").trim(), "base64").toString("utf8"));
    if (!parsed?.state?.config?.channels) throw new Error("old config shape not recognized");
    return parsed;
}
async function main() {
    const health = await api("/health"); if (!health.ok) throw new Error("target v1.1 local server is not healthy: " + JSON.stringify(health.body).slice(0, 160));
    const oldBlobIndex = JSON.parse(fs.readFileSync(path.join(OLD_DATA, "blobs", "index.json"), "utf8"));
    const blobRefs = oldBlobIndex.refs || {};
    const mimeByKey = new Map();
    const originalAssets = new Map();
    for (const [composite, ref] of Object.entries(blobRefs)) {
        const sep = composite.indexOf(":"); const store = composite.slice(0, sep); const key = composite.slice(sep + 1);
        mimeByKey.set(key, ref.mimeType);
        if (store === "image_files" || store === "media_files") originalAssets.set(key, { store: store === "image_files" ? "images" : "media", key, sha256: ref.sha256, bytes: ref.bytes, mimeType: ref.mimeType });
    }
    // 1) original exported media → content collections (same logical storageKey; FsStorage handles safe file names)
    for (const asset of originalAssets.values()) {
        const file = path.join(OLD_DATA, "blobs", "sha256", asset.sha256);
        if (!fs.existsSync(file)) { report.assets.originalMissing.push({ key: asset.key, reason: "blob-file-missing" }); continue; }
        const data = fs.readFileSync(file);
        if (sha256(data) !== asset.sha256) { report.assets.originalMissing.push({ key: asset.key, reason: "blob-sha-mismatch" }); continue; }
        const r = await api(`/api/assets/${asset.store}/${encodeURIComponent(asset.key)}`, { method: "PUT", headers: { "content-type": asset.mimeType, "x-canvas-client-id": CLIENT }, body: data });
        if (!r.ok) { report.assets.errors.push({ key: asset.key, status: r.status }); continue; }
        report.assets.originalsImported += 1;
        // v1.1's loader requests a preview first and the console logs a 404 before falling back to the original.
        // Populate previews with the original image bytes so migrated images render without any missing-preview requests.
        if (asset.store === "images") {
            const pv = await api(`/api/assets/previews/${encodeURIComponent(asset.key)}`, { method: "PUT", headers: { "content-type": asset.mimeType, "x-canvas-client-id": CLIENT }, body: data });
            if (!pv.ok) report.assets.errors.push({ key: asset.key, collection: "previews", status: pv.status });
            else report.assets.previewsImported += 1;
        }
    }
    // 2) projects + inline dataURL thumbnail fallback for image nodes without an original blob
    const index = JSON.parse(fs.readFileSync(path.join(OLD_DATA, "canvases", "index.json"), "utf8"));
    const ids = index.projects.map((p) => p.id);
    for (const dir of fs.readdirSync(path.join(OLD_DATA, "canvases"), { withFileTypes: true })) if (dir.isDirectory() && fs.existsSync(path.join(OLD_DATA, "canvases", dir.name, "doc.json")) && !ids.includes(dir.name)) ids.push(dir.name);
    const expected = { projects: 0, nodes: 0, connections: 0, recoveredNodes: 0, recoveredConnections: 0, duplicateConnectionIdsRenamed: 0 };
    const fallbackTargets = new Set();
    for (const id of ids) {
        const oldDoc = JSON.parse(fs.readFileSync(path.join(OLD_DATA, "canvases", id, "doc.json"), "utf8"));
        const p = oldDoc.project;
        const entry = { id, title: p.title, oldNodes: p.nodes.length, oldConnections: (p.connections || []).length, uploaded: false, fallbackInlineImages: 0, dataUrlImageNodesMissingOriginal: 0 };
        try {
            const nodes = p.nodes.map((node) => convertNode(node, id, mimeByKey));
            if (nodes.length !== p.nodes.length) throw new Error("node count changed during normalization");
            for (const node of nodes) {
                if (node.type !== "image") continue;
                const m = node.metadata || {};
                const original = m.storageKey ? originalAssets.get(m.storageKey) : null;
                const dataUrl = parseDataUrl(m.content);
                if (!dataUrl) continue;
                if (original) continue; // full-resolution original exists; never replace it with thumbnail
                let key = typeof m.storageKey === "string" && m.storageKey ? m.storageKey : null;
                if (!key) { key = `image:legacy-inline-${sha256(id + ":" + node.id).slice(0, 20)}`; m.storageKey = key; entry.fallbackNewKeys = (entry.fallbackNewKeys || 0) + 1; report.assets.fallbackNewKeys += 1; }
                if (!fallbackTargets.has(key)) {
                    const r = await api(`/api/assets/images/${encodeURIComponent(key)}`, { method: "PUT", headers: { "content-type": dataUrl.mime, "x-canvas-client-id": CLIENT }, body: dataUrl.bytes });
                    if (!r.ok) throw new Error(`inline asset fallback upload failed for node ${node.id}: HTTP ${r.status}`);
                    const pv = await api(`/api/assets/previews/${encodeURIComponent(key)}`, { method: "PUT", headers: { "content-type": dataUrl.mime, "x-canvas-client-id": CLIENT }, body: dataUrl.bytes });
                    if (!pv.ok) throw new Error(`inline preview fallback upload failed for node ${node.id}: HTTP ${pv.status}`);
                    report.assets.previewsImported += 1;
                    fallbackTargets.add(key); report.assets.fallbackInlineImages += 1;
                }
                m.mimeType = m.mimeType || dataUrl.mime; m.bytes = m.bytes || dataUrl.bytes.length;
                entry.fallbackInlineImages += 1; entry.dataUrlImageNodesMissingOriginal += 1;
            }
            // Missing originals are honestly neutralized (key kept in a legacy field for audit) instead of leaving a broken
            // storageKey that makes v1.1 request a non-existent preview/image and log 404s for every unresolved node.
            const availableForNodes = new Set([...originalAssets.keys(), ...fallbackTargets]);
            let neutralized = 0;
            for (const node of nodes) {
                const m = node.metadata || {};
                if (typeof m.storageKey === "string" && m.storageKey && !availableForNodes.has(m.storageKey)) {
                    m.legacyUnresolvedStorageKey = m.storageKey; delete m.storageKey;
                    if (typeof m.content === "string" && /^(blob:|https?:|data:)/.test(m.content)) m.legacyUnresolvedContentKind = m.content.slice(0, m.content.indexOf(":") + 1);
                    m.content = "";
                    if (m.status === "loading") m.status = "idle";
                    neutralized += 1;
                }
                if (Array.isArray(m.images)) for (const slot of m.images) if (typeof slot.storageKey === "string" && slot.storageKey && !availableForNodes.has(slot.storageKey)) {
                    slot.legacyUnresolvedStorageKey = slot.storageKey; delete slot.storageKey; slot.content = ""; if (slot.status === "loading") slot.status = "idle"; neutralized += 1;
                }
                // Old v0.20 media nodes may retain dead browser blob:/http urls without any storageKey. They are not resolvable
                // offline and make v1.1 try to load them as remote posters; keep the type recorded but render an honest placeholder.
                if (["image", "video", "audio"].includes(node.type) && !m.storageKey && typeof m.content === "string" && /^(blob:|https?:)/.test(m.content)) {
                    m.legacyUnresolvedContentKind = m.content.slice(0, m.content.indexOf(":") + 1);
                    m.legacyUnresolvedContent = m.content.slice(0, 300); m.content = ""; neutralized += 1;
                }
            }
            entry.unresolvedNodeResourcesNeutralized = neutralized;
            report.assets.unresolvedNodeResourcesNeutralized += neutralized;
            // v1.1's canvas graph requires unique connection ids; old v0.20 exports contain duplicate ids from historical edits.
            const seenConnectionIds = new Set();
            let renamedConnections = 0;
            const connections = (p.connections || []).map((c) => {
                let cid = typeof c.id === "string" && c.id ? c.id : `legacy-connection-${sha256(id + ":" + c.fromNodeId + ":" + c.toNodeId).slice(0, 16)}`;
                if (seenConnectionIds.has(cid)) {
                    let n = 1;
                    while (seenConnectionIds.has(`${cid}-migrated-${n}`)) n += 1;
                    cid = `${cid}-migrated-${n}`;
                    renamedConnections += 1;
                }
                seenConnectionIds.add(cid);
                return { id: cid, fromNodeId: c.fromNodeId, toNodeId: c.toNodeId };
            });
            entry.duplicateConnectionIdsRenamed = renamedConnections;
            report.counts.duplicateConnectionIdsRenamed = (report.counts.duplicateConnectionIdsRenamed || 0) + renamedConnections;
            const doc = { schemaVersion: 1, id: p.id, title: p.title, createdAt: p.createdAt, updatedAt: p.updatedAt, nodes, connections, ...(p.pluginDomains ? { pluginDomains: p.pluginDomains } : {}) };
            const put = await putJson(`/api/storage/projects/${encodeURIComponent(id)}`, doc);
            if (!put.ok) { entry.error = { status: put.status, body: JSON.stringify(put.body).slice(0, 240) }; report.issues.push({ projectId: id, code: "PROJECT_WRITE_FAILED", status: put.status, body: JSON.stringify(put.body).slice(0, 240) }); report.projects.push(entry); continue; }
            const pref = { viewport: { x: finite(p.viewport?.x), y: finite(p.viewport?.y), k: finite(p.viewport?.k, 1) || 1 }, backgroundMode: typeof p.backgroundMode === "string" ? p.backgroundMode : "lines", showImageInfo: Boolean(p.showImageInfo) };
            const pp = await putJson(`/api/storage/preferences/${encodeURIComponent(id)}`, pref);
            if (!pp.ok) report.issues.push({ projectId: id, code: "PREFERENCES_WRITE_FAILED", status: pp.status });
            entry.uploaded = true; entry.preferencesUploaded = pp.ok;
            expected.projects += 1; expected.nodes += nodes.length; expected.connections += (p.connections || []).length;
            if (!p.id.startsWith("7ahEVQ")) { expected.recoveredNodes += nodes.length; expected.recoveredConnections += (p.connections || []).length; }
        } catch (e) { entry.error = e.message; report.issues.push({ projectId: id, code: "PROJECT_MIGRATION_ERROR", detail: e.message }); }
        report.projects.push(entry);
    }
    // 3) verify uploaded projects/media through official API
    const stored = await api("/api/storage/projects");
    const storedProjects = Array.isArray(stored.body) ? stored.body.filter((r) => r?.value && typeof r.value === "object") : [];
    const storedTotals = { projects: storedProjects.length, nodes: storedProjects.reduce((n, r) => n + (r.value.nodes?.length || 0), 0), connections: storedProjects.reduce((n, r) => n + (r.value.connections?.length || 0), 0) };
    for (const asset of originalAssets.values()) {
        if (!report.assets.originalsImported) break;
        const r = await fetch(`${SERVER}/api/assets/${asset.store}/${encodeURIComponent(asset.key)}`, { headers: TOKEN_HEADERS }); if (!r.ok) { report.assets.originalMissing.push({ key: asset.key, reason: `verify HTTP ${r.status}` }); continue; }
        const buf = Buffer.from(await r.arrayBuffer()); if (sha256(buf) === asset.sha256) report.assets.originalsVerified += 1; else report.assets.originalMissing.push({ key: asset.key, reason: "verify sha mismatch" });
    }
    // Every storageKey referenced by migrated nodes must exist in original blobs or inline fallback assets.
    const availableKeys = new Set([...originalAssets.keys(), ...fallbackTargets]);
    const referenced = new Set();
    for (const r of storedProjects) for (const n of r.value.nodes || []) { const m = n.metadata || {}; for (const k of [m.storageKey, ...(m.images || []).map((i) => i.storageKey), ...(m.references || []).map((x) => x.storageKey)].filter((x) => typeof x === "string" && x.includes(":"))) referenced.add(k); }
    const unresolved = [...referenced].filter((k) => !availableKeys.has(k));
    report.assets.originalBlobKeys = originalAssets.size; report.assets.fallbackKeys = fallbackTargets.size; report.assets.referencedKeys = referenced.size; report.assets.unresolvedKeys = unresolved.length;
    report.counts = { expected, stored: storedTotals, referencedUnique: referenced.size, unresolvedKeys: unresolved.length, existsInNewStorage: 0 };
    for (const k of referenced) { if (k.startsWith("image:")) { const r = await fetch(`${SERVER}/api/assets/images/${encodeURIComponent(k)}`, { method: "HEAD", headers: TOKEN_HEADERS }).catch(() => null); if (r && r.ok) report.counts.existsInNewStorage++; } }
    // 4) channels (official privateChannels via API; never log key values)
    try {
        const old = oldConfig(); const c = old.state.config;
        const binding = buildChannelBindings(c); const channels = binding.channels;
        const put = await api("/api/channels", { method: "PUT", headers: { "content-type": "application/json", "x-canvas-client-id": CLIENT }, body: JSON.stringify({ channels, clientId: CLIENT }) });
        if (!put.ok) throw new Error("PUT /api/channels failed HTTP " + put.status);
        if (binding.customScripts.length) {
            const scriptState = JSON.stringify({ state: { scripts: binding.customScripts, removedBuiltinIds: [], pluginScripts: [] }, version: 1 });
            const sp = await putJson(`/api/storage/state/${encodeURIComponent("infinite-canvas:call_scripts")}`, scriptState);
            if (!sp.ok) throw new Error("PUT /api/storage/state/infinite-canvas:call_scripts failed HTTP " + sp.status);
        }
        const got = await api("/api/channels");
        const list = got.body?.channels || [];
        report.config = { ok: got.ok && list.length === channels.length, channels: list.length, groupsWithApiKey: list.reduce((n, ch) => n + ch.groups.filter((g) => g.hasApiKey).length, 0), totalModels: list.reduce((n, ch) => n + ch.groups.reduce((m, g) => m + g.models.length, 0), 0), maskedAtRestInApi: list.every((ch) => ch.groups.every((g) => !g.apiKey)), customScriptsImported: binding.customScripts.length, modelScripts: binding.modelsReport, storage: "v1.1 official privateChannels (local FsStorage); not DPAPI encrypted at rest; restricted ACL applied separately where configured" };
        // non-secret localStorage seed for v1.1 config defaults (channels/models/baseUrl/apiKey stripped)
        const { channels: _ch, models: _models, apiKey: _apiKey, baseUrl: _baseUrl, ...rest } = c;
        const seedConfig = { ...rest, channels: [], models: [], apiKey: "", baseUrl: "", model: c.imageModel || c.model || "" };
        const ls = {};
        ls["infinite-canvas-v1:ai_config_store"] = JSON.stringify({ state: { config: seedConfig }, version: 3 });
        // 5) prompt sources: preserve all old 7 but force enabled=false + interval=0 for offline default
        let oldPrompt = null;
        const oldKvPath = path.join(OLD_DATA, "kv", "local-storage.json");
        if (fs.existsSync(oldKvPath)) { const kv = JSON.parse(fs.readFileSync(oldKvPath, "utf8")); const raw = kv["infinite-canvas:prompt_source_store_v2"]; if (typeof raw === "string") { try { oldPrompt = JSON.parse(raw); } catch { /* fallback below */ } } }
        if (!oldPrompt && fs.existsSync(SEED_FILE)) oldPrompt = JSON.parse(fs.readFileSync(SEED_FILE, "utf8")).entries.prompt_source_store_v2;
        const oldState = oldPrompt?.state || {};
        const sources = Array.isArray(oldState.sources) ? oldState.sources.map((s) => ({ id: String(s.id || ""), name: String(s.name || ""), url: String(s.url || ""), homepage: String(s.homepage || ""), enabled: false, builtIn: Boolean(s.builtIn) })).filter((s) => s.id && s.name && s.url) : [];
        const schedule = { intervalMinutes: 0, lastFetchedAt: "" };
        ls["infinite-canvas-v1:prompt_source_store"] = JSON.stringify({ state: { sources, schedule }, version: 0 });
        fs.mkdirSync(path.dirname(LOCALSTORAGE_OUT), { recursive: true }); fs.writeFileSync(LOCALSTORAGE_OUT, JSON.stringify(ls, null, 2) + "\n", { mode: 0o600 });
        report.prompts = { sourcesPreserved: sources.length, allDisabledForOffline: sources.every((s) => !s.enabled), intervalMinutes: 0, oldScheduleInterval: oldState.schedule?.intervalMinutes ?? null, localStorageSeed: LOCALSTORAGE_OUT, note: "v1.1 keeps prompt sources + AI preferences in renderer localStorage; seed contains no API keys. Desktop adapter must inject before UI loads." };
        report.config.defaultModels = { image: c.imageModel || "", video: c.videoModel || "", text: c.textModel || "", audio: c.audioModel || "" };
        const oldDefaultModel = c.imageModel; const group = channels.find((ch) => ch.groups.some((g) => g.id === oldDefaultModel.split("::")[0])); report.config.imageDefaultResolves = Boolean(group && group.groups[0].models.some((m) => m.name === oldDefaultModel.split("::").slice(1).join("::")));
    } catch (e) { report.issues.push({ code: "CONFIG_MIGRATION_ERROR", detail: e.message }); }
    report.ok = report.issues.length === 0 && expected.projects === storedTotals.projects && expected.nodes === storedTotals.nodes && expected.connections === storedTotals.connections && report.config.ok === true;
    report.finishedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true }); fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify({ ok: report.ok, counts: report.counts, assets: { originalsImported: report.assets.originalsImported, originalsVerified: report.assets.originalsVerified, fallbackInlineImages: report.assets.fallbackInlineImages, fallbackNewKeys: report.assets.fallbackNewKeys, originalBlobKeys: report.assets.originalBlobKeys, referencedKeys: report.assets.referencedKeys, unresolvedKeys: report.assets.unresolvedKeys, originalMissing: report.assets.originalMissing.length }, config: report.config, prompts: report.prompts, issues: report.issues }, null, 2));
    process.exit(report.ok ? 0 : 1);
}
main().catch((e) => { report.issues.push({ code: "FATAL", detail: e.message }); try { fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true }); fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + "\n"); } catch {} console.error(e); process.exit(1); });
