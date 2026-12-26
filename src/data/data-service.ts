import fs from "node:fs";
import path from "node:path";
import {
    canonicalJson,
    copyDirectory,
    nowIso,
    randomId,
    removePath,
    retryFs,
    sha256File,
    sha256Hex,
    snapshotCurrentFile,
    writeFileDurable,
} from "./canonical";

export const CONFIG_LOCAL_STORAGE_KEY = "infinite-canvas:ai_config_store";
export const DATA_SCHEMA_VERSION = 1;
export const BRIDGE_CONTRACT_VERSION = "1.0.0";

export type SecretCodec = {
    encrypt(plaintext: string): Promise<string>;
    decrypt(ciphertext: string): Promise<string>;
};

export type LogLevel = "info" | "warn" | "error";
export type ServiceLogger = (level: LogLevel, event: string, fields?: Record<string, unknown>) => void;

export type ProjectDoc = {
    format: "infinite-canvas.desktop.project";
    formatVersion: 1;
    projectId: string;
    revision: number;
    parentRevision: number;
    committedAt: string;
    writer: string;
    requestId: string;
    checksum: string;
    project: {
        id: string;
        title: string;
        createdAt: string;
        updatedAt: string;
        nodes: unknown[];
        connections: unknown[];
        chatSessions: unknown[];
        activeChatId: string | null;
        backgroundMode: string;
        showImageInfo: boolean;
        viewport: { x: number; y: number; k: number };
        [key: string]: unknown;
    };
};

export type WorkspaceFile = {
    workspaceId: string;
    schemaVersion: number;
    createdAt: string;
    updatedAt: string;
    lastCleanShutdown: boolean;
};

export type CanvasSeed = {
    projects: ProjectDoc["project"][];
    deletedProjects: { id: string; deletedAt: string }[];
    revisions: Record<string, number>;
};

export type BlobRef = {
    sha256: string;
    bytes: number;
    mimeType: string;
};

export type BootstrapSeed = {
    localStorage: Record<string, string>;
    canvasStore: CanvasSeed;
    localforage: Record<string, string>;
    blobRefs: Record<string, BlobRef>;
};

export type JournalEntry = {
    ts: string;
    requestId: string;
    payloadHash: string;
    projectId: string;
    baseRevision: number;
    targetRevision: number;
    checksum: string;
    phase: "begin" | "committed";
    indexPending?: boolean;
    committedAt?: string;
};

export class StorageError extends Error {
    constructor(
        public readonly code: string,
        public readonly status: number,
        message?: string,
        public readonly detail?: Record<string, unknown>,
    ) {
        super(message || code);
        this.name = "StorageError";
    }
}

type StoredCommitResponse = {
    ok: true;
    revision: number;
    checksum: string;
    committedAt: string;
    indexPending: boolean;
    idempotentReplay?: boolean;
};

type StoredIndex = {
    formatVersion: number;
    generation: number;
    indexPending: boolean;
    projects: Array<{
        id: string;
        title: string;
        createdAt: string;
        updatedAt: string;
        revision: number;
        nodeCount: number;
        connectionCount: number;
        checksum: string;
        docBytes: number;
    }>;
};

function validateProjectId(projectId: string): void {
    if (!/^[A-Za-z0-9_-]{3,80}$/.test(projectId)) throw new StorageError("INVALID_PROJECT_ID", 400, "Project id is invalid");
}

function hasMeaningfulContent(project: { nodes?: unknown[]; connections?: unknown[]; chatSessions?: unknown[] }): boolean {
    return Boolean(project.nodes?.length || project.connections?.length || project.chatSessions?.length);
}

function validateProjectShape(projectId: string, project: unknown): asserts project is ProjectDoc["project"] {
    if (!project || typeof project !== "object" || Array.isArray(project)) throw new StorageError("INVALID_PROJECT", 400, "Project must be an object");
    const candidate = project as Record<string, unknown>;
    if (candidate.id !== projectId) throw new StorageError("PROJECT_ID_MISMATCH", 400, "Project id does not match URL");
    if (typeof candidate.title !== "string") throw new StorageError("INVALID_PROJECT", 400, "Project title must be a string");
    if (!Array.isArray(candidate.nodes) || !Array.isArray(candidate.connections) || !Array.isArray(candidate.chatSessions)) {
        throw new StorageError("INVALID_PROJECT", 400, "nodes/connections/chatSessions must be arrays");
    }
    if (typeof candidate.createdAt !== "string" || typeof candidate.updatedAt !== "string") throw new StorageError("INVALID_PROJECT", 400, "Timestamps are required");
    const viewport = candidate.viewport as Record<string, unknown> | undefined;
    if (!viewport || !Number.isFinite(viewport.x) || !Number.isFinite(viewport.y) || !Number.isFinite(viewport.k)) {
        throw new StorageError("INVALID_PROJECT", 400, "viewport must be {x,y,k}");
    }
}

