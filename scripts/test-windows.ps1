# Tries the Windows files of a release on a real Windows, the way a person uses them. For GitHub's Windows
# computers (.github/workflows/windows.yml by hand, release.yml before anything is published), and for any Windows
# that is thrown away afterwards: it makes an account, installs a service and changes settings of the computer.
#
#   scripts\test-windows.ps1 -Zip tessera-windows-x86_64.zip -Setup tessera-desktop-windows-x86_64-setup.exe
#       [-Before setup-of-0.2.0.exe]  [-Next setup-of-a-higher-version.exe -NextVersion 0.3.1]
#       [-Out windows-test]  [-Parts program,setup]  [-Minutes 85]
#
# One part is left out unless -Parts names it: speech, which fetches 560 MB of speech programs from their own sites.
#
# It needs Node 22 and works in Windows PowerShell 5.1 and in PowerShell 7, started as administrator. What a person
# does is done by an ordinary account made for the run, whose name has a space and two letters outside ASCII: Tessera
# is meant for people without administrator rights, and Tessera Guard takes in nothing that runs with them. That
# account signs in through Remote Desktop to this same computer; where that doesn't work its programs run in the
# session this was started in, and what needs a sign-in is left out and said.
#
# Each check is a line: "ok   ..." or "FAIL ...". "note ..." is something to know that isn't a check. Pictures of the
# pages and of the whole screen, the lines and the logs are in -Out. It ends with 1 when anything failed.
#
# What no such run can show: Smart App Control and SmartScreen (they judge downloads), a computer that sleeps, a
# laptop's battery, a folder moved to OneDrive, and the administrator's question itself (Guard's Install, Resume).
#
# (Only ASCII in here: Windows PowerShell 5.1 reads a file without a mark as the computer's old code page.)
[CmdletBinding()]
param(
    [string]$Zip,
    [string]$Setup,
    # The setup of an earlier version: installed first and used, then the one under test goes over it.
    [string]$Before,
    [string]$Next,
    [string]$NextVersion,
    [string]$Out = 'windows-test',
    [string[]]$Parts = @('before', 'program', 'setup', 'guard', 'again', 'signin', 'update', 'work', 'uninstall'),
    # After that long nothing new is begun: a run that is cut off from outside says nothing about what it saw.
    [int]$Minutes = 85,
    # This computer may be changed: it is thrown away afterwards.
    [switch]$ThrowAway,
    # Used by the script itself: the part to do, as the account made for the run.
    [string]$Do
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Base = Join-Path "$env:SystemDrive\" 'tessera-test'
$Files = Join-Path $Base 'files'
$Shown = Join-Path $Base 'shown'
$Kept = Join-Path $Base 'kept'
$Task = 'tessera-test'
$Ports = @{ Web = 19660; Ai = 19661; Releases = 19662; Program = 19663; Before = 19664; Work = 19665 }
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$Installed = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Tessera'

# ---- saying what came of it ----

function Write-Line([string]$Text) {
    Write-Host $Text
    [IO.File]::AppendAllText((Join-Path $Shown 'lines.txt'), $Text + "`n")
    # The same with its time: what took long is seen there.
    [IO.File]::AppendAllText((Join-Path $Shown 'times.txt'), [DateTime]::Now.ToString('HH:mm:ss') + " $Text`n")
}

# One check. $Found: what was there instead, for the reader of a failure.
function Test-That($Condition, [string]$What, $Found) {
    if ($Condition) { Write-Line "ok   $What"; return }
    $more = ''
    if ($null -ne $Found) {
        $more = ((@($Found) | Out-String).Trim() -replace '\s+', ' ')
        if ($more.Length -gt 700) { $more = $more.Substring(0, 700) }
        $more = " | found: $more"
    }
    Write-Line "FAIL $What$more"
}

function Write-Note([string]$Text) { Write-Line "note $Text" }

# The lines another program of the test wrote ("  ok   ...", "  FAIL ..."), in this one's form.
function ConvertTo-Line([string[]]$Text) {
    foreach ($line in $Text) {
        if ($line -cmatch '^\s*ok\s+(.*)$') { "ok   $($Matches[1])" }
        elseif ($line -cmatch '^\s*FAIL\s+(.*)$') { "FAIL $($Matches[1])" }
        elseif ($line.Trim() -and $line -notmatch '^saved |^ALL OK$|^\d+ FAILURE') { "     $($line.Trim())" }
    }
}

# ---- programs ----

# One argument the way Windows' own programs take a command line apart.
function ConvertTo-Argument([string]$Text) {
    if ($Text -and $Text -notmatch '[\s"]') { return $Text }
    $quoted = [regex]::Replace($Text, '(\\*)"', '$1$1\"')
    $quoted = [regex]::Replace($quoted, '(\\+)$', '$1$1')
    return '"' + $quoted + '"'
}

function Join-Argument([string[]]$List) { return (@($List | ForEach-Object { ConvertTo-Argument $_ }) -join ' ') }

# Runs a program to its end, at most $Seconds: its code and what it said. Not PowerShell's own -Wait, which also
# waits for everything the program left running: Tessera's service is meant to stay.
function Invoke-Program([string]$File, [string[]]$Arguments = @(), [int]$Seconds = 120) {
    $said = Join-Path ([IO.Path]::GetTempPath()) ('tt-' + [Guid]::NewGuid().ToString('N'))
    $how = @{ FilePath = $File; PassThru = $true; NoNewWindow = $true; RedirectStandardOutput = "$said.out"; RedirectStandardError = "$said.err" }
    if ($Arguments.Count) { $how.ArgumentList = Join-Argument $Arguments }
    $p = Start-Process @how
    # (Asked for now, or Windows forgets the code with the process.)
    $null = $p.Handle
    $code = $null
    if ($p.WaitForExit($Seconds * 1000)) { $code = $p.ExitCode } else { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    $text = ''
    foreach ($f in "$said.out", "$said.err") { $text += Read-Shared $f; Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }
    return [pscustomobject]@{ Code = $code; Text = $text }
}

# A file as UTF-8, also while a program still has it open.
function Read-Shared([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    $stream = New-Object IO.FileStream($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
}

# Whether $Condition came true within $Seconds. A condition that throws isn't true yet.
function Wait-Until([scriptblock]$Condition, [int]$Seconds = 30) {
    $until = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        try { if (& $Condition) { return $true } } catch { Write-Debug "$_" }
        Start-Sleep -Milliseconds 400
    } while ([DateTime]::UtcNow -lt $until)
    return $false
}

function Test-Health([int]$Port) {
    try { return (Invoke-WebRequest -UseBasicParsing -TimeoutSec 4 -Uri "http://127.0.0.1:$Port/api/health").StatusCode -eq 200 } catch { return $false }
}

# The processes that run this very file.
function Get-Running([string]$File) {
    $name = [IO.Path]::GetFileNameWithoutExtension($File)
    return @(Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $File })
}

function Invoke-Node([string]$Script, [string[]]$Arguments = @(), [int]$Seconds = 600) {
    $r = Invoke-Program (Get-Content -LiteralPath (Join-Path $Files 'node.txt') -TotalCount 1) (@((Join-Path $Files "e2e\real\$Script")) + $Arguments) $Seconds
    foreach ($line in ConvertTo-Line ($r.Text -split "`r?`n")) { Write-Line $line }
    if ($null -eq $r.Code) { Write-Line "FAIL $Script $($Arguments -join ' ') ended within $Seconds seconds" }
    elseif ($r.Code -ne 0 -and $r.Text -notmatch '(?m)^\s*FAIL') { Write-Line "FAIL $Script $($Arguments -join ' ') ended with $($r.Code)" }
}

# ---- what is seen ----

function Save-Screen([string]$Name) {
    try {
        Add-Type -AssemblyName System.Drawing, System.Windows.Forms
        $area = [Windows.Forms.SystemInformation]::VirtualScreen
        $picture = New-Object Drawing.Bitmap($area.Width, $area.Height)
        $pen = [Drawing.Graphics]::FromImage($picture)
        $pen.CopyFromScreen($area.Location, [Drawing.Point]::Empty, $area.Size)
        $folder = New-Item -ItemType Directory -Force -Path (Join-Path $Shown 'shots')
        $picture.Save((Join-Path $folder.FullName "screen-$Name.png"), [Drawing.Imaging.ImageFormat]::Png)
        $pen.Dispose(); $picture.Dispose()
    } catch { Write-Note "no picture of the whole screen ($Name): $($_.Exception.Message)" }
}

# Where the app's window stands: "left,top,right,bottom".
function Get-WindowPlace([string]$App) {
    if (-not ('TesseraTest.Window' -as [type])) {
        Add-Type -Namespace TesseraTest -Name Window -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct Box { public int Left, Top, Right, Bottom; }
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Box box);
[DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr window, int x, int y, int width, int height, bool draw);
'@
    }
    $window = Get-Running $App | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if (-not $window) { return $null }
    $box = New-Object TesseraTest.Window+Box
    $null = [TesseraTest.Window]::GetWindowRect($window.MainWindowHandle, [ref]$box)
    return "$($box.Left),$($box.Top),$($box.Right),$($box.Bottom)"
}

# What stands in a window, for one nobody can look at.
function Get-WindowText($Window) {
    try {
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
        $all = [Windows.Automation.AutomationElement]::FromHandle($Window).FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
        $words = @($all | Select-Object -First 60 | ForEach-Object { $_.Current.Name } | Where-Object { $_ } | Select-Object -Unique) -join ' / '
        return ": $($words.Substring(0, [Math]::Min($words.Length, 500)))"
    } catch { return " (can't be read: $($_.Exception.Message))" }
}

# ---- what a person does, as the account made for the run ----

$App = "$env:LOCALAPPDATA\Tessera\tessera-app.exe"
$Program = "$env:LOCALAPPDATA\Tessera\tessera.exe"
$Data = "$env:APPDATA\tessera"

function Get-Fact { return (Get-Content -LiteralPath (Join-Path $Files 'facts.json') -Raw | ConvertFrom-Json) }

# Opens the app from the Start menu, as Windows does it: a child of the desktop.
function Open-App {
    $entry = Join-Path ([Environment]::GetFolderPath('Programs')) 'Tessera.lnk'
    if (Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq (Get-Process -Id $PID).SessionId -and $_.Path }) {
        Start-Process -FilePath "$env:WINDIR\explorer.exe" -ArgumentList (ConvertTo-Argument $entry)
    } else {
        Start-Process -FilePath $App
    }
    return (Wait-Until { (Get-WindowPlace $App) } 60)
}

