import { contextBridge, ipcRenderer } from "electron";

/**
 * Minimal sandboxed preload. Exposes only the synchronous boot seed needed before app modules evaluate.
 * Secrets that are never needed synchronously (Agent token, session cookie) are not exposed here.
 */
try {
    const seed = ipcRenderer.sendSync("desktop:seed") as { localStorage?: Record<string, string>; csrfToken?: string; appVersion?: string; coreVersion?: string } | undefined;
    contextBridge.exposeInMainWorld("__desktopBridge", {
        updateCheck: () => ipcRenderer.invoke("desktop:update-check"),
        updateApply: () => ipcRenderer.invoke("desktop:update-apply"),
        updateStatus: () => ipcRenderer.invoke("desktop:update-status"),
        updateRollback: () => ipcRenderer.invoke("desktop:update-rollback"),
        bootstrap: {
            localStorage: seed?.localStorage && typeof seed.localStorage === "object" ? seed.localStorage : {},
            csrfToken: typeof seed?.csrfToken === "string" ? seed.csrfToken : "",
            appVersion: typeof seed?.appVersion === "string" ? seed.appVersion : "",
            coreVersion: typeof seed?.coreVersion === "string" ? seed.coreVersion : "",
        },
    });
} catch {
    // If preload is loaded outside our desktop host (e.g., plain browser test), leave the bridge absent.
}