export type DataServiceOptions = {
    root: string;
    dataRoot: string;
    backupRoot?: string;
    secrets: SecretCodec;
    logger?: ServiceLogger;
};

/**
 * Single-writer file-backed data service (M1a slice).
 *
 * All mutations are synchronous inside this process: the data service runs in its own Electron utilityProcess and
 * holds an OS-managed named-pipe lock. It never depends on renderer localStorage/IndexedDB as a source of truth.
 */
export class DesktopDataService {
    readonly root: string;
    readonly dataRoot: string;
    readonly backupRoot: string;
    private readonly secrets: SecretCodec;
    private readonly logger: ServiceLogger;

    private workspace!: WorkspaceFile;
    private localStorageMap: Record<string, string> = {};
    private localforageMap: Record<string, string> = {};
    private blobRefs: Record<string, BlobRef> = {};
    private readonly journal = new Map<string, JournalEntry>();
    private readonly commitsByProject: Record<string, number> = {};
    private commitsTotal = 0;
    private indexPending = false;
    private indexGeneration = 0;
    private activeDocBuffers = new Map<string, ProjectDoc>();

    constructor(options: DataServiceOptions) {
        this.root = path.resolve(options.root);
        this.dataRoot = path.resolve(options.dataRoot);
        this.backupRoot = path.resolve(options.backupRoot || path.join(this.root, "backups"));
        this.secrets = options.secrets;
        this.logger = options.logger || (() => undefined);
    }

    private get workspacePath(): string {
        return path.join(this.dataRoot, "workspace.json");
    }
    private get canvasesDir(): string {
        return path.join(this.dataRoot, "canvases");
    }
    private get indexCachePath(): string {
        return path.join(this.dataRoot, "canvases", "index.json");
    }
    private get blobsDir(): string {
        return path.join(this.dataRoot, "blobs");
    }
    private get blobShaDir(): string {
        return path.join(this.blobsDir, "sha256");
    }
    private get blobIndexPath(): string {
        return path.join(this.blobsDir, "index.json");
    }
    private get kvDir(): string {
        return path.join(this.dataRoot, "kv");
    }
    private get configDir(): string {
        return path.join(this.dataRoot, "config");
    }
    private get encConfigPath(): string {
        return path.join(this.configDir, "app-config.enc.json");
    }
    private get journalDir(): string {
        return path.join(this.dataRoot, "journals");
    }
    private get journalPath(): string {
        return path.join(this.journalDir, "commits.jsonl");
    }
    private get localStorageKvPath(): string {
        return path.join(this.kvDir, "local-storage.json");
    }
    private get localforageKvPath(): string {
        return path.join(this.kvDir, "localforage.json");
    }
    private docDir(projectId: string): string {
        validateProjectId(projectId);
        return path.join(this.canvasesDir, projectId);
    }
    private docPath(projectId: string): string {
        return path.join(this.docDir(projectId), "doc.json");
    }
    private revisionPath(projectId: string, revision: number): string {
        return path.join(this.docDir(projectId), "revisions", `r${revision}.json`);
    }

    async init(): Promise<void> {
        this.ensureLayout();
        this.workspace = this.loadWorkspace();
        const wasClean = this.workspace.lastCleanShutdown;
        this.workspace.lastCleanShutdown = false;
        this.workspace.updatedAt = nowIso();
        writeFileDurable(this.workspacePath, `${JSON.stringify(this.workspace, null, 2)}\n`);
        this.logger(wasClean ? "info" : "warn", wasClean ? "storage.start.clean" : "storage.start.unclean", {
            workspaceId: this.workspace.workspaceId,
            dataRoot: this.dataRoot,
        });
        await this.loadStateFromDisk();
        this.logger("info", "storage.ready", {
            schemaVersion: this.workspace.schemaVersion,
            projects: this.activeDocBuffers.size,
        });
    }

