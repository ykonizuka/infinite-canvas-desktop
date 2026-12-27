"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const ROOT = path.resolve(__dirname, "..", "..");
function loadMain() {
    const source = fs.readFileSync(path.join(ROOT, "src", "adapters", "v11", "happywan.tsx"), "utf8");
    const match = source.match(/String\.raw`([\s\S]*?)`\),/); assert.ok(match, "happywan script body must exist");
    return new Function(`"use strict";\nreturn async function main(params) {\n${match[1]}\n};`)();
}
function fakeUtils(handler) { return { request: async (cfg) => handler(cfg) }; }
test("HappyWan defaults: submit URL/headers/body exactly match official curl and poll completes", async () => {
    const main = loadMain(); const seen = [];
    const first = await main({ model: "happywan", prompt: "你好 HappyWan", images: [], videos: [], audios: [], options: {}, baseUrl: "https://cn-beijing.maas.qianwenaiapi.com", apiKey: "dummy-key", utils: fakeUtils(async (cfg) => { seen.push(cfg); if (cfg.method === "post") return { output: { task_id: "task-001" } }; return { output: { task_status: "SUCCEEDED", video_url: "https://example.invalid/out.mp4" } }; }) });
    assert.deepEqual(first, { id: "task-001" });
    assert.equal(seen[0].method, "post");
    assert.equal(seen[0].url, "https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/aigc/video-generation/video-synthesis");
    assert.deepEqual(seen[0].headers, { Authorization: "Bearer dummy-key", "Content-Type": "application/json", "X-DashScope-Async": "enable" });
    assert.deepEqual(seen[0].data, { model: "happywan", input: { prompt: "你好 HappyWan" }, parameters: { reference_task_type: "auto", resolution: "1080P", ratio: "adaptive", duration: 5, audio: true } });
    const polled = await main({ model: "happywan", prompt: "", images: [], videos: [], audios: [], taskId: "task-001", options: {}, baseUrl: "https://cn-beijing.maas.qianwenaiapi.com", apiKey: "dummy-key", utils: fakeUtils(async (cfg) => { seen.push(cfg); return { output: { task_status: "SUCCEEDED", video_url: "https://example.invalid/out.mp4" } }; }) });
    assert.deepEqual(polled, { status: "completed", result: { url: "https://example.invalid/out.mp4" }, videoId: "task-001" });
    assert.equal(seen[1].url, "https://cn-beijing.maas.qianwenaiapi.com/api/v1/tasks/task-001");
    assert.deepEqual(seen[1].headers, { Authorization: "Bearer dummy-key" });
});
test("HappyWan baseUrl forms (origin, /api/v1, full submit path with deployment prefix) normalize to same endpoints", async () => {
    const main = loadMain();
    for (const base of ["https://cn-beijing.maas.qianwenaiapi.com", "https://cn-beijing.maas.qianwenaiapi.com/api/v1", "https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/aigc/video-generation/video-synthesis", "https://proxy.example.com/team/api/v1/services/aigc/video-generation/video-synthesis"]) {
        const urls = [];
        const utils = fakeUtils(async (cfg) => { urls.push(cfg.url); return cfg.method === "post" ? { output: { task_id: "t" } } : { output: { task_status: "RUNNING" } }; });
        assert.deepEqual(await main({ model: "happywan", prompt: "p", options: { resolution: "720p", ratio: "16:9", seconds: "8", generateAudio: false }, baseUrl: base, apiKey: "k", utils }), { id: "t" });
        assert.deepEqual(await main({ taskId: "t", options: {}, baseUrl: base, apiKey: "k", utils }), { status: "pending" });
        const prefix = base.startsWith("https://proxy.example.com/team") ? "/team" : "";
        assert.deepEqual(urls, [`https://${base.split("/")[2]}${prefix}/api/v1/services/aigc/video-generation/video-synthesis`, `https://${base.split("/")[2]}${prefix}/api/v1/tasks/t`]);
    }
});
test("HappyWan maps options incl. audio false and custom duration/resolution/ratio", async () => {
    const main = loadMain(); let body;
    await main({ model: "my-happywan", prompt: "p", images: [], videos: [], audios: [], options: { resolution: "720p", ratio: "9:16", seconds: 8, generateAudio: false }, baseUrl: "https://host/api/v1", apiKey: "k", utils: fakeUtils(async (cfg) => { body = cfg.data; return { output: { task_id: "id" } }; }) });
    assert.deepEqual(body, { model: "my-happywan", input: { prompt: "p" }, parameters: { reference_task_type: "auto", resolution: "720P", ratio: "9:16", duration: 8, audio: false } });
});
test("HappyWan polling statuses, URL field aliases and failures", async () => {
    const main = loadMain();
    for (const status of ["PENDING", "RUNNING", "pending", "running"]) assert.deepEqual(await main({ taskId: "id", options: {}, baseUrl: "https://h", apiKey: "k", utils: fakeUtils(async () => ({ output: { task_status: status } })) }), { status: "pending" });
    for (const output of [{ task_status: "SUCCEEDED", video_url: "https://x/a.mp4" }, { task_status: "SUCCEEDED", url: "https://x/b.mp4" }, { task_status: "succeeded", result: { video_url: "https://x/c.mp4" } }]) { const result = await main({ taskId: "id", options: {}, baseUrl: "https://h", apiKey: "k", utils: fakeUtils(async () => ({ output })) }); assert.equal(result.status, "completed"); assert.match(result.result.url, /^https:\/\/x\//); }
    for (const status of ["FAILED", "CANCELED", "UNKNOWN"]) { const result = await main({ taskId: "id", options: {}, baseUrl: "https://h", apiKey: "k", utils: fakeUtils(async () => ({ output: { task_status: status, message: "upstream reason" } })) }); assert.equal(result.status, "failed"); assert.match(result.message, /upstream reason|FAILED|CANCELED|UNKNOWN/); }
    const missingUrl = await main({ taskId: "id", options: {}, baseUrl: "https://h", apiKey: "k", utils: fakeUtils(async () => ({ output: { task_status: "SUCCEEDED", foo: 1 } })) }); assert.equal(missingUrl.status, "failed"); assert.match(missingUrl.message, /未返回视频地址/);
    await assert.rejects(() => main({ taskId: "id", options: {}, baseUrl: "https://h", apiKey: "k", utils: fakeUtils(async () => ({ output: { task_status: "WEIRD" } })) }), /任务状态无法识别/);
});
test("HappyWan rejects missing task_id, unsupported references and invalid baseUrl without issuing a request", async () => {
    const main = loadMain(); let called = 0; const utils = fakeUtils(async () => { called += 1; return { output: {} }; });
    await assert.rejects(() => main({ model: "happywan", prompt: "p", images: [], videos: [], audios: [], options: {}, baseUrl: "https://h", apiKey: "k", utils }), /未返回 output\.task_id/);
    assert.equal(called, 1);
    for (const refs of [{ images: ["data:image/png;base64,AA"] }, { videos: ["https://x/v.mp4"] }, { audios: ["https://x/a.mp3"] }]) { let n = 0; await assert.rejects(() => main({ model: "happywan", prompt: "p", images: [], videos: [], audios: [], ...refs, options: {}, baseUrl: "https://h", apiKey: "k", utils: fakeUtils(async () => { n += 1; return {}; }) }), /仅支持纯文本生成/); assert.equal(n, 0); }
    await assert.rejects(() => main({ model: "happywan", prompt: "p", images: [], videos: [], audios: [], options: {}, baseUrl: "ftp://h", apiKey: "k", utils }), /服务地址无效/);
});
test("HappyWan real local HTTP mock server: observed POST body/headers, then GET tasks poll → video URL", async () => {
    const main = loadMain(); let seen = null; let pollSeen = null;
    const server = http.createServer((req, res) => { let raw = ""; req.on("data", (c) => { raw += c; }); req.on("end", () => { res.setHeader("content-type", "application/json"); if (req.method === "POST" && req.url === "/api/v1/services/aigc/video-generation/video-synthesis") { seen = { url: req.url, headers: req.headers, body: JSON.parse(raw) }; res.end(JSON.stringify({ output: { task_id: "task-xyz" } })); return; } if (req.method === "GET" && req.url === "/api/v1/tasks/task-xyz") { pollSeen = { url: req.url, headers: req.headers }; res.end(JSON.stringify({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/v.mp4" } })); return; } res.statusCode = 404; res.end("{}"); }); });
    await new Promise((r) => server.listen(0, "127.0.0.1", r)); const base = `http://127.0.0.1:${server.address().port}`;
    const utils = { request: async (cfg) => { const response = await fetch(cfg.url, { method: cfg.method.toUpperCase(), headers: cfg.headers, body: cfg.data ? JSON.stringify(cfg.data) : undefined }); assert.equal(response.status, 200); return response.json(); } };
    try {
        const created = await main({ model: "happywan", prompt: "谷歌测试", images: [], videos: [], audios: [], options: { resolution: "1080p", ratio: "adaptive", seconds: 5, generateAudio: true }, baseUrl: base + "/api/v1", apiKey: "dummy-local-key", utils });
        assert.deepEqual(created, { id: "task-xyz" });
        assert.equal(seen.headers.authorization, "Bearer dummy-local-key"); assert.equal(seen.headers["content-type"], "application/json"); assert.equal(seen.headers["x-dashscope-async"], "enable");
        assert.deepEqual(seen.body, { model: "happywan", input: { prompt: "谷歌测试" }, parameters: { reference_task_type: "auto", resolution: "1080P", ratio: "adaptive", duration: 5, audio: true } });
        const done = await main({ taskId: created.id, options: {}, baseUrl: base, apiKey: "dummy-local-key", utils });
        assert.deepEqual(done, { status: "completed", result: { url: "https://cdn.example.invalid/v.mp4" }, videoId: "task-xyz" });
        assert.equal(pollSeen.url, "/api/v1/tasks/task-xyz"); assert.equal(pollSeen.headers.authorization, "Bearer dummy-local-key");
    } finally { await new Promise((r) => server.close(r)); }
});
