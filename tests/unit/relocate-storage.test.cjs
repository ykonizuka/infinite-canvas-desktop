"use strict";
const test = require("node:test"); const assert = require("node:assert/strict"); const fs = require("node:fs"); const path = require("node:path");
const helper = require("../../scripts/relocate-storage.cjs"); const ROOT = path.resolve(__dirname, "..", "..");
test("storage relocation target validation accepts missing/empty local directory and rejects unsafe targets", () => {
    const base = path.join(ROOT, ".work", `unit-m4-relocate-${process.pid}`); fs.rmSync(base, { recursive: true, force: true });
    const source = path.join(base, "source"), empty = path.join(base, "empty-target"), nonempty = path.join(base, "nonempty-target"), missingParentTarget = path.join(base, "no-such-parent", "target"), missing = path.join(base, "missing-target"); fs.mkdirSync(path.join(source, "data-v11"), { recursive: true }); fs.mkdirSync(empty, { recursive: true }); fs.mkdirSync(nonempty, { recursive: true });
    fs.writeFileSync(path.join(source, "data-v11", "marker.txt"), "marker-bytes"); fs.writeFileSync(path.join(nonempty, "exists.txt"), "x");
    try {
        const a = helper.validateTarget(source, missing); assert.equal(a.ok, true); assert.equal(a.existsEmpty, false); assert.equal(a.plannedBytes, 12);
        const b = helper.validateTarget(source, empty); assert.equal(b.ok, true); assert.equal(b.existsEmpty, true);
        for (const [target, code] of [[source, "SAME_ROOT"], [path.join(source, "nested"), "INSIDE_CURRENT_ROOT"], ["relative-target", "NOT_ABSOLUTE"], ["\\\\server\\share\\folder", "NETWORK_PATH"], [nonempty, "TARGET_NOT_EMPTY"], [missingParentTarget, "PARENT_MISSING"]]) { const r = helper.validateTarget(source, target); assert.equal(r.ok, false, String(target)); assert.equal(r.error.code, code); assert.ok(r.error.message.length > 3); }
        assert.equal(helper.shouldSkip("v11-user-data/Cache"), true); assert.equal(helper.shouldSkip("logs/desktop.log"), true); assert.equal(helper.shouldSkip("location.json"), true); assert.equal(helper.shouldSkip("data-v11/.canvas.lock"), true); assert.equal(helper.shouldSkip("runtime/v11-session.json"), true); assert.equal(helper.shouldSkip("runtime/v11-bootstrap.json"), false); assert.equal(helper.shouldSkip("data-v11/projects/a.json"), false); assert.equal(helper.shouldSkip("core/versions/v1.1.0/core.json"), false);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