function Close-App {
    foreach ($p in Get-Running $App) { $null = $p.CloseMainWindow() }
    return (Wait-Until { -not (Get-Running $App).Count } 30)
}

function Test-Version([string]$Version, [string]$When) {
    $r = Invoke-Program $Program @('--version')
    Test-That ($r.Text -match [regex]::Escape($Version)) "$When tessera.exe is $Version" $r.Text
    $entry = Get-ItemProperty -Path $Installed -ErrorAction SilentlyContinue
    Test-That ($entry -and $entry.DisplayVersion -eq $Version) "$When Installed apps says $Version" $(if ($entry) { $entry.DisplayVersion })
}

$Steps = [ordered]@{}

# Somebody who has an earlier version, from before updates, opens this setup.
$Steps.before = {
    $facts = Get-Fact
    $r = Invoke-Program (Join-Path $Files 'before.exe') @('/S') 420
    $was = (Invoke-Program $Program @('--version')).Text.Trim()
    Test-That ($r.Code -eq 0 -and $was -and $was -notmatch [regex]::Escape($facts.version)) "the earlier version is there ($was)" "code $($r.Code)"
    $r = Invoke-Program $Program @('service', 'install', '--bind', "127.0.0.1:$($Ports.Before)") 180
    Test-That (Wait-Until { Test-Health $Ports.Before } 60) 'and runs in the background' $r.Text
    $entry = (Get-ItemProperty -Path $RunKey).Tessera
    $env:PORT = "$($Ports.Before)"; $env:TESSERA_BIN = $Program; $env:TESSERA_DATA = $Data; $env:KEPT = Join-Path $env:TEMP 'kept.json'
    Invoke-Node 'windows-before.mjs' @('leave') 120

    # Opened with a double click where there is a desktop. It asks one thing, whether AI may work here: No.
    $setup = Join-Path $Files 'setup.exe'
    $desktop = Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq (Get-Process -Id $PID).SessionId -and $_.Path }
    if ($desktop) {
        Start-Process -FilePath $setup
        $keys = New-Object -ComObject WScript.Shell
        $script:looked = 0
        $over = Wait-Until {
            if (++$script:looked % 5 -eq 0) { Save-Screen "before-$($script:looked)"; if ($keys.AppActivate('Tessera Setup')) { $keys.SendKeys('n') } }
            (Get-Running $App).Count -and -not (Get-Process -Name 'setup' -ErrorAction SilentlyContinue)
        } 300
        Test-That $over 'the new setup, opened over it, needs no choice and opens Tessera'
    } else {
        $r = Invoke-Program $setup @('/S') 420
        Test-That ($r.Code -eq 0) 'the new setup goes over it' "code $($r.Code)"
    }
    Test-Version $facts.version 'over the earlier one,'
    $entries = @(Get-ChildItem -Path (Split-Path -Parent $Installed) | Where-Object { $_.PSChildName -match 'Tessera' })
    Test-That ($entries.Count -eq 1) 'Tessera is in Installed apps once' $entries.PSChildName
    Test-That (Test-Path -LiteralPath (Join-Path ([Environment]::GetFolderPath('Programs')) 'Tessera.lnk')) 'and still in the Start menu'
    Test-That ((Get-ItemProperty -Path $RunKey -ErrorAction SilentlyContinue).Tessera -eq $entry) 'Windows starts it at sign-in as before' (Get-ItemProperty -Path $RunKey -ErrorAction SilentlyContinue).Tessera
    Test-That (Wait-Until { (Test-Health $Ports.Before) -and (Get-Running $Program).Count -eq 1 } 90) 'one server runs' (Get-Running $Program).Count
    Invoke-Node 'windows-before.mjs' @('look', $facts.version) 120

    # What follows is about a computer that never had Tessera.
    $null = Close-App
    $null = Invoke-Program $Program @('service', 'uninstall') 60
    $null = Invoke-Program "$env:LOCALAPPDATA\Tessera\uninstall.exe" @('/S') 180
    $null = Wait-Until { -not (Test-Path -LiteralPath $Program) -and -not (Get-Process -Name 'tessera*' -ErrorAction SilentlyContinue) } 120
    foreach ($left in $Data, "$env:APPDATA\dev.tessera.app", "$env:LOCALAPPDATA\dev.tessera.app") { Remove-Item -LiteralPath $left -Recurse -Force -ErrorAction SilentlyContinue }
    Test-That (-not (Test-Path -LiteralPath $Data)) 'cleared away for the parts that follow' $Data
}

