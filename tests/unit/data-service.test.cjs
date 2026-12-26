const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { DesktopDataService, StorageError, CONFIG_LOCAL_STORAGE_KEY } = require("../../dist/data/data-service.js");
const { acquireWriterLock, probeWriterLock, LockUnavailableError } = require("../../dist/data/lock.js");
const { canonicalJson, sha256Hex } = require("../../dist/data/canonical.js");
const { verifyDataDirectory } = require("../../dist/data/verify.js");

function makeTempRoot(name) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), `ic-m1a-${name}-`));
    return { root: base, dataRoot: path.join(base, "data"), backupRoot: path.join(base, "backups") };
}
const fakeSecrets = {
    async encrypt(plaintext) {
        return `FAKEENC:${Buffer.from(plaintext, "utf8").toString("base64")}`;
    },
    async decrypt(ciphertext) {
        assert.ok(ciphertext.startsWith("FAKEENC:"));
        return Buffer.from(ciphertext.slice("FAKEENC:".length), "base64").toString("utf8");
    },
};
function project(id, title, extra = {}) {
    return {
        id,
        title,
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:00.000Z",
        nodes: [],
        connections: [],
        chatSessions: [],
        activeChatId: null,
        backgroundMode: "lines",
        showImageInfo: false,
        viewport: { x: 0, y: 0, k: 1 },
        ...extra,
    };
}
async function createService(name) {
    const dirs = makeTempRoot(name);
    const service = new DesktopDataService({ ...dirs, secrets: fakeSecrets });
    await service.init();
    return { service, ...dirs };
}
const rid = (label) => `req_${label.padEnd(10, "0")}`;

test("single doc commit: create, CAS, idempotency, project isolation, revision snapshot", async () => {
    const { service, dataRoot } = await createService("commit");
    const pA = project("project_A1", "Project A");
    const c1 = await service.commitProject({ projectId: "project_A1", baseRevision: 0, requestId: rid("createA"), project: pA });
    assert.equal(c1.revision, 1);
    assert.equal(c1.checksum, sha256Hex(canonicalJson(pA)));
    assert.equal(c1.indexPending, false);

    const docPath = path.join(dataRoot, "canvases", "project_A1", "doc.json");
    const doc1 = JSON.parse(fs.readFileSync(docPath, "utf8"));
    assert.equal(doc1.revision, 1);
    assert.equal(doc1.checksum, c1.checksum);

    // idempotent replay same payload returns the same revision and writes no new revision
    const replay = await service.commitProject({ projectId: "project_A1", baseRevision: 0, requestId: rid("createA"), project: pA });
    assert.equal(replay.revision, 1);
    assert.equal(replay.idempotentReplay, true);

    await assert.rejects(
        () => service.commitProject({ projectId: "project_A1", baseRevision: 0, requestId: rid("createA"), project: { ...pA, title: "different" } }),
        (error) => error instanceof StorageError && error.code === "IDEMPOTENCY_MISMATCH",
    );

    // stale baseRevision is rejected with current revision metadata
    await assert.rejects(
        () => service.commitProject({ projectId: "project_A1", baseRevision: 0, requestId: rid("stale"), project: { ...pA, title: "Stale" } }),
        (error) => error instanceof StorageError && error.code === "CONFLICT" && error.status === 409 && error.detail.currentRevision === 1,
    );

    // edit A -> rev2; old rev1 snapshot must exist while current doc stays present throughout
    const pA2 = { ...pA, title: "Project A renamed", updatedAt: "2026-12-26T01:00:00.000Z" };
    const c2 = await service.commitProject({ projectId: "project_A1", baseRevision: 1, requestId: rid("editA"), project: pA2 });
    assert.equal(c2.revision, 2);
    const snapshot1 = JSON.parse(fs.readFileSync(path.join(dataRoot, "canvases", "project_A1", "revisions", "r1.json"), "utf8"));
    assert.equal(snapshot1.revision, 1);
    assert.equal(snapshot1.checksum, c1.checksum);
    assert.equal(JSON.parse(fs.readFileSync(docPath, "utf8")).revision, 2);

    // project B created; A's doc and revision must not change
    const docABefore = fs.readFileSync(docPath);
    const pB = project("project_B2", "Project B");
    const cB = await service.commitProject({ projectId: "project_B2", baseRevision: 0, requestId: rid("createB"), project: pB });
    assert.equal(cB.revision, 1);
    assert.deepEqual(fs.readFileSync(docPath), docABefore);
    const seed = await service.getSeed();
    assert.deepEqual(seed.canvasStore.revisions, { project_A1: 2, project_B2: 1 });
    const status = service.getStatus();
    assert.equal(status.commitsTotal, 3);
    assert.deepEqual(status.commitsByProject, { project_A1: 2, project_B2: 1 });
    assert.equal(verifyDataDirectory(dataRoot).ok, true);
    assert.equal(verifyDataDirectory(dataRoot).projects, 2);
    await service.shutdown();
});

