"use strict";

/**
 * Real Electron desktop session driver for QA gray runs.
 * Uses the packaged candidate exe and a disposable --root. Never types or logs
 * secrets. The desktop token is read from the isolated root's runtime session
 * file into memory only, for read-back assertions.
 */
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");
const {
  DESKTOP_ROOT,
  WORK_ROOT,
  FORMAL_ROOT,
  samePath,
  isInside,
  cleanChildEnv,
  readJson,
  writeJson,
  ensureDir,
  sleep,
  waitFor,
  normalizeForCompare,
  getCanvasProcesses,
  isRootInUse,
  isPidAlive,
  redactText,
  safeUrlInfo,
} = require("./common.cjs");

const { _electron: electron } = require(path.join(DESKTOP_ROOT, "node_modules", "playwright-core"));

function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function canListen(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    let settled = false;
    const done = (free) => {
      if (settled) return;
      settled = true;
      srv.removeAllListeners();
      try { srv.close(); } catch { /* ignore */ }
      resolve(free);
    };
    srv.once("error", () => done(false));
    srv.listen({ host: "127.0.0.1", port, exclusive: true }, () => done(true));
    setTimeout(() => done(false), 1500);
  });
}

function getPortOwner(port) {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", `$c=Get-NetTCPConnection -State Listen -LocalPort ${Number(port)} -ErrorAction SilentlyContinue | Select-Object -First 1 LocalPort,OwningProcess; if($c){$c | ConvertTo-Json -Compress}else{'null'}`], { encoding: "utf8", timeout: 10000, windowsHide: true });
  try {
    const parsed = JSON.parse(String(r.stdout || "").trim() || "null");
    return parsed ? { port: Number(parsed.LocalPort), pid: Number(parsed.OwningProcess) } : null;
  } catch {
    return null;
  }
}

function sanitizePathForEvidence(urlString) {
  const info = safeUrlInfo(urlString);
  if (!info.hostname) return { host: "", path: "", method: "", status: null };
  return { host: info.host, path: info.path.slice(0, 240), resource: true };
}

class DesktopSession {
  constructor({ app, exe, root, port, runId }) {
    this.app = app;
    this.exe = exe;
    this.root = path.resolve(root);
    this.port = Number(port);
    this.runId = runId;
    this.base = `http://127.0.0.1:${this.port}`;
    this.page = null;
    this.pages = new Set();
    this.listenerPages = new WeakSet();
    this.network = {
      seq: 0,
      apiRequests: [],
      localNonApiCount: 0,
      externalRendererRequests: [],
      badResponses: [],
      requestFailures: [],
      pageErrors: [],
      consoleErrors: [],
    };
    this.reqMap = new WeakMap();
    this.token = null;
    this.info = null;
    this.health = null;
    this.processExit = null;
    this.launchPid = null;
    this.mainPid = null;
    this._closed = false;
    this._ready = false;
  }

  static async launch({ exe, root, port, runId, startPath = "/canvas", launchTimeoutMs = 60000, readyTimeoutMs = 45000 }) {
    const resolvedExe = path.resolve(exe);
    const resolvedRoot = path.resolve(root);
    if (samePath(resolvedRoot, FORMAL_ROOT)) throw new Error("QA scripts never launch against the formal root");
    if (!isInside(WORK_ROOT, resolvedRoot)) throw new Error("QA launch root must be inside .work/qa");
    const free = await canListen(port);
    if (!free) {
      const owner = getPortOwner(port);
      throw new Error(`PORT_IN_USE: ${port}${owner ? ` pid=${owner.pid}` : ""}; choose another 17950-17999 port`);
    }
    const isDevElectron = path.basename(resolvedExe).toLowerCase() === "electron.exe";
    const args = [];
    if (isDevElectron) args.push(DESKTOP_ROOT);
    args.push("--root", resolvedRoot, "--ui-port", String(port));
    const env = cleanChildEnv({ IC_V11_PORT: String(port), IC_START_PATH: startPath });
    let app;
    try {
      app = await electron.launch({
        executablePath: resolvedExe,
        args,
        cwd: DESKTOP_ROOT,
        env,
        timeout: launchTimeoutMs,
      });
    } catch (error) {
      throw new Error(`ELECTRON_LAUNCH_FAILED: ${redactText(error.message || error).slice(0, 400)}`);
    }
    const session = new DesktopSession({ app, exe: resolvedExe, root: resolvedRoot, port, runId });
    const proc = app.process();
    session.launchPid = proc?.pid || null;
    if (proc) proc.once("exit", (code, signal) => { session.processExit = { exited: true, code: code ?? null, signal: signal ?? null, at: new Date().toISOString() }; });
    app.on("window", (p) => session.attachPage(p));
    for (const p of app.windows()) session.attachPage(p);
    try {
      const page = session.page || await app.firstWindow({ timeout: launchTimeoutMs });
      session.attachPage(page);
      await session.waitReady(readyTimeoutMs);
    } catch (error) {
      await session.emergencyCleanup();
      throw error;
    }
    return session;
  }

