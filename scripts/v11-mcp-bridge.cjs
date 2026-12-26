#!/usr/bin/env node
/**
 * Line-delimited stdio MCP <-> v1.1 local server Streamable HTTP /mcp bridge.
 * stdout carries only JSON-RPC responses. Never log request bodies or credentials.
 * Usage: v11-mcp-bridge.cjs --url http://127.0.0.1:17891/mcp [--project-id <id>] [--token <token>]
 */
const readline = require("node:readline");
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
let URL_ = arg("--url", process.env.IC_V11_MCP_URL || "");
if (!URL_ && arg("--server", process.env.IC_V11_SERVER_URL || "")) URL_ = arg("--server", process.env.IC_V11_SERVER_URL).replace(/\/+$/, "") + "/mcp";
if (!URL_) { process.stderr.write("[v11-mcp-bridge] missing --url/--server\n"); process.exit(2); }
const PROJECT = arg("--project-id", process.env.IC_V11_PROJECT_ID || "");
const TOKEN = arg("--token", process.env.IC_V11_TOKEN || "");
let chain = Promise.resolve();
function write(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
function parseBody(text, contentType) { if (!text) return null; if (String(contentType || "").includes("text/event-stream")) { const datas = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter((d) => d && d !== "[DONE]"); if (!datas.length) return null; return JSON.parse(datas[datas.length - 1]); } return JSON.parse(text); }
async function forward(line) {
    let req; try { req = JSON.parse(line); } catch { write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); return; }
    const hasId = Object.prototype.hasOwnProperty.call(req, "id");
    try {
        const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
        if (PROJECT) headers["x-canvas-project-id"] = PROJECT;
        if (TOKEN) headers["authorization"] = "Bearer " + TOKEN;
        if (TOKEN) headers["x-desktop-token"] = TOKEN;
        const res = await fetch(URL_, { method: "POST", headers, body: JSON.stringify(req), signal: AbortSignal.timeout(60000) });
        const text = await res.text();
        if (!hasId) return; // notification: 202/empty expected
        if (!res.ok) { write({ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32000, message: `v1.1 local server HTTP ${res.status}` } }); return; }
        const msg = parseBody(text, res.headers.get("content-type")); if (msg) write(msg); else write({ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32001, message: "Empty response from v1.1 local server" } });
    } catch (e) { if (hasId) write({ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32002, message: `v1.1 local server unavailable: ${e.name || "error"}` } }); }
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => { if (!line.trim()) return; chain = chain.then(() => forward(line)); });
rl.on("close", () => { chain.finally(() => process.exit(0)); });
process.stdin.on("end", () => rl.close());
process.stdout.on("error", () => process.exit(0));
