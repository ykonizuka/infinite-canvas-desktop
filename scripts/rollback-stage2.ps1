param(
    [string]$SnapshotDir = 'G:\imgstudio\desktop\snapshots\stage2-20261227-0233',
    [string]$InstallDir = 'G:\imgstudio\InfiniteCanvas'
)
$ErrorActionPreference = 'Stop'
$manifestPath = Join-Path $SnapshotDir 'MANIFEST.json'
if (-not (Test-Path -LiteralPath $manifestPath)) { throw "找不到基线清单：$manifestPath" }
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$installer = Join-Path $SnapshotDir $manifest.installer
if (-not (Test-Path -LiteralPath $installer)) { throw "找不到基线安装包：$installer" }
$want = ($manifest.files | Where-Object { $_.file -eq $manifest.installer }).sha256
$got = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
if ($got -ne $want.ToLowerInvariant()) { throw "基线安装包哈希不匹配，拒绝回滚" }

# 只请求正在运行的桌面版正常退出；不强制杀进程。
Get-Process -Name 'InfiniteCanvas' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object {
    [void]$_.CloseMainWindow()
    if (-not $_.WaitForExit(20000)) { throw '桌面版未在 20 秒内正常退出；请先手动保存并退出后再回滚' }
}

$uninstaller = Join-Path $InstallDir 'Uninstall InfiniteCanvas.exe'
if (Test-Path -LiteralPath $uninstaller) {
    $p = Start-Process -FilePath $uninstaller -ArgumentList '/S' -PassThru -Wait
    if ($p.ExitCode -ne 0) { throw "卸载当前版本失败，退出码 $($p.ExitCode)" }
}

$p = Start-Process -FilePath $installer -ArgumentList ('/S /D="' + $InstallDir + '"') -PassThru -Wait
if ($p.ExitCode -ne 0) { throw "安装基线版本失败，退出码 $($p.ExitCode)" }
if (-not (Test-Path -LiteralPath (Join-Path $InstallDir 'InfiniteCanvas.exe'))) { throw '回滚后未找到 InfiniteCanvas.exe' }
Write-Output "已回滚到 Stage 2 固定基线：$installer"
Write-Output '说明：回滚只恢复程序，不删除应用数据目录；如需同时回滚数据，请使用自己的数据备份。'
