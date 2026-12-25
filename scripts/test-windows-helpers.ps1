# Offline test of what test-windows.ps1 is built from: pwsh -NoProfile -File scripts/test-windows-helpers.ps1
# Runs on Linux too. It loads single functions and never runs the script itself, which changes a computer.
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'test-windows.ps1'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($script, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw "test-windows.ps1 has $($errors.Count) parse errors: $($errors[0].Message)" }
foreach ($name in 'Write-Line', 'Test-That', 'ConvertTo-Line', 'ConvertTo-Argument', 'Join-Argument', 'Invoke-Program', 'Read-Shared', 'Wait-Until', 'Invoke-Node', 'New-Secret', 'Write-Run') {
    $fn = $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    if ($fn.Count -ne 1) { throw "Expected one $name" }
    . ([scriptblock]::Create($fn[0].Extent.Text))
}
$count = 0
function Check($condition, [string]$why) {
    if (-not $condition) { throw $why }
    $script:count++
}
# Windows PowerShell 5.1 reads a file without a mark as the computer's old code page.
foreach ($f in 'test-windows.ps1', 'next-windows.ps1', 'release-windows.ps1', 'install.ps1', 'test-install-windows.ps1', 'test-windows-helpers.ps1') {
    Check (-not @([IO.File]::ReadAllBytes((Join-Path $PSScriptRoot $f)) | Where-Object { $_ -gt 126 }).Count) "$f has letters outside ASCII"
}
# Every part that is asked for is there, and the other way round.
$text = [IO.File]::ReadAllText($script)
$asked = @([regex]::Matches($text, "Invoke-AsPerson \`$person '([\w-]+)'") | ForEach-Object { $_.Groups[1].Value }) + 'program', 'setup', 'again', 'uninstall'
$there = @([regex]::Matches($text, "(?m)^\`$Steps(?:\.(\w+)|\['([\w-]+)'\]) = \{") | ForEach-Object { $_.Groups[1].Value + $_.Groups[2].Value })
Check (-not (Compare-Object ($asked | Sort-Object -Unique) ($there | Sort-Object -Unique))) "parts asked for: $asked; there: $there"

