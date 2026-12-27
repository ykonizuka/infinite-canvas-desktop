import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LOCATION_FILE = "location.json";
export const MAX_LOCATION_DEPTH = 16;

export function defaultDesktopRoot(): string {
    return path.resolve(process.env.INFINITE_CANVAS_ROOT || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "InfiniteCanvas"));
}

function isDirectory(dir: string): boolean {
    try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/** Read a root's location.json pointer. Supports the documented object shape and a plain absolute-path string. */
export function readLocationPointer(root: string): string | null {
    try {
        if (path.basename(root).toLowerCase() === "core" || path.basename(root).toLowerCase() === "runtime") return null;
        const raw = fs.readFileSync(path.join(root, LOCATION_FILE), "utf8");
        const parsed = JSON.parse(raw) as unknown;
        const target = typeof parsed === "string" ? parsed : parsed && typeof parsed === "object" ? (parsed as { target?: unknown }).target : undefined;
        if (typeof target !== "string" || !target.trim() || !path.isAbsolute(target)) return null;
        return path.resolve(target);
    } catch {
        return null;
    }
}

export type LocatedRoot = { root: string; initialRoot: string; chain: string[]; defaultRoot: string; updateDefaultPointer: boolean };

/** Follow location.json pointers from the requested root (or the fixed default root). Cycles/broken targets stop safely at the last valid root. */
export function resolveDesktopRoot(requestedRoot?: string, defaultRootOverride?: string): LocatedRoot {
    const defaultRoot = defaultRootOverride ? path.resolve(defaultRootOverride) : defaultDesktopRoot();
    const initialRoot = path.resolve(requestedRoot || defaultRoot);
    const chain: string[] = [];
    let current = initialRoot;
    const seen = new Set<string>();
    for (let depth = 0; depth < MAX_LOCATION_DEPTH && !seen.has(current); depth += 1) {
        chain.push(current); seen.add(current);
        const pointer = readLocationPointer(current);
        if (!pointer || pointer === current || !isDirectory(pointer)) break;
        current = pointer;
    }
    // Only a launch that originated from (or resolves through) the fixed default root may update its pointer.
    let defaultResolved = defaultRoot; const defaultSeen = new Set<string>();
    for (let depth = 0; depth < MAX_LOCATION_DEPTH && !defaultSeen.has(defaultResolved); depth += 1) {
        defaultSeen.add(defaultResolved); const pointer = readLocationPointer(defaultResolved);
        if (!pointer || pointer === defaultResolved || !isDirectory(pointer)) break;
        defaultResolved = pointer;
    }
    const requestedDefault = initialRoot.toLowerCase() === defaultRoot.toLowerCase();
    return { root: current, initialRoot, chain, defaultRoot, updateDefaultPointer: requestedDefault || defaultResolved.toLowerCase() === current.toLowerCase() };
}
