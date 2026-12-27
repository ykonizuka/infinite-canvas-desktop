#!/usr/bin/env node
"use strict";
/**
 * 0.5.0-beta.2 video polling integration against the real hardened local server and local mock upstream.
 * No real HappyWan requests and no user keys. Accelerated scenarios use IC_VIDEO_POLL_SPEED; --long-default
 * runs the unmodified default schedule for >6.75 minutes to prove it no longer pauses after 5 minutes/120 polls.
 */
const fs = require("node:fs"); const path = require("node:path"); const http = require("node:http"); const { spawn } = require("node:child_process"); const crypto = require("node:crypto");
const DESKTOP = path.resolve(__dirname, ".."); const CORE = path.join(DESKTOP, ".work", "v11-beta2-build", "core", "cli", "dist", "index.js"); const LONG = process.argv.includes("--long-default");
const OUT = path.join(DESKTOP, "artifacts", LONG ? "v11-m5-beta2-polling-long-default.json" : "v11-m5-beta2-polling-tests.json");
const TOKEN = crypto.randomBytes(24).toString("hex"); const KEY = "sk-mock-beta2-dummy-not-real"; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const raw = fs.readFileSync(path.join(DESKTOP, "src", "adapters", "v11", "happywan.tsx"), "utf8").match(/String\.raw`([\s\S]*?)`\),/)[1];
// Build the exact same source as the bundled built-in script (assertCallScript compares it byte-for-byte).
const ts = require(path.join(DESKTOP, "node_modules", "typescript"));
const templateTs = path.join(DESKTOP, ".work", "v11-m3-build", "work", "source", "packages", "model-runtime", "src", "call-scripts", "template.ts");
const templateJs = ts.transpileModule(fs.readFileSync(templateTs, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const templateModule = { exports: {} }; new Function("module", "exports", templateJs)(templateModule, templateModule.exports);
const SCRIPT = templateModule.exports.createCallScriptSource("video", raw);
const report = { startedAt: new Date().toISOString(), mode: LONG ? "default-schedule-long" : "accelerated-scenarios", checks: {}, scenarios: {} };
function walk(dir, out = []) { if (!fs.existsSync(dir)) return out; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p, out); else out.push(p); } return out; }
function base(port) { return `http://127.0.0.1:${port}`; }
function auth(token = TOKEN) { return { "x-desktop-token": token }; }
function jsonHeaders(token = TOKEN) { return { ...auth(token), "content-type": "application/json" }; }
class Mock {
    constructor() { this.postCount = 0; this.pollCount = 0; this.videoGetCount = 0; this.polls = []; this.behavior = () => ({ body: { output: { task_status: "PENDING" } } }); this.firstPollAt = null; this.postAuthSeen = []; this.server = http.createServer((req, res) => this.handle(req, res)); }
    async start() { await new Promise((r) => this.server.listen(0, "127.0.0.1", r)); this.port = this.server.address().port; return this; }
    async stop() { await new Promise((r) => this.server.close(() => r())); }
    async handle(req, res) {
        const url = new URL(req.url, "http://127.0.0.1"); const chunks = []; for await (const c of req) chunks.push(c);
        if (req.method === "POST" && url.pathname === "/api/v1/services/aigc/video-generation/video-synthesis") {
            this.postCount += 1; this.postAuthSeen.push(req.headers.authorization === `Bearer ${KEY}`); const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (body.parameters?.audio !== false || body.parameters?.resolution !== "720P" || body.parameters?.ratio !== "16:9" || body.parameters?.duration !== 30) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "bad mock request shape" })); return; }
            res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ output: { task_id: "mock-task-" + this.port } })); return;
        }
        if (req.method === "GET" && url.pathname.startsWith("/api/v1/tasks/")) {
            const now = Date.now(); if (this.firstPollAt === null) this.firstPollAt = now; this.pollCount += 1; this.polls.push({ at: now, path: url.pathname, bearer: req.headers.authorization === `Bearer ${KEY}` });
            res.setHeader("content-type", "application/json");
            const action = this.behavior({ pollCount: this.pollCount, now, firstPollAt: this.firstPollAt, mock: this });
            if (action.socketDestroy) { req.socket.destroy(); return; }
            res.writeHead(action.httpStatus || 200); res.end(JSON.stringify(action.body !== undefined ? action.body : { output: { task_status: "RUNNING" } })); return;
        }
        if (req.method === "GET" && url.pathname === "/mock-video.mp4") {
            this.videoGetCount += 1; const bytes = Buffer.from("FAKE-MP4-BYTES-BETA2-" + "0123456789abcdef".repeat(128)); res.writeHead(200, { "content-type": "video/mp4", "content-length": bytes.length }); res.end(bytes); return;
        }
        res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "not found" }));
    }
}
function pendingBody() { return { output: { task_status: "RUNNING" } }; }
function successAction(m) { return { body: { output: { task_status: "SUCCEEDED", video_url: `http://127.0.0.1:${m.port}/mock-video.mp4` } } }; }
async function startCore(root, port, speed) {
    fs.mkdirSync(root, { recursive: true }); const logPath = path.join(root, "server-test.log"); const fd = fs.openSync(logPath, "a");
    const env = { ...process.env, INFINITE_CANVAS_DESKTOP_TOKEN: TOKEN, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };
    delete env.ELECTRON_RUN_AS_NODE; delete env.IC_V11_DESKTOP_TOKEN; if (speed !== undefined) env.IC_VIDEO_POLL_SPEED = String(speed); else delete env.IC_VIDEO_POLL_SPEED;
    const child = spawn(process.execPath, [CORE, "serve", "--data-dir", path.join(root, "data-v11"), "--port", String(port), "--skip-plugins"], { cwd: path.dirname(CORE), env, stdio: ["ignore", fd, fd], windowsHide: true });
    child.once("exit", () => { try { fs.closeSync(fd); } catch { /* */ } });
    const deadline = Date.now() + 50000;
    while (Date.now() < deadline) {
        try { const h = await fetch(base(port) + "/health"); const r = await fetch(base(port) + "/api/channels", { headers: auth() }); if (h.ok && r.status === 200) return child; } catch { /* waiting */ }
        if (child.exitCode !== null) throw new Error("mock core exited early code=" + child.exitCode + " log=" + fs.readFileSync(logPath, "utf8").slice(-500).replace(/[0-9a-f]{40,}/g, "[redacted]"));
        await sleep(200);
    }
    try { child.kill(); } catch { /* */ } throw new Error("core start timeout");
}
async function stopCore(child) { if (!child || child.exitCode !== null) return; const ended = new Promise((r) => child.once("exit", r)); child.kill(); await Promise.race([ended, sleep(8000)]); if (child.exitCode === null) { try { spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* */ } await sleep(800); } }
async function putChannel(port, mock) {
    const channels = [{ id: "mock-channel", name: "Mock HappyWan", baseUrl: `http://127.0.0.1:${mock.port}`, groups: [{ id: "mock-group", name: "Mock", apiKey: KEY, models: [{ name: "happywan", capability: "video", scriptId: "happywan-video" }] }] }];
    const r = await fetch(base(port) + "/api/channels", { method: "PUT", headers: jsonHeaders(), body: JSON.stringify({ channels, clientId: "beta2-poll-test" }) }); if (!r.ok) throw new Error("PUT channels failed " + r.status + " " + (await r.text()).slice(0, 160));
}
function makeRequest() { return { action: "video", call: { groupId: "mock-group", model: "happywan", scriptId: "happywan-video", script: SCRIPT, systemPrompt: "", reasoningEffort: "auto" }, prompt: "mock short video", options: { resolution: "720p", ratio: "16:9", seconds: 30, generateAudio: false } }; }
async function submit(port, taskId) { const r = await fetch(base(port) + "/api/models/task", { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ taskId, request: makeRequest() }) }); const text = await r.text(); if (r.status !== 202) throw new Error("submit " + taskId + " status " + r.status + " " + text.slice(0, 240)); return JSON.parse(text); }
async function getTask(port, taskId) { const r = await fetch(base(port) + `/api/models/task/${encodeURIComponent(taskId)}?after=probe-${Date.now()}`, { headers: auth() }); if (r.status !== 200) throw new Error("get task " + r.status + " " + (await r.text()).slice(0, 200)); return await r.json(); }
async function waitFor(fn, timeout = 40000, interval = 20) { const deadline = Date.now() + timeout; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > deadline) throw new Error("waitFor timeout"); await sleep(interval); } }
function mediaFiles(root, task) { if (!task?.result?.key) return []; return walk(path.join(root, "data-v11", "assets", "media")).filter((p) => !p.endsWith(".json")).map((p) => ({ name: path.basename(p), bytes: fs.statSync(p).size })); }
async function scenario(name, portNum, speed, setupMock, body) {
    const root = path.join(DESKTOP, ".work", "m5-poll-" + name); fs.rmSync(root, { recursive: true, force: true }); const mock = await new Mock().start(); setupMock(mock); let core;
    try { core = await startCore(root, portNum, speed); await putChannel(portNum, mock); const r = await body({ root, port: portNum, mock, core }); report.scenarios[name] = r; report.checks[name] = Boolean(r.passed); console.log("SCENARIO", name, r.passed ? "PASS" : "FAIL", r.summary || ""); }
    catch (e) { report.scenarios[name] = { passed: false, error: String(e.stack || e).slice(0, 1000), mock: { postCount: mock.postCount, pollCount: mock.pollCount, videoGetCount: mock.videoGetCount } }; report.checks[name] = false; console.log("SCENARIO", name, "ERROR", String(e.message || e).slice(0, 240)); }
    finally { await stopCore(core); try { await mock.stop(); } catch { /* */ } }
}
async function longDefault() {
    const port = 18119; const root = path.join(DESKTOP, ".work", "m5-poll-long-default"); fs.rmSync(root, { recursive: true, force: true }); const mock = await new Mock().start(); let core;
    mock.behavior = ({ now, firstPollAt, mock }) => (now - firstPollAt >= 405000 ? successAction(mock) : { body: pendingBody() });
    try {
        core = await startCore(root, port, undefined); await putChannel(port, mock); const taskId = "long-default-6min75"; await submit(port, taskId);
        report.longTaskId = taskId; report.start = Date.now(); const pollTimer = setInterval(async () => { try { const t = await getTask(port, taskId); const progress = { state: "running", elapsedMs: Date.now() - report.start, taskStatus: t.status, mockPolls: mock.pollCount, mockPosts: mock.postCount, mockVideoGets: mock.videoGetCount, updatedAt: new Date().toISOString() }; fs.writeFileSync(OUT, JSON.stringify({ ...report, progress }, null, 2) + "\n"); } catch { /* */ } }, 5000);
        let final;
        try { final = await waitFor(async () => { const t = await getTask(port, taskId); if (t.status === "completed" || t.status === "failed" || t.status === "paused") return t; return null; }, 500000, 500); } finally { clearInterval(pollTimer); }
        report.end = Date.now(); report.wallMs = report.end - report.start; report.finalTask = final; report.mock = { postCount: mock.postCount, pollCount: mock.pollCount, videoGetCount: mock.videoGetCount, postAuthSeen: mock.postAuthSeen.every(Boolean), tasksAuthSeen: mock.polls.every((p) => p.bearer) }; report.mediaFiles = mediaFiles(root, final); report.firstPollAfterStartMs = mock.firstPollAt - report.start; report.lastPollAtMs = mock.polls.length ? mock.polls[mock.polls.length - 1].at - report.start : null;
        const gaps = mock.polls.slice(1).map((p, i) => p.at - mock.polls[i].at); report.pollGapSummaryMs = { min: Math.min(...gaps), max: Math.max(...gaps), median: gaps.slice().sort((a, b) => a - b)[Math.floor(gaps.length / 2)], samplesFirst: gaps.slice(0, 8), samplesLast: gaps.slice(-6) };
        report.checks = { ranPastOldFiveMinutes: report.wallMs > 390000, stillPollingAfterOldFiveMinuteWindow: mock.polls.some((p) => p.at - report.start > 360000) && mock.pollCount >= 100, adaptiveBackoffObserved: report.pollGapSummaryMs.median >= 4500 && report.pollGapSummaryMs.samplesFirst.every((g) => g >= 2300), completedOnlyAfterSuccess: final.status === "completed" && final.result && final.result.collection === "media", mediaPersisted: report.mediaFiles.length > 0 && report.mediaFiles[0].bytes > 1000, exactlyOneSubmit: mock.postCount === 1 && mock.postAuthSeen.every(Boolean), downloadedOnce: mock.videoGetCount === 1, pollBearerPresent: mock.polls.every((p) => p.bearer) };
        report.passed = Object.values(report.checks).every(Boolean);
    } catch (e) { report.error = String(e.stack || e).slice(0, 1400); report.mock = { postCount: mock.postCount, pollCount: mock.pollCount, videoGetCount: mock.videoGetCount }; report.passed = false; }
    finally { await stopCore(core); try { await mock.stop(); } catch { /* */ } fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); process.exit(report.passed ? 0 : 1); }
}
(async () => {
    if (LONG) return longDefault();
    // 1. Simulate more than 120 queries and >700s of virtual schedule, then succeed.
    await scenario("success_after_old_limit", 18120, 0.001, (m) => { m.behavior = ({ pollCount, mock }) => (pollCount >= 156 ? successAction(mock) : { body: { output: { task_status: pollCount % 2 ? "PENDING" : "RUNNING" } } }); }, async ({ root, port, mock }) => {
        const taskId = "over-old-limit"; await submit(port, taskId); const final = await waitFor(async () => { const t = await getTask(port, taskId); return t.status === "completed" || t.status === "failed" || t.status === "paused" ? t : null; }, 30000, 20); const files = mediaFiles(root, final);
        return { passed: final.status === "completed" && mock.pollCount >= 156 && mock.postCount === 1 && mock.videoGetCount === 1 && files.length > 0 && files[0].bytes > 1000, summary: `polls=${mock.pollCount} posts=${mock.postCount} videoGets=${mock.videoGetCount}`, finalStatus: final.status, finalCode: final.code, result: final.result, mediaFiles: files, mock: { postCount: mock.postCount, pollCount: mock.pollCount, videoGetCount: mock.videoGetCount } };
    });
    // 2. Transient 500, dropped socket, unknown status, missing output fields: stay running and retry, then succeed and download once.
    await scenario("transient_errors_then_success", 18121, 0.008, (m) => { m.behavior = ({ pollCount, mock }) => { if (pollCount === 1) return { httpStatus: 500, body: { error: "mock temporary 500" } }; if (pollCount === 2) return { socketDestroy: true }; if (pollCount === 3) return { body: { output: { task_status: "NEW_UNKNOWN_STATE" } } }; if (pollCount === 4) return { body: { output: {} } }; if (pollCount === 5) return { body: { output: { task_status: "RUNNING" } } }; return successAction(mock); }; }, async ({ port, mock }) => {
        const taskId = "transient-then-ok"; await submit(port, taskId); const observed = new Set(); let final;
        for (;;) { const t = await getTask(port, taskId); observed.add(t.status); if (t.status === "completed" || t.status === "failed" || t.status === "paused") { final = t; break; } if (mock.pollCount > 100) throw new Error("too many polls"); await sleep(4); }
        return { passed: final.status === "completed" && final.result?.collection === "media" && !observed.has("failed") && !observed.has("paused") && observed.has("running") && mock.pollCount >= 6 && mock.postCount === 1 && mock.videoGetCount === 1, summary: `polls=${mock.pollCount} observed=${[...observed]} videoGets=${mock.videoGetCount}`, observedStatuses: [...observed], finalStatus: final.status, finalCode: final.code, result: final.result, mock: { postCount: mock.postCount, pollCount: mock.pollCount, videoGetCount: mock.videoGetCount } };
    });
    for (const [name, terminal, extra] of [["explicit_failed", "FAILED", { message: "mock upstream failure: content rejected", code: "DataInspectionFailed" }], ["upstream_canceled", "CANCELED", { message: "mock upstream canceled" }], ["upstream_unknown", "UNKNOWN", { message: "mock upstream unknown" }]]) {
        await scenario(name, { explicit_failed: 18122, upstream_canceled: 18123, upstream_unknown: 18124 }[name], 0.002, (m) => { m.behavior = ({ pollCount, mock }) => pollCount < 2 ? { body: pendingBody() } : { body: { output: { task_status: terminal, ...extra } } }; }, async ({ port, mock }) => {
            const taskId = name; const created = await submit(port, taskId); const final = await waitFor(async () => { const t = await getTask(port, taskId); return ["failed", "paused", "completed"].includes(t.status) ? t : null; }, 20000, 15); const expected = terminal === "FAILED" ? /mock upstream failure|content rejected/ : (terminal === "CANCELED" ? /mock upstream canceled/ : /mock upstream unknown|UNKNOWN/i);
            return { passed: final.status === "failed" && final.code === "MODEL_TASK_FAILED" && expected.test(String(final.message || "")) && mock.pollCount >= 2 && mock.postCount === 1 && mock.videoGetCount === 0, summary: `status=${final.status} code=${final.code} polls=${mock.pollCount}`, submittedStatus: created.status, finalStatus: final.status, finalCode: final.code, finalMessage: final.message, mock: { postCount: mock.postCount, pollCount: mock.pollCount, videoGetCount: mock.videoGetCount } };
        });
    }
    // 3. SUCCEEDED without video URL is an explicit MODEL_TASK_FAILED (permitted by the product policy) and never downloads.
    await scenario("success_without_url", 18125, 0.002, (m) => { m.behavior = ({ pollCount, mock }) => pollCount < 2 ? { body: pendingBody() } : { body: { output: { task_status: "SUCCEEDED", video_url: "", message: "no output url" } } }; }, async ({ port, mock }) => {
        const taskId = "success-no-url"; await submit(port, taskId); const final = await waitFor(async () => { const t = await getTask(port, taskId); return ["failed", "paused", "completed"].includes(t.status) ? t : null; }, 20000, 15);
        return { passed: final.status === "failed" && final.code === "MODEL_TASK_FAILED" && mock.postCount === 1 && mock.videoGetCount === 0, summary: `status=${final.status} code=${final.code}`, finalStatus: final.status, finalCode: final.code, finalMessage: final.message, mock: { postCount: mock.postCount, pollCount: mock.pollCount, videoGetCount: mock.videoGetCount } };
    });
    // 4. User cancel stops polling and stores cancelled, not failed.
    await scenario("user_cancel", 18126, 0.005, (m) => { m.behavior = () => ({ body: pendingBody() }); }, async ({ port, mock }) => {
        const taskId = "user-stop"; await submit(port, taskId); await waitFor(() => mock.pollCount >= 4, 10000, 15); const c = await fetch(base(port) + `/api/models/task/${taskId}/cancel`, { method: "POST", headers: auth() }); const final = await waitFor(async () => { const t = await getTask(port, taskId); return t.status !== "running" ? t : null; }, 10000, 15); const countAtCancel = mock.pollCount; await sleep(150); return { passed: c.status === 204 && final.status === "cancelled" && final.code === "MODEL_TASK_CANCELLED" && mock.postCount === 1 && mock.videoGetCount === 0 && mock.pollCount <= countAtCancel + 1, summary: `status=${final.status} polls=${mock.pollCount}`, finalStatus: final.status, finalCode: final.code, mock: { postCount: mock.postCount, pollCount: mock.pollCount, videoGetCount: mock.videoGetCount }, pollsAfterCancel: mock.pollCount - countAtCancel };
    });
    // 5. Graceful server restart with a running remote task; old paused-poll task auto resumes via GET only; connection-change pause stays paused.
    await scenario("restart_resume_and_pause_filter", 18127, 0.01, (m) => { m.behavior = () => ({ body: pendingBody() }); }, async ({ root, port, mock, core }) => {
        const ids = { pausedPoll: "old-paused-poll", connPaused: "paused-connection", running: "still-running-remote" }; for (const id of Object.values(ids)) await submit(port, id); await waitFor(() => mock.pollCount >= 9, 15000, 20);
        await stopCore(core); core = null; await sleep(400);
        const records = walk(path.join(root, "data-v11")).filter((p) => p.endsWith(".json")); const files = {};
        for (const p of records) { try { const j = JSON.parse(fs.readFileSync(p, "utf8")); const snap = j?.value?.snapshot; if (snap && Object.values(ids).includes(snap.taskId)) files[snap.taskId] = { path: p, json: j }; } catch { /* */ } }
        if (!files[ids.pausedPoll] || !files[ids.connPaused] || !files[ids.running]) throw new Error("task records not found: " + Object.keys(files).join(","));
        const rewrite = (id, status, code) => { const rec = files[id]; const snap = rec.json.value.snapshot; rec.json.value.snapshot = { ...snap, status, code, message: undefined, updatedAt: Date.now(), revision: crypto.randomUUID() }; fs.writeFileSync(rec.path, JSON.stringify(rec.json)); };
        rewrite(ids.pausedPoll, "paused", "MODEL_TASK_PAUSED"); rewrite(ids.connPaused, "paused", "MODEL_VIDEO_CONNECTION_CHANGED");
        const before = { postCount: mock.postCount };
        // Confirm running remote snapshot was left running by shutdown (not interrupted/failed/paused).
        const runningSnapshotStatus = files[ids.running].json.value.snapshot.status;
        mock.behavior = ({ mock }) => successAction(mock); mock.pollCount = 0;
        core = await startCore(root, port, 0.01);
        const done = await waitFor(async () => { const a = await getTask(port, ids.pausedPoll); const b = await getTask(port, ids.connPaused); const c = await getTask(port, ids.running); return (a.status !== "running" && c.status !== "running") ? { a, b, c } : null; }, 30000, 30); await sleep(500); const b2 = await getTask(port, ids.connPaused);
        return { passed: runningSnapshotStatus === "running" && done.a.status === "completed" && done.c.status === "completed" && done.b.status === "paused" && b2.status === "paused" && b2.code === "MODEL_VIDEO_CONNECTION_CHANGED" && mock.postCount === before.postCount && mock.postCount === 3 && mock.videoGetCount === 2, summary: `runningSnapshot=${runningSnapshotStatus} oldPaused→${done.a.status} running→${done.c.status} connPaused→${b2.status} posts=${mock.postCount} videoGets=${mock.videoGetCount}`, runningSnapshotAtShutdown: runningSnapshotStatus, oldPausedPoll: { status: done.a.status, result: done.a.result }, stillRunningRemote: { status: done.c.status, result: done.c.result }, connectionPaused: { status: b2.status, code: b2.code }, postCountBeforeRestart: before.postCount, postCountAfterRestart: mock.postCount, videoGetCountAfterRestart: mock.videoGetCount };
    });
    report.passed = Object.keys(report.checks).length > 0 && Object.values(report.checks).every(Boolean); fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); console.log("OVERALL", report.passed ? "PASS" : "FAIL", JSON.stringify(report.checks)); process.exit(report.passed ? 0 : 1);
})().catch((e) => { report.error = String(e.stack || e).slice(0, 1500); report.passed = false; fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); console.error(report.error); process.exit(1); });
