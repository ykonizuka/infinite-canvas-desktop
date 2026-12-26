import fs from "node:fs";
import path from "node:path";
import { DATA_SCHEMA_VERSION, BRIDGE_CONTRACT_VERSION, StorageError, mapFsError } from "./data-service";
import { canonicalJson, sha256Hex } from "./canonical";
import { probeWriterLock } from "./lock";

export type DoctorCheck = { id: string; status: "pass" | "warn" | "fail"; code?: string; message: string; recovery?: string };

export type DoctorReport = {
    schemaVersion: 1;
    ok: boolean;
    mode: "attached-readonly" | "standalone-readonly";
    appVersion: string;
    coreVersion: string | null;
    coreSlotId: string | null;
    bridgeApi: string;
    contractPassed: boolean | null;
    dataSchemaVersion: number | null;
    platform: string;
    toolVersions: Record<string, string>;
    root: string;
    dataRoot: string;
    logsDir: string;
    profilesDir: string;
    agentHome: string;
    checks: DoctorCheck[];
    data: {
        projects: number;
        assets: number;
        blobs: number;
        revisionsBytes: number;
        indexPending: boolean | null;
        lastBackupAt: string | null;
        lastCleanShutdown: boolean | null;
    };
    errors: Array<{ code: string; component: string; detail: string }>;
};

export type VerifyDataResult = {
    ok: boolean;
    projects: number;
    issues: Array<{ code: string; path: string; detail: string }>;
    revisionFiles: number;
    revisionBytes: number;
    blobFiles: number;
    blobBytes: number;
    assetCount: number;
};

/** Strictly read-only integrity scan of the M1a data files. Never writes, locks, or repairs. */
export function verifyDataDirectory(dataRoot: string): VerifyDataResult {
    const issues: VerifyDataResult["issues"] = [];
    const result: VerifyDataResult = { ok: true, projects: 0, issues, revisionFiles: 0, revisionBytes: 0, blobFiles: 0, blobBytes: 0, assetCount: 0 };
    const canvasesDir = path.join(dataRoot, "canvases");
    if (fs.existsSync(canvasesDir)) {
        for (const entry of fs.readdirSync(canvasesDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const docPath = path.join(canvasesDir, entry.name, "doc.json");
            if (!fs.existsSync(docPath)) {
                issues.push({ code: "DOC_MISSING", path: docPath, detail: "Project directory has no doc.json" });
                continue;
            }
            try {
                const doc = JSON.parse(fs.readFileSync(docPath, "utf8")) as { projectId?: string; format?: string; checksum?: string; project?: unknown; revision?: unknown; formatVersion?: unknown };
                if (doc.format !== "infinite-canvas.desktop.project" || doc.formatVersion !== 1) {
                    issues.push({ code: "DOC_CORRUPT", path: docPath, detail: "Unknown format or formatVersion" });
                    continue;
                }
                if (doc.projectId !== entry.name) {
                    issues.push({ code: "DOC_CORRUPT", path: docPath, detail: "projectId does not match directory" });
                    continue;
                }
                const computed = sha256Hex(canonicalJson(doc.project));
                if (computed !== doc.checksum) {
                    issues.push({ code: "DOC_CORRUPT", path: docPath, detail: "Checksum mismatch" });
                    continue;
                }
                result.projects += 1;
            } catch (error) {
                issues.push({ code: "DOC_CORRUPT", path: docPath, detail: error instanceof Error ? error.message : String(error) });
            }
            const revisionsDir = path.join(canvasesDir, entry.name, "revisions");
            if (fs.existsSync(revisionsDir)) {
                for (const revision of fs.readdirSync(revisionsDir)) {
                    const file = path.join(revisionsDir, revision);
                    if (!fs.statSync(file).isFile()) continue;
                    result.revisionFiles += 1;
                    result.revisionBytes += fs.statSync(file).size;
                }
            }
        }
    }
    const blobsDir = path.join(dataRoot, "blobs", "sha256");
    const scanBlobs = (dir: string): void => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) scanBlobs(full);
            else if (entry.isFile()) {
                result.blobFiles += 1;
                result.blobBytes += fs.statSync(full).size;
            }
        }
    };
    scanBlobs(blobsDir);
    const assetsPath = path.join(dataRoot, "library", "assets.json");
    if (fs.existsSync(assetsPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(assetsPath, "utf8")) as unknown;
            if (Array.isArray(parsed)) result.assetCount = parsed.length;
            else if (parsed && typeof parsed === "object") result.assetCount = 1;
        } catch {
            issues.push({ code: "ASSET_CATALOG_CORRUPT", path: assetsPath, detail: "assets.json is not valid JSON" });
        }
    }
    result.ok = issues.length === 0;
    return result;
}

