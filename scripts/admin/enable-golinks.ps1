# Runs go links (Tailscale golink) on this PC: type go/jarvis in a browser on
# any device on the tailnet. Run once, from an ADMINISTRATOR PowerShell, after
# enable-tailscale.ps1:
#
#   powershell -ExecutionPolicy Bypass -File scripts\admin\enable-golinks.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\admin\enable-golinks.ps1 -Disable   # stop it
#
# What it does, each step skipped when already done:
#   1. Fetches golink.exe from this repository's golink-<commit> release (built
#      by CI from the commit pinned in versions.json) and checks its SHA-256.
#   2. Writes the starter links (go/jarvis, go/plex, go/jellyfin). golink adds
#      any that are missing at each start and never changes existing ones.
#   3. The first time only: asks for a one-off auth key and joins the tailnet
#      as the device "go". Create the key at
#      https://login.tailscale.com/admin/settings/keys (not reusable).
#      It is used once and never saved.
#   4. Registers the scheduled task JarvisMedia-GoLinks (runs at startup as
#      SYSTEM, restarts if it stops) and checks http://go/ answers.
#
# Links and the device identity live in data\golinks. -Disable removes the
# task and leaves the data, so enabling again keeps every link. To remove the
# device from the tailnet as well, delete "go" in the Tailscale admin console.
param([switch]$Disable)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\common.ps1')

function Say([string]$text, [string]$color = 'Gray') { Write-Host "  $text" -ForegroundColor $color }
function Ok([string]$text) { Say "[OK] $text" 'Green' }
function Warn([string]$text) { Say "[!!] $text" 'Yellow' }
function Step([string]$text) { Write-Host "`n  $text" -ForegroundColor Cyan }
function Result([string]$status, [string]$detail) {
    Write-Host "`nRESULT: $status - $detail"
    if ($status -eq 'ok') { exit 0 } else { exit 1 }
}

$TaskName = 'JarvisMedia-GoLinks'
$InstallDir = Join-Path $env:ProgramData 'JarvisMedia\golink'
$Exe = Join-Path $InstallDir 'golink.exe'
$DataDir = Join-Path $ProjectDir 'data\golinks'
$StateDir = Join-Path $DataDir 'tsnet'
$Database = Join-Path $DataDir 'links.db'
$Seed = Join-Path $DataDir 'starter-links.jsonl'
$TailscaleExe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
$JoinTimeoutSec = 90
$RejoinTimeoutSec = 30
$AnswerTimeoutSec = 90

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Warn 'Run this from an administrator PowerShell (right-click PowerShell > Run as administrator).'
    Result 'refused' 'not an administrator'
}

if ($Disable) {
    Step 'Stopping go links'
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Ok "Removed the task $TaskName"
    } else {
        Ok 'The task was not registered'
    }
    Get-CimInstance Win32_Process -Filter "Name = 'golink.exe'" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Say "Links are kept in $DataDir."
    Result 'ok' 'go links stopped'
}

# --- 0. Preconditions --------------------------------------------------------------------------
Step 'Checking Tailscale'
if (-not (Test-Path $TailscaleExe)) {
    Warn 'Tailscale is not installed. Run scripts\admin\enable-tailscale.ps1 first.'
    Result 'refused' 'Tailscale missing'
}
$status = Invoke-Native { & $TailscaleExe status --json 2>$null } | ConvertFrom-Json
if (-not $status -or $status.BackendState -ne 'Running') {
    Warn 'Tailscale is not connected on this PC. Run scripts\admin\enable-tailscale.ps1 first.'
    Result 'refused' 'Tailscale not connected'
}
Ok "Connected to the tailnet as $($status.Self.DNSName.TrimEnd('.'))"

# --- 1. golink.exe -----------------------------------------------------------------------------
Step 'Fetching the go links server'
$versions = Get-Content (Join-Path $ProjectDir 'versions.json') -Raw | ConvertFrom-Json
$commit = [string]$versions.golink.commit
if ($commit -notmatch '^[0-9a-f]{40}$') { Result 'failed' 'versions.json has no valid golink.commit' }
$tag = 'golink-' + $commit.Substring(0, 12)
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { Result 'failed' 'GitHub CLI (gh) is needed to fetch the release' }

$download = Join-Path ([System.IO.Path]::GetTempPath()) ("golink-" + [guid]::NewGuid())
New-Item -ItemType Directory -Force $download | Out-Null
try {
    Push-Location $ProjectDir
    Invoke-Native { gh release download $tag --pattern 'golink.exe*' --dir $download 2>$null }
    $fetched = ($LASTEXITCODE -eq 0)
    Pop-Location
    if (-not $fetched) { Result 'failed' "could not download the release $tag (has CI published it? is gh signed in?)" }
    $expected = ((Get-Content (Join-Path $download 'golink.exe.sha256') -Raw) -split '\s+')[0].ToLower()
    $actual = (Get-FileHash (Join-Path $download 'golink.exe') -Algorithm SHA256).Hash.ToLower()
    if ($expected -ne $actual) { Result 'failed' 'golink.exe does not match its published SHA-256' }
    $installed = if (Test-Path $Exe) { (Get-FileHash $Exe -Algorithm SHA256).Hash.ToLower() } else { '' }
    if ($installed -eq $actual) {
        Ok "Already installed ($tag)"
    } else {
        if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
        Get-CimInstance Win32_Process -Filter "Name = 'golink.exe'" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        New-Item -ItemType Directory -Force $InstallDir | Out-Null
        Copy-Item (Join-Path $download 'golink.exe') $Exe -Force
        Ok "Installed $tag (SHA-256 $($actual.Substring(0, 16))...)"
    }
} finally {
    Remove-Item $download -Recurse -Force -ErrorAction SilentlyContinue
}

