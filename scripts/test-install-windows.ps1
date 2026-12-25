# Offline tests: pwsh -NoProfile -File scripts/test-install-windows.ps1
# Runs on Linux too. Parse the whole installer but load only its pure/file
# helpers: never run setup, a server, a registry command or the installer itself.
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'install.ps1'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($script, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw "Installer has $($errors.Count) parse errors" }
foreach ($name in 'Install-File', 'Test-StartupFromFolder', 'Get-StartupBind', 'Join-PathList', 'Test-Sum', 'Expand-Zip', 'Get-File') {
    $fn = $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    if ($fn.Count -ne 1) { throw "Expected one $name" }
    . ([scriptblock]::Create($fn[0].Extent.Text))
}
$count = 0
function Check($condition, [string]$why) {
    if (-not $condition) { throw $why }
    $script:count++
}
$folder = 'C:\Users\Ann Lee\Tessera'
foreach ($line in @('"C:\Users\Ann Lee\Tessera\tessera-service.exe" --log "D:\a b\server.log"',
                    '"c:\users\ann lee\tessera\tessera-service.exe" --log x')) {
    Check (Test-StartupFromFolder $line $folder) 'Quoted startup entry must match its own folder'
}
Check (Test-StartupFromFolder 'C:\Tessera\tessera-service.exe --log x' 'C:\Tessera\') 'Unquoted path and trailing slash'
Check (Test-StartupFromFolder '"C:\Tools (new)\Tessera\tessera-service.exe" --log x' 'C:\Tools (new)\Tessera') 'Regex characters in a folder are literal'
Check ((Get-StartupBind '"C:\T\tessera-service.exe" --log C:\x.log C:\T\tessera.exe serve --bind 0.0.0.0:7878') -eq '0.0.0.0:7878') 'The address other devices reach it at stays'
Check ((Get-StartupBind '"C:\T\tessera-service.exe" --log C:\x.log serve --bind [::]:7900') -eq '[::]:7900') 'IPv6'
Check ((Get-StartupBind '"C:\T\tessera-service.exe" --log C:\x.log serve') -eq '') 'No address'
foreach ($line in @('', 'C:\Other\tessera-service.exe --log x',
                    '"C:\Users\Ann Lee\Tessera\tessera-service.exe.old" --log x',
                    '"C:\Other\tessera-service.exe" --log "C:\Users\Ann Lee\Tessera\tessera-service.exe"',
                    '"C:\Users\Ann Lee\Tessera\tessera-service.exe"extra --log x',
                    '"C:\Users\Ann Lee\Tessera2\tessera-service.exe" --log x')) {
    Check (-not (Test-StartupFromFolder $line $folder)) 'A different startup entry must be left alone'
}
# Commands that are scripts of Windows PowerShell 5.1's own modules: a new Windows (execution policy Restricted)
# refuses to load them, also for `irm ... | iex`.
$used = $ast.FindAll({ param($n) $n -is [Management.Automation.Language.CommandAst] }, $true) | ForEach-Object { $_.GetCommandName() }
foreach ($name in 'Expand-Archive', 'Compress-Archive', 'Get-FileHash', 'New-TemporaryFile', 'New-Guid', 'Import-PowerShellDataFile', 'Format-Hex') {
    Check ($used -notcontains $name) "$name doesn't run on a new Windows"
}
$tools = 'C:\Users\Ann\Programs\Tessera'
Check ((Join-PathList '%USERPROFILE%\bin;C:\x;' $tools) -ceq "%USERPROFILE%\bin;C:\x;$tools") 'What is in the PATH stays as it is written'
Check ((Join-PathList '' $tools) -ceq $tools) 'An empty PATH'
Check ((Join-PathList "C:\x;$tools\;%A%" $tools) -ceq "C:\x;$tools\;%A%") 'Once is enough, with or without the last sign'
$env:TESSERA_TEST_AT = 'C:\Users\Ann'
Check ((Join-PathList '%TESSERA_TEST_AT%\Programs\Tessera' $tools) -ceq '%TESSERA_TEST_AT%\Programs\Tessera') 'Written with a variable, it is the same folder'
Remove-Item Env:TESSERA_TEST_AT
# A download: a busy server is asked again, three times in all, and what isn't there once.
function Get-Headers { @{} }
function Start-Sleep { }
function Invoke-WebRequest([switch]$UseBasicParsing, $Uri, $OutFile, $Headers, $UserAgent) {
    $script:asked++
    if (-not $script:says.Count) { return }
    $no = New-Object Exception "error $($script:says[0])"
    if ($script:says[0]) { $no | Add-Member -NotePropertyName Response -NotePropertyValue ([pscustomobject]@{ StatusCode = $script:says[0] }) }
    $script:says = @($script:says | Select-Object -Skip 1)
    throw $no
}
foreach ($case in @(@{ says = @(503, 0); asked = 3; ends = '' }, @{ says = @(503, 429, 502, 500); asked = 3; ends = 'error 502' }, @{ says = @(404); asked = 1; ends = 'error 404' })) {
    $asked = 0; $says = $case.says; $ends = ''
    try { Get-File 'https://example.org/a' 'a' } catch { $ends = $_.Exception.Message }
    Check ($asked -eq $case.asked -and $ends -eq $case.ends) "A download with $($case.says -join ', '): asked $asked times, `"$ends`""
}
Remove-Item Function:Invoke-WebRequest, Function:Start-Sleep, Function:Get-Headers
$temp = Join-Path ([IO.Path]::GetTempPath()) ('tessera-installer-test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
try {
    $from = Join-Path $temp 'download.exe'; $to = Join-Path $temp 'installed.exe'
    [IO.File]::WriteAllText($from, 'version one')
    Install-File $from $to
    Check ([IO.File]::ReadAllText($to) -eq 'version one') 'First install'
    [IO.File]::WriteAllText($from, 'version two')
    Install-File $from $to
    Check ([IO.File]::ReadAllText($to) -eq 'version two') 'Update publishes the new bytes'
    Check ([IO.File]::ReadAllText("$to.old") -eq 'version one') 'Update retains the previous bytes'
    Install-File $from $to
    Check (@(Get-ChildItem -LiteralPath $temp -Filter 'installed.exe.new-*').Count -eq 0) 'Repeated update clears temporary bytes'
    Check (Test-Sum $to @{ 'a.zip' = 'a67d5f46542514f52d658493fc9405829d2922cf1647574c838b6b86f125477a' } 'a.zip') 'The right checksum'
    Check (-not (Test-Sum $to @{ 'a.zip' = '0' * 64 } 'a.zip')) 'A wrong checksum'
    Check (-not (Test-Sum $to @{} 'a.zip')) 'No checksum'
    $null = New-Item -ItemType Directory -Path (Join-Path $temp 'in')
    [IO.File]::WriteAllText((Join-Path $temp 'in/tessera.exe'), 'packed')
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory((Join-Path $temp 'in'), (Join-Path $temp 'a b.zip'))
    Expand-Zip (Join-Path $temp 'a b.zip') (Join-Path $temp 'out')
    Check ([IO.File]::ReadAllText((Join-Path $temp 'out/tessera.exe')) -eq 'packed') 'A zip is unpacked'
    $failed = $false
    try { Install-File (Join-Path $temp 'missing.exe') $to } catch { $failed = $true }
    Check $failed 'A failed copy is reported'
    Check ([IO.File]::ReadAllText($to) -eq 'version two') 'A failed copy leaves the installed program'
    function Copy-Item {
        param([string]$LiteralPath, [string]$Destination, [switch]$Force)
        [IO.File]::WriteAllText($Destination, 'partial')
        throw 'test incomplete copy'
    }
    try {
        $failed = $false
        try { Install-File $from $to } catch { $failed = $true }
        Check $failed 'An incomplete copy is reported'
        Check ([IO.File]::ReadAllText($to) -eq 'version two') 'Incomplete copy leaves the installed program'
        Check (@(Get-ChildItem -LiteralPath $temp -Filter 'installed.exe.new-*').Count -eq 0) 'Incomplete copy is removed'
    } finally { Remove-Item Function:\Copy-Item }
    # Make only the first publication fail. Run the actual helper and actual
    # filesystem operations for backup, restore and temporary-file cleanup.
    $script:moves = 0
    function Move-Item {
        param([string]$LiteralPath, [string]$Destination, [switch]$Force)
        $script:moves++
        if ($script:moves -eq 1) { throw 'test publication failure' }
        Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination -Force:$Force
    }
    try {
        [IO.File]::WriteAllText($from, 'version three')
        $failed = $false
        try { Install-File $from $to } catch { $failed = $true }
        Check $failed 'Publication failure is reported'
        Check ([IO.File]::ReadAllText($to) -eq 'version two') 'Publication failure restores the old program'
        Check (@(Get-ChildItem -LiteralPath $temp -Filter 'installed.exe.new-*').Count -eq 0) 'Publication failure removes temporary bytes'
    } finally { Remove-Item Function:\Move-Item }
} finally { Remove-Item -LiteralPath $temp -Recurse -Force }
Write-Host "ALL OK: $count Windows installer helper checks (offline, no Windows runtime)"