  attachPage(page) {
    if (!page) return;
    if (this.pages.has(page)) return;
    this.pages.add(page);
    if (!this.page) this.page = page;
    if (this.listenerPages.has(page)) return;
    this.listenerPages.add(page);
    page.on("request", (req) => this.onRequest(req));
    page.on("response", (res) => this.onResponse(res));
    page.on("requestfailed", (req) => this.onRequestFailed(req));
    page.on("pageerror", (err) => {
      if (this.network.pageErrors.length < 60) this.network.pageErrors.push(redactText(String(err.message || err)).slice(0, 260));
    });
    page.on("console", (msg) => {
      if (msg.type() === "error" && this.network.consoleErrors.length < 80) this.network.consoleErrors.push(redactText(msg.text()).slice(0, 260));
    });
  }

  onRequest(req) {
    let u;
    try { u = new URL(req.url()); } catch { return; }
    if (["data:", "blob:", "devtools:", "file:"].includes(u.protocol)) return;
    const local = isLoopbackHost(u.hostname) && Number(u.port || 80) === this.port;
    const pathname = u.pathname;
    const isApi = pathname === "/mcp" || pathname.startsWith("/api/");
    if (!local) {
      const item = {
        seq: ++this.network.seq,
        method: req.method(),
        host: u.host,
        path: pathname.slice(0, 180),
        resourceType: req.resourceType(),
        status: null,
        at: Date.now(),
      };
      if (this.network.externalRendererRequests.length < 300) this.network.externalRendererRequests.push(item);
      this.reqMap.set(req, item);
      return;
    }
    if (!isApi) {
      this.network.localNonApiCount++;
      return;
    }
    const item = {
      seq: ++this.network.seq,
      method: req.method(),
      path: pathname.slice(0, 240),
      resourceType: req.resourceType(),
      status: null,
      at: Date.now(),
    };
    if (this.network.apiRequests.length < 1000) this.network.apiRequests.push(item);
    this.reqMap.set(req, item);
  }

  onResponse(res) {
    const item = this.reqMap.get(res.request());
    if (!item) return;
    item.status = res.status();
    item.ms = Math.max(0, Date.now() - (item.at || Date.now()));
    if (res.status() >= 400 && this.network.badResponses.length < 120) {
      this.network.badResponses.push({ seq: item.seq, status: res.status(), method: item.method, host: item.host || "loopback", path: item.path });
    }
  }

  onRequestFailed(req) {
    const item = this.reqMap.get(req);
    if (!item) return;
    const reason = req.failure()?.errorText || "request failed";
    item.status = "failed";
    item.failure = reason.slice(0, 80);
    if (this.network.requestFailures.length < 80) this.network.requestFailures.push({ seq: item.seq, method: item.method, host: item.host || "loopback", path: item.path, failure: item.failure });
  }

  clearNetworkMarks() {
    this._networkMark = this.network.seq;
    return this._networkMark;
  }

  eventsSince(mark) {
    return {
      apiRequests: this.network.apiRequests.filter((r) => r.seq > mark),
      externalRendererRequests: this.network.externalRendererRequests.filter((r) => r.seq > mark),
      badResponses: this.network.badResponses.filter((r) => r.seq > mark),
      requestFailures: this.network.requestFailures.filter((r) => r.seq > mark),
    };
  }

