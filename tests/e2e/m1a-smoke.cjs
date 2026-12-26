#!/usr/bin/env node
/**
 * M1a vertical slice acceptance (dev build, real Electron + official built UI).
 *
 * Phase 1: create two projects through the official UI, rename them (real editor writes), persist a dummy
 *          encrypted config + a memory-only Agent token through the desktop storage bridge, flush, quit cleanly.
 * Phase 2: delete the ENTIRE <root>\user-data Chromium profile, relaunch, verify both canvases and the config
 *          seed are still present and byte/checksum-equivalent. Dummy secrets must not exist as plaintext on disk.
 */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { _electron: electron } = require("playwright-core");

const DESKTOP = path.resolve(__dirname, "..", "..");
const ROOT = path.join(DESKTOP, ".work", "e2e-root");
const ARTIFACTS = path.join(DESKTOP, "artifacts");
const UI_PORT = 17380;
const BASE = `http://127.0.0.1:${UI_PORT}`;
const DUMMY_CONFIG_KEY = "sk-m1a-DUMMY-CONFIG-KEY-9f3a7c";
const DUMMY_AGENT_TOKEN = "AGENT-TOKEN-DUMMY-4d2e8b";
const CONFIG_KEY = "infinite-canvas:ai_config_store";
const { probeWriterLock } = require("../../dist/data/lock.js");

const delays = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

function collectFiles(dir, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) collectFiles(full, out);
        else if (entry.isFile()) out.push(full);
    }
    return out;
}

function scanForNeedle(rootDir, needle) {
    const hits = [];
    for (const file of collectFiles(rootDir)) {
        let bytes;
        try {
            bytes = fs.readFileSync(file);
        } catch {
            continue;
        }
        if (bytes.includes(Buffer.from(needle, "utf8"))) hits.push(path.relative(rootDir, file));
    }
    return hits;
}

function readDoc(projectId) {
    const file = path.join(ROOT, "data", "canvases", projectId, "doc.json");
    if (!fs.existsSync(file)) return null;
    return { file, raw: fs.readFileSync(file), parsed: JSON.parse(fs.readFileSync(file, "utf8")) };
}
async function waitFor(predicate, label, timeoutMs = 15000, intervalMs = 150) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        let value;
        try {
            value = await predicate();
        } catch {
            value = undefined;
        }
        if (value) return value;
        await delays(intervalMs);
    }
    throw new Error(`Timed out waiting for ${label}`);
}

function makeLaunchEnv(startPath) {
    const env = { ...process.env, IC_START_PATH: startPath, ELECTRON_ENABLE_LOGGING: "1", IC_AGENT_PORT: "17471", IC_PROXY_PORT: "23310" };
    delete env.ELECTRON_RUN_AS_NODE;
    return env;
}

async function launch() {
    const installedExe = process.env.IC_APP_EXE;
    const launchOptions = {
        args: installedExe ? ["--root", ROOT, "--ui-port", String(UI_PORT)] : [".", "--root", ROOT, "--ui-port", String(UI_PORT)],
        cwd: DESKTOP,
        env: makeLaunchEnv("/canvas"),
        timeout: 30000,
    };
    if (installedExe) launchOptions.executablePath = installedExe;
    const app = await electron.launch(launchOptions);
    const page = await app.firstWindow({ timeout: 30000 });
    const externalRequests = [];
    const pageErrors = [];
    const consoleErrors = [];
    page.on("request", (request) => {
        const url = request.url();
        try {
            const parsed = new URL(url);
            const loopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(parsed.hostname);
            if (["http:", "https:", "ws:", "wss:"].includes(parsed.protocol) && !loopback) externalRequests.push({ method: request.method(), url });
        } catch {
            /* ignore non-URL */
        }
    });
    page.on("pageerror", (error) => pageErrors.push(error.message.slice(0, 500)));
    page.on("console", (message) => {
        if (message.type() === "error") {
            const location = message.location();
            consoleErrors.push(`${message.text().slice(0, 240)} @ ${location.url || "?"}`);
        }
    });
    await page.waitForSelector('html[data-desktop-ready="1"]', { timeout: 25000 });
    return { app, page, externalRequests, pageErrors, consoleErrors };
}

