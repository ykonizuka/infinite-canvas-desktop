#!/usr/bin/env node
/** 0.5.0-beta.2 runtime patch: unlimited adaptive video polling, transient-error retry, restore old poll-paused tasks, Beta default port 17396. */
const fs = require("node:fs");
const path = require("node:path");

function applyBeta2Patches(sourceRoot, replaceOnce) {
    const tasks = path.join(sourceRoot, "packages", "server", "src", "models", "tasks.ts");
    replaceOnce(tasks,
        'export class ModelTasks {',
        `/** Adaptive wait before the next video-query: first 2 min every 2.5s, then 5s (<10 min), 10s (<30 min), long-running cap 20s. Transient query errors back off exponentially, capped at 30s. No total duration/attempt limit. */
export function nextVideoPollDelayMs(elapsedMs: number, consecutiveErrors = 0): number {
    const elapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
    const pendingDelay = elapsed < 2 * 60_000 ? 2500 : elapsed < 10 * 60_000 ? 5000 : elapsed < 30 * 60_000 ? 10000 : 20000;
    if (consecutiveErrors <= 0) return pendingDelay;
    const errorBackoff = Math.min(30000, 2500 * 2 ** Math.min(consecutiveErrors - 1, 4));
    return Math.max(pendingDelay, errorBackoff);
}

export class ModelTasks {`,
        "beta.2 adaptive video poll policy");
    replaceOnce(tasks,
        '            if (record.snapshot.status !== "running") continue;\n            if (record.remote) this.launch(record);',
        '            // beta.2: old tasks paused only because the former 120-attempt limit was reached resume by querying the original remote task (never by POSTing again).\n            // Connection-changed / unverified pauses are deliberately left for the user to reconfigure.\n            if (record.snapshot.status === "paused" && code === "MODEL_TASK_PAUSED" && record.remote && record.remote.channelFingerprint) {\n                this.launch(record);\n                continue;\n            }\n            if (record.snapshot.status !== "running") continue;\n            if (record.remote) this.launch(record);',
        "beta.2 auto-resume old poll-paused tasks");
    replaceOnce(tasks,
        `                const remote = record.remote!;
                for (let attempt = 0; attempt < 120; attempt++) {
                    signal.throwIfAborted();
                    const result = await executeModel(this.storage, { action: "video-query", call: remote.call }, signal, onText, { taskId, remote });
                    if (typeof result === "object" && "collection" in result) {
                        await save({ status: "completed", result });
                        return;
                    }
                    if (attempt < 119) await delay(2500, undefined, { signal });
                }
                await save({ status: "paused", code: "MODEL_TASK_PAUSED" });`,
        `                const remote = record.remote!;
                // beta.2: no fixed attempt or elapsed-time limit. Poll until the upstream/script explicitly reports failure,
                // the connection needs user reconfiguration, the user cancels, or a verified media result is saved.
                // IC_VIDEO_POLL_SPEED is a test-only wall-clock accelerator; default 1 keeps the documented schedule unchanged.
                const pollSpeed = (() => { const value = Number(process.env.IC_VIDEO_POLL_SPEED); return Number.isFinite(value) && value > 0 ? value : 1; })();
                let pollElapsedMs = 0;
                let consecutiveErrors = 0;
                let queryCount = 0;
                for (;;) {
                    signal.throwIfAborted();
                    queryCount += 1;
                    let queryError: unknown;
                    let result: Awaited<ReturnType<typeof executeModel>> | undefined;
                    try {
                        result = await executeModel(this.storage, { action: "video-query", call: remote.call }, signal, onText, { taskId, remote });
                    } catch (error) {
                        if (signal.aborted) throw error;
                        queryError = error;
                    }
                    if (queryError !== undefined) {
                        const { code, message } = modelErrorInfo(queryError);
                        if (code === "MODEL_VIDEO_CONNECTION_CHANGED" || code === "MODEL_LOCAL_VIDEO_CONNECTION_UNVERIFIED") {
                            await save({ status: "paused", code });
                            return;
                        }
                        if (code === "MODEL_TASK_FAILED") {
                            await save({ status: "failed", code, message });
                            return;
                        }
                        consecutiveErrors += 1;
                        // Network errors, HTTP 5xx/timeouts, unknown statuses and missing fields are transient: keep status running and retry.
                        logger.warn("Video poll temporarily failed; keeping task running", { taskId, code, consecutiveErrors, queryCount });
                    } else {
                        consecutiveErrors = 0;
                        if (result && typeof result === "object" && "collection" in result) {
                            // Persist the verified media once; after this the worker exits without further queries or downloads.
                            await save({ status: "completed", result });
                            return;
                        }
                    }
                    const scheduleDelayMs = nextVideoPollDelayMs(pollElapsedMs, consecutiveErrors);
                    const waitMs = Math.max(1, Math.round(scheduleDelayMs * pollSpeed));
                    await delay(waitMs, undefined, { signal });
                    pollElapsedMs += scheduleDelayMs;
                }`,
        "beta.2 unlimited adaptive polling loop");
}
module.exports = { applyBeta2Patches };
