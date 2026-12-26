import {
    desktopFetch,
    desktopRuntime,
    ensureBootstrap,
    isDesktopHost,
    randomRequestId,
    stableStringify,
    waitForDesktopReady,
    type DesktopProject,
    type DesktopSeed,
} from "./runtime";

/**
 * Desktop localforage adapter (M1a PoC for the P-01 alternative).
 *
 * - Generic keys are stored through the data-service KV endpoint (string/JSON values only in M1a).
 * - The official canvas store receives project-grained persistence here: the whole-store setItem is diffed against
 *   the last server-confirmed project snapshots and only changed projects are committed, with their own revision/CAS.
 * - The browser IndexedDB/localStorage profile is never read or written.
 */
const CANVAS_STORE_KEY = "infinite-canvas:canvas_store";
const DEFAULT_NAME = "infinite-canvas";
const DEFAULT_STORE = "app_state";

type CanvasProjection = {
    objects: Map<string, DesktopProject>;
    snapshots: Map<string, string>;
    revisions: Map<string, number>;
    deletedProjects: { id: string; deletedAt: string }[];
    order: string[];
};

let defaultStoreName = DEFAULT_STORE;
let projection: CanvasProjection | null = null;
let commitChain: Promise<void> = Promise.resolve();
let lastCommitError: Error | null = null;
const commitStats = { attempts: 0, succeeded: 0, projectIds: [] as string[], revisionAfterByProject: {} as Record<string, number> };

if (typeof window !== "undefined" && isDesktopHost()) {
    (window as unknown as { __desktopAdapterStats?: typeof commitStats }).__desktopAdapterStats = commitStats;
}

async function ensureProjection(): Promise<CanvasProjection> {
    if (projection) return projection;
    const seed = await ensureBootstrap();
    const source = seed.canvasStore || { projects: [], deletedProjects: [], revisions: {} };
    const next: CanvasProjection = {
        objects: new Map(),
        snapshots: new Map(),
        revisions: new Map(),
        deletedProjects: (source.deletedProjects || []).map((item) => ({ ...item })),
        order: [],
    };
    for (const project of source.projects || []) {
        if (!project || typeof project.id !== "string") continue;
        const copy = structuredClone(project);
        next.objects.set(project.id, copy);
        next.snapshots.set(project.id, stableStringify(copy));
        next.revisions.set(project.id, Number(source.revisions?.[project.id]) || 0);
        next.order.push(project.id);
    }
    projection = next;
    return next;
}

function canvasStoreString(view: CanvasProjection): string {
    const projects = view.order.map((id) => view.objects.get(id)).filter((item): item is DesktopProject => Boolean(item));
    return JSON.stringify({ state: { projects, deletedProjects: view.deletedProjects }, version: 0 });
}

async function commitCanvasStore(value: string): Promise<void> {
    await waitForDesktopReady();
    const view = await ensureProjection();
    let parsed: { state?: { projects?: DesktopProject[]; deletedProjects?: { id: string; deletedAt: string }[] } };
    try {
        parsed = typeof value === "string" ? JSON.parse(value) : (value as typeof parsed);
    } catch (error) {
        throw new Error(`Cannot parse canvas store payload: ${error instanceof Error ? error.message : String(error)}`);
    }
    const nextProjects = Array.isArray(parsed.state?.projects) ? parsed.state!.projects! : [];
    try {
        for (const project of nextProjects) {
            if (!project || typeof project.id !== "string") throw new Error("Canvas project has no string id");
            const canonical = stableStringify(project);
            const previousSnapshot = view.snapshots.get(project.id);
            if (previousSnapshot === canonical) continue; // unchanged project: zero writes
            const baseRevision = view.revisions.get(project.id) || 0;
            const requestId = randomRequestId();
            commitStats.attempts += 1;
            const result = await desktopFetch<{ revision: number; checksum: string; indexPending: boolean }>(`/__desktop/canvas/${encodeURIComponent(project.id)}`, {
                method: "PUT",
                body: { leaseId: desktopRuntime.leaseId, baseRevision, requestId, project },
            });
            const copy = structuredClone(project);
            view.objects.set(project.id, copy);
            view.snapshots.set(project.id, canonical);
            view.revisions.set(project.id, result.revision);
            if (!view.order.includes(project.id)) view.order.unshift(project.id);
            commitStats.succeeded += 1;
            commitStats.projectIds.push(project.id);
            commitStats.revisionAfterByProject[project.id] = result.revision;
            if (desktopRuntime.seed) desktopRuntime.seed.canvasStore.revisions[project.id] = result.revision;
        }
        lastCommitError = null;
    } catch (error) {
        lastCommitError = error instanceof Error ? error : new Error(String(error));
        throw lastCommitError;
    }
}