  networkSummary() {
    return {
      apiRequestCount: this.network.apiRequests.length,
      apiRequests: this.network.apiRequests.slice(-200),
      externalRendererRequestCount: this.network.externalRendererRequests.length,
      externalRendererRequests: this.network.externalRendererRequests.slice(-100),
      localNonApiRequestCount: this.network.localNonApiCount,
      badResponseCount: this.network.badResponses.length,
      badResponses: this.network.badResponses.slice(-60),
      requestFailureCount: this.network.requestFailures.length,
      requestFailures: this.network.requestFailures.slice(-40),
      pageErrors: this.network.pageErrors,
      consoleErrors: this.network.consoleErrors,
      droppedEvents: this.network.apiRequests.length >= 1000 ? "api-log-capped" : null,
      note: "Renderer-origin requests only. Provider API calls are made server-side by the bundled v1.1 CLI; use records/UI plus connection sampling.",
    };
  }

  async healthNow(timeoutMs = 1200) {
    try {
      const res = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { ok: false, status: res.status };
      const payload = await res.json().catch(() => ({}));
      const selected = {};
      for (const key of ["ok", "status", "version", "protocolVersion", "clients", "hasCanvas"]) if (key in payload) selected[key] = payload[key];
      return { ok: true, status: res.status, ...selected };
    } catch {
      return { ok: false };
    }
  }

  readInfo() {
    const infoFile = path.join(this.root, "runtime", "v11-server.json");
    try {
      const raw = readJson(infoFile, null);
      if (!raw) return null;
      return { port: raw.port, pid: raw.pid, childPid: raw.childPid, url: raw.url, coreVersion: raw.coreVersion, reused: Boolean(raw.reused), startedAt: raw.startedAt };
    } catch {
      return null;
    }
  }

  readSessionToken() {
    const file = path.join(this.root, "runtime", "v11-session.json");
    try {
      const raw = readJson(file, null);
      if (!raw || typeof raw.token !== "string" || !raw.token) return null;
      return raw.token;
    } catch {
      return null;
    }
  }

  async waitReady(timeoutMs = 45000) {
    const deadline = Date.now() + timeoutMs;
    let health = { ok: false };
    while (Date.now() < deadline) {
      if (this.processExit) throw new Error(`DESKTOP_EXITED_BEFORE_READY code=${this.processExit.code}`);
      health = await this.healthNow(1000);
      if (health.ok) {
        const token = this.readSessionToken();
        if (token) {
          this.token = token;
          break;
        }
      }
      await sleep(350);
    }
    if (!health.ok) throw new Error("V11_HEALTH_TIMEOUT");
    if (!this.token) throw new Error("V11_SESSION_TOKEN_NOT_AVAILABLE");
    this.health = health;
    this.info = this.readInfo();
    this.mainPid = this.info?.pid || this.launchPid || null;
    await waitFor(async () => {
      try {
        return await this.page.evaluate(() => Boolean(document.body && document.body.innerText.length > 10));
      } catch {
        return false;
      }
    }, { timeout: Math.max(5000, deadline - Date.now()), interval: 250, label: "desktop renderer body" });
    this._ready = true;
  }