    private ensureLayout(): void {
        for (const dir of [this.dataRoot, this.canvasesDir, this.blobsDir, this.blobShaDir, path.join(this.blobsDir, "tmp"), this.kvDir, this.configDir, this.journalDir, this.backupRoot]) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    private loadWorkspace(): WorkspaceFile {
        if (!fs.existsSync(this.workspacePath)) {
            const created: WorkspaceFile = {
                workspaceId: randomId(12),
                schemaVersion: DATA_SCHEMA_VERSION,
                createdAt: nowIso(),
                updatedAt: nowIso(),
                lastCleanShutdown: true,
            };
            writeFileDurable(this.workspacePath, `${JSON.stringify(created, null, 2)}\n`);
            return created;
        }
        let parsed: WorkspaceFile;
        try {
            parsed = JSON.parse(fs.readFileSync(this.workspacePath, "utf8")) as WorkspaceFile;
        } catch (error) {
            throw new StorageError("WORKSPACE_CORRUPT", 500, `Cannot parse workspace.json: ${(error as Error).message}`);
        }
        if (!parsed || typeof parsed.workspaceId !== "string" || !Number.isInteger(parsed.schemaVersion)) {
            throw new StorageError("WORKSPACE_CORRUPT", 500, "workspace.json is malformed");
        }
        if (parsed.schemaVersion > DATA_SCHEMA_VERSION) {
            throw new StorageError("UNSUPPORTED_SCHEMA_NEWER", 409, "Data directory was written by a newer version");
        }
        if (parsed.schemaVersion < DATA_SCHEMA_VERSION) {
            // Only schema v1 exists in M1a; registered migrations must be added here before bumping.
            throw new StorageError("UNSUPPORTED_SCHEMA_OLDER", 500, "No migration registered for this schema version");
        }
        return parsed;
    }

    private readMap(filePath: string): Record<string, string> {
        if (!fs.existsSync(filePath)) return {};
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
            const result: Record<string, string> = {};
            for (const [key, value] of Object.entries(parsed)) if (typeof value === "string") result[key] = value;
            return result;
        } catch (error) {
            throw new StorageError("KV_CORRUPT", 500, `Cannot parse ${path.basename(filePath)}: ${(error as Error).message}`);
        }
    }

    private async loadStateFromDisk(): Promise<void> {
        this.localStorageMap = this.readMap(this.localStorageKvPath);
        this.localforageMap = this.readMap(this.localforageKvPath);
        this.blobRefs = {};
        if (fs.existsSync(this.blobIndexPath)) {
            const parsed = JSON.parse(fs.readFileSync(this.blobIndexPath, "utf8")) as { refs?: Record<string, BlobRef> };
            for (const [key, ref] of Object.entries(parsed.refs || {})) {
                if (ref && /^[a-f0-9]{64}$/.test(ref.sha256) && Number.isInteger(ref.bytes) && typeof ref.mimeType === "string") this.blobRefs[key] = ref;
            }
        }
        // Encrypted config is hydrated into memory only; its plaintext never reaches disk from this class.
        if (fs.existsSync(this.encConfigPath)) {
            try {
                const stored = JSON.parse(fs.readFileSync(this.encConfigPath, "utf8")) as { format?: string; formatVersion?: number; ciphertext?: string };
                if (stored.format !== "infinite-canvas.desktop.config.enc" || stored.formatVersion !== 1 || typeof stored.ciphertext !== "string") {
                    throw new Error("Unsupported config envelope");
                }
                this.localStorageMap[CONFIG_LOCAL_STORAGE_KEY] = await this.secrets.decrypt(stored.ciphertext);
            } catch (error) {
                if (error instanceof StorageError) throw error;
                throw new StorageError("CONFIG_DECRYPT_FAILED", 500, error instanceof Error ? error.message : String(error));
            }
        }
        this.activeDocBuffers = new Map();
        for (const doc of this.scanProjectDocs()) this.activeDocBuffers.set(doc.projectId, doc);
        this.journal.clear();
        if (fs.existsSync(this.journalPath)) {
            const lines = fs.readFileSync(this.journalPath, "utf8").split(/\r?\n/).filter(Boolean);
            for (const line of lines) {
                try {
                    const entry = JSON.parse(line) as JournalEntry;
                    if (entry && typeof entry.requestId === "string") this.journal.set(entry.requestId, { ...this.journal.get(entry.requestId), ...entry });
                } catch {
                    this.logger("warn", "journal.line.ignored", { reason: "malformed line; remaining valid entries preserved" });
                }
            }
        }
        this.loadOrRebuildIndex();
    }