function genericKey(storeName: string, key: string): string {
    return `${storeName}:${key}`;
}

async function getGeneric<T>(storeName: string, key: string): Promise<T | null> {
    const seed: DesktopSeed = await ensureBootstrap();
    const composite = genericKey(storeName, key);
    const blobRef = seed.blobRefs?.[composite];
    if (blobRef) {
        try {
            const response = await fetch(`/__desktop/blob/${blobRef.sha256}`, { credentials: "same-origin", cache: "force-cache" });
            if (!response.ok) return null;
            return new Blob([await response.arrayBuffer()], { type: blobRef.mimeType }) as unknown as T;
        } catch {
            return null;
        }
    }
    const value = seed.localforage[composite];
    return value === undefined ? null : (value as unknown as T);
}

function containsBinary(value: unknown): boolean {
    if (value instanceof Blob || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true;
    if (Array.isArray(value)) return value.some(containsBinary);
    if (value && typeof value === "object") return Object.values(value as Record<string, unknown>).some(containsBinary);
    return false;
}

async function setGeneric<T>(storeName: string, key: string, value: T): Promise<T> {
    await ensureBootstrap();
    await waitForDesktopReady();
    let serialized: string;
    if (typeof value === "string") serialized = value;
    else if (containsBinary(value)) {
        throw new Error("DESKTOP_BLOB_STORAGE_NOT_IN_M1A");
    } else {
        serialized = JSON.stringify(value);
    }
    if (serialized === undefined) throw new Error("Unsupported localforage value");
    const composite = genericKey(storeName, key);
    await desktopFetch(`/__desktop/kv/localforage/${encodeURIComponent(composite)}`, {
        method: "PUT",
        body: { leaseId: desktopRuntime.leaseId, value: serialized },
    });
    if (desktopRuntime.seed) desktopRuntime.seed.localforage[composite] = serialized;
    return value;
}

async function removeGeneric(storeName: string, key: string): Promise<void> {
    await ensureBootstrap();
    await waitForDesktopReady();
    const composite = genericKey(storeName, key);
    await desktopFetch(`/__desktop/kv/localforage/${encodeURIComponent(composite)}`, {
        method: "PUT",
        body: { leaseId: desktopRuntime.leaseId, value: null },
    });
    if (desktopRuntime.seed) delete desktopRuntime.seed.localforage[composite];
}

function createStore(storeName: string) {
    return {
        get name() {
            return DEFAULT_NAME;
        },
        get storeName() {
            return storeName;
        },
        async getItem<T>(key: string): Promise<T | null> {
            if (storeName === DEFAULT_STORE && key === CANVAS_STORE_KEY) {
                const view = await ensureProjection();
                // The official Zustand storage wrapper calls JSON.parse on this value: localforage returns strings.
                return canvasStoreString(view) as unknown as T;
            }
            return getGeneric<T>(storeName, key);
        },
        async setItem<T>(key: string, value: T): Promise<T> {
            if (storeName === DEFAULT_STORE && key === CANVAS_STORE_KEY) {
                const run = commitChain.then(() => commitCanvasStore(value as unknown as string));
                commitChain = run.then(
                    () => undefined,
                    () => undefined,
                );
                await run;
                return value;
            }
            return setGeneric(storeName, key, value);
        },
        async removeItem(key: string): Promise<void> {
            if (storeName === DEFAULT_STORE && key === CANVAS_STORE_KEY) {
                throw new Error("DESKTOP_CANVAS_STORE_CLEAR_NOT_SUPPORTED_M1A");
            }
            return removeGeneric(storeName, key);
        },
        async clear(): Promise<void> {
            if (storeName === DEFAULT_STORE) throw new Error("DESKTOP_DEFAULT_STORE_CLEAR_NOT_SUPPORTED_M1A");
            const seed = await ensureBootstrap();
            const prefix = `${storeName}:`;
            const keys = Object.keys(seed.localforage).filter((key) => key.startsWith(prefix));
            for (const key of keys) await removeGeneric(storeName, key.slice(prefix.length));
        },
        async iterate<T>(iteratee: (value: T, key: string, iterationNumber: number) => unknown): Promise<void> {
            const keys = await (this as { keys(): Promise<string[]> }).keys();
            let index = 1;
            for (const key of keys) {
                const value = await (this as { getItem(key: string): Promise<T | null> }).getItem(key);
                if (value === null) continue;
                await iteratee(value, key, index);
                index += 1;
            }
        },
        async keys(): Promise<string[]> {
            const seed = await ensureBootstrap();
            const prefix = `${storeName}:`;
            return Object.keys(seed.localforage)
                .filter((key) => key.startsWith(prefix))
                .map((key) => key.slice(prefix.length));
        },
        async length(): Promise<number> {
            return (await (this as { keys(): Promise<string[]> }).keys()).length;
        },
        async key(index: number): Promise<string | null> {
            return (await (this as { keys(): Promise<string[]> }).keys())[index] ?? null;
        },
        config(options?: { name?: string; storeName?: string }): void {
            if (options?.storeName) storeName = options.storeName;
        },
        async ready(): Promise<void> {
            await ensureBootstrap();
        },
        async dropInstance(): Promise<void> {
            throw new Error("DESKTOP_DROP_INSTANCE_NOT_SUPPORTED_M1A");
        },
    };
}

const defaultStore = createStore(DEFAULT_STORE);

const desktopLocalforage = {
    ...defaultStore,
    INDEXEDDB: "asyncStorage",
    WEBSQL: "webSQLStorage",
    LOCALSTORAGE: "localStorageWrapper",
    config(options?: { name?: string; storeName?: string }): void {
        if (options?.storeName) defaultStoreName = options.storeName;
        defaultStore.config({ ...options, storeName: defaultStoreName });
    },
    createInstance(options?: { name?: string; storeName?: string }) {
        return createStore(options?.storeName || DEFAULT_STORE);
    },
    async getItem<T>(key: string): Promise<T | null> {
        return defaultStore.getItem<T>(key);
    },
    async setItem<T>(key: string, value: T): Promise<T> {
        return defaultStore.setItem<T>(key, value);
    },
    async removeItem(key: string): Promise<void> {
        return defaultStore.removeItem(key);
    },
    async clear(): Promise<void> {
        return defaultStore.clear();
    },
    async keys(): Promise<string[]> {
        return defaultStore.keys();
    },
    async iterate<T>(iteratee: (value: T, key: string, iterationNumber: number) => unknown): Promise<void> {
        return defaultStore.iterate<T>(iteratee);
    },
    async length(): Promise<number> {
        return defaultStore.length();
    },
    async key(index: number): Promise<string | null> {
        return defaultStore.key(index);
    },
    async ready(): Promise<void> {
        return defaultStore.ready();
    },
    async dropInstance(): Promise<void> {
        return defaultStore.dropInstance();
    },
};

export async function flushCanvasCommits(): Promise<void> {
    await ensureBootstrap();
    await waitForDesktopReady();
    await commitChain;
    if (lastCommitError) {
        const error = lastCommitError;
        lastCommitError = null;
        throw error;
    }
}

export default desktopLocalforage;
