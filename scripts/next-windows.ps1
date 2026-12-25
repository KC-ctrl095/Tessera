# After release-windows.ps1: the same source built once more as the next version, for the test of updates
# (test-windows.ps1). Never published. What release-windows.ps1 left in out stays; the new setup is
# out/next/setup.exe and its version is in out/next/version.txt. The three files it changes are put back.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = Split-Path $PSScriptRoot -Parent
$changed = 'Cargo.toml', 'Cargo.lock', 'apps/tessera/src-tauri/tauri.conf.json'
$first = 'tessera-desktop-windows-x86_64-setup.exe', 'tessera-windows-x86_64.zip'
# (Read and written as the UTF-8 without a mark they are: Windows PowerShell's own commands would change that.)
function Edit([string]$Path, [string]$Pattern, [string]$New) {
    $text = [IO.File]::ReadAllText($Path)
    $r = [regex]$Pattern
    if (-not $r.IsMatch($text)) { throw "No version found in $Path" }
    [IO.File]::WriteAllText($Path, $r.Replace($text, $New, 1))
}
Push-Location $root
$keep = Join-Path ([IO.Path]::GetTempPath()) ('tessera-next-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $keep | Out-Null
try {
    foreach ($f in $changed) { Copy-Item $f (Join-Path $keep (Split-Path $f -Leaf)) }
    foreach ($f in $first) { Move-Item "out/$f" $keep }
    $now = [regex]::Match([IO.File]::ReadAllText("$root/Cargo.toml"), '(?m)^version = "(\d+)\.(\d+)\.(\d+)')
    if (-not $now.Success) { throw 'No version found in Cargo.toml' }
    $next = "$($now.Groups[1].Value).$($now.Groups[2].Value).$([int]$now.Groups[3].Value + 1)"
    Edit "$root/Cargo.toml" '(?m)^version = "[^"]*"' "version = `"$next`""
    Edit "$root/apps/tessera/src-tauri/tauri.conf.json" '(?m)^  "version": "[^"]*"' "  `"version`": `"$next`""
    # The lock names the versions of these crates too; nothing else in it moves.
    cargo update --workspace
    if ($LASTEXITCODE -ne 0) { throw 'cargo update --workspace failed' }
    Get-ChildItem -Recurse -Filter '*-setup.exe' -Path (Join-Path $root 'target') | Where-Object { $_.Directory.Name -eq 'nsis' } | Remove-Item
    & (Join-Path $PSScriptRoot 'release-windows.ps1')
    New-Item -ItemType Directory -Force out/next | Out-Null
    Move-Item -Force "out/$($first[0])" out/next/setup.exe
    [IO.File]::WriteAllText("$root/out/next/version.txt", $next)
    Write-Output "Tessera $next for the test of updates: out/next/setup.exe"
} finally {
    foreach ($f in $changed) { $old = Join-Path $keep (Split-Path $f -Leaf); if (Test-Path $old) { Copy-Item -Force $old $f } }
    foreach ($f in $first) { $old = Join-Path $keep $f; if (Test-Path $old) { Move-Item -Force $old "out/$f" } }
    Remove-Item -Recurse -Force $keep
    Pop-Location
}
