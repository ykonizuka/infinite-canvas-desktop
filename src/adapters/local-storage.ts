import { desktopRuntime, desktopFetch, ensureBootstrap, isDesktopHost, markDesktopReady, waitForDesktopReady } from "./runtime";

/**
 * localStorage is browser-global with no bundler alias. The desktop bootstrap installs this memory-backed shim
 * synchronously before any app module evaluates, so stores that read localStorage at module scope see the
 * decrypted/durable seed instead of an empty Chromium profile.
 */
const MEMORY_ONLY_KEYS = new Set(["canvas-agent-url", "canvas-agent-token"]);
let installed = false;
let data = new Map<string, string>();
let writeChain: Promise<void> = Promise.resolve();
let pendingWrites = 0;
let lastWriteError: Error | null = null;

function serializeKey(key: string): string {
    return encodeURIComponent(String(key));
}

function enqueuePersist(key: string, value: string | null): void {
    pendingWrites += 1;
    writeChain = writeChain
        .then(async () => {
            await waitForDesktopReady();
            await desktopFetch(`/__desktop/kv/local-storage/${serializeKey(key)}`, {
                method: "PUT",
                body: { leaseId: desktopRuntime.leaseId, value },
            });
        })
        .catch((error) => {
            lastWriteError = error instanceof Error ? error : new Error(String(error));
        })
        .finally(() => {
            pendingWrites -= 1;
        });
}

const shim = {
    get length(): number {
        return data.size;
    },
    key(index: number): string | null {
        return Array.from(data.keys())[index] ?? null;
    },
    getItem(key: string): string | null {
        const normalized = String(key);
        // Agent connection credentials are never persisted; M1a has no hosted Agent yet.
        if (MEMORY_ONLY_KEYS.has(normalized)) return data.has(normalized) ? data.get(normalized)! : null;
        return data.has(normalized) ? data.get(normalized)! : null;
    },
    setItem(key: string, value: string): void {
        const normalized = String(key);
        const serialized = String(value);
        data.set(normalized, serialized);
        // Memory-only keys deliberately stay out of the data service and any Chromium storage.
        if (!MEMORY_ONLY_KEYS.has(normalized)) enqueuePersist(normalized, serialized);
    },
    removeItem(key: string): void {
        const normalized = String(key);
        data.delete(normalized);
        if (!MEMORY_ONLY_KEYS.has(normalized)) enqueuePersist(normalized, null);
    },
    clear(): void {
        for (const key of Array.from(data.keys())) {
            data.delete(key);
            if (!MEMORY_ONLY_KEYS.has(key)) enqueuePersist(key, null);
        }
    },
};

export function installLocalStorageShim(seed: Record<string, string>): void {
    if (!isDesktopHost()) return;
    data = new Map<string, string>();
    for (const [key, value] of Object.entries(seed || {})) {
        // Memory-only Agent connection keys may be seeded into RAM by the main process each launch, but they are
        // never written to the data service, Chromium storage, logs or backups.
        if (typeof value !== "string") continue;
        data.set(key, value);
    }
    // Re-apply the persisted theme because index.html's inline theme script intentionally was removed from the desktop build.
    try {
        const themeRaw = data.get("infinite-canvas:theme_store");
        const theme = themeRaw ? (JSON.parse(themeRaw) as { state?: { theme?: string } }).state?.theme : undefined;
        if (theme === "light" || theme === "dark") {
            document.documentElement.classList.toggle("dark", theme === "dark");
            document.documentElement.style.colorScheme = theme;
        }
    } catch {
        /* theme is a disposable preference */
    }
    if (installed) return;
    installed = true;
    try {
        Object.defineProperty(window, "localStorage", { configurable: true, enumerable: true, get: () => shim });
    } catch {
        // Extremely defensive fallback: patch Storage.prototype methods for same-origin code.
        try {
            Storage.prototype.getItem = function (key: string) {
                return shim.getItem(key);
            };
            Storage.prototype.setItem = function (key: string, value: string) {
                shim.setItem(key, value);
            };
            Storage.prototype.removeItem = function (key: string) {
                shim.removeItem(key);
            };
            Storage.prototype.clear = function () {
                shim.clear();
            };
            Storage.prototype.key = function (index: number) {
                return shim.key(index);
            };
        } catch {
            /* no-op; desktop bootstrap will report missing shim through storage behavior */
        }
    }
}

export async function flushLocalStorageWrites(): Promise<void> {
    await ensureBootstrap();
    // If bootstrap finished but the ready handshake is still being driven by desktop-bootstrap, wait for it.
    await waitForDesktopReady();
    if (lastWriteError) {
        const error = lastWriteError;
        lastWriteError = null;
        throw error;
    }
    // Pump until no queued writes remain (new writes can be appended while awaiting).
    for (let guard = 0; guard < 100; guard += 1) {
        const previous = pendingWrites;
        const chain = writeChain;
        await chain;
        if (lastWriteError) {
            const error = lastWriteError;
            lastWriteError = null;
            throw error;
        }
        if (pendingWrites === 0 && chain === writeChain && previous === 0) return;
        if (pendingWrites === previous && chain === writeChain) return;
    }
}

/** Exposed only for the M1a PoC/acceptance harness to verify local-storage does not flush before ready. */
export function __markReadyForAdapterTest(): void {
    markDesktopReady();
}
