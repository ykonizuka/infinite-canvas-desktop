const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DesktopDataService, CONFIG_LOCAL_STORAGE_KEY } = require("../../dist/data/data-service.js");
const LEGACY = path.join(__dirname, "..", "..", "seed", "legacy-browser-config.json");
const fakeSecrets = {
    async encrypt(plaintext) {
        return `FAKEENC:${Buffer.from(plaintext, "utf8").toString("base64")}`;
    },
    async decrypt(ciphertext) {
        return Buffer.from(ciphertext.slice("FAKEENC:".length), "base64").toString("utf8");
    },
};
test("legacy browser settings import: 9 channels, encrypted keys, resolvable defaults, 7 prompt sources", { skip: !fs.existsSync(LEGACY) }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ic-m1a-legacy-"));
    const dataRoot = path.join(root, "data");
    const service = new DesktopDataService({ root, dataRoot, backupRoot: path.join(root, "backups"), secrets: fakeSecrets });
    await service.init();
    const payload = JSON.parse(fs.readFileSync(LEGACY, "utf8"));
    const summary = await service.importLegacyConfig(payload);
    assert.equal(summary.imported, true);
    assert.equal(summary.channels, 9);
    // Source data has 9 channels, but the 9th (api.openai.com placeholder) has an empty apiKey in the exported file.
    assert.equal(summary.channelsWithApiKey, 8);
    assert.equal(summary.promptSources, 7);
    assert.equal(summary.promptSourcesEnabled, 7);
    assert.equal(summary.promptSchedulePresent, true);
    for (const field of ["model", "imageModel", "videoModel", "textModel", "audioModel"]) {
        assert.equal(summary.modelRefs[field].resolves, true, `${field} default reference must resolve`);
    }
    const encPath = path.join(dataRoot, "config", "app-config.enc.json");
    assert.equal(fs.existsSync(encPath), true);
    const files = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile()) files.push(full);
        }
    };
    walk(dataRoot);
    const keys = payload.entries.ai_config_store.state.config.channels.map((channel) => channel.apiKey).filter((key) => typeof key === "string" && key.length > 0);
    for (const file of files) {
        const bytes = fs.readFileSync(file);
        for (const key of keys) assert.equal(bytes.includes(Buffer.from(key, "utf8")), false, `API key plaintext leaked to ${path.relative(dataRoot, file)}`);
    }
    const seed = await service.getSeed();
    const config = JSON.parse(seed.localStorage[CONFIG_LOCAL_STORAGE_KEY]);
    assert.equal(config.state.config.channels.length, 9);
    assert.equal(seed.localStorage["infinite-canvas:prompt_source_store_v2"] !== undefined, true);
    const second = await service.importLegacyConfig(payload);
    assert.equal(second.skipped, true);
    assert.equal(second.reason, "CONFIG_ALREADY_PRESENT");
    await service.shutdown();
});