  async goto(pathname, { waitUntil = "domcontentloaded" } = {}) {
    const url = pathname.startsWith("http") ? pathname : `${this.base}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
    await this.page.goto(url, { waitUntil, timeout: 30000 });
  }

  async uiWait(ms) {
    await this.page.waitForTimeout(ms);
  }

  async uiText() {
    try { return await this.page.evaluate(() => document.body.innerText); } catch { return ""; }
  }

  async waitText(text, { timeout = 15000, label = null } = {}) {
    await waitFor(async () => (await this.uiText()).includes(text), { timeout, interval: 250, label: label || `text ${text}` });
  }

  async apiFetch(pathname, { method = "GET", body = undefined, headers = {}, includeToken = true, timeout = 15000 } = {}) {
    const h = { ...headers };
    if (includeToken && this.token) h["x-desktop-token"] = this.token;
    let payload = body;
    if (body !== undefined && typeof body !== "string" && !(body instanceof Buffer) && !(body instanceof Uint8Array)) {
      h["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(`${this.base}${pathname}`, { method, headers: h, body: payload, signal: AbortSignal.timeout(timeout) });
    } catch (error) {
      return { ok: false, status: 0, networkError: redactText(error.name || "fetch-error") };
    }
    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const json = await res.json().catch(() => null);
      return { ok: res.ok, status: res.status, json };
    }
    if (contentType.startsWith("image/") || contentType.startsWith("video/") || contentType.startsWith("audio/") || contentType.includes("octet-stream")) {
      const buf = Buffer.from(await res.arrayBuffer());
      return { ok: res.ok, status: res.status, buffer: buf, contentType };
    }
    return { ok: res.ok, status: res.status, text: (await res.text()).slice(0, 1000), contentType };
  }

  async apiJson(pathname, options) {
    const r = await this.apiFetch(pathname, options);
    return r.json ?? null;
  }

  async authProbe() {
    const pathName = "/api/storage/projects";
    const probe = async (opts) => {
      try {
        const r = await fetch(`${this.base}${pathName}`, { ...opts, signal: AbortSignal.timeout(3000) });
        return r.status;
      } catch { return 0; }
    };
    const noToken = await probe({});
    const wrongToken = await probe({ headers: { "x-desktop-token": "wrong-token-qa-probe" } });
    const rightToken = await probe({ headers: { "x-desktop-token": this.token || "" } });
    const wrongOrigin = await probe({ headers: { "x-desktop-token": this.token || "", origin: "http://evil.example" } });
    let mcpNoToken = 0;
    try { mcpNoToken = (await fetch(`${this.base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}", signal: AbortSignal.timeout(3000) })).status; } catch { mcpNoToken = 0; }
    return { noToken, wrongToken, rightToken, wrongOrigin, mcpNoToken };
  }

  async storageProjects() {
    const r = await this.apiFetch("/api/storage/projects");
    if (!r.ok) return { ok: false, status: r.status, rows: [] };
    const payload = r.json;
    const rows = Array.isArray(payload) ? payload : (Array.isArray(payload?.records) ? payload.records : (Array.isArray(payload?.items) ? payload.items : (Array.isArray(payload?.projects) ? payload.projects : (Array.isArray(payload?.value) ? payload.value : []))));
    return { ok: true, status: r.status, rows, shape: Array.isArray(payload) ? "array" : Object.keys(payload || {}).slice(0, 12) };
  }

  async projectFromApi(projectId) {
    const r = await this.apiFetch(`/api/storage/projects/${encodeURIComponent(projectId)}`);
    if (!r.ok || !r.json) return null;
    return r.json.value || r.json;
  }

  async channelsFromApi() {
    const r = await this.apiFetch("/api/channels");
    if (!r.ok) return null;
    const payload = r.json || {};
    const channels = Array.isArray(payload.channels) ? payload.channels : (Array.isArray(payload) ? payload : (Array.isArray(payload.value) ? payload.value : []));
    return channels.map((c, i) => ({
      index: i + 1,
      groups: (c.groups || []).map((g) => ({
        hasApiKey: Boolean(g.hasApiKey || g.apiKey),
        apiKeyReturned: typeof g.apiKey === "string" && g.apiKey.length > 0,
        models: (g.models || []).map((m) => ({ name: m.name, capability: m.capability, scriptId: m.scriptId || null })),
      })),
    }));
  }

  async waitForProject(projectId, predicate, { timeout = 15000, interval = 300, label = "project save" } = {}) {
    const file = path.join(this.root, "data-v11", "projects", `${projectId}.json`);
    let last = null;
    return waitFor(async () => {
      try {
        const row = readJson(file, null);
        last = row?.value || null;
        if (last && predicate(last)) return row;
      } catch { /* still writing */ }
      return false;
    }, { timeout, interval, label });
  }

