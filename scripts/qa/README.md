# Infinite Canvas QA gray-release harness

QA-only, zero-product-source tooling for the gray-release test plan (the internal plan is not shipped with the public repository). It never edits `src/`, `package.json` versions, git, or the formal data root (`%LOCALAPPDATA%\InfiniteCanvas`), and never launches against the formal root.

## Safety model

- Only roots of the form `desktop/.work/qa/gray-*/root-*` or `.work/qa/<runId>/root-*` are accepted by case scripts. The formal root is rejected explicitly.
- `gray-isolate.cjs prepare --root-name ... --source-root ...` copies **only** `data-v11` + `runtime/v11-bootstrap.json` (+ a v1.11 active core slot when the shell has no bundled local-v11). It refuses a root that has running app/server processes. Copying the formal root additionally requires `--allow-formal-source` after Lead confirms the formal app was stopped. Never hot-copy a running root.
- Every isolated root gets ACL restricted to the current user + SYSTEM (`icacls`, inheritable FullControl; child files inherit). The private channels file is never copied into `artifacts/`.
- Paid cases (`image`, `video`) require explicit `--execute --approved-spend 1`, have a durable per-run/per-kind journal in `artifacts/qa-<runId>/paid-intents.json`, write the intent before the single click, and refuse a second submission for the same run ID. A failed submission stays blocked in that run; a new reviewed run ID is needed for an approved retry.
- Keys/session tokens live only in memory, are redacted from logs/evidence, and canary-scanned in evidence/profile/logs. Evidence capture never screenshots settings dialogs containing credentials. Exported evidence excludes `data-v11/private` contents.

## Files

| File | Purpose |
|---|---|
| `lib/common.cjs` | Args, run IDs, manifests/hashes, safe paths, redaction, PowerShell/process helpers, channel summaries |
| `lib/isolation.cjs` | Candidate/root inspection, isolated copy + ACL, source-in-use refusal, profile wipe |
| `lib/evidence.cjs` | CaseEvidence (`case.json`, `checks.jsonl`, screenshots, events), canary scan |
| `lib/desktop.cjs` | Real Electron launch/wait/network observations, token-in-memory API readback, normal close, force-kill of real main PID, MCP stdio client, residual cleanup limited to the QA root |
| `lib/media.cjs` | ffprobe/ffmpeg full-decode checks, asset resolution, record helpers |
| `lib/gray-ui.cjs` | Real v1.1 UI actions: tabs, model picker, generation params, audio-off profile init script, channel-script inspection, assets insertion |
| `gray-isolate.cjs` | `prepare`, `clone`, `summary` CLI |
| `gray-preflight.cjs` | Zero-cost static/read-only preflight (candidate hash, root/channel/script state, defaults, tools, TCP-only provider reachability) |
| `gray-run.cjs` | `dry-run`, `image`, `video`, `persist-normal`, `persist-force`, `persist-cache`, `smoke` (R-01/02/03/04/06) |
| `gray-extra.cjs` | `r05` (empty root + secret-free config import + restart) and `r07` (single instance/lifecycle) |
| `gray-q02.cjs` | Generated-image asset-preview fallback regression (expects 200 `image/*` original bytes, auth intact, missing negative paths 404, clean restart). |
| `gray-q03.cjs` | Restored old-video regression: real side-panel node search/focus/play; video previews/images probes 204, media 200 original bytes, auth intact, no bad/console/pageerror. |

## Typical commands (Windows, from `desktop/`)

```powershell
# Zero-cost isolation from a frozen, stopped QA root (never a live formal root).
node scripts\qa\gray-isolate.cjs prepare --run-id gray-YYYYMMDD-HHmm-xxxx --root-name root-primary `
  --sut-exe "release-public\win-unpacked\InfiniteCanvas.exe" --source-root ".work\qa-m3-root"

# Zero-cost preflight + UI dry run (no generate click).
node scripts\qa\gray-preflight.cjs --run-id gray-YYYYMMDD-HHmm-xxxx --sut-exe "release-public\win-unpacked\InfiniteCanvas.exe" --source-root ".work\qa-m3-root"
node scripts\qa\gray-run.cjs --case dry-run --run-id gray-YYYYMMDD-HHmm-xxxx --root ".work\qa\gray-YYYYMMDD-HHmm-xxxx\root-primary" --ui-port 17951 --sut-exe "release-public\win-unpacked\InfiniteCanvas.exe"

