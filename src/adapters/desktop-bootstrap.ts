import { flushCanvasCommits } from "./localforage";
import { flushLocalStorageWrites, installLocalStorageShim } from "./local-storage";
import { desktopRuntime, desktopFetch, ensureBootstrap, isDesktopHost, markDesktopFailed, markDesktopReady } from "./runtime";

/**
 * First import in the desktop build of the official web entry.
 * Runs before React/Zustand/i18n modules so the synchronous localStorage reads at module scope are satisfied by
 * the memory shim seeded from the data service, never by the Chromium profile.
 */
if (isDesktopHost()) {
    installLocalStorageShim(desktopRuntime.bridge?.localStorage || {});
    window.__desktopAdapter = {
        async flush(): Promise<void> {
            await ensureBootstrap();
            await desktopRuntime.readyDeferred.promise;
            await flushLocalStorageWrites();
            await flushCanvasCommits();
        },
        isReady: () => desktopRuntime.ready,
        lastError: () => desktopRuntime.lastError,
    };
    void initializeDesktopRuntime();
}

async function waitForPersistHydration(persist: { hasHydrated?: () => boolean; onFinishHydration?: (listener: () => void) => () => void } | undefined, label: string): Promise<void> {
    if (!persist) return;
    if (persist.hasHydrated?.()) return;
    await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
                unsubscribe?.();
            } catch {
                /* ignore */
            }
            if (error) reject(error);
            else resolve();
        };
        const timer = window.setTimeout(() => finish(new Error(`${label} hydration timed out`)), 8000);
        const unsubscribe = persist.onFinishHydration?.(() => finish());
        if (persist.hasHydrated?.()) finish();
    });
}

async function initializeDesktopRuntime(): Promise<void> {
    try {
        await ensureBootstrap();
        const [canvasModule, assetModule, configModule, promptModule, pluginModule] = await Promise.all([
            import("@/stores/canvas/use-canvas-store"),
            import("@/stores/use-asset-store"),
            import("@/stores/use-config-store"),
            import("@/stores/use-prompt-source-store"),
            import("@/stores/canvas/use-plugin-store"),
        ]);
        await Promise.all([
            waitForPersistHydration(canvasModule.useCanvasStore.persist, "canvas"),
            waitForPersistHydration(assetModule.useAssetStore.persist, "assets"),
            waitForPersistHydration(configModule.useConfigStore.persist, "config"),
            waitForPersistHydration(promptModule.usePromptSourceStore.persist, "promptSources"),
            waitForPersistHydration(pluginModule.usePluginStore.persist, "plugins"),
        ]);
        if (!desktopRuntime.leaseId) throw new Error("Missing desktop lease");
        await desktopFetch("/__desktop/session/ready", {
            method: "POST",
            body: { leaseId: desktopRuntime.leaseId, hydratedDomains: desktopRuntime.hydratedDomains },
        });
        markDesktopReady();
        document.documentElement.dataset.desktopReady = "1";
        try {
            await flushLocalStorageWrites();
        } catch (error) {
            // A failed persistence attempt after ready must be visible, not silently treated as saved.
            markDesktopFailed(error);
            showDesktopFatal(error);
        }
    } catch (error) {
        markDesktopFailed(error);
        showDesktopFatal(error);
    }
}

function showDesktopFatal(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    // Never include document content or secrets in the on-screen error. Keep the technical message short and local.
    const existing = document.getElementById("desktop-fatal");
    if (existing) existing.remove();
    const panel = document.createElement("div");
    panel.id = "desktop-fatal";
    panel.setAttribute("role", "alert");
    panel.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:#141416;color:#f2f2f3;font:14px/1.7 'Microsoft YaHei',sans-serif;padding:24px;";
    const card = document.createElement("div");
    card.style.cssText = "max-width:620px;background:#1f1f23;border:1px solid #3a3a42;border-radius:12px;padding:24px 28px;";
    const title = document.createElement("div");
    title.textContent = "无法加载本地数据";
    title.style.cssText = "font-size:18px;font-weight:600;margin-bottom:8px;";
    const detail = document.createElement("div");
    detail.textContent = `保存/读取被阻止：${message.slice(0, 240)}。应用没有把空状态写回，也不会改用临时目录。`;
    detail.style.cssText = "color:#c9c9cf;margin-bottom:16px;white-space:pre-wrap;";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.textContent = "重试";
    retry.style.cssText = "padding:8px 18px;border-radius:8px;background:#4c8bf5;color:#fff;border:0;cursor:pointer;";
    retry.addEventListener("click", () => window.location.reload());
    card.append(title, detail, retry);
    panel.append(card);
    document.body.append(panel);
}
