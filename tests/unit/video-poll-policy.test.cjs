"use strict";
const test = require("node:test"); const assert = require("node:assert/strict"); const fs = require("node:fs"); const path = require("node:path"); const ts = require("typescript");
const ROOT = path.resolve(__dirname, "..", "..");
function loadPolicy() {
    const patch = fs.readFileSync(path.join(ROOT, "scripts", "v11-beta2-patches.cjs"), "utf8");
    const match = patch.match(/export function nextVideoPollDelayMs\([\s\S]*?\n\}/); assert.ok(match, "beta2 polling policy must exist");
    const js = ts.transpileModule(match[0], { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
    const mod = { exports: {} }; new Function("module", "exports", js)(mod, mod.exports); return mod.exports.nextVideoPollDelayMs;
}
test("video poll schedule: 2.5s for first 2min, then 5s, 10s, long-running cap 20s; no finite stop", () => {
    const delay = loadPolicy();
    assert.equal(delay(0), 2500); assert.equal(delay(119_999), 2500);
    assert.equal(delay(120_000), 5000); assert.equal(delay(599_999), 5000);
    assert.equal(delay(600_000), 10_000); assert.equal(delay(1_799_999), 10_000);
    assert.equal(delay(1_800_000), 20_000); assert.equal(delay(100 * 3600_000), 20_000);
    assert.equal(delay(-1), 2500); assert.equal(delay(Number.NaN), 2500);
});
test("video poll transient error backoff: 2.5s doubling to 30s cap, never below normal pending schedule", () => {
    const delay = loadPolicy();
    assert.equal(delay(0, 1), 2500); assert.equal(delay(0, 2), 5000); assert.equal(delay(0, 3), 10_000); assert.equal(delay(0, 4), 20_000); assert.equal(delay(0, 5), 30_000); assert.equal(delay(0, 100), 30_000);
    assert.equal(delay(600_000, 1), 10_000); assert.equal(delay(1_800_000, 2), 20_000); assert.equal(delay(1_800_000, 5), 30_000);
});