# The terminal's Tessera: the PowerShell installer, a server by hand, the background service.
$Steps.program = {
    $facts = Get-Fact
    $folder = Join-Path $env:LOCALAPPDATA 'Programs\Tessera'
    $tessera = Join-Path $folder 'tessera.exe'
    # A PATH with a variable in it, as Windows itself writes it for a new account.
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    $key.SetValue('Path', '%USERPROFILE%\my tools;', [Microsoft.Win32.RegistryValueKind]::ExpandString)

    # As `irm ... | iex` runs it, with Windows' strictest setting for scripts, which is a new PC's.
    $env:TESSERA_ZIP = Join-Path $Files 'tessera.zip'; $env:TESSERA_YES = '1'; $env:TESSERA_NO_DESKTOP = '1'
    $line = "iex ([IO.File]::ReadAllText('$(Join-Path $Files 'install.ps1')'))"
    $r = Invoke-Program "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" @('-NoProfile', '-ExecutionPolicy', 'Restricted', '-Command', $line) 300
    Test-That (Test-Path -LiteralPath $tessera) 'the installer''s line works on a new PC, where scripts are not allowed' $r.Text
    $r = Invoke-Program "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Files 'install.ps1'), '-Zip', $env:TESSERA_ZIP, '-Yes', '-NoDesktop') 300
    # (That it is an ARM computer is a true line of its own, not a fault.)
    Test-That ($r.Code -eq 0 -and $r.Text -match 'ok' -and $r.Text -notmatch '(?m)^\s*(xx|!!)(?!\s+This is an ARM computer)') 'run again as a file, over itself, it is content' $r.Text
    Remove-Item Env:TESSERA_ZIP, Env:TESSERA_YES, Env:TESSERA_NO_DESKTOP

    $path = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    Test-That ($path.Contains('%USERPROFILE%\my tools') -and @($path.Split(';') | Where-Object { $_ -eq $folder }).Count -eq 1) 'its folder is in the PATH once, and what was there is as it was' $path
    $r = Invoke-Program $tessera @('--version')
    Test-That ($r.Code -eq 0 -and $r.Text -match [regex]::Escape($facts.version)) "tessera --version says $($facts.version)" $r.Text

    # A server on a folder of its own.
    $home2 = Join-Path $env:USERPROFILE 'Tessera data'
    $log = Join-Path $Shown 'server-by-hand'
    $server = Start-Process -FilePath $tessera -ArgumentList (Join-Argument @('--home', $home2, 'serve', '--bind', "127.0.0.1:$($Ports.Program)")) -PassThru -WindowStyle Hidden -RedirectStandardOutput "$log.txt" -RedirectStandardError "$log.err.txt"
    $null = $server.Handle
    Test-That (Wait-Until { Test-Health $Ports.Program } 90) 'a server starts on an empty folder and answers' (Read-Shared "$log.err.txt")
    $r = Invoke-Program $tessera @('--home', $home2, 'serve', '--bind', "127.0.0.1:$($Ports.Program + 1)") 60
    Test-That ($r.Code -and $r.Text -match 'already running here') 'a second one on the same folder is refused in plain words' $r.Text

    # Who may read what is in there. SYSTEM and administrators may read everything on a Windows.
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $mine = @($me, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-4')
    $others = @()
    # (The server works meanwhile: a part of a download is there for a moment only.)
    foreach ($item in @(Get-Item -LiteralPath $home2) + @(Get-ChildItem -LiteralPath $home2 -Force -Recurse -ErrorAction SilentlyContinue)) {
        try { $rules = (Get-Acl -LiteralPath $item.FullName).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) }
        catch { if (Test-Path -LiteralPath $item.FullName) { throw }; continue }
        foreach ($rule in $rules) {
            if ($rule.AccessControlType -eq 'Allow' -and $mine -notcontains $rule.IdentityReference.Value) { $others += "$($item.Name): $($rule.IdentityReference.Value)" }
        }
    }
    Test-That (-not $others.Count) 'only this account may open its data (besides Windows and administrators)' ($others | Select-Object -First 6)

    [Threading.EventWaitHandle]::OpenExisting("Local\tessera-stop-$($server.Id)").Set() | Out-Null
    Test-That ($server.WaitForExit(30000) -and $server.ExitCode -eq 0) 'asked to stop, it ends by itself' $(if ($server.HasExited) { $server.ExitCode })

    # In the background.
    $service = @('--home', $home2, 'service')
    $r = Invoke-Program $tessera ($service + @('install', '--bind', "127.0.0.1:$($Ports.Program)")) 180
    Test-That ($r.Code -eq 0 -and (Wait-Until { Test-Health $Ports.Program } 60)) 'the background service installs without a question, starts and answers' $r.Text
    $entry = (Get-ItemProperty -Path $RunKey).Tessera
    Test-That ($entry -and $entry.StartsWith("`"$folder\tessera-service.exe`"")) 'Windows starts it at sign-in' $entry
    $first = Get-Running $tessera | Select-Object -First 1
    Stop-Process -Id $first.Id -Force
    Test-That (Wait-Until { (Test-Health $Ports.Program) -and -not (Get-Process -Id $first.Id -ErrorAction SilentlyContinue) } 60) 'ended from outside, it is there again by itself'
    $r = Invoke-Program $tessera ($service + @('status'))
    Test-That ($r.Code -eq 0 -and $r.Text -match 'running') 'and says that it runs' $r.Text
    $r = Invoke-Program $tessera ($service + @('uninstall'))
    Test-That ($r.Code -eq 0 -and (Wait-Until { -not (Get-Running $tessera).Count -and -not (Get-Running "$folder\tessera-service.exe").Count } 30)) 'taken out, nothing of it runs' $r.Text
    Test-That (-not (Get-ItemProperty -Path $RunKey -ErrorAction SilentlyContinue).Tessera) 'and Windows no longer starts it'
    Test-That (Test-Path -LiteralPath (Join-Path $home2 'tessera.db')) 'its data stays'
    # (An ARM computer holds a program for a while after it ended: it keeps what it translated of it.)
    Test-That (Wait-Until { if (Test-Path -LiteralPath $folder) { Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction Stop }; -not (Test-Path -LiteralPath $folder) } 120) 'and its folder can be deleted'
    $key.SetValue('Path', '%USERPROFILE%\my tools;', [Microsoft.Win32.RegistryValueKind]::ExpandString)
}

# The setup, then the app as somebody uses it for the first time.
$Steps.setup = {
    $facts = Get-Fact
    # Everything Tessera starts from now on finds the made-up releases, also at the next sign-in; and the window's
    # pages can be reached by the test. A published Tessera is changed in nothing.
    foreach ($e in $facts.env.PSObject.Properties) {
        [Environment]::SetEnvironmentVariable($e.Name, $e.Value, 'User')
        Set-Item -Path "Env:$($e.Name)" -Value $e.Value
    }
    $r = Invoke-Program (Join-Path $Files 'setup.exe') @('/S') 420
    Test-That ($r.Code -eq 0) 'the setup installs without a question and without an administrator' "code $($r.Code)"
    $there = @('tessera-app.exe', 'tessera.exe', 'tessera-service.exe', 'uninstall.exe', 'LICENSE.txt') | Where-Object { -not (Test-Path -LiteralPath "$env:LOCALAPPDATA\Tessera\$_") }
    Test-That (-not $there) 'app, server and helper lie in the account''s own folder' "missing: $there"
    Test-Version $facts.version 'installed,'
    Test-That (Test-Path -LiteralPath (Join-Path ([Environment]::GetFolderPath('Programs')) 'Tessera.lnk')) 'Tessera is in the Start menu'
    Test-That (-not (Get-ItemProperty -Path $RunKey -ErrorAction SilentlyContinue).Tessera) 'nothing starts with Windows before the person said so'
    Test-That (Open-App) 'the app opens from the Start menu'
    # (To a window belongs an edge that nobody sees, up to 8 wide, on every side but the top.)
    Add-Type -AssemblyName System.Windows.Forms
    $room = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $left, $top, $right, $bottom = (Get-WindowPlace $App) -split ',' | ForEach-Object { [int]$_ }
    Test-That ($left -ge $room.Left - 8 -and $top -ge $room.Top -and $right -le $room.Right + 8 -and $bottom -le $room.Bottom + 8) 'all of its window is above the taskbar' "$left,$top,$right,$bottom on $($room.Right) x $($room.Bottom)"
    Invoke-Node 'windows-app.mjs' @('start') 300
    Save-Screen 'first-start'
    Invoke-Node 'windows-app.mjs' @('ai', "127.0.0.1:$($Ports.Ai)")
    Invoke-Node 'windows-app.mjs' @('ask')
    Save-Screen 'first-chat'
    $entry = (Get-ItemProperty -Path $RunKey -ErrorAction SilentlyContinue).Tessera
    Test-That ($entry -match 'tessera-service\.exe') 'Windows starts it at sign-in from now on' $entry
    $guard = Invoke-Program $Program @('guard', 'status', '--json')
    if ($guard.Text -notmatch '"installed"\s*:\s*true') {
        Invoke-Node 'windows-app.mjs' @('command', 'refused')
        # Offered where it is needed. The administrator's question can't be answered from a script: Windows is told
        # to say no by itself (Set-AsAtHome), and what the person sees then is looked at.
        Invoke-Node 'windows-app.mjs' @('allow', 'refused') 300
        Save-Screen 'not-allowed'
        # A question of Windows' own that is still there would be counted as a second Tessera from here on.
        $here = (Get-Process -Id $PID).SessionId
        Write-Note "windows open now: $(@(Get-Process | Where-Object { $_.SessionId -eq $here -and $_.MainWindowTitle } | ForEach-Object { "$($_.ProcessName) ($($_.MainWindowTitle))" }) -join ', ')"
        foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='tessera.exe'" | Where-Object { $_.CommandLine -match 'guard install' })) { Write-Note "Windows was still asking (consent.exe: $(@(Get-Process -Name consent -ErrorAction SilentlyContinue).Count))"; Stop-Process -Id $p.ProcessId -Force }
        Invoke-Node 'windows-app.mjs' @('claude', 'waits')
    }
}

# A made-up Claude Code where Anthropic's installer puts the real one. It is a program too, which hands everything on to
# claude.mjs.
function Install-StandInClaude {
    $folder = New-Item -ItemType Directory -Force -Path (Join-Path $env:USERPROFILE '.local\bin')
    $node = Get-Content -LiteralPath (Join-Path $Files 'node.txt') -TotalCount 1
    Add-Type -OutputType ConsoleApplication -OutputAssembly (Join-Path $folder.FullName 'claude.exe') -TypeDefinition @"
using System; using System.Diagnostics;
static class Claude {
    static int Main() {
        // What stands after its own name, as it was written.
        string line = Environment.CommandLine;
        int end = line.StartsWith("\"") ? line.IndexOf('"', 1) + 1 : (line + " ").IndexOf(' ');
        var how = new ProcessStartInfo(@"$node", "\"" + @"$(Join-Path $Files 'e2e\real\claude.mjs')" + "\" " + line.Substring(end)) { UseShellExecute = false };
        using (var p = Process.Start(how)) { p.WaitForExit(); return p.ExitCode; }
    }
}
"@
}

# After an administrator installed Tessera Guard.
$Steps.guard = {
    $r = Invoke-Program $Program @('guard', 'status')
    Test-That ($r.Text -match 'running' -and $r.Text -notmatch 'refused') 'Tessera Guard runs, and lets this account''s commands through' $r.Text
    # The window was open all the time: it has seen it by itself.
    if (Test-Path -LiteralPath (Join-Path $Shown 'shots\5-allow.png')) { Invoke-Node 'windows-app.mjs' @('allow', 'there') 300 }
    Invoke-Node 'windows-app.mjs' @('claude', 'next')
    Invoke-Node 'windows-app.mjs' @('command')
    Save-Screen 'command'
    Install-StandInClaude
    Invoke-Node 'windows-app.mjs' @('claude', 'signin') 300
    Invoke-Node 'windows-app.mjs' @('claude', 'chat') 400
    Save-Screen 'claude'
}

$Steps.again = {
    $before = Get-Running $Program | Select-Object -First 1
    Test-That (Close-App) 'the window closes'
    Start-Sleep -Seconds 3
    $now = Get-Running $Program | Select-Object -First 1
    Test-That ($before -and $now -and $before.Id -eq $now.Id) 'with the window closed Tessera goes on, as the first page said'
    Test-That (Open-App) 'the app opens again'
    Invoke-Node 'windows-app.mjs' @('again')
    Test-That ((Get-Running $Program).Count -eq 1) 'there is still one server' (Get-Running $Program).Count
}

# Right after a new sign-in: nobody has opened anything yet.
$Steps.signin = {
    Test-That (Wait-Until { (Get-Running $Program).Count -eq 1 -and (Get-Running "$env:LOCALAPPDATA\Tessera\tessera-service.exe").Count -eq 1 } 120) 'signed out and in again, Windows has started Tessera'
    $address = (Get-Content -LiteralPath (Join-Path $Data 'server.json') -Raw | ConvertFrom-Json).url
    Test-That (Wait-Until { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 4 -Uri "$address/api/health").StatusCode -eq 200 } 90) 'and it answers' $address
    Test-That (Open-App) 'the app opens after a new sign-in'
    Invoke-Node 'windows-app.mjs' @('again', 'signed-in')
}

# A signature by somebody else, then a setup that fails: nothing may change.
$Steps['update-unsigned'] = {
    $facts = Get-Fact
    if (-not (Get-Running $App).Count) { $null = Open-App }
    Invoke-Node 'windows-app.mjs' @('unsigned', $facts.next)
    Test-Version $facts.version 'after a release signed by another,'
}
$Steps['update-failing'] = {
    $facts = Get-Fact
    Invoke-Node 'windows-app.mjs' @('failing', $facts.next)
    Test-Version $facts.version 'after a setup that failed,'
    Test-That ((Get-Running $Program).Count -eq 1) 'and the server still runs'
}
$Steps['update-good'] = {
    $facts = Get-Fact
    $null = Get-WindowPlace $App
    $window = Get-Running $App | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    # (Smaller than the screen here, 1024 x 768: Windows makes no new window that is wider than it.)
    $null = [TesseraTest.Window]::MoveWindow($window.MainWindowHandle, 60, 40, 900, 640, $true)
    Start-Sleep -Seconds 2
    $place = Get-WindowPlace $App
    Invoke-Node 'windows-app.mjs' @('update', $facts.next) 900
    Save-Screen 'updated'
    # A setup that waits for somebody says in its window what for.
    foreach ($p in @(Get-Process -Name 'tessera-setup' -ErrorAction SilentlyContinue)) { Write-Note "the setup is still there: $($p.MainWindowTitle)$(if ($p.MainWindowHandle -ne 0) { Get-WindowText $p.MainWindowHandle })" }
    Test-Version $facts.next 'after the update'
    Test-That ((Get-WindowPlace $App) -eq $place) 'the window is where it was' "$place, then $(Get-WindowPlace $App)"
    Test-That ((Get-Running $App).Count -eq 1 -and (Get-Running $Program).Count -eq 1) 'one app and one server run'
    Invoke-Node 'windows-app.mjs' @('again', 'updated')
    $notes = Get-ItemProperty -Path 'HKCU:\Software\Tessera\Update' -ErrorAction SilentlyContinue
    Test-That (-not ($notes -and $notes.PSObject.Properties['Tessera'])) 'no note of the setup is left' $notes
    # The other way there is: an older setup run by hand over it, and an update the server makes by itself.
    $r = Invoke-Program (Join-Path $Files 'setup.exe') @('/S') 420
    Test-That ($r.Code -eq 0 -and (Wait-Until { (Get-Running $Program).Count -eq 1 } 90)) 'the earlier setup by hand puts the earlier version back, and the server runs' "code $($r.Code)"
    # (It ends before the setup needs the place of its file, and nothing from there is started here until the setup is
    # done: to what stands in its way Windows says Ctrl+C, and so to everything in the same console, this script too.)
    $r = Invoke-Program $Program @('update', '--yes') 420
    Test-That ($r.Code -eq 0 -and $r.Text -match 'The setup runs now') 'tessera update --yes says that the setup runs now, and ends' "code $($r.Code): $($r.Text)"
    Test-That (Wait-Until { (Get-ItemProperty -Path $Installed).DisplayVersion -eq $facts.next -and -not (Get-Process -Name 'tessera-setup', 'tessera-update' -ErrorAction SilentlyContinue) } 300) 'the setup comes to its end' (Get-Process -Name 'tessera*' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path)
    Test-Version $facts.next 'after tessera update --yes'
    Test-That (Wait-Until { (Get-Running $Program).Count -eq 1 } 120) 'and the server is back' (Get-Process -Name 'tessera*' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path)

    # Somebody who doesn't want it to start with Windows: the app started the server, and the setup finds both open.
    $null = Close-App
    $r = Invoke-Program $Program @('service', 'uninstall') 60
    Test-That ($r.Code -eq 0 -and -not (Get-Running $Program).Count) 'taken out of what Windows starts, it stops' "code $($r.Code): $($r.Text)"
    $null = Open-App
    Invoke-Node 'windows-app.mjs' @('again', 'started-by-the-app')
    $began = [DateTime]::UtcNow
    $r = Invoke-Program (Join-Path $Files 'setup.exe') @('/S') 420
    $took = [int]([DateTime]::UtcNow - $began).TotalSeconds
    Test-That ($r.Code -eq 0 -and $took -lt 40) "the setup ends an open app and its server, and is done in $took s" "code $($r.Code)"
    Test-Version $facts.version 'over the open one,'
    Test-That (-not (Get-ItemProperty -Path $RunKey -ErrorAction SilentlyContinue).Tessera) 'Windows still doesn''t start it'
    $null = Open-App
    Invoke-Node 'windows-app.mjs' @('again', 'started-by-the-app-again')
    $r = Invoke-Program $Program @('service', 'install', '--replace') 120
    Test-That ($r.Code -eq 0 -and (Get-ItemProperty -Path $RunKey -ErrorAction SilentlyContinue).Tessera) 'and it starts with Windows again when asked to' "code $($r.Code): $($r.Text)"
}

# What agents run: once with Git Bash, which Tessera prefers, once with Windows' own PowerShell.
$Steps.work = {
    foreach ($shell in $null, "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe") {
        if ($shell) { $env:TESSERA_SHELL = $shell } else { Remove-Item Env:TESSERA_SHELL -ErrorAction SilentlyContinue }
        $env:TESSERA_BIN = $Program; $env:PORT = "$($Ports.Work)"
        Invoke-Node 'windows-work.mjs' @() 900
    }
}

# Spoken to: the server's speech programs come by themselves, and the app's microphone hears a recording.
$Steps.speech = {
    $env:TESSERA_BIN = $Program; $env:TESSERA_DATA = $Data
    $said = Join-Path $Shown 'said.wav'
    Invoke-Node 'windows-speech.mjs' @($said, '20') 1300
    if (-not (Test-Path -LiteralPath $said)) { Write-Note 'no recording, so nothing to hear'; return }
    $open = "--remote-debugging-port=$($Ports.Web) --use-fake-device-for-media-stream --use-file-for-fake-audio-capture=$said"
    Test-That (Close-App) 'the window closes'
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $open
    [Environment]::SetEnvironmentVariable('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS', $open, 'User')
    Test-That (Open-App) 'the app opens again'
    Invoke-Node 'windows-app.mjs' @('again', 'speech')
    # (Nothing here says yes to a question about the microphone: the app's own page has to get it without one.)
    Invoke-Node 'windows-app.mjs' @('dictate', 'words') 240
    Save-Screen 'dictated'
    Invoke-Node 'windows-app.mjs' @('dictate', 'talk') 200
    Save-Screen 'talked'
}

$Steps.uninstall = {
    $null = Close-App
    $r = Invoke-Program "$env:LOCALAPPDATA\Tessera\uninstall.exe" @('/S') 180
    # (It goes on from a copy of itself after this one ended.)
    Test-That (Wait-Until { -not (Test-Path -LiteralPath $Program) -and -not (Test-Path -LiteralPath $App) } 120) 'removed, the programs are gone' "code $($r.Code)"
    Test-That (Wait-Until { -not @(Get-Process -Name 'tessera', 'tessera-service', 'tessera-app' -ErrorAction SilentlyContinue).Count } 20) 'nothing of it runs on'
    $run = Get-ItemProperty -Path $RunKey -ErrorAction SilentlyContinue
    Test-That (-not ($run -and ($run.PSObject.Properties['Tessera'] -or $run.PSObject.Properties['Tessera machine']))) 'Windows starts nothing of it any more' $run
    Test-That (Wait-Until { -not (Test-Path -Path $Installed) } 30) 'it is gone from Installed apps'
    Test-That (Wait-Until { -not (Test-Path -LiteralPath (Join-Path ([Environment]::GetFolderPath('Programs')) 'Tessera.lnk')) } 30) 'and from the Start menu'
    Test-That ([Environment]::GetEnvironmentVariable('Path', 'User') -notmatch 'Tessera') 'no folder of it is in the PATH'
    Test-That ((Test-Path -LiteralPath (Join-Path $Data 'tessera.db')) -and (Get-Item -LiteralPath (Join-Path $Data 'tessera.db')).Length -gt 0) 'the person''s chats and settings are still there'
}

if ($Do) {
    $began = Join-Path $Shown "$Do.began"
    try {
        [IO.File]::WriteAllText($began, 'began')
        # Started from PowerShell 7, this one looks among the modules of 7 first, and none of those load here.
        $env:PSModulePath = "$env:ProgramFiles\WindowsPowerShell\Modules;$env:WINDIR\System32\WindowsPowerShell\v1.0\Modules"
        # In a session or an account it was put into, some of these still name the one it came from. (Asked of the
        # list of accounts: where nobody has signed in yet, Windows knows none of a person's folders.)
        $account = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $env:USERPROFILE = (Get-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$account").ProfileImagePath
        $env:APPDATA = Join-Path $env:USERPROFILE 'AppData\Roaming'; $env:LOCALAPPDATA = Join-Path $env:USERPROFILE 'AppData\Local'
        $env:USERNAME = [Environment]::UserName
        $env:TEMP = Join-Path $env:LOCALAPPDATA 'Temp'; $env:TMP = $env:TEMP
        $null = New-Item -ItemType Directory -Force -Path $env:APPDATA, $env:TEMP
        foreach ($folder in 'ApplicationData', 'LocalApplicationData', 'Programs') {
            if (-not [Environment]::GetFolderPath($folder)) { Write-Note "Windows names no folder for $folder here" }
        }
        [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
        $facts = Get-Fact
        foreach ($e in $facts.env.PSObject.Properties) { Set-Item -Path "Env:$($e.Name)" -Value $e.Value }
        $App = "$env:LOCALAPPDATA\Tessera\tessera-app.exe"; $Program = "$env:LOCALAPPDATA\Tessera\tessera.exe"; $Data = "$env:APPDATA\tessera"
        $env:E2E_OUT = $Shown; $env:CDP_PORT = "$($Ports.Web)"; $env:AI_PORT = "$($Ports.Ai)"
        & $Steps[$Do]
    } catch { Write-Line "FAIL $Do gets to its end | found: $($_.Exception.Message) $($_.InvocationInfo.PositionMessage -replace '\s+', ' ')" }
    try {
        foreach ($log in @(Get-ChildItem -Path (Join-Path $Data 'logs') -Filter '*.log' -ErrorAction SilentlyContinue)) {
            [IO.File]::WriteAllText((Join-Path $Shown "$($log.Name).txt"), (Read-Shared $log.FullName))
        }
    } finally { [IO.File]::WriteAllText((Join-Path $Shown "$Do.done"), 'done') }
    exit 0
}

# ---- the computer's side, as administrator ----

# GitHub's computers are set up for building: no virus scanner, long paths allowed. A person's PC has it the other way
# round, and both are what a fresh program runs into.
function Set-AsAtHome {
    Set-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem' -Name LongPathsEnabled -Value 0
    # The one thing not as at home: an ordinary account's question to an administrator is refused without being shown.
    Set-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -Name ConsentPromptBehaviorUser -Value 0
    # (GitHub's Windows 11, on ARM, goes silent for good two minutes after its scanner has updated itself, also with
    # nothing else on it.)
    if ((Get-CimInstance Win32_Processor | Select-Object -First 1).Architecture -eq 12) {
        Write-Note "Windows' virus scanner stays off here: what it does to a new program is not shown"
        return
    }
    try {
        $now = Get-MpPreference
        if ($now.ExclusionPath) { Remove-MpPreference -ExclusionPath $now.ExclusionPath }
        Set-MpPreference -DisableRealtimeMonitoring $false -DisableIOAVProtection $false -DisableBehaviorMonitoring $false -DisableScriptScanning $false
        $on = Wait-Until { (Get-MpComputerStatus).RealTimeProtectionEnabled } 60
        Write-Note "Windows' virus scanner is $(if ($on) { 'on, as at home' } else { 'off here: what it does to a new program is not shown' })"
    } catch { Write-Note "Windows' virus scanner can't be turned on here ($($_.Exception.Message)): what it does to a new program is not shown" }
}

function New-Secret {
    $bytes = New-Object byte[] 18
    $made = [Security.Cryptography.RandomNumberGenerator]::Create()
    $made.GetBytes($bytes); $made.Dispose()
    # Every kind of character a rule may ask for; no more than 14, or `net user` asks a question.
    return 'aZ4-' + ([Convert]::ToBase64String($bytes) -replace '[^A-Za-z0-9]', 'x').Substring(0, 10)
}

function New-Person {
    # A name as people have it: a space and two letters outside ASCII.
    $name = "Zo$([char]0xEB) M$([char]0xFC)ller"
    $secret = New-Secret
    $r = Invoke-Program "$env:WINDIR\System32\net.exe" @('user', $name, $secret, '/add', '/y')
    if ($r.Code -ne 0) { throw "couldn't make the account: $($r.Text -replace [regex]::Escape($secret), '...')" }
    # Allowed to sign in through Remote Desktop. (Groups have another name in every language.)
    $group = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-555').Translate([Security.Principal.NTAccount]).Value.Split('\')[-1]
    $null = Invoke-Program "$env:WINDIR\System32\net.exe" @('localgroup', $group, $name, '/add')
    return [pscustomobject]@{ Name = $name; Full = "$env:COMPUTERNAME\$name"; Secret = $secret; SignedIn = $false }
}

function Get-Desktop($Person) {
    return @(Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" | Where-Object { (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User -eq $Person.Name })
}

# A real sign-in, with a desktop of its own and everything Windows starts then.
function Enter-Session($Person) {
    $server = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
    Set-ItemProperty -Path $server -Name fDenyTSConnections -Value 0
    # No pages of questions at the first sign-in.
    $null = New-Item -Path 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE' -Force
    Set-ItemProperty -Path 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE' -Name DisablePrivacyExperience -Value 1 -Type DWord
    # This computer's own certificate is nobody's: don't ask about it.
    $null = New-Item -Path 'HKCU:\Software\Microsoft\Terminal Server Client' -Force
    Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Terminal Server Client' -Name AuthenticationLevelOverride -Value 0 -Type DWord
    Start-Service -Name TermService
    # (Not 127.0.0.1: Windows refuses to connect to the very session it is asked from.)
    $null = Invoke-Program "$env:WINDIR\System32\cmdkey.exe" @('/generic:TERMSRV/127.0.0.2', "/user:$($Person.Full)", "/pass:$($Person.Secret)")
    Start-Process -FilePath "$env:WINDIR\System32\mstsc.exe" -ArgumentList '/v:127.0.0.2 /w:1440 /h:900'
    $Person.SignedIn = Wait-Until { (Get-Desktop $Person).Count } 180
    if ($Person.SignedIn) { Start-Sleep -Seconds 8 }
    else { Write-Note "Remote Desktop shows: $(@(Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { "$($_.ProcessName) ($($_.MainWindowTitle))$(Get-WindowText $_.MainWindowHandle)" }) -join ', ')" }
    return $Person.SignedIn
}

function Exit-Session($Person) {
    foreach ($d in Get-Desktop $Person) { $null = Invoke-Program "$env:WINDIR\System32\logoff.exe" @("$($d.SessionId)") }
    $gone = Wait-Until { -not (Get-Desktop $Person).Count } 90
    Get-Process -Name mstsc -ErrorAction SilentlyContinue | Stop-Process -Force
    return $gone
}

# One part as that person; its lines are said here too.
function Invoke-AsPerson($Person, [string]$What, [int]$Limit = 20) {
    Write-Line ''
    Write-Line "== $What"
    $left = [int]($Until - [DateTime]::UtcNow).TotalMinutes
    if ($left -lt 2) { Write-Line "FAIL $What is tried too | found: no time left"; return }
    $Limit = [Math]::Min($Limit, $left)
    $lines = Join-Path $Shown 'lines.txt'
    $from = (Get-Item -LiteralPath $lines).Length
    $done = Join-Path $Shown "$What.done"
    Remove-Item -LiteralPath $done -Force -ErrorAction SilentlyContinue
    $shell = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
    $words = Join-Argument @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', (Join-Path $Files 'test-windows.ps1'), '-Do', $What)
    $begun = Join-Path $Shown "$What.began"
    Remove-Item -LiteralPath $begun -Force -ErrorAction SilentlyContinue
    if ($Person.SignedIn) {
        $action = New-ScheduledTaskAction -Execute $shell -Argument $words -WorkingDirectory $Shown
        $as = New-ScheduledTaskPrincipal -UserId $Person.Full -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Priority 4 -ExecutionTimeLimit ([TimeSpan]::Zero)
        # (A task of its own each time: what a part leaves running may keep its task "running", which then starts nothing.)
        $null = Register-ScheduledTask -TaskName "$Task-$What" -Action $action -Principal $as -Settings $settings -Force
        Start-ScheduledTask -TaskName "$Task-$What"
        if (-not (Wait-Until { Test-Path -LiteralPath $begun } 90)) {
            Write-Note "at their desktop it never began: $((Get-ScheduledTask -TaskName "$Task-$What").State), $((Get-ScheduledTaskInfo -TaskName "$Task-$What").LastTaskResult)"
            $Person.SignedIn = $false
        }
    }
    if (-not $Person.SignedIn) {
        $secret = New-Object Security.SecureString
        $Person.Secret.ToCharArray() | ForEach-Object { $secret.AppendChar($_) }
        $as = New-Object Management.Automation.PSCredential($Person.Full, $secret)
        Start-Process -FilePath $shell -ArgumentList $words -Credential $as -LoadUserProfile -WorkingDirectory $Shown
        if (-not (Wait-Until { Test-Path -LiteralPath $begun } 90)) { Write-Line "FAIL $What begins"; return }
    }
    $ended = Wait-Until { Test-Path -LiteralPath $done } ($Limit * 60)
    Write-Host ((Read-Shared $lines).Substring([Math]::Min($from, (Read-Shared $lines).Length)))
    if (-not $ended) {
        Write-Line "FAIL $What came to its end within $Limit minutes"
        $theirs = @(Get-CimInstance Win32_Process | Where-Object { (Invoke-CimMethod -InputObject $_ -MethodName GetOwner -ErrorAction SilentlyContinue).User -eq $Person.Name })
        Write-Note "what of theirs still runs: $(@($theirs | ForEach-Object { "$($_.Name) since $($_.CreationDate.ToString('HH:mm:ss')) ($("$($_.CommandLine)".Substring(0, [Math]::Min(150, "$($_.CommandLine)".Length))))" }) -join '; ')"
    }
    # What failed, at once: a note of the run, which can be read without signing in.
    $said = @((Read-Shared $lines) -split "`n")
    $said = @($said[([Array]::LastIndexOf($said, "== $What"))..($said.Count - 1)])
    if (@($said | Where-Object { $_ -cmatch '^FAIL ' }).Count) { Write-Run 'error' $What ($said | Where-Object { $_ -cmatch '^(FAIL|note) ' }) }
    return
}

# Lines as notes of GitHub's run: as many to one as it shows whole. (It shows ten of a kind in a step.)
function Write-Run([string]$Kind, [string]$Title, [string[]]$Lines, [int]$Most = 9) {
    if ($env:GITHUB_ACTIONS -ne 'true') { return }
    $part = ''; $number = 0
    foreach ($line in @($Lines) + @($null)) {
        if ($part -and ($null -eq $line -or $part.Length + $line.Length -gt 3600)) {
            $number++
            if ($number -le $Most) { Write-Host "::$Kind title=$Title ${number}::$($part -replace '%', '%25' -replace "`r?`n", '%0A')" }
            $part = ''
        }
        if ($line) { $part += "$line`n" }
    }
}

# A setup that starts and gives up, as one does that finds the disk full.
function New-FailingSetup([string]$File) {
    $code = Join-Path $Kept 'gives-up.cs'
    [IO.File]::WriteAllText($code, 'static class P { static int Main() { System.Threading.Thread.Sleep(1500); return 2; } }')
    $r = Invoke-Program "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" @('/nologo', '/target:winexe', "/out:$File", $code)
    if (-not (Test-Path -LiteralPath $File)) { throw "couldn't make the setup that fails: $($r.Text)" }
    # (Tessera starts nothing as its setup that lacks the mark of the program setups are made with.)
    [IO.File]::WriteAllBytes($File, [byte[]]([IO.File]::ReadAllBytes($File) + [byte[]](0xEF, 0xBE, 0xAD, 0xDE) + [Text.Encoding]::ASCII.GetBytes('NullsoftInst')))
}

function Publish-Release([string]$Version, [string]$File, [switch]$ByAnother) {
    $list = @('publish', (Join-Path $Kept 'releases'), $Version, "windows-x86_64-desktop=$File")
    if ($ByAnother) { $list += '--signed-by-another' }
    $r = Invoke-Program $node (@((Join-Path $Files 'e2e\real\stand-in.mjs')) + $list) 120
    if ($r.Code -ne 0) { throw "couldn't make the release: $($r.Text)" }
}

if (-not $ThrowAway -and $env:GITHUB_ACTIONS -ne 'true') {
    Write-Host 'This makes an account, installs a service and changes settings of this computer. Run it only on a Windows that is thrown away afterwards, with -ThrowAway.'
    exit 2
}
if (-not (New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Start this as administrator.' }
if (-not $Zip -or -not $Setup) { throw 'Give it -Zip and -Setup.' }
if ($Before -and -not (Test-Path -LiteralPath $Before)) { $Before = '' }
if (Test-Path -LiteralPath $Base) { throw "$Base is there already: this runs once on a computer." }
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$ui = Join-Path (Split-Path -Parent $PSScriptRoot) 'apps\tessera\ui\tests\e2e'

$null = New-Item -ItemType Directory -Force -Path $Files, $Shown, $Kept, (Join-Path $Files 'e2e\real')
$Until = [DateTime]::UtcNow.AddMinutes($Minutes)
$person = $null
$background = $null
$script:failed = 1
try {
    Copy-Item -LiteralPath $Zip -Destination (Join-Path $Files 'tessera.zip')
    Copy-Item -LiteralPath $Setup -Destination (Join-Path $Files 'setup.exe')
    if ($Before) { Copy-Item -LiteralPath $Before -Destination (Join-Path $Files 'before.exe') }
    Copy-Item -LiteralPath $PSCommandPath, (Join-Path $PSScriptRoot 'install.ps1') -Destination $Files
    Copy-Item -LiteralPath (Join-Path $ui 'cdp.mjs') -Destination (Join-Path $Files 'e2e')
    foreach ($f in 'stand-in.mjs', 'claude.mjs', 'windows-app.mjs', 'windows-before.mjs', 'windows-work.mjs', 'windows-speech.mjs') { Copy-Item -LiteralPath (Join-Path $ui "real\$f") -Destination (Join-Path $Files 'e2e\real') }
    [IO.File]::WriteAllText((Join-Path $Files 'node.txt'), $node)
    foreach ($f in 'lines.txt', 'times.txt') { [IO.File]::WriteAllText((Join-Path $Shown $f), '') }
    $windows = Get-CimInstance Win32_OperatingSystem
    # What Tessera Guard looks at before it lets an agent's command run.
    $uac = Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
    Write-Line "$($windows.Caption) $($windows.Version), PowerShell $($PSVersionTable.PSVersion), Node $((Invoke-Program $node @('--version')).Text.Trim())"
    Write-Note "User Account Control: EnableLUA $($uac.EnableLUA), PromptOnSecureDesktop $($uac.PromptOnSecureDesktop), ConsentPromptBehaviorAdmin $($uac.ConsentPromptBehaviorAdmin), ConsentPromptBehaviorUser $($uac.ConsentPromptBehaviorUser)"

    # What the files themselves say they are.
    $null = New-Item -ItemType Directory -Path (Join-Path $Kept 'zip')
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $Files 'tessera.zip'), (Join-Path $Kept 'zip'))
    $tessera = Join-Path $Kept 'zip\tessera.exe'
    $said = (Invoke-Program $tessera @('--version')).Text
    if ($said -notmatch '(\d+\.\d+\.\d+\S*)') { throw "tessera.exe from the zip doesn't start: $said" }
    $version = $Matches[1]

    $releases = Join-Path $Kept 'releases'
    $null = New-Item -ItemType Directory -Path $releases
    $background = Start-Process -FilePath $node -ArgumentList (Join-Argument @((Join-Path $Files 'e2e\real\stand-in.mjs'), 'serve', $releases, "$($Ports.Ai)", "$($Ports.Releases)")) -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $Kept 'stand-in.txt') -RedirectStandardError (Join-Path $Kept 'stand-in.err.txt')
    if (-not (Wait-Until { (Read-Shared (Join-Path $Kept 'stand-in.txt')) -match 'ready' } 30)) { throw "the made-up AI didn't start: $(Read-Shared (Join-Path $Kept 'stand-in.err.txt'))" }

    $person = New-Person
    $facts = @{ version = $version; next = $NextVersion; env = @{
            TESSERA_UPDATE_SOURCE = "http://127.0.0.1:$($Ports.Releases)"
            TESSERA_UPDATE_KEY = (Get-Content -LiteralPath (Join-Path $releases 'public') -Raw).Trim()
            WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$($Ports.Web)"
        } }
    [IO.File]::WriteAllText((Join-Path $Files 'facts.json'), ($facts | ConvertTo-Json))
    # The person reads the files and writes what is shown; what is kept (the test's keys) is for administrators.
    $all = '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'
    foreach ($rule in @(@($Base, '*S-1-5-32-545:RX'), @($Files, '*S-1-5-32-545:(OI)(CI)RX'), @($Shown, "$($person.Full):(OI)(CI)M"), @($Kept, $null))) {
        $r = Invoke-Program "$env:WINDIR\System32\icacls.exe" (@($rule[0], '/inheritance:r', '/grant') + $all + @($rule[1] | Where-Object { $_ }))
        if ($r.Code -ne 0) { throw "couldn't set who may read $($rule[0]): $($r.Text)" }
    }

    Set-AsAtHome
    if (Enter-Session $person) { Write-Note "$($person.Name) is signed in at a desktop of their own" }
    else { Write-Note "no sign-in through Remote Desktop here: $($person.Name)'s programs run in this session, and nothing is shown about signing in" }

    foreach ($part in $Parts) {
        switch ($part) {
            'before' {
                if (-not $Before) { Write-Note 'left out: over an earlier version (its setup is not there)'; continue }
                Invoke-AsPerson $person 'before'
            }
            'guard' {
                # The administrator's half: Windows asks nobody here, whoever runs this is one already.
                Write-Line ''; Write-Line '== Tessera Guard, installed by an administrator'
                $r = Invoke-Program $tessera @('guard', 'install') 120
                Test-That ($r.Code -eq 0 -and (Get-Service -Name TesseraGuard -ErrorAction SilentlyContinue).Status -eq 'Running') 'Tessera Guard installs and runs' $r.Text
                Invoke-AsPerson $person 'guard' 40
            }
            'signin' {
                if (-not $person.SignedIn) { Write-Note 'left out: signing out and in again'; continue }
                Write-Line ''; Write-Line '== signed out and in again'
                Test-That (Exit-Session $person) 'the account signs out'
                Test-That (Enter-Session $person) 'and in again'
                Invoke-AsPerson $person 'signin'
            }
            'update' {
                if (-not $Next -or -not $NextVersion) { Write-Note 'left out: updates (no -Next and -NextVersion)'; continue }
                Publish-Release $NextVersion $Next -ByAnother
                Invoke-AsPerson $person 'update-unsigned'
                New-FailingSetup (Join-Path $Kept 'gives-up.exe')
                Publish-Release $NextVersion (Join-Path $Kept 'gives-up.exe')
                Invoke-AsPerson $person 'update-failing'
                Publish-Release $NextVersion $Next
                Invoke-AsPerson $person 'update-good' 30
            }
            'work' { Invoke-AsPerson $person 'work' 35 }
            'speech' { Invoke-AsPerson $person 'speech' 40 }
            default { Invoke-AsPerson $person $part }
        }
    }
    Write-Line ''; Write-Line '== the end'
    if ($Parts -contains 'guard') {
        $r = Invoke-Program $tessera @('guard', 'uninstall') 120
        Test-That ($r.Code -eq 0 -and -not (Get-Service -Name TesseraGuard -ErrorAction SilentlyContinue)) 'Tessera Guard is removed when an administrator says so' $r.Text
    }
} catch {
    Write-Line "FAIL the run gets to its end | found: $($_.Exception.Message) $($_.InvocationInfo.PositionMessage -replace '\s+', ' ')"
} finally {
    if ($person) { $null = Exit-Session $person; Unregister-ScheduledTask -TaskName "$Task-*" -Confirm:$false -ErrorAction SilentlyContinue; $null = Invoke-Program "$env:WINDIR\System32\cmdkey.exe" @('/delete:TERMSRV/127.0.0.2'); $null = Invoke-Program "$env:WINDIR\System32\net.exe" @('user', $person.Name, '/delete') }
    if ($background) { Stop-Process -Id $background.Id -Force -ErrorAction SilentlyContinue }
    $lines = @((Read-Shared (Join-Path $Shown 'lines.txt')) -split "`n")
    $bad = @($lines | Where-Object { $_ -cmatch '^FAIL ' })
    $good = @($lines | Where-Object { $_ -cmatch '^ok ' })
    Write-Line ''; Write-Line "$($good.Count) ok, $($bad.Count) failed"
    $null = New-Item -ItemType Directory -Force -Path $Out
    # Only pictures and text: whatever else a server left there stays here.
    foreach ($f in @(Get-ChildItem -LiteralPath $Shown -File | Where-Object { $_.Extension -in '.txt', '.log' })) { Copy-Item -LiteralPath $f.FullName -Destination $Out }
    if (Test-Path -LiteralPath (Join-Path $Shown 'shots')) { Copy-Item -LiteralPath (Join-Path $Shown 'shots') -Destination $Out -Recurse -Force }
    # What was tried, in full, as notes of the run too.
    $times = @((Read-Shared (Join-Path $Shown 'times.txt')) -split "`n" | Where-Object { $_ -cmatch '^\S+ (ok|FAIL|note|==) ' })
    Write-Run 'notice' 'everything' (@("$($good.Count) ok, $($bad.Count) failed") + @($times | ForEach-Object { if ($_.Length -gt 270) { $_.Substring(0, 270) } else { $_ } }))
    # A run without a single check has shown nothing.
    $script:failed = [int]($bad.Count -gt 0 -or $good.Count -eq 0)
}
exit $script:failed