    private scanProjectDocs(): ProjectDoc[] {
        if (!fs.existsSync(this.canvasesDir)) return [];
        const docs: ProjectDoc[] = [];
        for (const entry of fs.readdirSync(this.canvasesDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const file = path.join(this.canvasesDir, entry.name, "doc.json");
            if (!fs.existsSync(file)) continue;
            const doc = this.parseAndValidateDocFile(file);
            docs.push(doc);
        }
        docs.sort((a, b) => b.project.createdAt.localeCompare(a.project.createdAt) || a.projectId.localeCompare(b.projectId));
        return docs;
    }

    private parseAndValidateDocFile(filePath: string): ProjectDoc {
        let doc: ProjectDoc;
        try {
            doc = JSON.parse(fs.readFileSync(filePath, "utf8")) as ProjectDoc;
        } catch (error) {
            throw new StorageError("DOC_CORRUPT", 500, `Cannot parse ${filePath}: ${(error as Error).message}`);
        }
        if (!doc || doc.format !== "infinite-canvas.desktop.project" || doc.formatVersion !== 1) throw new StorageError("DOC_CORRUPT", 500, "Unknown project document format");
        if (!doc.projectId || !doc.project || doc.project.id !== doc.projectId) throw new StorageError("DOC_CORRUPT", 500, "Document project id mismatch");
        const checksum = sha256Hex(canonicalJson(doc.project));
        if (checksum !== doc.checksum) throw new StorageError("DOC_CORRUPT", 500, `Checksum mismatch for project ${doc.projectId}`);
        if (!Number.isInteger(doc.revision) || doc.revision < 1) throw new StorageError("DOC_CORRUPT", 500, "Invalid revision");
        return doc;
    }

    private buildIndex(docs: ProjectDoc[], generation: number, pending = false): StoredIndex {
        return {
            formatVersion: 1,
            generation,
            indexPending: pending,
            projects: docs.map((doc) => {
                const file = path.join(this.canvasesDir, doc.projectId, "doc.json");
                return {
                    id: doc.projectId,
                    title: doc.project.title,
                    createdAt: doc.project.createdAt,
                    updatedAt: doc.project.updatedAt,
                    revision: doc.revision,
                    nodeCount: doc.project.nodes.length,
                    connectionCount: doc.project.connections.length,
                    checksum: doc.checksum,
                    docBytes: fs.existsSync(file) ? fs.statSync(file).size : 0,
                };
            }),
        };
    }

    private writeIndex(docs = [...this.activeDocBuffers.values()], pending = false): void {
        this.indexGeneration += 1;
        const index = this.buildIndex(docs, this.indexGeneration, pending);
        writeFileDurable(this.indexCachePath, `${JSON.stringify(index, null, 2)}\n`);
        this.indexPending = pending;
    }

    private loadOrRebuildIndex(): void {
        let stored: StoredIndex | null = null;
        try {
            if (fs.existsSync(this.indexCachePath)) stored = JSON.parse(fs.readFileSync(this.indexCachePath, "utf8")) as StoredIndex;
        } catch {
            stored = null;
        }
        const docs = [...this.activeDocBuffers.values()];
        const consistent =
            stored &&
            Array.isArray(stored.projects) &&
            stored.projects.length === docs.length &&
            docs.every((doc) => stored!.projects.some((entry) => entry.id === doc.projectId && entry.revision === doc.revision && entry.checksum === doc.checksum));
        if (!consistent) {
            this.indexGeneration = stored?.generation || 0;
            this.writeIndex(docs);
            this.logger("warn", "index.rebuilt", { projects: docs.length });
        } else {
            this.indexPending = Boolean(stored!.indexPending);
            this.indexGeneration = stored!.generation || 0;
        }
    }

    private appendJournal(entry: JournalEntry): void {
        fs.mkdirSync(this.journalDir, { recursive: true });
        const fd = fs.openSync(this.journalPath, "a");
        try {
            fs.writeSync(fd, `${JSON.stringify(entry)}\n`, null, "utf8");
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        this.journal.set(entry.requestId, { ...this.journal.get(entry.requestId), ...entry });
    }

    async getSeed(): Promise<BootstrapSeed> {
        const docs = [...this.activeDocBuffers.values()].sort(
            (a, b) => b.project.createdAt.localeCompare(a.project.createdAt) || a.projectId.localeCompare(b.projectId),
        );
        return {
            localStorage: { ...this.localStorageMap },
            canvasStore: {
                projects: docs.map((doc) => structuredClone(doc.project)),
                deletedProjects: [],
                revisions: Object.fromEntries(docs.map((doc) => [doc.projectId, doc.revision])),
            },
            localforage: { ...this.localforageMap },
            blobRefs: structuredClone(this.blobRefs),
        };
    }

    /** Store immutable bytes under blobs/sha256/<digest> and map a localforage media key to that content-addressed blob. */
    async putBlob(storeName: string, key: string, data: Buffer, mimeType: string): Promise<{ ref: BlobRef; deduplicated: boolean }> {
        if (!/^[A-Za-z0-9_:-]{1,200}$/.test(storeName) || typeof key !== "string" || key.length < 1 || key.length > 512) throw new StorageError("INVALID_BLOB_KEY", 400, "Invalid blob store/key");
        const sha256 = sha256Hex(data);
        const target = path.join(this.blobShaDir, sha256);
        let deduplicated = fs.existsSync(target);
        if (!deduplicated) {
            fs.mkdirSync(this.blobShaDir, { recursive: true });
            const tmp = path.join(this.blobsDir, "tmp", `${sha256}.${randomId(6)}.tmp`);
            const fd = fs.openSync(tmp, "w", 0o600);
            try {
                fs.writeSync(fd, data);
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            retryFs(() => fs.renameSync(tmp, target));
        } else if (fs.statSync(target).size !== data.length) {
            deduplicated = false;
            writeFileDurable(target, data);
        }
        const ref: BlobRef = { sha256, bytes: data.length, mimeType: mimeType || "application/octet-stream" };
        const composite = `${storeName}:${key}`;
        if (JSON.stringify(this.blobRefs[composite]) !== JSON.stringify(ref)) {
            this.blobRefs[composite] = ref;
            writeFileDurable(this.blobIndexPath, `${JSON.stringify({ formatVersion: 1, refs: this.blobRefs }, null, 2)}\n`);
        }
        return { ref, deduplicated };
    }

    readBlob(sha256: string): { data: Buffer; mimeType: string } | null {
        if (!/^[a-f0-9]{64}$/.test(sha256)) return null;
        const file = path.join(this.blobShaDir, sha256);
        if (!fs.existsSync(file)) return null;
        let mimeType = "application/octet-stream";
        for (const ref of Object.values(this.blobRefs)) {
            if (ref.sha256 === sha256) { mimeType = ref.mimeType; break; }
        }
        return { data: fs.readFileSync(file), mimeType };
    }

    async setLocalStorage(key: string, value: string | null): Promise<{ ok: true }> {
        if (typeof key !== "string" || key.length === 0 || key.length > 256) throw new StorageError("INVALID_KEY", 400, "Invalid localStorage key");
        if (value !== null && typeof value !== "string") throw new StorageError("INVALID_VALUE", 400, "localStorage value must be a string or null");
        if (key === CONFIG_LOCAL_STORAGE_KEY) {
            if (value === null) {
                removePath(this.encConfigPath);
                delete this.localStorageMap[key];
            } else {
                let ciphertext: string;
                try {
                    ciphertext = await this.secrets.encrypt(value);
                } catch (error) {
                    throw new StorageError("CONFIG_ENCRYPT_UNAVAILABLE", 500, error instanceof Error ? error.message : String(error));
                }
                if (!ciphertext || ciphertext.includes(value)) throw new StorageError("CONFIG_ENCRYPT_FAILED", 500, "Encryption did not produce an opaque ciphertext");
                writeFileDurable(
                    this.encConfigPath,
                    `${JSON.stringify({ format: "infinite-canvas.desktop.config.enc", formatVersion: 1, alg: "dpapi-safeStorage", ciphertext, updatedAt: nowIso() }, null, 2)}\n`,
                );
                this.localStorageMap[key] = value;
            }
            return { ok: true };
        }
        if (value === null) delete this.localStorageMap[key];
        else this.localStorageMap[key] = value;
        // The encrypted config domain is never serialized into the plaintext localStorage KV mirror.
        const persisted = { ...this.localStorageMap };
        delete persisted[CONFIG_LOCAL_STORAGE_KEY];
        writeFileDurable(this.localStorageKvPath, `${JSON.stringify(persisted, null, 2)}\n`);
        return { ok: true };
    }

    async setLocalforage(key: string, value: string | null): Promise<{ ok: true }> {
        if (typeof key !== "string" || key.length === 0 || key.length > 512) throw new StorageError("INVALID_KEY", 400, "Invalid localforage key");
        if (value !== null && typeof value !== "string") throw new StorageError("INVALID_VALUE", 400, "M1a localforage adapter supports JSON/string values only");
        if (key.startsWith("image_files:") || key.startsWith("media_files:")) {
            throw new StorageError("BLOB_STORAGE_NOT_IN_M1A", 501, "Binary media upload is outside the M1a vertical slice");
        }
        if (value === null) delete this.localforageMap[key];
        else this.localforageMap[key] = value;
        writeFileDurable(this.localforageKvPath, `${JSON.stringify(this.localforageMap, null, 2)}\n`);
        return { ok: true };
    }

    /**
     * One-time legacy browser settings import (seed\legacy-browser-config.json).
     * Only structural counts and reference-resolution facts are returned/logged; no setting values or credentials.
     */
    async importLegacyConfig(payload: unknown): Promise<Record<string, unknown>> {
        if (this.localStorageMap[CONFIG_LOCAL_STORAGE_KEY] || fs.existsSync(this.encConfigPath)) {
            return { imported: false, skipped: true, reason: "CONFIG_ALREADY_PRESENT" };
        }
        const rootPayload = payload as { entries?: Record<string, unknown> } | null;
        const entries = rootPayload?.entries;
        if (!entries || typeof entries !== "object") throw new StorageError("LEGACY_CONFIG_INVALID", 422, "Missing entries object");
        const aiEntry = entries.ai_config_store as { state?: { config?: { channels?: unknown[]; [key: string]: unknown }; webdav?: unknown }; version?: number } | undefined;
        const promptEntry = entries.prompt_source_store_v2 as { state?: { sources?: unknown[]; schedule?: unknown }; version?: number } | undefined;
        const state = aiEntry?.state;
        const config = state?.config;
        if (!state || !config || !Array.isArray(config.channels)) throw new StorageError("LEGACY_CONFIG_INVALID", 422, "ai_config_store.state.config.channels is missing");
        const channels = config.channels as Array<{ id?: unknown; name?: unknown; apiKey?: unknown; models?: Array<{ name?: unknown; capability?: unknown }> }>;
        const keyedChannels = channels.filter((channel) => typeof channel.apiKey === "string" && channel.apiKey.trim().length > 0).length;
        const modelRefFields = ["model", "imageModel", "videoModel", "textModel", "audioModel"] as const;
        const modelRefs: Record<string, { valuePresent: boolean; resolves: boolean; normalized?: string }> = {};
        for (const field of modelRefFields) {
            const value = config[field];
            if (typeof value !== "string" || !value.includes("::")) {
                modelRefs[field] = { valuePresent: false, resolves: false };
                continue;
            }
            const separator = value.indexOf("::");
            const channelId = value.slice(0, separator);
            const modelName = value.slice(separator + 2);
            const channel = channels.find((item) => item.id === channelId);
            const resolves = Boolean(channel && Array.isArray(channel.models) && channel.models.some((model) => model.name === modelName));
            modelRefs[field] = { valuePresent: true, resolves };
        }
        const importedAiEntry = structuredClone(aiEntry);
        const importedConfig = importedAiEntry.state!.config as Record<string, unknown>;
        if (!modelRefs.model?.resolves && modelRefs.imageModel?.resolves && typeof config.imageModel === "string") {
            // Legacy single `model` (`default::…`) is no longer a channel reference; keep it coherent with the real image default.
            importedConfig.model = config.imageModel;
            modelRefs.model = { valuePresent: true, resolves: true, normalized: "imageModel" };
        }
        const sources = Array.isArray(promptEntry?.state?.sources) ? (promptEntry!.state!.sources as Array<{ enabled?: unknown }>) : [];
        const schedule = promptEntry?.state?.schedule && typeof promptEntry.state.schedule === "object";
        await this.setLocalStorage(CONFIG_LOCAL_STORAGE_KEY, JSON.stringify(importedAiEntry));
        if (promptEntry && promptEntry.state) await this.setLocalStorage("infinite-canvas:prompt_source_store_v2", JSON.stringify(promptEntry));
        const summary = {
            imported: true,
            skipped: false,
            channels: channels.length,
            channelsWithApiKey: keyedChannels,
            modelRefs,
            promptSources: sources.length,
            promptSourcesEnabled: sources.filter((source) => source.enabled === true).length,
            promptSchedulePresent: schedule,
            configEncrypted: fs.existsSync(this.encConfigPath),
        };
        this.logger("info", "legacyConfig.imported", summary);
        return summary;
    }

    private async commitProjectInternal(params: {
        projectId: string;
        baseRevision: number;
        requestId: string;
        project: unknown;
        intent?: string;
        writer?: string;
    }): Promise<StoredCommitResponse> {
        const { projectId, requestId } = params;
        validateProjectId(projectId);
        if (!Number.isInteger(params.baseRevision) || params.baseRevision < 0) throw new StorageError("INVALID_BASE_REVISION", 400, "baseRevision must be a non-negative integer");
        if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) throw new StorageError("INVALID_REQUEST_ID", 400, "requestId is required");
        validateProjectShape(projectId, params.project);
        const project = params.project;
        const payloadHash = sha256Hex(canonicalJson({ projectId, baseRevision: params.baseRevision, project, intent: params.intent || null }));

        const existingJournal = this.journal.get(requestId);
        const currentBuf = this.activeDocBuffers.get(projectId);
        const current = currentBuf ? structuredClone(currentBuf) : null;
        if (existingJournal) {
            if (existingJournal.payloadHash !== payloadHash || existingJournal.projectId !== projectId) {
                throw new StorageError("IDEMPOTENCY_MISMATCH", 409, "requestId was already used with a different payload");
            }
            if (current && current.revision === existingJournal.targetRevision && current.checksum === existingJournal.checksum) {
                if (existingJournal.phase !== "committed") {
                    this.appendJournal({ ...existingJournal, phase: "committed", committedAt: current.committedAt, indexPending: this.indexPending });
                }
                return { ok: true, revision: current.revision, checksum: current.checksum, committedAt: current.committedAt, indexPending: Boolean(existingJournal.indexPending || this.indexPending), idempotentReplay: true };
            }
            if (existingJournal.phase === "committed") {
                throw new StorageError("CONFLICT", 409, "requestId was committed for an older document revision", {
                    currentRevision: current?.revision ?? 0,
                    currentChecksum: current?.checksum ?? null,
                });
            }
            // phase=begin and current still equals baseRevision: fall through and finish the same target revision.
            if ((current?.revision ?? 0) !== params.baseRevision || existingJournal.targetRevision !== params.baseRevision + 1) {
                throw new StorageError("CONFLICT", 409, "Document changed while request was pending", { currentRevision: current?.revision ?? 0 });
            }
        }

        const currentBase = current?.revision ?? 0;
        if (params.baseRevision !== currentBase) {
            throw new StorageError("CONFLICT", 409, "baseRevision does not match current revision", {
                currentRevision: currentBase,
                currentChecksum: current?.checksum ?? null,
            });
        }
        if (current && hasMeaningfulContent(current.project) && !hasMeaningfulContent(project) && params.intent !== "clear-project") {
            this.logger("warn", "doc.commit.rejectedEmptyOverwrite", { projectId, baseRevision: params.baseRevision, requestId });
            throw new StorageError("EMPTY_OVERWRITE_REJECTED", 422, "Refusing to replace a non-empty project with empty content without explicit intent");
        }

        const checksum = sha256Hex(canonicalJson(project));
        const targetRevision = existingJournal?.targetRevision ?? currentBase + 1;
        const committedAt = nowIso();
        const doc: ProjectDoc = {
            format: "infinite-canvas.desktop.project",
            formatVersion: 1,
            projectId,
            revision: targetRevision,
            parentRevision: currentBase,
            committedAt,
            writer: params.writer || "desktop-shell",
            requestId,
            checksum,
            project: structuredClone(project),
        };
        const beginEntry: JournalEntry = existingJournal || {
            ts: nowIso(),
            requestId,
            payloadHash,
            projectId,
            baseRevision: params.baseRevision,
            targetRevision,
            checksum,
            phase: "begin",
        };
        if (!existingJournal) this.appendJournal(beginEntry);

        const docFile = this.docPath(projectId);
        fs.mkdirSync(this.docDir(projectId), { recursive: true });
        // 1) snapshot the old current revision (copy/hardlink; never move doc.json away)
        if (current) snapshotCurrentFile(docFile, this.revisionPath(projectId, current.revision));
        // 2) write temp + fsync + one atomic replace
        writeFileDurable(docFile, `${JSON.stringify(doc, null, 2)}\n`);
        this.activeDocBuffers.set(projectId, structuredClone(doc));

        // 3) derived index; a failure must not make a committed doc look like a failed commit
        let pending = false;
        try {
            this.writeIndex();
        } catch (error) {
            pending = true;
            this.indexPending = true;
            this.logger("error", "index.pending", { projectId, reason: (error as Error).message });
        }
        const committedEntry: JournalEntry = { ...beginEntry, phase: "committed", committedAt, indexPending: pending };
        this.appendJournal(committedEntry);
        this.commitsTotal += 1;
        this.commitsByProject[projectId] = (this.commitsByProject[projectId] || 0) + 1;
        this.logger("info", "doc.commit.ok", { projectId, revision: targetRevision, checksum: checksum.slice(0, 12), indexPending: pending });
        return { ok: true, revision: targetRevision, checksum, committedAt, indexPending: pending };
    }

    async commitProject(params: Parameters<DesktopDataService["commitProjectInternal"]>[0]): Promise<StoredCommitResponse> {
        return this.commitProjectInternal(params);
    }

    getStatus(): Record<string, unknown> {
        let lastBackupAt: string | null = null;
        try {
            if (fs.existsSync(this.backupRoot)) {
                const dirs = fs
                    .readdirSync(this.backupRoot, { withFileTypes: true })
                    .filter((entry) => entry.isDirectory())
                    .map((entry) => entry.name)
                    .sort();
                lastBackupAt = dirs.length ? dirs[dirs.length - 1] : null;
            }
        } catch {
            lastBackupAt = null;
        }
        return {
            ok: true,
            pid: process.pid,
            root: this.root,
            dataRoot: this.dataRoot,
            backupRoot: this.backupRoot,
            workspaceId: this.workspace.workspaceId,
            schemaVersion: this.workspace.schemaVersion,
            commitsTotal: this.commitsTotal,
            commitsByProject: { ...this.commitsByProject },
            indexPending: this.indexPending,
            lastBackupAt,
            projects: this.scanProjectDocs().map((doc) => ({
                id: doc.projectId,
                title: doc.project.title,
                revision: doc.revision,
                checksum: doc.checksum,
                nodeCount: doc.project.nodes.length,
                connectionCount: doc.project.connections.length,
                updatedAt: doc.project.updatedAt,
            })),
        };
    }

    private collectFiles(dir: string, base = dir): string[] {
        if (!fs.existsSync(dir)) return [];
        const files: string[] = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isFile()) files.push(path.relative(base, full).replaceAll("\\", "/"));
            else if (entry.isDirectory()) files.push(...this.collectFiles(full, base));
        }
        return files.sort();
    }

