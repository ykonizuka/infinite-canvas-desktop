import net from "node:net";
import os from "node:os";
import path from "node:path";
import { sha256Hex } from "./canonical";

/**
 * OS-managed exclusive writer lock.
 *
 * On Windows a named pipe instance is exclusive while its first server is listening and the OS releases it
 * automatically if the owning process exits/crashes. On POSIX a Unix-domain socket path is used.
 */
export function writerLockName(dataRoot: string): string {
    const normalized = path.resolve(dataRoot).replaceAll("\\", "/").toLowerCase();
    const digest = sha256Hex(normalized).slice(0, 24);
    if (process.platform === "win32") return `\\\\.\\pipe\\infinite-canvas-data-${digest}`;
    return path.join(os.tmpdir(), `infinite-canvas-data-${digest}.sock`);
}

export type WriterLock = {
    name: string;
    release: () => Promise<void>;
};

export class LockUnavailableError extends Error {
    readonly code = "ROOT_LOCKED_BY_OTHER_INSTANCE";
    constructor(name: string) {
        super(`A writer already holds the data lock (${name})`);
        this.name = "LockUnavailableError";
    }
}

export function acquireWriterLock(dataRoot: string): Promise<WriterLock> {
    const name = writerLockName(dataRoot);
    return new Promise((resolve, reject) => {
        const server = net.createServer((socket) => {
            // Only serves as lock ownership. Never exchange data on this channel.
            socket.end();
        });
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            server.close();
            reject(new Error(`LOCK_ACQUIRE_TIMEOUT: ${name}`));
        }, 3000);
        server.once("error", (error: NodeJS.ErrnoException) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error.code === "EADDRINUSE" || error.code === "EACCES") reject(new LockUnavailableError(name));
            else reject(error);
        });
        server.listen(name, () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            server.unref();
            resolve({
                name,
                release: () =>
                    new Promise<void>((releaseResolve) => {
                        server.close(() => releaseResolve());
                        // net.Server.close waits for existing connections; lock server closes idle probe sockets immediately.
                        setTimeout(releaseResolve, 250);
                    }),
            });
        });
    });
}

/** Returns true when a live writer answers on this root's lock endpoint. Read-only, never acquires the lock. */
export function probeWriterLock(dataRoot: string, timeoutMs = 700): Promise<boolean> {
    const name = writerLockName(dataRoot);
    return new Promise((resolve) => {
        const socket = net.connect({ path: name });
        let done = false;
        const finish = (value: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            socket.destroy();
            resolve(value);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        socket.once("connect", () => finish(true));
        socket.once("error", () => finish(false));
    });
}