  async closeGracefully({ timeoutMs = 25000 } = {}) {
    if (this._closed || !this.app) return null;
    this._closed = true;
    const proc = this.app.process();
    const launchPid = proc?.pid || this.launchPid || null;
    // Playwright launches a small Electron wrapper which forks the real desktop main.
    // runtime/v11-server.json is written by the real main (process.pid), so prefer it.
    const mainPid = this.info?.pid || this.mainPid || launchPid;
    const serverPid = this.info?.childPid || null;
    let closeError = null;
    try {
      await Promise.race([
        this.app.close(),
        sleep(timeoutMs).then(() => { throw new Error("NORMAL_CLOSE_TIMEOUT"); }),
      ]);
    } catch (error) {
      closeError = redactText(error.message || error).slice(0, 220);
    }
    let portFree = true;
    let mainExited = false;
    try {
      await waitFor(async () => {
        const exited = !mainPid || !isPidAlive(mainPid);
        const free = await canListen(this.port);
        if (exited && free) { mainExited = true; return true; }
        return false;
      }, { timeout: 12000, interval: 250, label: "normal exit + port release" });
    } catch {
      portFree = false;
    }
    const healthy = await this.healthNow();
    return {
      initiatedBy: "electronApplication.close()",
      closeError,
      launchWrapperPid: launchPid,
      launchWrapperAlive: launchPid ? isPidAlive(launchPid) : null,
      mainPid,
      processExit: this.processExit,
      mainAlive: mainPid ? isPidAlive(mainPid) : null,
      mainExited,
      serverPid,
      serverAlive: serverPid ? isPidAlive(serverPid) : null,
      port: this.port,
      portFree,
      healthReachable: Boolean(healthy.ok),
    };
  }

  async forceKillMain() {
    if (!this.app) throw new Error("no running app");
    const proc = this.app.process();
    const launchPid = proc?.pid || this.launchPid || null;
    // Kill the real desktop main process (the one that owns the server child),
    // not Playwright's wrapper. This is the the gray-test "force end main" action.
    const pid = this.info?.pid || this.mainPid || launchPid;
    if (!pid) throw new Error("main pid unavailable");
    const serverPid = this.info?.childPid || null;
    const res = spawnSync("taskkill.exe", ["/PID", String(pid), "/F"], { encoding: "utf8", timeout: 15000, windowsHide: true });
    await waitFor(() => this.processExit?.exited || !isPidAlive(pid), { timeout: 8000, interval: 150, label: "forced main exit" }).catch(() => null);
    await sleep(800);
    const portFree = await canListen(this.port);
    this._closed = true;
    return {
      initiatedBy: "taskkill /PID <main> /F",
      taskkillExitCode: res.status,
      launchWrapperPid: launchPid,
      launchWrapperAlive: launchPid ? isPidAlive(launchPid) : null,
      mainPid: pid,
      processExit: this.processExit,
      mainAlive: isPidAlive(pid),
      serverPid,
      serverAlive: serverPid ? isPidAlive(serverPid) : null,
      portFree,
      port: this.port,
      healthReachable: Boolean((await this.healthNow(700)).ok),
    };
  }

  async emergencyCleanup() {
    // Last-resort cleanup for a failed launch/dry-run. Only targets processes tied to this root.
    if (this._closed) return;
    this._closed = true;
    if (this.app) {
      const proc = this.app.process();
      const mainPid = proc?.pid;
      if (mainPid && isPidAlive(mainPid)) {
        try { await Promise.race([this.app.close(), sleep(5000)]); } catch { /* ignore */ }
      }
    }
    const removed = cleanupTestRootProcesses(this.root, this.port);
    if (removed.attempted.length) await sleep(400);
  }
}

function cleanupTestRootProcesses(root, port = null) {
  const resolved = path.resolve(root);
  if (!isInside(WORK_ROOT, resolved)) throw new Error("cleanup only allowed for QA work roots");
  const processes = getCanvasProcesses();
  const targets = processes.filter((p) => {
    const cmd = normalizeForCompare(p.cmd || "");
    const exePath = normalizeForCompare(p.exe || "");
    // Only processes whose command line or executable path is explicitly this QA root.
    return cmd.includes(normalizeForCompare(resolved)) || exePath.includes(normalizeForCompare(resolved));
  });
  const attempted = [];
  for (const p of targets) {
    if (!isPidAlive(p.pid)) continue;
    const r = spawnSync("taskkill.exe", ["/PID", String(p.pid), "/T", "/F"], { encoding: "utf8", timeout: 10000, windowsHide: true });
    attempted.push({ pid: p.pid, status: r.status });
  }
  return { root: resolved, port, attempted, remaining: targets.filter((p) => isPidAlive(p.pid)).map((p) => p.pid) };
}

