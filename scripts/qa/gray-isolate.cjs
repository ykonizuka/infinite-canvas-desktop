#!/usr/bin/env node
"use strict";

/**
 * QA isolation launcher (zero paid calls).
 *   prepare: copy a stopped fixture/QA/production root into .work/qa/<runId>/<name>
 *   clone:   copy our already-quiesced primary root into another scenario root
 *   summary: inspect a QA root without modifying it
 *
 * Never copies a root that has running processes. Copying FORMAL_ROOT additionally
 * requires --allow-formal-source after Lead confirms the formal app was stopped.
 */
const path = require("node:path");
const { parseArgs, assertRunId, makeRunId, DEFAULT_CANDIDATE_EXE, redactText } = require("./lib/common.cjs");
const { prepareIsolatedRoot, cloneIsolatedRoot, inspectRoot, inspectCandidate } = require("./lib/isolation.cjs");

function printHelp() {
  console.log([
    "node scripts/qa/gray-isolate.cjs prepare --run-id <gray-...> --root-name <root-primary> --sut-exe <exe> --source-root <stopped-root> [--allow-formal-source] [--copy-core auto|force|none]",
    "node scripts/qa/gray-isolate.cjs clone   --run-id <gray-...> --from-root <root-primary> --root-name <root-force> --sut-exe <exe>",
    "node scripts/qa/gray-isolate.cjs summary --run-id <gray-...> --root-name <root-primary> [--sut-exe <exe>]",
  ].join("\n"));
}

function main() {
  const args = parseArgs();
  const cmd = args._[0];
  if (!cmd || args.help) { printHelp(); process.exit(cmd ? 0 : 2); }
  const runId = assertRunId(String(args["run-id"] || makeRunId()));
  const sutExe = path.resolve(String(args["sut-exe"] || DEFAULT_CANDIDATE_EXE));
  if (cmd === "prepare") {
    const sourceRoot = String(args["source-root"] || "");
    if (!sourceRoot) throw new Error("--source-root is required");
    const r = prepareIsolatedRoot({
      runId,
      sutExe,
      sourceRoot,
      mode: args.empty ? "empty" : "copy",
      rootName: String(args["root-name"] || "root-primary"),
      allowFormalSource: Boolean(args["allow-formal-source"]),
      copyCore: String(args["copy-core"] || "auto"),
    });
    console.log(JSON.stringify({ runId, rootName: r.rootName, dest: r.dest, mode: r.mode, acl: { ok: r.acl.ok, principals: r.acl.principals }, baseline: r.baseline, copiedCore: r.copiedCore ? r.copiedCore.versionId : null }, null, 2));
  } else if (cmd === "clone") {
    const r = cloneIsolatedRoot({ runId, sutExe, fromRootName: String(args["from-root"] || "root-primary"), toRootName: String(args["root-name"] || "root-force") });
    console.log(JSON.stringify({ runId, rootName: r.rootName, dest: r.dest, acl: { ok: r.acl.ok, principals: r.acl.principals }, baseline: r.baseline }, null, 2));
  } else if (cmd === "summary") {
    const root = path.join(path.resolve(__dirname, "..", "..", ".work", "qa", runId), String(args["root-name"] || "root-primary"));
    console.log(JSON.stringify({ candidate: inspectCandidate(sutExe), root: inspectRoot(root) }, null, 2));
  } else {
    printHelp();
    process.exit(2);
  }
}

try { main(); } catch (error) { console.error(`[QA][isolate] ${redactText(error.message || error).slice(0, 600)}`); process.exit(1); }