async function renameProject(page, newTitle) {
    const titleButton = page.locator('button[title="双击修改画布名称"]');
    await titleButton.waitFor({ state: "visible", timeout: 15000 });
    await titleButton.dblclick();
    const input = page.locator("input:focus");
    await input.waitFor({ state: "visible", timeout: 5000 });
    await input.fill(newTitle);
    await input.press("Enter");
    await page.locator('button[title="双击修改画布名称"]', { hasText: newTitle }).waitFor({ state: "visible", timeout: 5000 });
}

async function getStatus(page) {
    return page.evaluate(async () => {
        const csrf = window.__desktopBridge?.bootstrap?.csrfToken || "";
        const response = await fetch("/__desktop/status", { cache: "no-store", headers: { "x-desktop-csrf": csrf } });
        return response.json();
    });
}

async function main() {
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    fs.rmSync(ROOT, { recursive: true, force: true });
    fs.mkdirSync(ROOT, { recursive: true });

    const evidence = {
        startedAt: new Date().toISOString(),
        root: ROOT,
        electron: require("electron/package.json").version,
        phases: {},
        checks: {},
        limitations: [
            "Config persistence is exercised through the official localStorage persistence path and desktop shim (not through clicking the settings modal).",
            "Project deletion, image/binary blob upload, generation and Agent gateway are outside M1a and not exercised.",
            "Offline external-request evidence is renderer/page request observation during this scenario only; full network-layer egress enforcement is not yet implemented.",
        ],
    };

    // ---------------- Phase 1: create, edit, configure, graceful exit ----------------
    let session = await launch();
    let app = session.app;
    let page = session.page;
    let projectA;
    let projectB;
    let encConfigPath;
    let configString;
    const newTitleA = "M1a 验收画布 Alpha";
    const newTitleB = "M1a 验收画布 Beta";
    const phase1 = { externalRequests: [], pageErrors: [], consoleErrors: [] };
    evidence.phases.create = {};
    try {
        assert.equal(await page.title(), "无限画布");
        await page.getByRole("button", { name: /新建画布/ }).first().click();
        await page.waitForURL(/\/canvas\/[^/]+/, { timeout: 15000 });
        projectA = new URL(page.url()).pathname.split("/")[2];
        assert.match(projectA, /^[A-Za-z0-9_-]{10,}$/);
        await renameProject(page, newTitleA);
        const docA = await waitFor(() => {
            const doc = readDoc(projectA);
            return doc && doc.parsed.project.title === newTitleA ? doc : null;
        }, "project Alpha committed with renamed title");
        await delays(900);
        await page.evaluate(() => window.__desktopAdapter.flush());
        const docAAfterFlush = readDoc(projectA);
        assert.equal(docAAfterFlush.parsed.project.title, newTitleA);
        // wait for any viewport/index revisions to settle, capture the stable bytes of Alpha before creating Beta
        await delays(900);
        await page.evaluate(() => window.__desktopAdapter.flush());
        const alphaStableRaw = fs.readFileSync(docAAfterFlush.file);
        const alphaR1Path = path.join(ROOT, "data", "canvases", projectA, "revisions", "r1.json");
        assert.ok(fs.existsSync(alphaR1Path), "Alpha revision snapshot r1 must exist");
        evidence.checks.revisionSnapshotBeforeReplace = true;

        // Return to the canvas library through same-origin navigation; this also re-runs bootstrap->ready in a fresh document.
        await page.goto(`${BASE}/canvas`, { waitUntil: "domcontentloaded" });
        await page.waitForSelector('html[data-desktop-ready="1"]', { timeout: 25000 });
        await page.getByText(newTitleA, { exact: true }).first().waitFor({ state: "visible", timeout: 10000 });
        evidence.checks.readBackAfterReload = true;

        await page.getByRole("button", { name: /新建画布/ }).first().click();
        await page.waitForURL(/\/canvas\/[^/]+/, { timeout: 15000 });
        projectB = new URL(page.url()).pathname.split("/")[2];
        assert.notEqual(projectA, projectB);
        await renameProject(page, newTitleB);
        const docB = await waitFor(() => {
            const doc = readDoc(projectB);
            return doc && doc.parsed.project.title === newTitleB ? doc : null;
        }, "project Beta committed with renamed title");
        await delays(900);
        await page.evaluate(() => window.__desktopAdapter.flush());
        await delays(700);
        await page.evaluate(() => window.__desktopAdapter.flush());
        assert.deepEqual(fs.readFileSync(path.join(ROOT, "data", "canvases", projectA, "doc.json")), alphaStableRaw, "editing/creating Beta must not rewrite Alpha's document");
        evidence.checks.projectBDoesNotRewriteProjectA = true;

        // Durable config through the localStorage shim (the official config store persists to this key) and memory-only Agent token.
        const configObject = {
            state: {
                config: {
                    channelMode: "local",
                    channels: [{ id: "m1a-channel", name: "M1a Dummy Channel", baseUrl: "https://example.invalid/v1", apiKey: DUMMY_CONFIG_KEY, apiFormat: "openai-compatible", models: [{ name: "dummy-model", capability: "image" }] }],
                    model: "dummy-model",
                    imageModel: "dummy-model",
                },
                webdav: {},
            },
            version: 0,
        };
        configString = JSON.stringify(configObject);
        const shimRead = await page.evaluate(
            ({ configString, configKey, agentToken }) => {
                localStorage.setItem(configKey, configString);
                localStorage.setItem("canvas-agent-url", "http://127.0.0.1:17371");
                localStorage.setItem("canvas-agent-token", agentToken);
                return {
                    config: localStorage.getItem(configKey),
                    token: localStorage.getItem("canvas-agent-token"),
                    ready: window.__desktopAdapter.isReady(),
                    adapterError: window.__desktopAdapter.lastError(),
                };
            },
            { configString, configKey: CONFIG_KEY, agentToken: DUMMY_AGENT_TOKEN },
        );
        assert.equal(shimRead.ready, true);
        assert.equal(shimRead.config, configString);
        assert.equal(shimRead.token, DUMMY_AGENT_TOKEN);
        await page.evaluate(() => window.__desktopAdapter.flush());
        encConfigPath = path.join(ROOT, "data", "config", "app-config.enc.json");
        await waitFor(() => fs.existsSync(encConfigPath), "encrypted config file written");
        const encFile = JSON.parse(fs.readFileSync(encConfigPath, "utf8"));
        assert.equal(encFile.format, "infinite-canvas.desktop.config.enc");
        assert.equal(encFile.formatVersion, 1);
        assert.equal(encFile.ciphertext.includes(Buffer.from(DUMMY_CONFIG_KEY).toString("base64")), false);
        assert.equal(encFile.ciphertext.includes(DUMMY_CONFIG_KEY), false);

        const status1 = await getStatus(page);
        evidence.phases.create = {
            projectA: { id: projectA, title: newTitleA, revision: readDoc(projectA).parsed.revision, checksum: readDoc(projectA).parsed.checksum, docBytes: alphaStableRaw.length },
            projectB: { id: projectB, title: newTitleB, revision: docB.parsed.revision, checksum: docB.parsed.checksum },
            status: status1,
            configEncFormat: encFile.format,
            configEncBytes: fs.readFileSync(encConfigPath).length,
        };
        Object.assign(phase1, { externalRequests: [...session.externalRequests], pageErrors: [...session.pageErrors], consoleErrors: [...session.consoleErrors] });
        await page.screenshot({ path: path.join(ARTIFACTS, "m1a-phase1-editor.png") });
        await app.close();
        app = null;
        await waitFor(async () => !(await probeWriterLock(path.join(ROOT, "data"))), "data-service writer lock released after clean exit", 8000);
    } catch (error) {
        phase1.error = String(error && error.stack ? error.stack : error);
        if (app) await app.close().catch(() => undefined);
        evidence.phases.create = phase1;
        fs.writeFileSync(path.join(ARTIFACTS, "m1a-e2e-result.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
        throw error;
    }
    evidence.phases.phase1 = phase1;
    assert.deepEqual(phase1.externalRequests, [], "page must make no external network requests during M1a flow");
    assert.deepEqual(phase1.pageErrors, [], "no uncaught page errors during M1a flow");
    assert.equal(phase1.consoleErrors.length, 0, `no console errors expected during M1a flow, got: ${phase1.consoleErrors.join(" | ")}`);

    const desktopLog = fs.readFileSync(path.join(ROOT, "logs", "desktop.log"), "utf8");
    assert.match(desktopLog, /"event":"app.quit.requested"/);
    assert.match(desktopLog, /"event":"app.exit"[^\n]*"clean":true/);
    const workspaceAfterPhase1 = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "workspace.json"), "utf8"));
    assert.equal(workspaceAfterPhase1.lastCleanShutdown, true);
    evidence.checks.cleanExit = true;
    evidence.checks.backupCreatedOnExit = fs.existsSync(path.join(ROOT, "backups")) && fs.readdirSync(path.join(ROOT, "backups")).length > 0;

    // Secret scan before wipe: the config value/token must never be plaintext anywhere under <root>.
    const plainConfigHits = scanForNeedle(ROOT, DUMMY_CONFIG_KEY);
    const plainTokenHits = scanForNeedle(ROOT, DUMMY_AGENT_TOKEN);
    assert.deepEqual(plainConfigHits, [], `dummy config key leaked as plaintext: ${plainConfigHits.join(", ")}`);
    assert.deepEqual(plainTokenHits, [], `dummy Agent token leaked as plaintext: ${plainTokenHits.join(", ")}`);
    evidence.checks.secretScanPhase1 = { plainConfigHits, plainTokenHits };
    // 1) encrypted config must exist; 2) the plaintext config mirror must not exist; 3) token must not be in persisted KV.
    const localStorageKvPath = path.join(ROOT, "data", "kv", "local-storage.json");
    const kvAfterPhase1 = fs.existsSync(localStorageKvPath) ? JSON.parse(fs.readFileSync(localStorageKvPath, "utf8")) : {};
    assert.equal(Object.prototype.hasOwnProperty.call(kvAfterPhase1, CONFIG_KEY), false);
    assert.equal(Object.prototype.hasOwnProperty.call(kvAfterPhase1, "canvas-agent-token"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(kvAfterPhase1, "canvas-agent-url"), false);
    evidence.checks.memoryOnlyAgentToken = true;

    const baseline = {
        workspaceId: workspaceAfterPhase1.workspaceId,
        docs: [projectA, projectB].map((id) => {
            const doc = readDoc(id);
            return { id, fileSha256: sha256(doc.raw), revision: doc.parsed.revision, checksum: doc.parsed.checksum, title: doc.parsed.project.title, projectCanonicalSha256: sha256(JSON.stringify(doc.parsed.project)) };
        }),
        configCipherSha256: sha256(fs.readFileSync(encConfigPath)),
        configPlainSha256: sha256(configString),
    };
    fs.writeFileSync(path.join(ARTIFACTS, "m1a-baseline.json"), `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
    evidence.baseline = baseline;

    // ---------------- Phase 2: delete the ENTIRE Chromium profile, relaunch ----------------
    const profileDir = path.join(ROOT, "user-data");
    const profileFilesBefore = collectFiles(profileDir).length;
    assert.ok(profileFilesBefore > 10, "profile should contain Chromium data before wipe");
    fs.rmSync(profileDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(profileDir), false);
    evidence.checks.profileDeleted = { path: profileDir, filesBefore: profileFilesBefore };

    session = await launch();
    app = session.app;
    page = session.page;
    const phase2 = { externalRequests: [], pageErrors: [], consoleErrors: [] };
    try {
        await page.getByText(newTitleA, { exact: true }).first().waitFor({ state: "visible", timeout: 15000 });
        await page.getByText(newTitleB, { exact: true }).first().waitFor({ state: "visible", timeout: 15000 });
        const status2 = await getStatus(page);
        assert.equal(status2.projects.length, 2);
        assert.equal(status2.workspaceId, baseline.workspaceId);
        for (const expected of baseline.docs) {
            const actual = status2.projects.find((project) => project.id === expected.id);
            assert.ok(actual, `project ${expected.id} missing after profile wipe`);
            assert.equal(actual.title, expected.title);
            assert.equal(actual.revision, expected.revision);
            assert.equal(actual.checksum, expected.checksum);
            const doc = readDoc(expected.id);
            assert.equal(sha256(doc.raw), expected.fileSha256, `doc bytes changed after profile wipe for ${expected.id}`);
        }
        const configAfter = await page.evaluate((configKey) => localStorage.getItem(configKey), CONFIG_KEY);
        assert.equal(sha256(configAfter), baseline.configPlainSha256, "config persistence must be restored identically after profile wipe");
        const restored = JSON.parse(configAfter);
        assert.equal(restored.state.config.channels[0].apiKey, DUMMY_CONFIG_KEY);
        const memoryTokenAfterRestart = await page.evaluate(() => localStorage.getItem("canvas-agent-token"));
        const bundledAgentConfig = JSON.parse(fs.readFileSync(path.join(ROOT, "agent-home", "canvas-agent.json"), "utf8"));
        assert.equal(memoryTokenAfterRestart, bundledAgentConfig.token, "Agent token is re-seeded into renderer memory from bundled agent-home, not from profile");
        assert.equal(fs.existsSync(path.join(ROOT, "data", "kv", "local-storage.json")) ? fs.readFileSync(path.join(ROOT, "data", "kv", "local-storage.json"), "utf8").includes(bundledAgentConfig.token) : false, false, "Agent token must never be written to persisted KV");
        const configCipherAfter = fs.readFileSync(encConfigPath);
        assert.equal(sha256(configCipherAfter), baseline.configCipherSha256, "encrypted config ciphertext must be unchanged by profile deletion/relaunch");
        assert.ok(collectFiles(profileDir).length > 0, "Chromium profile should be recreated inside <root>\\user-data");
        for (const needle of [DUMMY_CONFIG_KEY, DUMMY_AGENT_TOKEN]) {
            const hits = scanForNeedle(ROOT, needle);
            assert.deepEqual(hits, [], `dummy secret leaked after relaunch: ${needle} -> ${hits.join(", ")}`);
        }
        phase2.status = status2;
        phase2.checks = {
            bothProjectsVisibleInOfficialUI: true,
            projectDocsIdenticalAfterProfileDeletion: true,
            configRestoredFromEncryptedSeed: true,
            memoryOnlyAgentTokenReseededFromAgentHomeNotProfile: true,
            plaintextSecretHitsAfterRelaunch: [],
        };
        Object.assign(phase2, { externalRequests: [...session.externalRequests], pageErrors: [...session.pageErrors], consoleErrors: [...session.consoleErrors] });
        await page.screenshot({ path: path.join(ARTIFACTS, "m1a-phase2-after-profile-wipe.png") });
        await app.close();
        app = null;
        await waitFor(async () => !(await probeWriterLock(path.join(ROOT, "data"))), "writer lock released after phase 2 exit", 8000);
    } catch (error) {
        phase2.error = String(error && error.stack ? error.stack : error);
        if (app) await app.close().catch(() => undefined);
        evidence.phases.phase2 = phase2;
        fs.writeFileSync(path.join(ARTIFACTS, "m1a-e2e-result.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
        throw error;
    }
    evidence.phases.phase2 = phase2;
    assert.deepEqual(phase2.externalRequests, [], "no external page requests after relaunch");
    assert.deepEqual(phase2.pageErrors, [], "no page errors after relaunch");
    assert.deepEqual(phase2.consoleErrors, [], "no console errors after relaunch");

    evidence.finishedAt = new Date().toISOString();
    evidence.result = "PASS";
    fs.writeFileSync(path.join(ARTIFACTS, "m1a-e2e-result.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    console.log("[m1a-e2e] PASS");
    console.log(JSON.stringify({ projectA: evidence.phases.create.projectA, projectB: evidence.phases.create.projectB, checks: { ...evidence.checks, phase2: evidence.phases.phase2.checks }, externalRequests: 0, pageErrors: 0, consoleErrors: 0 }, null, 2));
}

main().catch((error) => {
    console.error("[m1a-e2e] FAIL", error && error.stack ? error.stack : error);
    process.exit(1);
});
