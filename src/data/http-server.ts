import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import { BRIDGE_CONTRACT_VERSION, DesktopDataService, StorageError, mapFsError } from "./data-service";

export type DataHttpServerOptions = {
    service: DesktopDataService;
    coreDistDir: string;
    host?: string;
    port: number;
    sessionToken: string;
    csrfToken: string;
    onSeedChanged?: (seed: Awaited<ReturnType<DesktopDataService["getSeed"]>>) => void;
};

type Lease = { id: string; state: "issued" | "ready"; createdAt: string; hydratedDomains?: string[] };

const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".map": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
};

const CSP = [
    "default-src 'self'",
    "script-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    "connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
].join("; ");

function safeEqual(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
}

function parseCookies(header: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of (header || "").split(";")) {
        const index = part.indexOf("=");
        if (index < 1) continue;
        out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    }
    return out;
}

function readBody(req: IncomingMessage, limit = 4 * 1024 * 1024): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > limit) {
                reject(new StorageError("PAYLOAD_TOO_LARGE", 413, "Request body exceeds limit"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            if (size === 0) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
                reject(new StorageError("INVALID_JSON", 400, "Request body is not valid JSON"));
            }
        });
        req.on("error", (error) => reject(error));
    });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.end(body);
}

export function createDataHttpServer(options: DataHttpServerOptions): {
    server: http.Server;
    listen: () => Promise<{ port: number }>;
    close: () => Promise<void>;
    getLeaseState: () => { state: string | null; id: string | null };
    invalidateLease: () => void;
} {
    const { service, coreDistDir, sessionToken, csrfToken } = options;
    const host = options.host || "127.0.0.1";
    const port = options.port;
    let activeLease: Lease | null = null;

    const isTrustedOrigin = (origin: string | undefined): boolean => {
        if (!origin) return true; // native tools / same-origin GETs without Origin; CSRF still required for writes
        return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
    };
    const isTrustedHost = (value: string | undefined): boolean => value === `127.0.0.1:${port}` || value === `localhost:${port}`;

    const authenticate = (req: IncomingMessage, res: ServerResponse, requireCsrf: boolean): boolean => {
        if (!isTrustedHost(req.headers.host)) {
            sendJson(res, 403, { ok: false, code: "ORIGIN_REJECTED", error: "Host is not allowed" });
            return false;
        }
        if (!isTrustedOrigin(req.headers.origin)) {
            sendJson(res, 403, { ok: false, code: "ORIGIN_REJECTED", error: "Origin is not allowed" });
            return false;
        }
        const cookies = parseCookies(req.headers.cookie);
        if (!cookies.ic_session || !safeEqual(cookies.ic_session, sessionToken)) {
            sendJson(res, 401, { ok: false, code: "AUTH_REQUIRED", error: "Session cookie is missing or invalid" });
            return false;
        }
        if (requireCsrf) {
            const header = req.headers["x-desktop-csrf"];
            const supplied = Array.isArray(header) ? header[0] : header;
            if (!supplied || !safeEqual(supplied, csrfToken)) {
                sendJson(res, 403, { ok: false, code: "CSRF_REJECTED", error: "CSRF header is missing or invalid" });
                return false;
            }
        }
        return true;
    };

    const checkLeaseForWrite = (payload: Record<string, unknown>, res: ServerResponse): Lease | null => {
        const leaseId = typeof payload.leaseId === "string" ? payload.leaseId : "";
        if (!activeLease || activeLease.id !== leaseId) {
            sendJson(res, 409, { ok: false, code: "DESKTOP_LEASE_EXPIRED", error: "Lease is unknown or superseded; reload required" });
            return null;
        }
        if (activeLease.state !== "ready") {
            sendJson(res, 409, { ok: false, code: "DESKTOP_LEASE_NOT_READY", error: "Session has not completed bootstrap -> ready" });
            return null;
        }
        return activeLease;
    };

    const serveStatic = (req: IncomingMessage, res: ServerResponse, pathname: string): void => {
        if (req.method !== "GET" && req.method !== "HEAD") {
            res.statusCode = 405;
            res.end("Method Not Allowed");
            return;
        }
        if (pathname === "/config.js") {
            res.statusCode = 200;
            res.setHeader("Content-Type", "text/javascript; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Content-Security-Policy", CSP);
            res.end('window.__RUNTIME_CONFIG__ = { ANALYTICS_GA4_ID: "", ANALYTICS_BAIDU_ID: "" };\n');
            return;
        }
        let decoded: string;
        try {
            decoded = decodeURIComponent(pathname);
        } catch {
            res.statusCode = 400;
            res.end("Bad Request");
            return;
        }
        if (decoded.includes("\0") || decoded.includes("..")) {
            res.statusCode = 400;
            res.end("Bad Request");
            return;
        }
        const root = path.resolve(coreDistDir);
        let relative = decoded.replace(/^\/+/, "");
        const looksLikeFile = Boolean(path.extname(relative));
        let filePath = path.resolve(root, relative);
        if (!filePath.startsWith(root + path.sep) && filePath !== root) {
            res.statusCode = 403;
            res.end("Forbidden");
            return;
        }
        if (!looksLikeFile || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
            // SPA history fallback (routes such as /canvas or /canvas/:id) -> index.html, but never fall back for missing assets.
            if (looksLikeFile) {
                res.statusCode = 404;
                res.setHeader("Content-Type", "text/plain; charset=utf-8");
                res.end("Not Found");
                return;
            }
            filePath = path.join(root, "index.html");
        }
        let bytes: Buffer;
        try {
            bytes = fs.readFileSync(filePath);
        } catch {
            res.statusCode = 404;
            res.end("Not Found");
            return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const isIndex = path.resolve(filePath) === path.resolve(root, "index.html");
        res.statusCode = 200;
        res.setHeader("Content-Type", MIME[ext] || "application/octet-stream");
        res.setHeader("Content-Security-Policy", CSP);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Cache-Control", isIndex ? "no-store" : "no-cache");
        if (req.method === "HEAD") res.end();
        else res.end(bytes);
    };

    const server = http.createServer((req, res) => {
        void (async () => {
            try {
                const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
                const pathname = url.pathname;
                if (pathname === "/__desktop/health" && req.method === "GET") {
                    sendJson(res, 200, { ok: true, service: "infinite-canvas-data", version: "0.1.0-m1a", bridgeApi: BRIDGE_CONTRACT_VERSION });
                    return;
                }
                if (!pathname.startsWith("/__desktop/")) {
                    serveStatic(req, res, pathname);
                    return;
                }
                if (pathname === "/__desktop/session/bootstrap" && req.method === "POST") {
                    if (!authenticate(req, res, true)) return;
                    // Drain body so keep-alive connections stay healthy, but bootstrap takes no trust from it.
                    await readBody(req);
                    const lease: Lease = { id: `lease_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`, state: "issued", createdAt: new Date().toISOString() };
                    activeLease = lease;
                    const seed = await service.getSeed();
                    sendJson(res, 200, {
                        ok: true,
                        leaseId: lease.id,
                        bridgeContractVersion: BRIDGE_CONTRACT_VERSION,
                        dataSchemaVersion: 1,
                        seed,
                    });
                    return;
                }
                if (pathname === "/__desktop/session/ready" && req.method === "POST") {
                    if (!authenticate(req, res, true)) return;
                    const body = (await readBody(req)) as { leaseId?: string; hydratedDomains?: unknown };
                    if (!activeLease || activeLease.id !== body.leaseId) {
                        sendJson(res, 409, { ok: false, code: "DESKTOP_LEASE_EXPIRED", error: "Lease is unknown or superseded" });
                        return;
                    }
                    if (activeLease.state !== "issued") {
                        sendJson(res, 409, { ok: false, code: "DESKTOP_LEASE_INVALID", error: "Lease was already ready" });
                        return;
                    }
                    if (!Array.isArray(body.hydratedDomains) || body.hydratedDomains.some((item) => typeof item !== "string")) {
                        sendJson(res, 400, { ok: false, code: "INVALID_HYDRATED_DOMAINS", error: "hydratedDomains must be a string array" });
                        return;
                    }
                    activeLease = { ...activeLease, state: "ready", hydratedDomains: body.hydratedDomains as string[] };
                    sendJson(res, 200, { ok: true, leaseId: activeLease.id, state: "ready" });
                    return;
                }
                if (pathname === "/__desktop/status" && req.method === "GET") {
                    if (!authenticate(req, res, false)) return;
                    sendJson(res, 200, {
                        ...service.getStatus(),
                        lease: activeLease ? { id: activeLease.id, state: activeLease.state, hydratedDomains: activeLease.hydratedDomains || [] } : null,
                        uiPort: port,
                    });
                    return;
                }
                if (pathname.startsWith("/__desktop/blob/") && req.method === "GET") {
                    if (!authenticate(req, res, false)) return;
                    const sha = pathname.slice("/__desktop/blob/".length);
                    const blob = service.readBlob(sha);
                    if (!blob) {
                        sendJson(res, 404, { ok: false, code: "BLOB_NOT_FOUND", error: "Blob is missing" });
                        return;
                    }
                    res.writeHead(200, {
                        "Content-Type": blob.mimeType,
                        "Content-Length": String(blob.data.length),
                        "Cache-Control": "private, max-age=31536000, immutable",
                        "X-Content-Type-Options": "nosniff",
                    });
                    res.end(blob.data);
                    return;
                }
                if (pathname.startsWith("/__desktop/canvas/") && req.method === "PUT") {
                    if (!authenticate(req, res, true)) return;
                    const projectId = pathname.slice("/__desktop/canvas/".length);
                    const body = (await readBody(req)) as Record<string, unknown>;
                    if (!checkLeaseForWrite(body, res)) return;
                    const result = await service.commitProject({
                        projectId,
                        baseRevision: Number(body.baseRevision),
                        requestId: String(body.requestId || ""),
                        project: body.project,
                        intent: typeof body.intent === "string" ? body.intent : undefined,
                        writer: "desktop-shell",
                    });
                    sendJson(res, 200, result);
                    return;
                }
                if (pathname.startsWith("/__desktop/kv/local-storage/") && req.method === "PUT") {
                    if (!authenticate(req, res, true)) return;
                    const key = decodeURIComponent(pathname.slice("/__desktop/kv/local-storage/".length));
                    const body = (await readBody(req)) as Record<string, unknown>;
                    if (!checkLeaseForWrite(body, res)) return;
                    const result = await service.setLocalStorage(key, body.value === null ? null : String(body.value));
                    try {
                        options.onSeedChanged?.(await service.getSeed());
                    } catch {
                        /* seed push is an optimization for synchronous reload seeds; the durable write already succeeded */
                    }
                    sendJson(res, 200, result);
                    return;
                }
                if (pathname.startsWith("/__desktop/kv/localforage/") && req.method === "PUT") {
                    if (!authenticate(req, res, true)) return;
                    const key = decodeURIComponent(pathname.slice("/__desktop/kv/localforage/".length));
                    const body = (await readBody(req)) as Record<string, unknown>;
                    if (!checkLeaseForWrite(body, res)) return;
                    const result = await service.setLocalforage(key, body.value === null ? null : String(body.value));
                    sendJson(res, 200, result);
                    return;
                }
                if (pathname === "/__desktop/maintenance/backup" && req.method === "POST") {
                    if (!authenticate(req, res, true)) return;
                    const body = (await readBody(req)) as Record<string, unknown>;
                    if (!checkLeaseForWrite(body, res)) return;
                    const result = await service.createBackup();
                    sendJson(res, 200, { ok: true, ...result });
                    return;
                }
                if (pathname === "/__desktop/maintenance/restore" && req.method === "POST") {
                    if (!authenticate(req, res, true)) return;
                    const body = (await readBody(req)) as Record<string, unknown>;
                    if (!checkLeaseForWrite(body, res)) return;
                    const result = await service.restoreBackup(String(body.backupId || ""));
                    sendJson(res, 200, result);
                    return;
                }
                sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: "Unknown desktop endpoint" });
            } catch (error) {
                const mapped = mapFsError(error);
                if (mapped.status >= 500) serviceLogger(service, mapped);
                sendJson(res, mapped.status, { ok: false, code: mapped.code, error: mapped.message, ...(mapped.detail ? { detail: mapped.detail } : {}) });
            }
        })();
    });

    const listen = (): Promise<{ port: number }> =>
        new Promise((resolve, reject) => {
            const onError = (error: NodeJS.ErrnoException) => {
                server.off("listening", onListening);
                if (error.code === "EADDRINUSE") reject(new StorageError("PORT_UI_IN_USE", 409, `Port ${port} is already in use`));
                else reject(error);
            };
            const onListening = () => {
                server.off("error", onError);
                resolve({ port });
            };
            server.once("error", onError);
            server.once("listening", onListening);
            server.listen(port, host);
        });

    return {
        server,
        listen,
        close: () =>
            new Promise<void>((resolve) => {
                server.close(() => resolve());
                server.closeAllConnections?.();
                setTimeout(resolve, 500);
            }),
        getLeaseState: () => ({ state: activeLease?.state || null, id: activeLease?.id || null }),
        invalidateLease: () => {
            activeLease = null;
        },
    };
}

function serviceLogger(service: DesktopDataService, error: StorageError): void {
    // The data-service process installs a logger separately; keep this helper minimal to avoid leaking payloads.
    void service;
    void error;
}