function sampleRemoteConnections(pidSet) {
  const pids = new Set((pidSet || []).map(Number).filter(Boolean));
  if (!pids.size) return [];
  const r = spawnSync("netstat.exe", ["-ano"], { encoding: "utf8", timeout: 10000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0) return [];
  const out = new Set();
  for (const line of String(r.stdout || "").split(/\r?\n/)) {
    const m = line.match(/^\s*TCP\s+(\S+)\s+(\S+)\s+ESTABLISHED\s+(\d+)\s*$/i);
    if (!m) continue;
    const pid = Number(m[3]);
    if (!pids.has(pid)) continue;
    const remote = m[2];
    const host = remote.replace(/^\[/, "").split("]:")[0].split(":")[0];
    if (!host || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1" || host === "::") continue;
    out.add(remote);
  }
  return [...out].sort();
}

class McpClient {
  constructor({ exe, root, port, timeoutMs = 30000 }) {
    this.exe = path.resolve(exe);
    this.root = path.resolve(root);
    this.port = Number(port);
    this.timeoutMs = timeoutMs;
    this.buf = "";
    this.rpcId = 0;
    this.pending = new Map();
    this.pid = null;
    this.exited = false;
    this.exitCode = null;
    this.stderr = "";
    this.badStdout = [];
    this.child = null;
  }

  async start() {
    this.child = spawn(this.exe, ["--root", this.root, "--mcp"], {
      cwd: DESKTOP_ROOT,
      env: cleanChildEnv({ IC_V11_PORT: String(this.port) }),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.pid = this.child.pid;
    this.child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + String(chunk)).slice(-2000);
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.onStdout(chunk));
    this.child.once("exit", (code, signal) => {
      this.exited = true;
      this.exitCode = code ?? null;
      this.exitSignal = signal ?? null;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error("MCP_PROCESS_EXITED"));
      }
      this.pending.clear();
    });
    return this;
  }

  onStdout(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        if (this.badStdout.length < 5) this.badStdout.push(redactText(line).slice(0, 160));
        continue;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(redactText(JSON.stringify(msg.error)).slice(0, 250)));
        else p.resolve(msg);
      }
    }
  }

  request(method, params) {
    if (this.exited) return Promise.reject(new Error("MCP_PROCESS_EXITED"));
    const id = ++this.rpcId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP_TIMEOUT ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const body = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
      this.child.stdin.write(`${JSON.stringify(body)}\n`);
    });
  }

  notify(method) {
    if (this.exited) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  }

  async initialize() {
    const init = await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "qa-gray-harness", version: "1.0" } });
    this.notify("notifications/initialized");
    const listed = await this.request("tools/list", {});
    const tools = Array.isArray(listed.result?.tools) ? listed.result.tools : [];
    const serverInfo = init.result?.serverInfo || {};
    return {
      serverInfo: { name: serverInfo.name || null, version: serverInfo.version || null },
      protocolVersion: init.result?.protocolVersion || null,
      toolCount: tools.length,
      toolNames: tools.map((t) => t.name),
    };
  }

  async callTool(name, args) {
    const msg = await this.request("tools/call", { name, arguments: args });
    const text = (msg.result?.content || []).filter((c) => c.type === "text").map((c) => c.text || "").join("\n");
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    return { isError: Boolean(msg.result?.isError), text: redactText(text).slice(0, 2000), parsed };
  }

  async close() {
    if (!this.child) return { exitCode: null };
    if (!this.exited) {
      try { this.child.stdin.end(); } catch { /* ignore */ }
      await waitFor(() => this.exited, { timeout: 10000, interval: 100, label: "mcp exit" }).catch(() => null);
    }
    if (!this.exited) {
      try { this.child.kill(); } catch { /* ignore */ }
      await waitFor(() => this.exited, { timeout: 5000, interval: 100, label: "mcp kill" }).catch(() => null);
    }
    return { exitCode: this.exitCode, exited: this.exited, badStdoutCount: this.badStdout.length, stderrTail: redactText(this.stderr).slice(-300) };
  }
}

module.exports = {
  DesktopSession,
  McpClient,
  canListen,
  getPortOwner,
  cleanupTestRootProcesses,
  sampleRemoteConnections,
  sanitizePathForEvidence,
};