# --- 2. Starter links --------------------------------------------------------------------------
Step 'Writing the starter links'
New-Item -ItemType Directory -Force $DataDir | Out-Null
$cfg = Read-JarvisConfig
$jarvisUrl = if ($cfg -and $cfg.access -and $cfg.access.publicUrl) { [string]$cfg.access.publicUrl } else { 'http://jarvis' }
$owner = if ($cfg -and $cfg.access -and $cfg.access.owners) { [string]@($cfg.access.owners)[0] } else { '' }
$now = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
$links = [ordered]@{
    'jarvis'   = $jarvisUrl
    'plex'     = 'http://jarvis:32400/web'
    'jellyfin' = 'http://jarvis:8096'
}
$lines = foreach ($short in $links.Keys) {
    [ordered]@{ Short = $short; Long = $links[$short]; Created = $now; LastEdit = $now; Owner = $owner } | ConvertTo-Json -Compress
}
[System.IO.File]::WriteAllLines($Seed, [string[]]$lines, (New-Object System.Text.UTF8Encoding($false)))
Ok ("go/" + ($links.Keys -join ', go/'))

$arguments = @('-sqlitedb', "`"$Database`"", '-config-dir', "`"$StateDir`"", '-snapshot', "`"$Seed`"") -join ' '

# --- 3. Join the tailnet (first time only) -----------------------------------------------------
Step 'Joining the tailnet as "go"'
# golink writes its state file before it has joined, so the file alone proves
# nothing: the tailnet itself says which devices "go" are connected. It also lists
# ones that are off, such as one from before Windows was installed again.
function Get-GoDevices {
    $tailnet = Invoke-Native { & $TailscaleExe status --json 2>$null } | ConvertFrom-Json
    if (-not $tailnet -or -not $tailnet.Peer) { return }
    $tailnet.Peer.PSObject.Properties | Where-Object { $_.Value.Online -and [string]$_.Value.DNSName -match '^go(-\d+)?\.' } | ForEach-Object { $_.Name }
}
# Whether one is connected that was not among $before.
function Test-GoJoined([string[]]$before = @()) { return @(Get-GoDevices | Where-Object { $before -notcontains $_ }).Count -gt 0 }
$stateFile = Join-Path $StateDir 'tailscaled.state'
$joined = (Test-Path $stateFile) -and (Test-GoJoined)
if (-not $joined -and (Test-Path $stateFile)) {
    # It may only be stopped: with its own state it needs no key.
    $try = Start-Process -FilePath $Exe -ArgumentList $arguments -WorkingDirectory $DataDir -WindowStyle Hidden -PassThru
    $deadline = (Get-Date).AddSeconds($RejoinTimeoutSec)
    while (-not ($joined = Test-GoJoined) -and (Get-Date) -lt $deadline -and -not $try.HasExited) { Start-Sleep -Seconds 2 }
    if (-not $try.HasExited) { Stop-Process -Id $try.Id -Force }
}
if ($joined) {
    Ok 'Already joined'
} else {
    $before = @(Get-GoDevices)
    Say 'Create a one-off auth key at https://login.tailscale.com/admin/settings/keys'
    Say '(leave "Reusable" off), then paste it here. It is used once and not saved.'
    $secure = Read-Host '  Auth key' -AsSecureString
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
    if ($plain -notmatch '^tskey-') { Result 'failed' 'that does not look like a Tailscale auth key (tskey-...)' }
    New-Item -ItemType Directory -Force $StateDir | Out-Null
    $env:TS_AUTHKEY = $plain
    try {
        $join = Start-Process -FilePath $Exe -ArgumentList $arguments -WorkingDirectory $DataDir -WindowStyle Hidden -PassThru
    } finally {
        Remove-Item Env:\TS_AUTHKEY -ErrorAction SilentlyContinue
        $plain = $null
    }
    $deadline = (Get-Date).AddSeconds($JoinTimeoutSec)
    while (-not (Test-GoJoined $before) -and (Get-Date) -lt $deadline -and -not $join.HasExited) { Start-Sleep -Seconds 2 }
    $joined = Test-GoJoined $before
    # Give tsnet a moment to finish writing its state before stopping it.
    Start-Sleep -Seconds 5
    if (-not $join.HasExited) { Stop-Process -Id $join.Id -Force }
    if (-not $joined) { Result 'failed' 'golink did not join the tailnet (an expired or used key?)' }
    Ok 'Joined'
}

# --- 4. Scheduled task -------------------------------------------------------------------------
Step "Registering the task $TaskName"
$action = New-ScheduledTaskAction -Execute $Exe -Argument $arguments -WorkingDirectory $DataDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$runAs = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $runAs `
    -Description 'Go links (Tailscale golink) for Jarvis Media. See scripts\admin\enable-golinks.ps1.' -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Ok 'Registered and started'

Step 'Checking http://go/'
$deadline = (Get-Date).AddSeconds($AnswerTimeoutSec)
$answered = $false
while (-not $answered -and (Get-Date) -lt $deadline) {
    try {
        $r = Invoke-WebRequest -Uri 'http://go/.export' -UseBasicParsing -TimeoutSec 10
        $answered = ($r.StatusCode -eq 200)
    } catch { Start-Sleep -Seconds 3 }
}
if (-not $answered) { Result 'failed' "go links did not answer within $AnswerTimeoutSec s; see Task Scheduler > $TaskName" }
Ok 'go/ answers'
Result 'ok' 'go links at http://go/ (try go/jarvis)'