$temp = Join-Path ([IO.Path]::GetTempPath()) ('tessera-windows-test-' + [Guid]::NewGuid().ToString('N'))
$Shown = Join-Path $temp 'shown'; $Files = Join-Path $temp 'files'
$null = New-Item -ItemType Directory -Path $Shown, (Join-Path $Files 'e2e\real')
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
try {
    # Arguments arrive as they were given.
    $echo = Join-Path $temp 'echo it.mjs'
    [IO.File]::WriteAllText($echo, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    $hard = 'plain', 'a b', 'C:\Some One\', 'C:\Some One\\', 'say "hi"', 'a\"b c', '100% & more', '--home', 'x=y;z', "it's"
    $r = Invoke-Program $node (@($echo) + $hard) 30
    # (Into a variable first: Windows PowerShell 5.1 hands a list on as one thing.)
    $got = $r.Text | ConvertFrom-Json
    Check ($r.Code -eq 0 -and (@($got) -join '|') -ceq ($hard -join '|')) "arguments: $($r.Text)"
    Check ((ConvertTo-Argument '') -eq '""') 'an empty argument'

    # A program's code, what it said on both, and one that doesn't end.
    $odd = Join-Path $temp 'odd.mjs'
    [IO.File]::WriteAllText($odd, 'console.log("out"); console.error("err"); process.exitCode = 7;')
    $r = Invoke-Program $node @($odd) 30
    Check ($r.Code -eq 7 -and $r.Text -match 'out' -and $r.Text -match 'err') "a code and both outputs: $($r.Code) $($r.Text)"
    [IO.File]::WriteAllText($odd, 'console.log("on"); setInterval(() => {}, 1000);')
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $r = Invoke-Program $node @($odd) 2
    Check ($null -eq $r.Code -and $watch.Elapsed.TotalSeconds -lt 15 -and $r.Text -match 'on') 'a program that never ends is ended'
    # What a program leaves running is not waited for.
    [IO.File]::WriteAllText($odd, 'import { spawn } from "node:child_process"; const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 12000)"], { detached: true, stdio: "ignore" }); c.unref();')
    $watch.Restart()
    $r = Invoke-Program $node @($odd) 30
    Check ($r.Code -eq 0 -and $watch.Elapsed.TotalSeconds -lt 9) 'what a program leaves running is not waited for'

    # Notes of GitHub's run: several lines to one, many in several and no more than it shows, none anywhere else.
    $was = $env:GITHUB_ACTIONS; $env:GITHUB_ACTIONS = 'true'
    $notes = @(Write-Run 'error' 'part' @('FAIL 100% a', 'note b') 6>&1 | ForEach-Object { "$_" })
    Check ($notes.Count -eq 1 -and $notes[0] -ceq '::error title=part 1::FAIL 100%25 a%0Anote b%0A') "a note of the run: $notes"
    $notes = @(Write-Run 'notice' 'all' @(1..200 | ForEach-Object { "ok   $_ " + ('x' * 100) }) 3 6>&1 | ForEach-Object { "$_" })
    Check ($notes.Count -eq 3 -and $notes[2].StartsWith('::notice title=all 3::ok ') -and -not @($notes | Where-Object { $_.Length -gt 4000 }).Count) "long ones in several: $($notes.Count)"
    $env:GITHUB_ACTIONS = ''
    Check (-not @(Write-Run 'error' 'part' @('FAIL a') 6>&1).Count) 'no notes away from GitHub'
    $env:GITHUB_ACTIONS = $was

    # The lines: what a check says, and how those of the page part are taken over.
    Test-That $true 'all is well'
    Test-That $false 'it is not' "two`r`n  lines"
    Test-That @() 'nothing is not enough'
    $lines = [IO.File]::ReadAllText((Join-Path $Shown 'lines.txt'))
    Check ($lines -ceq "ok   all is well`nFAIL it is not | found: two lines`nFAIL nothing is not enough`n") "lines: $lines"
    $taken = @(ConvertTo-Line @('  ok   one', '  FAIL two ["x"]', 'saved shots/a.png', '', 'ALL OK', '1 FAILURE(S)', '       (3 s)'))
    Check (($taken -join '|') -ceq 'ok   one|FAIL two ["x"]|     (3 s)') "taken over: $($taken -join '|')"

    # A page part that breaks without a word is a failure too.
    [IO.File]::WriteAllText((Join-Path $Files 'node.txt'), $node)
    $part = Join-Path $Files 'e2e\real\part.mjs'
    [IO.File]::WriteAllText($part, 'console.log("  ok   fine"); if (process.argv[2] === "breaks") throw new Error("x"); if (process.argv[2] === "says") { console.log("  FAIL said"); process.exitCode = 1; }')
    $from = { $script:at = ([IO.File]::ReadAllText((Join-Path $Shown 'lines.txt'))).Length }
    $since = { ([IO.File]::ReadAllText((Join-Path $Shown 'lines.txt'))).Substring($script:at) }
    & $from; Invoke-Node 'part.mjs'
    Check ((& $since) -ceq "ok   fine`n") "a part that goes well: $(& $since)"
    & $from; Invoke-Node 'part.mjs' @('breaks')
    Check ((& $since) -cmatch '(?m)^FAIL part.mjs breaks ended with 1') "a part that breaks: $(& $since)"
    & $from; Invoke-Node 'part.mjs' @('says')
    Check (@((& $since) -split "`n" | Where-Object { $_ -cmatch '^FAIL' }).Count -eq 1) "a failure is said once: $(& $since)"

    # Waiting: until it is so, not longer than allowed, and through a look that breaks.
    $script:looks = 0
    Check (Wait-Until { $script:looks++; if ($script:looks -lt 3) { throw 'not there yet' }; $true } 10) 'waits through a look that breaks'
    $watch.Restart()
    Check (-not (Wait-Until { $false } 1) -and $watch.Elapsed.TotalSeconds -lt 4) 'gives up in time'

    # A file another program is writing.
    $open = New-Object IO.FileStream((Join-Path $temp 'open.txt'), [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
    $bytes = [Text.Encoding]::UTF8.GetBytes("gr$([char]0xFC)n"); $open.Write($bytes, 0, $bytes.Length); $open.Flush()
    Check ((Read-Shared (Join-Path $temp 'open.txt')) -ceq "gr$([char]0xFC)n") 'a file that is open is read, as UTF-8'
    $open.Dispose()
    Check ((Read-Shared (Join-Path $temp 'none.txt')) -eq '') 'no file, no words'

    $made = 1..20 | ForEach-Object { New-Secret }
    Check (-not @($made | Where-Object { $_.Length -ne 14 -or $_ -cnotmatch '[a-z]' -or $_ -cnotmatch '[A-Z]' -or $_ -notmatch '\d' -or $_ -notmatch '-' }).Count -and @($made | Sort-Object -Unique).Count -eq 20) 'a password of its own each time, that Windows takes'
} finally { Remove-Item -LiteralPath $temp -Recurse -Force }
Write-Host "ALL OK: $count checks of the Windows test's own functions (offline, no Windows runtime)"