    buildBackupManifest(rootDir: string, backupId: string): Record<string, unknown> {
        const files = this.collectFiles(rootDir).map((relative) => {
            const absolute = path.join(rootDir, relative);
            return { path: relative, bytes: fs.statSync(absolute).size, sha256: sha256File(absolute) };
        });
        return {
            format: "infinite-canvas.desktop.backup",
            formatVersion: 1,
            backupId,
            createdAt: nowIso(),
            workspaceId: this.workspace.workspaceId,
            schemaVersion: this.workspace.schemaVersion,
            files,
            totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
        };
    }

    async createBackup(prefix = ""): Promise<{ backupId: string; fileCount: number; bytes: number; path: string }> {
        const backupId = `${prefix}${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 17)}-${randomId(3)}`;
        const backupDir = path.join(this.backupRoot, backupId);
        const payloadDir = path.join(backupDir, "payload");
        fs.mkdirSync(payloadDir, { recursive: true });
        for (const name of ["workspace.json", "canvases", "blobs", "kv", "config"]) {
            const source = path.join(this.dataRoot, name);
            if (!fs.existsSync(source)) continue;
            const destination = path.join(payloadDir, name);
            if (fs.statSync(source).isDirectory()) copyDirectory(source, destination);
            else {
                fs.mkdirSync(path.dirname(destination), { recursive: true });
                fs.copyFileSync(source, destination);
            }
        }
        const manifest = this.buildBackupManifest(payloadDir, backupId);
        writeFileDurable(path.join(backupDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
        const result = { backupId, fileCount: (manifest.files as unknown[]).length, bytes: manifest.totalBytes as number, path: backupDir };
        this.logger("info", "backup.ok", result);
        return result;
    }

    async restoreBackup(backupId: string): Promise<{ ok: true; restoredFrom: string; safetyBackupId: string }> {
        if (!/^[A-Za-z0-9._-]{4,100}$/.test(backupId)) throw new StorageError("INVALID_BACKUP_ID", 400, "Invalid backup id");
        const backupDir = path.join(this.backupRoot, backupId);
        const payloadDir = path.join(backupDir, "payload");
        const manifestPath = path.join(backupDir, "manifest.json");
        if (!fs.existsSync(manifestPath) || !fs.existsSync(payloadDir)) throw new StorageError("BACKUP_NOT_FOUND", 404, "Backup not found");
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { format?: string; files?: Array<{ path: string; bytes: number; sha256: string }> };
        if (manifest.format !== "infinite-canvas.desktop.backup" || !Array.isArray(manifest.files)) throw new StorageError("BACKUP_INVALID", 422, "Invalid backup manifest");
        for (const file of manifest.files) {
            const target = path.resolve(payloadDir, file.path);
            if (!target.startsWith(path.resolve(payloadDir) + path.sep) || !fs.existsSync(target)) throw new StorageError("BACKUP_INVALID", 422, `Backup file missing: ${file.path}`);
            if (sha256File(target) !== file.sha256 || fs.statSync(target).size !== file.bytes) throw new StorageError("BACKUP_VERIFY_FAILED", 422, `Backup file verification failed: ${file.path}`);
        }
        // Always protect the current data before replacing it.
        const safety = await this.createBackup("pre-restore-");
        for (const name of ["canvases", "blobs", "kv", "config", "journals", "trash", "archive"]) removePath(path.join(this.dataRoot, name));
        removePath(this.workspacePath);
        for (const name of ["workspace.json", "canvases", "blobs", "kv", "config"]) {
            const source = path.join(payloadDir, name);
            if (!fs.existsSync(source)) continue;
            const destination = path.join(this.dataRoot, name);
            if (fs.statSync(source).isDirectory()) copyDirectory(source, destination);
            else fs.copyFileSync(source, destination);
        }
        await this.loadStateFromDisk();
        this.logger("info", "restore.ok", { restoredFrom: backupId, safetyBackupId: safety.backupId });
        return { ok: true, restoredFrom: backupId, safetyBackupId: safety.backupId };
    }

    async shutdown(): Promise<void> {
        try {
            this.workspace.lastCleanShutdown = true;
            this.workspace.updatedAt = nowIso();
            writeFileDurable(this.workspacePath, `${JSON.stringify(this.workspace, null, 2)}\n`);
        } finally {
            this.logger("info", "storage.stop", { clean: true });
        }
    }
}

export function mapFsError(error: unknown): StorageError {
    if (error instanceof StorageError) return error;
    const errno = error as NodeJS.ErrnoException;
    if (errno?.code === "ENOSPC") return new StorageError("DISK_FULL", 507, "Disk is full");
    if (errno?.code === "EACCES" || errno?.code === "EPERM" || errno?.code === "EBUSY") return new StorageError("EACCES", 503, "Storage is temporarily unavailable");
    return new StorageError("INTERNAL_ERROR", 500, error instanceof Error ? error.message : String(error));
}

export { retryFs };
