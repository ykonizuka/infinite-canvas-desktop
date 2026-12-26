#!/usr/bin/env node
/**
 * Upgrade/repair model protocol bindings on an already-migrated v1.1 root through its official HTTP API.
 * Uses the old encrypted config read-only (DPAPI helper) to rebuild channels with correct scriptId + imported legacy custom scripts.
 * Never prints API keys; reports only channel/model/capability/scriptId mappings.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { buildChannelBindings } = require("./v11-model-scripts.cjs");
const DESKTOP = path.resolve(__dirname, "..");
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
const SERVER = arg("--server", "http://127.0.0.1:17804").replace(/\/+$/, "");
const OLD_ROOT = path.resolve(arg("--old-root", path.join(process.env.LOCALAPPDATA || "", "InfiniteCanvas")));
const HELPER = path.resolve(arg("--dpapi-helper", path.join(process.env.LOCALAPPDATA || "", "InfiniteCanvas", "core", "versions", "v0.20.0-bundled-backup", "..", "..", "..", "resources", "tools", "dpapi-helper.exe")));
const REPORT = path.resolve(arg("--report", path.join(DESKTOP, "artifacts", "v11-model-script-bindings.json")));
const TOKEN = process.env.INFINITE_CANVAS_DESKTOP_TOKEN || ""; const CLIENT = "script-upgrade-" + crypto.randomUUID(); const auth = TOKEN ? { "x-desktop-token": TOKEN } : {};
function readOldConfig() {
    const candidates = [arg("--dpapi-helper", ""), path.join(DESKTOP, "resources", "tools", "dpapi-helper.exe"), path.join(OLD_ROOT, "resources", "tools", "dpapi-helper.exe"), HELPER].filter(Boolean);
    const helper = candidates.find((p) => fs.existsSync(p)); if (!helper) throw new Error("DPAPI helper not found");
    const p = path.join(OLD_ROOT, "data", "config", "app-config.enc.json"); const env = JSON.parse(fs.readFileSync(p, "utf8"));
    const r = spawnSync(helper, ["unprotect"], { input: env.ciphertext, encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024 }); if (r.status !== 0) throw new Error("DPAPI unprotect failed");
    return JSON.parse(Buffer.from(String(r.stdout || "").trim(), "base64").toString("utf8")).state.config;
}
async function req(pathname, init = {}) { const r = await fetch(SERVER + pathname, { ...init, headers: { ...auth, ...(init.headers || {}) } }); const t = await r.text(); let b; try { b = t ? JSON.parse(t) : null; } catch { b = t.slice(0, 200); } return { ok: r.ok, status: r.status, body: b }; }
(async () => {
    const old = readOldConfig(); const binding = buildChannelBindings(old);
    const put = await req("/api/channels", { method: "PUT", headers: { "content-type": "application/json", "x-canvas-client-id": CLIENT }, body: JSON.stringify({ channels: binding.channels, clientId: CLIENT }) });
    if (!put.ok) throw new Error("PUT /api/channels HTTP " + put.status + " " + JSON.stringify(put.body).slice(0, 200));
    let stateResult = "not-needed";
    if (binding.customScripts.length) {
        const stateValue = { state: { scripts: binding.customScripts, removedBuiltinIds: [], pluginScripts: [] }, version: 1 };
        const sp = await req("/api/storage/scripts/state", { method: "PUT", headers: { "content-type": "application/json", "x-canvas-client-id": CLIENT }, body: JSON.stringify({ value: stateValue, clientId: CLIENT }) }); stateResult = sp.status;
        if (!sp.ok) throw new Error("PUT scripts/state HTTP " + sp.status);
    }
    const got = await req("/api/channels"); const list = got.body?.channels || [];
    const actual = []; for (const ch of list) for (const g of ch.groups || []) for (const m of g.models || []) actual.push({ channelId: ch.id, channelName: ch.name, groupId: g.id, model: m.name, capability: m.capability, scriptId: m.scriptId || null });
    const stateGot = await req("/api/storage/scripts/state"); const stateScripts = stateGot.body?.value?.state?.scripts || []; const stateIds = stateScripts.map((s) => s.id);
    const stateOk = binding.customScripts.every((s) => stateIds.includes(s.id) && typeof stateScripts.find((x) => x.id === s.id)?.source === "string" && stateScripts.find((x) => x.id === s.id).source.length === s.source.length);
    const report = { startedAt: new Date().toISOString(), server: SERVER, channels: list.length, groupsWithApiKey: list.reduce((n, c) => n + c.groups.filter((g) => g.hasApiKey).length, 0), customScripts: binding.customScripts.map((s) => ({ id: s.id, name: s.name, capability: s.capability, sourceChars: s.source.length })), stateWriteStatus: stateResult, scriptsStateReadBack: { api: "/api/storage/scripts/state", version: stateGot.body?.value?.version, scripts: stateScripts.length, ids: stateIds, allSourcesComplete: stateOk }, models: binding.modelsReport.map((m) => ({ channel: m.channelName, model: m.model, capability: m.capability, scriptId: m.scriptId, custom: m.customScriptImported, reason: m.reason })), actualScriptIds: actual, ok: got.ok && list.length === binding.channels.length && actual.every((a) => a.scriptId) && stateOk };
    fs.writeFileSync(REPORT, JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify({ ok: report.ok, channels: report.channels, keyed: report.groupsWithApiKey, customScripts: report.customScripts, models: report.models }, null, 2)); process.exit(report.ok ? 0 : 1);
})().catch((e) => { console.error(String(e.stack || e).slice(0, 600)); process.exit(1); });