export async function runDoctor(options: {
    root: string;
    dataRoot: string;
    appVersion: string;
    coreDistDir: string;
    verifyData: boolean;
    platform: string;
    nodeVersion: string;
    electronVersion?: string;
}): Promise<{ report: DoctorReport; exitCode: number }> {
    const root = path.resolve(options.root);
    const dataRoot = path.resolve(options.dataRoot);
    const checks: DoctorCheck[] = [];
    const errors: DoctorReport["errors"] = [];
    const add = (check: DoctorCheck) => {
        checks.push(check);
        if (check.status === "fail") errors.push({ code: check.code || "DOCTOR_FAILED", component: "doctor", detail: check.message });
    };

    let writerRunning = false;
    try {
        writerRunning = await probeWriterLock(dataRoot);
    } catch {
        writerRunning = false;
    }
    add({
        id: "lock",
        status: "pass",
        message: writerRunning ? "A live writer holds this data root's OS lock; doctor is attached read-only" : "No active writer; doctor is running read-only",
    });
    const existsRoot = fs.existsSync(root);
    add({ id: "root.exists", status: existsRoot ? "pass" : "fail", code: existsRoot ? undefined : "ROOT_NOT_FOUND", message: existsRoot ? `Root exists: ${root}` : `Root does not exist: ${root}`, recovery: "Create or select a valid application root" });
    let rootWritable = false;
    try {
        if (existsRoot) fs.accessSync(root, fs.constants.R_OK | fs.constants.W_OK);
        rootWritable = existsRoot;
    } catch {
        rootWritable = false;
    }
    add({ id: "root.writable", status: rootWritable ? "pass" : "fail", code: rootWritable ? undefined : "ROOT_NOT_WRITABLE", message: rootWritable ? "Root is readable/writable" : "Root is not writable", recovery: "Select a local writable directory" });
    const existsData = fs.existsSync(dataRoot);
    add({ id: "dataRoot.exists", status: existsData ? "pass" : "warn", message: existsData ? `Data root exists: ${dataRoot}` : "Data root is not initialized yet" });

    type WorkspaceInfo = { workspaceId?: string; schemaVersion?: number; lastCleanShutdown?: boolean };
    let workspace: WorkspaceInfo | null = null;
    const workspacePath = path.join(dataRoot, "workspace.json");
    if (fs.existsSync(workspacePath)) {
        try {
            const parsedWorkspace = JSON.parse(fs.readFileSync(workspacePath, "utf8")) as WorkspaceInfo;
            workspace = parsedWorkspace;
            const schema = parsedWorkspace.schemaVersion;
            const schemaOk = schema === DATA_SCHEMA_VERSION;
            add({
                id: "workspace.schema",
                status: schemaOk ? "pass" : schema! > DATA_SCHEMA_VERSION ? "fail" : "warn",
                code: schemaOk ? undefined : schema! > DATA_SCHEMA_VERSION ? "UNSUPPORTED_SCHEMA_NEWER" : "UNSUPPORTED_SCHEMA_OLDER",
                message: `workspace.json schemaVersion=${String(schema)} (supported=${DATA_SCHEMA_VERSION})`,
            });
            add({
                id: "workspace.lastCleanShutdown",
                status: parsedWorkspace.lastCleanShutdown ? "pass" : "warn",
                code: parsedWorkspace.lastCleanShutdown ? undefined : "UNCLEAN_SHUTDOWN_OBSERVED",
                message: parsedWorkspace.lastCleanShutdown ? "Last shutdown was clean" : "Last shutdown was unclean; data is still verified by checksum",
            });
        } catch {
            add({ id: "workspace.schema", status: "fail", code: "WORKSPACE_CORRUPT", message: "workspace.json is not valid JSON" });
        }
    } else {
        add({ id: "workspace.schema", status: "warn", code: "WORKSPACE_NOT_INITIALIZED", message: "workspace.json is absent (data root not initialized)" });
    }

    let indexPending: boolean | null = null;
    const indexCache = path.join(dataRoot, "canvases", "index.json");
    if (fs.existsSync(indexCache)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(indexCache, "utf8")) as { indexPending?: boolean };
            indexPending = Boolean(parsed.indexPending);
            add({ id: "index", status: indexPending ? "warn" : "pass", code: indexPending ? "INDEX_PENDING" : undefined, message: indexPending ? "Index has pending rebuild flag" : "Index cache readable" });
        } catch {
            add({ id: "index", status: "warn", code: "INDEX_CORRUPT", message: "Index cache is corrupt; data service rebuilds it from project docs" });
        }
    }

    let verify = { ok: true, projects: 0, issues: [], revisionFiles: 0, revisionBytes: 0, blobFiles: 0, blobBytes: 0, assetCount: 0 } as VerifyDataResult;
    if (options.verifyData && existsData) {
        try {
            verify = verifyDataDirectory(dataRoot);
            add({
                id: "data.verify",
                status: verify.ok ? "pass" : "fail",
                code: verify.ok ? undefined : "DOC_CORRUPT",
                message: verify.ok ? `${verify.projects} project docs verified by checksum` : `${verify.issues.length} data issue(s): ${verify.issues.map((issue) => `${issue.code}(${path.basename(issue.path)})`).join(", ")}`,
                recovery: verify.ok ? undefined : "Restore from backup or previous revision; do not edit data files manually",
            });
        } catch (error) {
            const mapped = mapFsError(error);
            add({ id: "data.verify", status: "fail", code: mapped.code, message: mapped.message });
        }
    } else if (existsData) {
        add({ id: "data.verify", status: "warn", message: "Checksum scan skipped (--verify-data not requested)" });
    }

    const backupRoot = path.join(root, "backups");
    let lastBackupAt: string | null = null;
    try {
        if (fs.existsSync(backupRoot)) {
            const entries = fs.readdirSync(backupRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
            lastBackupAt = entries.length ? entries[entries.length - 1] : null;
        }
    } catch {
        lastBackupAt = null;
    }

    let coreVersion: string | null = null;
    let contractPassed: boolean | null = null;
    const coreManifest = path.join(options.coreDistDir, "..", "core.json");
    if (fs.existsSync(coreManifest)) {
        try {
            const core = JSON.parse(fs.readFileSync(coreManifest, "utf8")) as { coreVersion?: string; contractPassed?: boolean };
            coreVersion = core.coreVersion || null;
            contractPassed = typeof core.contractPassed === "boolean" ? core.contractPassed : null;
            add({ id: "core.manifest", status: contractPassed ? "pass" : "warn", message: coreVersion ? `Core ${coreVersion} manifest readable` : "Core manifest readable" });
        } catch {
            add({ id: "core.manifest", status: "fail", code: "CORE_MANIFEST_CORRUPT", message: "core.json is not valid JSON" });
        }
    } else {
        add({ id: "core.manifest", status: "warn", code: "CORE_NOT_BUILT", message: "resources/core/core.json not found" });
    }

    const ok = checks.every((check) => check.status !== "fail");
    const finalWorkspace = workspace as WorkspaceInfo | null;
    const report: DoctorReport = {
        schemaVersion: 1,
        ok,
        mode: writerRunning ? "attached-readonly" : "standalone-readonly",
        appVersion: options.appVersion,
        coreVersion,
        coreSlotId: null,
        bridgeApi: BRIDGE_CONTRACT_VERSION,
        contractPassed,
        dataSchemaVersion: finalWorkspace?.schemaVersion ?? null,
        platform: options.platform,
        toolVersions: { node: options.nodeVersion, electron: options.electronVersion || "", dataSchema: String(DATA_SCHEMA_VERSION) },
        root,
        dataRoot,
        logsDir: path.join(root, "logs"),
        profilesDir: path.join(root, "user-data"),
        agentHome: path.join(root, "agent-home"),
        checks,
        data: {
            projects: verify.ok && existsData ? verify.projects : 0,
            assets: verify.assetCount,
            blobs: verify.blobFiles,
            revisionsBytes: verify.revisionBytes,
            indexPending,
            lastBackupAt,
            lastCleanShutdown: finalWorkspace?.lastCleanShutdown ?? null,
        },
        errors,
    };
    return { report, exitCode: ok ? 0 : 5 };
}

export { StorageError };
