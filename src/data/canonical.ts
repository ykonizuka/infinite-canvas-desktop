import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Deterministic JSON: object keys sorted recursively; arrays keep order. */
export function canonicalJson(value: unknown): string {
    if (value === null || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
    if (typeof value === "string") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
    if (typeof value === "object") {
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record)
            .filter((key) => record[key] !== undefined)
            .sort();
        return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
    }
    return "null";
}

export function sha256Hex(data: string | Buffer): string {
    return createHash("sha256").update(data).digest("hex");
}

export function sha256File(filePath: string): string {
    return sha256Hex(fs.readFileSync(filePath));
}

export function randomId(bytes = 16): string {
    return randomBytes(bytes).toString("hex");
}

export function nowIso(): string {
    return new Date().toISOString();
}

/** Synchronous sleep used only by tiny retry loops inside the isolated data process. */
export function sleepSync(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Retry transient Windows sharing/antivirus errors on rename. */
export function retryFs<T>(operation: () => T, delaysMs: number[] = [50, 150, 400, 800]): T {
    let lastError: unknown;
    for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
        try {
            return operation();
        } catch (error) {
            lastError = error;
            const code = (error as NodeJS.ErrnoException).code;
            if (!code || !["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"].includes(code)) throw error;
            if (attempt < delaysMs.length) sleepSync(delaysMs[attempt]);
        }
    }
    throw lastError;
}

export function fsyncDirectoryBestEffort(dirPath: string): void {
    // Node on Windows cannot open a directory handle for fsync; this is best-effort and documented as such.
    if (process.platform === "win32") return;
    let fd: number | undefined;
    try {
        fd = fs.openSync(dirPath, "r");
        fs.fsyncSync(fd);
    } catch {
        /* best effort */
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

export function writeFileDurable(filePath: string, data: string | Buffer): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}-${randomId(4)}`;
    const fd = fs.openSync(tmp, "w");
    try {
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    retryFs(() => fs.renameSync(tmp, filePath));
    try {
        fs.chmodSync(filePath, 0o600);
    } catch {
        /* Windows ACL comes from the user root */
    }
    fsyncDirectoryBestEffort(path.dirname(filePath));
}

/** Copy current document to a revision snapshot using copy + atomic rename (never renames the current file). */
export function snapshotCurrentFile(currentPath: string, snapshotPath: string): void {
    if (!fs.existsSync(currentPath)) return;
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    const tmp = `${snapshotPath}.tmp-${process.pid}-${randomId(4)}`;
    fs.copyFileSync(currentPath, tmp, fs.constants.COPYFILE_EXCL);
    const fd = fs.openSync(tmp, "r+");
    try {
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    retryFs(() => fs.renameSync(tmp, snapshotPath));
    fsyncDirectoryBestEffort(path.dirname(snapshotPath));
}

/** Remove a directory tree safely under a known parent. */
export function removePath(target: string): void {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export function copyDirectory(source: string, destination: string): void {
    if (!fs.existsSync(source)) return;
    fs.mkdirSync(destination, { recursive: true });
    fs.cpSync(source, destination, { recursive: true, force: true, preserveTimestamps: true, verbatimSymlinks: false });
}