test("empty-overwrite protection only allows explicit clear intent", async () => {
    const { service } = await createService("empty");
    const node = { id: "node_1", type: "text", title: "note", metadata: {} };
    const p = project("project_E1", "Has content", { nodes: [node] });
    await service.commitProject({ projectId: "project_E1", baseRevision: 0, requestId: rid("e_create"), project: p });
    const empty = { ...p, title: "Has content", nodes: [], connections: [], chatSessions: [] };
    await assert.rejects(
        () => service.commitProject({ projectId: "project_E1", baseRevision: 1, requestId: rid("e_clear1"), project: empty }),
        (error) => error instanceof StorageError && error.code === "EMPTY_OVERWRITE_REJECTED" && error.status === 422,
    );
    // Rejected clear must not change revision or doc. A later valid edit still expects baseRevision=1.
    const seedAfterReject = await service.getSeed();
    assert.equal(seedAfterReject.canvasStore.revisions.project_E1, 1);
    const cleared = await service.commitProject({ projectId: "project_E1", baseRevision: 1, requestId: rid("e_clear2"), project: empty, intent: "clear-project" });
    assert.equal(cleared.revision, 2);
    assert.equal((await service.getSeed()).canvasStore.projects[0].nodes.length, 0);
    await service.shutdown();
});

test("config encryption at rest, localStorage seed roundtrip and no plaintext", async () => {
    const { service, dataRoot, root } = await createService("config");
    const secret = "sk-m1a-dummy-DO-NOT-LEAK-123456";
    const configValue = JSON.stringify({ state: { config: { channels: [{ id: "c1", apiKey: secret }] } }, version: 0 });
    await service.setLocalStorage(CONFIG_LOCAL_STORAGE_KEY, configValue);
    await service.setLocalStorage("infinite-canvas:locale", "zh-CN");
    const encPath = path.join(dataRoot, "config", "app-config.enc.json");
    assert.ok(fs.existsSync(encPath));
    const allFiles = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else allFiles.push(full);
        }
    };
    walk(dataRoot);
    for (const file of allFiles) {
        const content = fs.readFileSync(file);
        assert.equal(content.includes(Buffer.from(secret, "utf8")), false, `plaintext secret leaked into ${file}`);
    }
    assert.equal(fs.readFileSync(encPath, "utf8").includes("infinite-canvas:ai_config_store"), false);
    const seed = await service.getSeed();
    assert.equal(seed.localStorage[CONFIG_LOCAL_STORAGE_KEY], configValue);
    assert.equal(seed.localStorage["infinite-canvas:locale"], "zh-CN");
    await service.shutdown();
    // Fresh instance must decrypt via injected secrets on load.
    const second = new DesktopDataService({ root, dataRoot, backupRoot: path.join(root, "backups"), secrets: fakeSecrets });
    await second.init();
    assert.equal((await second.getSeed()).localStorage[CONFIG_LOCAL_STORAGE_KEY], configValue);
    await second.shutdown();
});

