# Checks what Setup left behind on the clean test machine. Writes a table to
# the job summary and fails the job if anything essential is missing.
$ErrorActionPreference = 'Continue'
$dir = Join-Path $env:USERPROFILE 'JarvisMedia'
$log = Join-Path $env:RUNNER_TEMP 'verify.txt'
$results = New-Object System.Collections.Generic.List[object]
function Check([string]$name, [scriptblock]$test, [bool]$essential = $true) {
    $ok = $false; $note = ''
    try { $r = & $test; $ok = [bool]$r; if ($r -is [string]) { $note = $r } } catch { $note = $_.Exception.Message }
    $results.Add([pscustomobject]@{ Check = $name; Ok = $ok; Essential = $essential; Note = "$note" })
}
function Get-Http([string]$url) { Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 10 }
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')

Check 'Node.js installed by Setup' { (Get-Command node -ErrorAction Stop).Source }
Check 'Python installed by Setup' { (Get-Command python -ErrorAction Stop | Where-Object { $_.Source -notmatch 'WindowsApps' } | Select-Object -First 1).Source }
Check 'qBittorrent installed' { Test-Path "$env:ProgramFiles\qBittorrent\qbittorrent.exe" }
Check 'Plex installed' { Test-Path "$env:ProgramFiles\Plex\Plex Media Server\Plex Media Server.exe" }
Check 'Plex running' { [bool](Get-NetTCPConnection -LocalPort 32400 -State Listen -ErrorAction SilentlyContinue) }
Check 'Jarvis copied to JarvisMedia' { Test-Path "$dir\server.js" }
Check 'Packages installed' { Test-Path "$dir\node_modules\express" }
Check 'Config saved' { Test-Path "$dir\jarvis-config.json" }
Check 'Backup in Videos\JARVIS-MEDIA' { Test-Path "$env:USERPROFILE\Videos\JARVIS-MEDIA\jarvis-config.json" }
Check 'Config readable only by this user' {
    $who = @((Get-Acl "$dir\jarvis-config.json").Access | ForEach-Object { $_.IdentityReference.Value })
    if ($who -match 'Users|Everyone|Authenticated') { throw "also readable by: $($who -join ', ')" }
    $who -join ', '
}
Check 'qBittorrent Web UI password set' { [bool]((Get-Content "$env:APPDATA\qBittorrent\qBittorrent.ini" -Raw) -match 'Password_PBKDF2') }
Check 'Login task registered' { (Get-ScheduledTask -TaskName JarvisMedia -ErrorAction Stop).State.ToString() }
Check 'Old disk task removed' { -not (Get-ScheduledTask -TaskName JarvisMedia-DiskWatchdog -ErrorAction SilentlyContinue) }

# A CI runner has no interactive login, so the logon task may not run. If the
# site isn't up, start it the way the task would, and record that it was needed.
$up = $false
try { $up = [bool](Invoke-RestMethod http://127.0.0.1:8090/api/health -TimeoutSec 5).ok } catch { }
Check 'Site started by Setup' { $up } $false
if (-not $up) {
    Start-Process powershell.exe -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$dir\scripts\start.ps1`"" -WindowStyle Hidden
    foreach ($i in 1..40) { Start-Sleep 1; try { if ((Invoke-RestMethod http://127.0.0.1:8090/api/health -TimeoutSec 3).ok) { break } } catch { } }
}
Check 'Site health' { (Invoke-RestMethod http://127.0.0.1:8090/api/health -TimeoutSec 10).ok }
Check 'Phone/TV connect page' { (Get-Http http://127.0.0.1:8090/connect.html).StatusCode -eq 200 }
Check 'Connect info' { Invoke-RestMethod http://127.0.0.1:8090/api/connect -TimeoutSec 10 | ConvertTo-Json -Compress -Depth 4 }
Check 'Main page' { (Get-Http http://127.0.0.1:8090/).Content -match 'Jarvis' }
Check 'qBittorrent Web UI up' { [bool](Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue) }
Check 'Search sources installed' {
    $p = Invoke-RestMethod http://localhost:8080/api/v2/search/plugins -Headers @{ Referer = 'http://localhost:8080' } -TimeoutSec 10
    $names = @($p | Where-Object { $_.enabled } | ForEach-Object { $_.name })
    # setup-test.yml puts this stand-in plugin in the search sources folder.
    if (-not ($names -contains 'citest')) { throw "enabled: $($names -join ', ')" }
    $names -join ', '
}
Check 'Stack status' { Invoke-RestMethod http://127.0.0.1:8090/api/stack -TimeoutSec 10 | ConvertTo-Json -Compress -Depth 4 } $false
Check 'TV app downloaded' { Test-Path "$dir\tv\jarvis-tv.apk" } $false
$check = 'not run: Node.js or Jarvis is missing'
if ((Get-Command node -ErrorAction SilentlyContinue) -and (Test-Path "$dir\server.js")) {
    Push-Location $dir
    $check = & node server.js --check 2>&1 | Out-String
    Pop-Location
}
Add-Content $log "--- server.js --check ---`n$check"

$rows = foreach ($r in $results) {
    $mark = if ($r.Ok) { 'OK' } elseif ($r.Essential) { 'FAIL' } else { 'warn' }
    $note = ($r.Note -replace '\|', '/' -replace '\s+', ' ')
    if ($note.Length -gt 160) { $note = $note.Substring(0, 160) }
    "| $mark | $($r.Check) | $note |"
}
$md = "## Setup on clean Windows`n`n| Result | Check | Detail |`n|---|---|---|`n" + ($rows -join "`n") + "`n`n``````n$check`n``````"
Add-Content $env:GITHUB_STEP_SUMMARY $md
Add-Content $log $md
Write-Host $md
$failed = @($results | Where-Object { $_.Essential -and -not $_.Ok })
if ($failed.Count) { Write-Host "$($failed.Count) essential check(s) failed"; exit 1 }

exit 0
