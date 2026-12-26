/**
 * Electron utilityProcess entry for the single-writer data service.
 * It never exposes arbitrary filesystem paths; only the HTTP loopback API with a session cookie + CSRF token is served.
 */
import { DesktopDataService, StorageError, mapFsError, type SecretCodec, type ServiceLogger } from "./data-service";
import { createDataHttpServer } from "./http-server";
import { acquireWriterLock, type WriterLock } from "./lock";
import { randomId } from "./canonical";

type ParentPort = {
    on(event: "message", listener: (event: unknown) => void): void;
    postMessage(message: unknown): void;
};

type RpcMessage = {
    type?: string;
    id?: string;
    method?: string;
    params?: Record<string, unknown>;
    op?: string;
    value?: unknown;
    ok?: boolean;
    result?: unknown;
    error?: { code?: string; message?: string };
    entry?: Record<string, unknown>;
};

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
if (!parentPort) {
    // Running under plain Node is only supported through the library (tests); this entrypoint is for Electron utilityProcess.
    console.error("[data-service] utilityProcess parentPort is unavailable");
    process.exit(2);
}

const outgoing = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

function requestMain<T>(op: string, value?: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const id = randomId(8);
        outgoing.set(id, { resolve: resolve as (value: unknown) => void, reject });
        parentPort!.postMessage({ type: "secret-request", id, op, value });
    });
}

const secrets: SecretCodec = {
    encrypt: (plaintext) => requestMain<string>("encrypt", plaintext),
    decrypt: (ciphertext) => requestMain<string>("decrypt", ciphertext),
};

const logger: ServiceLogger = (level, event, fields) => {
    parentPort!.postMessage({ type: "log", entry: { ts: new Date().toISOString(), level, component: "data-service", event, ...fields } });
};

let lock: WriterLock | null = null;
let service: DesktopDataService | null = null;
let httpServer: Awaited<ReturnType<typeof createDataHttpServer>> | null = null;
let stopping = false;

function reply(id: string | undefined, ok: boolean, result?: unknown, error?: { code: string; message: string }): void {
    if (!id) return;
    parentPort!.postMessage({ type: "rpc-result", id, ok, result, error });
}

async function handleRpc(message: RpcMessage): Promise<void> {
    try {
        if (!service) throw new StorageError("DATA_SERVICE_NOT_READY", 503, "Data service is not initialized");
        let result: unknown;
        if (message.method === "getBootstrapSeed") result = await service.getSeed();
        else if (message.method === "createBackup") result = await service.createBackup();
        else if (message.method === "getStatus") result = service.getStatus();
        else if (message.method === "importLegacyConfig") result = await service.importLegacyConfig(message.params?.payload);
        else throw new StorageError("UNKNOWN_RPC", 400, `Unknown RPC method: ${String(message.method)}`);
        reply(message.id, true, result);
    } catch (error) {
        const mapped = mapFsError(error);
        reply(message.id, false, undefined, { code: mapped.code, message: mapped.message });
    }
}

async function stop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    try {
        if (httpServer) await httpServer.close();
        if (service) await service.shutdown();
    } catch (error) {
        parentPort!.postMessage({ type: "log", entry: { ts: new Date().toISOString(), level: "error", component: "data-service", event: "storage.stop.failed", message: (error as Error).message } });
    } finally {
        if (lock) await lock.release().catch(() => undefined);
        parentPort!.postMessage({ type: "stopped" });
        setTimeout(() => process.exit(0), 30);
    }
}

parentPort.on("message", (event: unknown) => {
    const message = ((event as { data?: unknown })?.data ?? event) as RpcMessage;
    if (!message || typeof message !== "object") return;
    if (message.type === "secret-result" && message.id) {
        const pending = outgoing.get(message.id);
        if (!pending) return;
        outgoing.delete(message.id);
        if (message.ok) pending.resolve(message.value);
        else pending.reject(new Error(message.error?.message || message.error?.code || "Secret operation failed"));
        return;
    }
    if (message.type === "rpc") {
        void handleRpc(message);
        return;
    }
    if (message.type === "shutdown") {
        void stop();
    }
});

async function main(): Promise<void> {
    const root = process.env.IC_ROOT;
    const dataRoot = process.env.IC_DATA_ROOT;
    const backupRoot = process.env.IC_BACKUP_ROOT;
    const coreDist = process.env.IC_CORE_DIST;
    const sessionToken = process.env.IC_SESSION_TOKEN;
    const csrfToken = process.env.IC_CSRF_TOKEN;
    const port = Number(process.env.IC_UI_PORT || "17380");
    if (!root || !dataRoot || !coreDist || !sessionToken || !csrfToken || !Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new StorageError("INVALID_DATA_SERVICE_CONFIG", 400, "Required data-service environment is missing");
    }
    lock = await acquireWriterLock(dataRoot);
    service = new DesktopDataService({ root, dataRoot, backupRoot, secrets, logger });
    await service.init();
    httpServer = createDataHttpServer({
        service,
        coreDistDir: coreDist,
        host: "127.0.0.1",
        port,
        sessionToken,
        csrfToken,
        onSeedChanged: (seed) => parentPort!.postMessage({ type: "seed-updated", seed }),
    });
    const listening = await httpServer.listen();
    parentPort!.postMessage({ type: "ready", port: listening.port, pid: process.pid, lock: lock.name });
    logger("info", "data-service.listening", { port: listening.port });
}

main().catch((error: unknown) => {
    const mapped = mapFsError(error);
    parentPort!.postMessage({
        type: "fatal",
        error: { code: mapped.code, message: mapped.message, status: mapped.status },
    });
    setTimeout(() => process.exit(1), 30);
});

process.on("uncaughtException", (error) => {
    parentPort!.postMessage({ type: "log", entry: { ts: new Date().toISOString(), level: "error", component: "data-service", event: "uncaughtException", message: error.message } });
});
process.on("unhandledRejection", (error) => {
    parentPort!.postMessage({ type: "log", entry: { ts: new Date().toISOString(), level: "error", component: "data-service", event: "unhandledRejection", message: error instanceof Error ? error.message : String(error) } });
});
