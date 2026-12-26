#!/usr/bin/env node
/**
 * M2 offline migration for official Infinite Canvas v3 project exports (projects.json + files[]).
 * Reads original ZIPs read-only, writes docs through DesktopDataService CAS/journal and media into content-addressed blobs.
 * Requires exclusive writer lock: close the desktop app for the target root first. Never touches browser IndexedDB/Chrome data.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const DESKTOP = path.resolve(__dirname, "..");
const { DesktopDataService } = require(path.join(DESKTOP, "dist/data/data-service.js"));
const { acquireWriterLock } = require(path.join(DESKTOP, "dist/data/lock.js"));
const { canonicalJson, sha256Hex } = require(path.join(DESKTOP, "dist/data/canonical.js"));
const { verifyDataDirectory } = require(path.join(DESKTOP, "dist/data/verify.js"));
const SEVEN_ZIP = process.env.SEVEN_ZIP || "C:/Program Files/7-Zip/7z.exe";
const DEFAULT_ZIPS = [
    "G:/document/梅川路预告片/_canvas_restore/梅川路画布恢复_全部项目.zip",
    "G:/googledownload/无限画布-1.zip",
];

function parseArgs(argv) {
    const out = { zips: [], backup: false, keepExtracted: false, reuseExtracted: false };
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === "--root") out.root = argv[++i];
        else if (a === "--data-root") out.dataRoot = argv[++i];
        else if (a === "--zip") out.zips.push(argv[++i]);
        else if (a === "--report") out.report = argv[++i];
        else if (a === "--extract-dir") out.extractDir = argv[++i];
        else if (a === "--backup") out.backup = true;
        else if (a === "--keep-extracted") out.keepExtracted = true;
        else if (a === "--reuse-extracted") out.reuseExtracted = true;
        else { console.error(`Unknown argument: ${a}`); process.exit(2); }
    }
    if (!out.root) { console.error("Usage: node scripts/import-exports.cjs --root <appRoot> [--data-root <dir>] [--zip <export.zip>]... [--backup] [--extract-dir <dir>] [--reuse-extracted] [--keep-extracted] [--report <file>]"); process.exit(2); }
    out.root = path.resolve(out.root);
    out.dataRoot = path.resolve(out.dataRoot || path.join(out.root, "data"));
    if (!out.zips.length) out.zips = DEFAULT_ZIPS.slice();
    for (const z of out.zips) if (!fs.existsSync(z)) { console.error(`ZIP not found: ${z}`); process.exit(2); }
    if (!fs.existsSync(SEVEN_ZIP)) { console.error(`7-Zip not found at ${SEVEN_ZIP}; set SEVEN_ZIP env`); process.exit(2); }
    return out;
}

function runPowerShell(script, input) {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { input, encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024 });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error("DPAPI helper failed");
    return String(r.stdout || "").trim();
}
const PROTECT = "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $p=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($p))";
const UNPROTECT = "Add-Type -AssemblyName System.Security; $p=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $b=[Security.Cryptography.ProtectedData]::Unprotect($p,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($b))";
const secrets = {
    async encrypt(plaintext) { return runPowerShell(PROTECT, Buffer.from(plaintext, "utf8").toString("base64")); },
    async decrypt(ciphertext) { return Buffer.from(runPowerShell(UNPROTECT, ciphertext), "base64").toString("utf8"); },
};

function isPlaceholder(title) {
    return /^★?\s*媒体回填\s*\d+/.test(String(title || "")) || /^★媒体回填/.test(String(title || ""));
}

function normalizeProject(project) {
    const doc = structuredClone(project);
    if (!Array.isArray(doc.chatSessions)) doc.chatSessions = [];
    if (doc.activeChatId === undefined) doc.activeChatId = null;
    if (!Array.isArray(doc.nodes)) doc.nodes = [];
    if (!Array.isArray(doc.connections)) doc.connections = [];
    if (typeof doc.backgroundMode !== "string") doc.backgroundMode = "lines";
    if (typeof doc.showImageInfo !== "boolean") doc.showImageInfo = false;
    if (!doc.viewport || !Number.isFinite(doc.viewport.x) || !Number.isFinite(doc.viewport.y) || !Number.isFinite(doc.viewport.k)) doc.viewport = { x: 0, y: 0, k: 1 };
    return doc;
}

function collectStorageKeys(value, out = new Set()) {
    if (!value || typeof value !== "object") return out;
    if (typeof value.storageKey === "string" && value.storageKey.includes(":")) out.add(value.storageKey);
    for (const item of Object.values(value)) {
        if (Array.isArray(item)) item.forEach((child) => collectStorageKeys(child, out));
        else if (item && typeof item === "object") collectStorageKeys(item, out);
    }
    return out;
}

function extractZip(zipPath, dir) {
    fs.mkdirSync(dir, { recursive: true });
    const marker = path.join(dir, ".extracted.json");
    if (fs.existsSync(marker)) {
        try {
            const info = JSON.parse(fs.readFileSync(marker, "utf8"));
            if (info.zipBytes === fs.statSync(zipPath).size && fs.existsSync(path.join(dir, "projects.json"))) return;
        } catch { /* re-extract */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const r = spawnSync(SEVEN_ZIP, ["x", "-y", `-o${dir}`, zipPath], { encoding: "utf8", timeout: 240000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    if (r.error || r.status !== 0) throw new Error(`7-Zip extraction/CRC failed for ${path.basename(zipPath)} (exit ${r.status || r.error?.message}); CRC or archive corruption`);
    fs.writeFileSync(marker, JSON.stringify({ zip: zipPath, zipBytes: fs.statSync(zipPath).size }), "utf8");
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const report = { ok: false, root: args.root, dataRoot: args.dataRoot, startedAt: new Date().toISOString(), sources: [], perProject: [], issues: [], totals: {} };
    const workBase = args.extractDir ? path.resolve(args.extractDir) : fs.mkdtempSync(path.join(DESKTOP, ".work", "m2-extract-"));
    fs.mkdirSync(workBase, { recursive: true });
    let temp = !args.extractDir;
    let lock = null, service = null;
    try {
        // Extract first (read-only ZIPs) before taking the writer lock for the shortest exclusive window.
        const loaded = [];
        for (let zi = 0; zi < args.zips.length; zi += 1) {
            const zipPath = args.zips[zi];
            const dir = path.join(workBase, `zip-${zi}`);
            if (!args.reuseExtracted || !fs.existsSync(dir)) extractZip(zipPath, dir);
            const manifestPath = path.join(dir, "projects.json");
            if (!fs.existsSync(manifestPath)) throw new Error(`projects.json missing in ${path.basename(zipPath)}`);
            const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
            if (manifest.app !== "infinite-canvas" || manifest.version !== 3 || !Array.isArray(manifest.projects)) throw new Error(`Unsupported export format in ${path.basename(zipPath)}`);
            report.sources.push({ zip: zipPath, bytes: fs.statSync(zipPath).size, exportedAt: manifest.exportedAt, projects: manifest.projects.length, extractedDir: dir });
            loaded.push({ zipPath, dir, manifest });
        }
        lock = await acquireWriterLock(args.dataRoot);
        service = new DesktopDataService({ root: args.root, dataRoot: args.dataRoot, secrets, logger: () => undefined });
        await service.init();
        if (args.backup) { const b = await service.createBackup(); report.backupId = b.backupId; report.backupFiles = b.fileCount; }
        const beforeSeed = await service.getSeed();
        const existing = new Map(beforeSeed.canvasStore.projects.map((p) => [p.id, { project: p, revision: beforeSeed.canvasStore.revisions[p.id] || 0 }]));
        const seen = new Set();
        let totalNodes = 0, totalConnections = 0, totalMediaFiles = 0, totalBytes = 0, totalUnresolvedRefs = 0;
        const uniqueBlobShas = new Set();
        let projectsImported = 0, projectsUnchanged = 0, projectsConflict = 0, projectsFiltered = 0, projectsFailed = 0;
        for (const { zipPath, dir, manifest } of loaded) {
            for (const item of manifest.projects) {
                const raw = item.project;
                if (!raw || typeof raw.id !== "string" || typeof raw.title !== "string") { report.issues.push({ zip: path.basename(zipPath), code: "INVALID_PROJECT", detail: "missing id/title" }); projectsFailed += 1; continue; }
                if (isPlaceholder(raw.title)) { projectsFiltered += 1; report.perProject.push({ id: raw.id, title: raw.title, status: "filtered-media-backfill-placeholder" }); continue; }
                if (seen.has(raw.id)) { report.issues.push({ zip: path.basename(zipPath), projectId: raw.id, code: "DUPLICATE_PROJECT_ID", detail: "same id appears again in import batch; later copy skipped" }); projectsConflict += 1; continue; }
                seen.add(raw.id);
                const project = normalizeProject(raw);
                const checksum = sha256Hex(canonicalJson(project));
                const entry = { id: project.id, title: project.title, zip: path.basename(zipPath), nodes: project.nodes.length, connections: project.connections.length, files: Array.isArray(item.files) ? item.files.length : 0, checksum, mediaImported: 0, mediaMissing: [], unresolvedMediaRefs: [], bytes: 0 };
                totalNodes += project.nodes.length; totalConnections += project.connections.length;
                try {
                    const files = Array.isArray(item.files) ? item.files : [];
                    const importedKeys = new Set();
                    for (const f of files) {
                        if (!f || typeof f.storageKey !== "string" || typeof f.path !== "string") { entry.mediaMissing.push({ storageKey: f?.storageKey || null, reason: "invalid-file-record" }); continue; }
                        const relParts = f.path.split(/[\\/]+/).filter((p) => p && p !== ".");
                        if (relParts.some((p) => p === "..") || path.isAbsolute(f.path)) { entry.mediaMissing.push({ storageKey: f.storageKey, reason: "unsafe-path" }); continue; }
                        const abs = path.resolve(dir, ...relParts);
                        if (!abs.startsWith(path.resolve(dir) + path.sep)) { entry.mediaMissing.push({ storageKey: f.storageKey, reason: "unsafe-path" }); continue; }
                        if (!fs.existsSync(abs)) { entry.mediaMissing.push({ storageKey: f.storageKey, path: f.path, reason: "file-missing" }); continue; }
                        const data = fs.readFileSync(abs);
                        if (Number.isInteger(f.bytes) && f.bytes >= 0 && data.length !== f.bytes) { entry.mediaMissing.push({ storageKey: f.storageKey, reason: "size-mismatch", expected: f.bytes, actual: data.length }); continue; }
                        const storeName = f.storageKey.startsWith("image:") ? "image_files" : "media_files";
                        const mime = typeof f.mimeType === "string" && f.mimeType ? f.mimeType : "application/octet-stream";
                        const put = await service.putBlob(storeName, f.storageKey, data, mime);
                        importedKeys.add(f.storageKey);
                        uniqueBlobShas.add(put.ref.sha256);
                        entry.mediaImported += 1; totalMediaFiles += 1; entry.bytes += data.length; totalBytes += data.length;
                    }
                    const referenced = collectStorageKeys(project);
                    entry.referencedMediaKeys = referenced.size;
                    // Keys referenced by nodes but not present in the export's files[] mean the source export itself never contained
                    // those blobs (already lost upstream). Record them honestly as unresolved references; they are not file/CRC errors.
                    for (const key of referenced) if (!importedKeys.has(key)) { entry.unresolvedMediaRefs.push({ storageKey: key, reason: "referenced-in-project-but-not-in-export-files" }); totalUnresolvedRefs += 1; }
                    if (entry.mediaMissing.length) report.issues.push({ projectId: project.id, code: "MEDIA_INCOMPLETE", count: entry.mediaMissing.length });
                    const prior = existing.get(project.id);
                    if (prior) {
                        const priorChecksum = sha256Hex(canonicalJson(prior.project));
                        if (priorChecksum === checksum) { entry.status = "skipped-unchanged"; entry.revision = prior.revision; projectsUnchanged += 1; }
                        else { entry.status = "conflict-existing-different"; entry.reason = "project id exists with different content; refusing to overwrite"; projectsConflict += 1; report.issues.push({ projectId: project.id, code: "PROJECT_CONFLICT", detail: entry.reason }); }
                    } else {
                        const requestId = `m2import-${sha256Hex(`${project.id}\n${checksum}`).slice(0, 40)}`;
                        const committed = await service.commitProject({ projectId: project.id, baseRevision: 0, requestId, project, writer: "m2-import-exports" });
                        entry.status = "imported"; entry.revision = committed.revision; entry.committedAt = committed.committedAt; projectsImported += 1;
                    }
                } catch (error) {
                    projectsFailed += 1; entry.status = "failed"; entry.error = error instanceof Error ? error.message : String(error);
                    report.issues.push({ projectId: project.id, code: "PROJECT_IMPORT_FAILED", detail: entry.error });
                }
                report.perProject.push(entry);
            }
        }
        report.totals = { projectsImported, projectsUnchanged, projectsConflict, projectsFiltered, projectsFailed, nodes: totalNodes, connections: totalConnections, mediaFilesImported: totalMediaFiles, uniqueBlobs: uniqueBlobShas.size, bytesReadFromExports: totalBytes, unresolvedSourceMediaRefs: totalUnresolvedRefs, projectsWithUnresolvedRefs: report.perProject.filter((p) => (p.unresolvedMediaRefs || []).length > 0).length };
        const afterSeed = await service.getSeed();
        report.after = { totalProjects: afterSeed.canvasStore.projects.length, totalNodes: afterSeed.canvasStore.projects.reduce((n, p) => n + p.nodes.length, 0), totalConnections: afterSeed.canvasStore.projects.reduce((n, p) => n + (p.connections?.length || 0), 0), blobRefs: Object.keys(afterSeed.blobRefs || {}).length };
        // Content-addressed blob integrity: every unique blob file exists and matches its name digest.
        const integrityErrors = [];
        for (const sha of uniqueBlobShas) {
            const file = path.join(args.dataRoot, "blobs", "sha256", sha);
            if (!fs.existsSync(file)) integrityErrors.push({ sha, error: "missing" });
            else { const actual = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); if (actual !== sha) integrityErrors.push({ sha, error: "hash-mismatch" }); }
        }
        report.blobIntegrity = { checked: uniqueBlobShas.size, errors: integrityErrors };
        const verify = verifyDataDirectory(args.dataRoot);
        report.verify = verify;
        await service.shutdown(); service = null;
        report.ok = projectsFailed === 0 && projectsConflict === 0 && report.issues.length === 0 && integrityErrors.length === 0 && verify.ok;
    } catch (error) {
        report.issues.push({ code: "IMPORT_FATAL", detail: error instanceof Error ? error.message : String(error) });
        if (service) await service.shutdown().catch(() => undefined);
    } finally {
        if (lock) await lock.release().catch(() => undefined);
        if (temp && !args.keepExtracted) fs.rmSync(workBase, { recursive: true, force: true });
    }
    report.finishedAt = new Date().toISOString();
    if (args.report) { fs.mkdirSync(path.dirname(path.resolve(args.report)), { recursive: true }); fs.writeFileSync(path.resolve(args.report), `${JSON.stringify(report, null, 2)}\n`, "utf8"); }
    console.log(JSON.stringify({ ok: report.ok, totals: report.totals, after: report.after, blobIntegrity: report.blobIntegrity, verifyOk: report.verify?.ok, issues: report.issues, perProject: report.perProject.map((p) => ({ title: p.title, status: p.status, nodes: p.nodes, connections: p.connections, files: p.files, mediaImported: p.mediaImported, revision: p.revision })), backupId: report.backupId }, null, 2));
    process.exit(report.ok ? 0 : 1);
}

main();
