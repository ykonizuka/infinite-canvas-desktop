#!/usr/bin/env node
/** Real per-user NSIS acceptance: uninstall previous copy if present, silent install into a chosen dir (supports Chinese/spaces), verify files + shortcuts. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
function arg(name, fallback) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; }
const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const installer = path.resolve(arg("--installer", path.join(ROOT, "artifacts", `InfiniteCanvas-Setup-${pkgVersion}-x64.exe`)));
const installDir = path.resolve(arg("--install-dir", path.join(ROOT, ".work", "install-root", "画布 桌面", "InfiniteCanvas")));
if (!fs.existsSync(installer)) { console.error(`Installer not found: ${installer}`); process.exit(2); }
const ps = `
$ErrorActionPreference='Stop'
$dir=$env:IC_INSTALL_DIR
$old=Join-Path $dir 'Uninstall InfiniteCanvas.exe'
if(Test-Path -LiteralPath $old){ Start-Process -FilePath $old -ArgumentList '/S' -Wait | Out-Null; Start-Sleep -Milliseconds 500 }
if(Test-Path -LiteralPath $dir){ Remove-Item -LiteralPath $dir -Recurse -Force }
$p=Start-Process -FilePath $env:IC_INSTALLER -ArgumentList ('/S /D="' + $dir + '"') -PassThru -Wait
$exe=Join-Path $dir 'InfiniteCanvas.exe'
$desktop=Join-Path ([Environment]::GetFolderPath('Desktop')) '无限画布.lnk'
$start=Join-Path ([Environment]::GetFolderPath('Programs')) '无限画布.lnk'
$result=[ordered]@{
  exitCode=$p.ExitCode; installDir=$dir; exe=$exe; exeExists=(Test-Path -LiteralPath $exe);
  desktopShortcut=$desktop; desktopShortcutExists=(Test-Path -LiteralPath $desktop);
  startMenuShortcut=$start; startMenuShortcutExists=(Test-Path -LiteralPath $start);
  uninstallerExists=(Test-Path -LiteralPath (Join-Path $dir 'Uninstall InfiniteCanvas.exe'));
  hasCore=(Test-Path -LiteralPath (Join-Path $dir 'resources\\app\\resources\\core\\dist\\index.html'));
  hasAgent=(Test-Path -LiteralPath (Join-Path $dir 'resources\\app\\resources\\services\\canvas-agent\\node_modules\\@basketikun\\canvas-agent\\dist\\index.js'));
  hasProxy=(Test-Path -LiteralPath (Join-Path $dir 'resources\\app\\resources\\services\\canvas-proxy\\index.js'));
  hasEncryptedSeed=(Test-Path -LiteralPath (Join-Path $dir 'resources\\app\\resources\\seed\\legacy-browser-config.seed.enc'));
  hasPlainSeed=(Test-Path -LiteralPath (Join-Path $dir 'resources\\app\\seed\\legacy-browser-config.json'))
}
$result | ConvertTo-Json -Depth 4
`;
const result = spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], { env: { ...process.env, IC_INSTALL_DIR: installDir, IC_INSTALLER: installer }, encoding: "utf8", timeout: 240000, maxBuffer: 4 * 1024 * 1024 });
if (result.status !== 0) { console.error(result.stderr || result.stdout); process.exit(1); }
let info;
try { info = JSON.parse((result.stdout || "").trim()); } catch { console.error(result.stdout, result.stderr); process.exit(1); }
const sha256 = crypto.createHash("sha256").update(fs.readFileSync(installer)).digest("hex");
const pass = info.exitCode === 0 && info.exeExists && info.desktopShortcutExists && info.startMenuShortcutExists && info.uninstallerExists && info.hasCore && info.hasAgent && info.hasProxy && info.hasEncryptedSeed && !info.hasPlainSeed;
const report = { passed: pass, installer, installerBytes: fs.statSync(installer).size, installerSha256: sha256, signed: false, ...info, checkedAt: new Date().toISOString() };
fs.mkdirSync(path.join(ROOT, "artifacts"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "artifacts", "accept-install-evidence.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report, null, 2));
process.exit(pass ? 0 : 1);
