export type DesktopProject = {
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

export type DesktopSeed = {
    localStorage: Record<string, string>;
    canvasStore: {
        projects: DesktopProject[];
        deletedProjects: { id: string; deletedAt: string }[];
        revisions: Record<string, number>;
    };
    localforage: Record<string, string>;
    blobRefs?: Record<string, { sha256: string; bytes: number; mimeType: string }>;
};

type BridgeState = {
    localStorage: Record<string, string>;
    csrfToken: string;
    appVersion: string;
};

export type DesktopBridge = { bootstrap?: BridgeState };

export type DesktopAdapterControl = {
    flush(): Promise<void>;
    isReady(): boolean;
    lastError(): string | null;
};

declare global {
    interface Window {
        __desktopBridge?: DesktopBridge;
        __desktopAdapter?: DesktopAdapterControl;
        __flushCanvasStore?: () => Promise<void>;
    }
}

export class DesktopRequestError extends Error {
    constructor(
        public readonly code: string,
        public readonly status: number,
        message?: string,
    ) {
        super(message || code);
        this.name = "DesktopRequestError";
    }
}

type Deferred = { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void };

function createDeferred(): Deferred {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

export const desktopRuntime = {
    bridge: (typeof window !== "undefined" ? window.__desktopBridge?.bootstrap : undefined) as BridgeState | undefined,
    leaseId: null as string | null,
    seed: null as DesktopSeed | null,
    ready: false,
    lastError: null as string | null,
    readyDeferred: createDeferred(),
    bootstrapPromise: null as Promise<DesktopSeed> | null,
    hydratedDomains: ["canvas", "assets", "config", "promptSources", "plugins"],
};

export function isDesktopHost(): boolean {
    return Boolean(desktopRuntime.bridge);
}

export function csrfToken(): string {
    return desktopRuntime.bridge?.csrfToken || "";
}

export async function desktopFetch<T = unknown>(pathname: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const method = init.method || "GET";
    const headers: Record<string, string> = { "x-desktop-csrf": csrfToken() };
    let body: string | undefined;
    if (init.body !== undefined) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(init.body);
    }
    let response: Response;
    try {
        response = await fetch(pathname, { method, headers, body, credentials: "same-origin", cache: "no-store" });
    } catch (error) {
        throw new DesktopRequestError("DESKTOP_NETWORK_ERROR", 0, error instanceof Error ? error.message : String(error));
    }
    let payload: Record<string, unknown> = {};
    try {
        payload = (await response.json()) as Record<string, unknown>;
    } catch {
        payload = {};
    }
    if (!response.ok) {
        throw new DesktopRequestError(String(payload.code || `HTTP_${response.status}`), response.status, typeof payload.error === "string" ? payload.error : undefined);
    }
    return payload as T;
}

export function ensureBootstrap(): Promise<DesktopSeed> {
    if (desktopRuntime.seed) return Promise.resolve(desktopRuntime.seed);
    if (!desktopRuntime.bootstrapPromise) {
        desktopRuntime.bootstrapPromise = desktopFetch<{ leaseId: string; seed: DesktopSeed }>("/__desktop/session/bootstrap", { method: "POST", body: {} })
            .then((result) => {
                desktopRuntime.leaseId = result.leaseId;
                desktopRuntime.seed = result.seed;
                return result.seed;
            })
            .catch((error) => {
                desktopRuntime.bootstrapPromise = null;
                throw error;
            });
    }
    return desktopRuntime.bootstrapPromise;
}

export function markDesktopReady(): void {
    if (desktopRuntime.ready) return;
    desktopRuntime.ready = true;
    desktopRuntime.readyDeferred.resolve();
}

export function markDesktopFailed(error: unknown): void {
    desktopRuntime.lastError = error instanceof Error ? error.message : String(error);
    if (!desktopRuntime.ready) desktopRuntime.readyDeferred.reject(new Error(desktopRuntime.lastError));
}

export function waitForDesktopReady(): Promise<void> {
    return desktopRuntime.readyDeferred.promise;
}

/** Deterministic JSON used only for detecting which project object changed on the renderer side. */
export function stableStringify(value: unknown): string {
    if (value === null || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
    if (typeof value === "string") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item === undefined ? null : item)).join(",")}]`;
    if (typeof value === "object") {
        const record = value as Record<string, unknown>;
        return `{${Object.keys(record)
            .filter((key) => record[key] !== undefined)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
            .join(",")}}`;
    }
    return "null";
}

export function randomRequestId(): string {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return `req_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
