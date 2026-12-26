/**
 * Preload for the v1.1 local-mode window. v1.1 keeps UI-only settings (model defaults/system prompt and the
 * prompt-source list) in renderer localStorage. Seed it before page scripts run so migrated offline preferences
 * (all remote prompt refresh disabled) apply on the very first document. The seed contains no API keys.
 */
import fs from "node:fs";

try {
    const arg = process.argv.find((item) => item.startsWith("--v11-bootstrap="));
    const file = arg ? arg.slice("--v11-bootstrap=".length) : process.env.IC_V11_BOOTSTRAP;
    if (file) {
        const seed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        for (const [key, value] of Object.entries(seed)) {
            if (typeof value === "string") localStorage.setItem(key, value);
            else if (value !== undefined) localStorage.setItem(key, JSON.stringify(value));
        }
    }
} catch {
    /* A missing/corrupt seed must not prevent the official v1.1 UI from loading. */
}