# Paid cases: only with explicit Lead approval and the evidence-backed minimum spec.
node scripts\qa\gray-run.cjs --case image --execute --approved-spend 1 --run-id <id> --root <root> --ui-port 17961 --sut-exe <exe>
node scripts\qa\gray-run.cjs --case video --execute --approved-spend 1 --run-id <id> --root <root> --ui-port 17962 --sut-exe <exe> --model MiniMax-H3 --channel-hint MiniMax --resolution 720p --ratio 16:9 --video-seconds 4

# Zero-cost persistence clones/checks.
node scripts\qa\gray-isolate.cjs prepare --run-id <id> --root-name root-force2 --sut-exe <exe> --source-root <primary-root>
node scripts\qa\gray-run.cjs --case persist-normal --run-id <id> --root <primary-root> --ui-port 17961 --sut-exe <exe>
node scripts\qa\gray-run.cjs --case persist-force --run-id <id> --root <force-root> --ui-port 17965 --sut-exe <exe>
node scripts\qa\gray-run.cjs --case persist-cache --run-id <id> --root <cache-root> --ui-port 17963 --sut-exe <exe>

# Remaining regression.
node scripts\qa\gray-run.cjs --case smoke --run-id <id> --root <regression-root> --ui-port 17964 --sut-exe <exe>
node scripts\qa\gray-isolate.cjs prepare --empty --run-id <id> --root-name root-empty --sut-exe <exe> --source-root <any-existing-source>
node scripts\qa\gray-extra.cjs --case r05 --run-id <id> --root <empty-root> --ui-port 17966 --sut-exe <exe>
node scripts\qa\gray-extra.cjs --case r07 --run-id <id> --root <root> --ui-port 17967 --sut-exe <exe>
node scripts\qa\gray-q02.cjs --run-id <id> --root <q02-clone> --ui-port 17964 --sut-exe <exe>
node scripts\qa\gray-q03.cjs --run-id <id> --root <q03-clone> --ui-port 17964 --sut-exe <exe>
```

## Evidence

`artifacts/qa-<runId>/cases/<CASE>/case.json` is the machine-readable result. `checks.jsonl` is an append-only cross-case check log; `events.log`, screenshots, `network.sanitized.json`, disk snapshots, the paid-intent journal, and the serial `run-state.json` live alongside. Failures are reported with sanitized error text and disk/network evidence; raw provider credentials and session tokens are never written.

## Known implementation notes

- `dry-run`/case runs use deterministic local ports in 1795x–1796x. Never point a case at the formal root or the production default port.
- v1.1 Create page exposes no audio/watermark toggles in its video params panel. `applyCreatePreferences` patches only the isolated profile's AI preferences at document-start before reload (`videoGenerateAudio=false`, `videoWatermark=false`); the generation record config verifies these values. The legacy MiniMax script itself does not send an audio field.
- Source change freeze is checked by script SHA-256; if the SUT changes, use a new `--run-id`/new run context (do not mix binaries in one run's conclusions).
- `R-04.noBadResponsesDuringSmoke` is intentionally strict: it caught the historical Q-02 generated-image preview 404. Q-02 is fixed (`50326d3`); Q-03 restored-video preview probe 404s are fixed (`8cfba2c`, previews/images for `video:` keys return 204; media remains 200 original bytes). Final verification on runtime `cli/dist/index.js` SHA-256 `eb7af82e...8c42` passed Q-02 29/29, Q-03 24/24, smoke 22/22, R-05 12/12, R-07 7/7 and TC-PERSIST-01 27/27 in run `gray-20261227-0612-d3e9`.
- The Workbench storage client does not read the empty body of a 204 probe; Playwright may label those fetches `requestfailed: net::ERR_ABORTED` even though direct HTTP and in-renderer fetch resolve 204. `gray-q03.cjs` records those two artifacts separately and proves actual 204/no-console/page/bad responses; do not confuse unread-204 automation semantics with an HTTP failure.