test("backup / restore roundtrip creates safety copy and restores old revision", async () => {
    const { service, root, dataRoot } = await createService("backup");
    const p = project("project_BK1", "Backup target");
    await service.commitProject({ projectId: "project_BK1", baseRevision: 0, requestId: rid("bk_create"), project: p });
    const backup = await service.createBackup();
    assert.ok(backup.backupId.length > 5);
    assert.ok(fs.existsSync(path.join(root, "backups", backup.backupId, "manifest.json")));
    const edited = { ...p, title: "Edited after backup" };
    await service.commitProject({ projectId: "project_BK1", baseRevision: 1, requestId: rid("bk_edit"), project: edited });
    assert.equal((await service.getSeed()).canvasStore.projects[0].title, "Edited after backup");
    const restored = await service.restoreBackup(backup.backupId);
    assert.equal(restored.restoredFrom, backup.backupId);
    assert.ok(fs.existsSync(path.join(root, "backups", restored.safetyBackupId, "manifest.json")));
    const seed = await service.getSeed();
    assert.equal(seed.canvasStore.projects[0].title, "Backup target");
    assert.equal(seed.canvasStore.revisions.project_BK1, 1);
    assert.equal(verifyDataDirectory(dataRoot).ok, true);
    await service.shutdown();
});

test("journal replay survives reload (begin + committed entries), malformed tail ignored", async () => {
    const { service, root, dataRoot, backupRoot } = await createService("journal");
    const p = project("project_JR1", "Journal");
    const c1 = await service.commitProject({ projectId: "project_JR1", baseRevision: 0, requestId: rid("jr_create"), project: p });
    await service.shutdown();
    const journalPath = path.join(dataRoot, "journals", "commits.jsonl");
    fs.appendFileSync(journalPath, '{"truncated":', "utf8");
    const second = new DesktopDataService({ root, dataRoot, backupRoot, secrets: fakeSecrets });
    await second.init();
    const replay = await second.commitProject({ projectId: "project_JR1", baseRevision: 0, requestId: rid("jr_create"), project: p });
    assert.equal(replay.revision, c1.revision);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(second.getStatus().commitsTotal, 0, "replayed commits are not counted as new writes");
    await second.shutdown();
});

test("OS writer lock is exclusive, probeable read-only, and auto-releases", async () => {
    const dirs = makeTempRoot("lock");
    fs.mkdirSync(dirs.dataRoot, { recursive: true });
    assert.equal(await probeWriterLock(dirs.dataRoot), false);
    const lock = await acquireWriterLock(dirs.dataRoot);
    assert.equal(await probeWriterLock(dirs.dataRoot), true);
    await assert.rejects(() => acquireWriterLock(dirs.dataRoot), LockUnavailableError);
    await lock.release();
    assert.equal(await probeWriterLock(dirs.dataRoot), false);
    const again = await acquireWriterLock(dirs.dataRoot);
    await again.release();
});

test("index corruption is rebuilt on init and future commits keep index consistent", async () => {
    const { service, root, dataRoot, backupRoot } = await createService("index");
    const p = project("project_IX1", "Indexed");
    await service.commitProject({ projectId: "project_IX1", baseRevision: 0, requestId: rid("ix_create"), project: p });
    await service.shutdown();
    fs.writeFileSync(path.join(dataRoot, "canvases", "index.json"), "{not valid json", "utf8");
    const second = new DesktopDataService({ root, dataRoot, backupRoot, secrets: fakeSecrets });
    await second.init();
    const index = JSON.parse(fs.readFileSync(path.join(dataRoot, "canvases", "index.json"), "utf8"));
    assert.equal(index.projects.length, 1);
    assert.equal(index.projects[0].revision, 1);
    assert.equal((await second.getSeed()).canvasStore.revisions.project_IX1, 1);
    await second.shutdown();
});
