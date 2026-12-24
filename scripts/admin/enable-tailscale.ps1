# Puts Jarvis Media behind Tailscale. Run once, from an ADMINISTRATOR PowerShell:
#
#   powershell -ExecutionPolicy Bypass -File scripts\admin\enable-tailscale.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\admin\enable-tailscale.ps1 -Disable   # undo
#
# What it does, each step skipped when already done:
#   1. Installs Tailscale (winget) and connects this PC as "jarvis", in
#      unattended mode so it stays connected with nobody signed in to Windows.
#      The first time, it prints a sign-in link: open it on any device.
#   2. Publishes the site on the tailnet with Tailscale Serve:
#      https://jarvis.<tailnet>.ts.net and http://jarvis/ (which redirects).
#   3. Switches Jarvis to tailscale mode (access.* in jarvis-config.json):
#      it then listens on 127.0.0.1 only, and the signed-in Tailscale account
#      becomes the owner.
#   4. Binds qBittorrent's Web UI to 127.0.0.1, so only this PC can open it.
#   5. Restarts Jarvis and checks the HTTPS address answers.
#
# -Disable reverses 2 and 3. Tailscale stays installed, what else is published on
# the tailnet (Jellyfin) stays published, and qBittorrent's Web UI stays on this PC only.
# In lan mode everyone who can reach this PC is the owner: the home network, and
# every device on the tailnet too while Tailscale stays connected here.
# See docs/ACCESS.md for the access model and what to do when Tailscale is down.
param(
    [string]$HostName = 'jarvis',
    [switch]$Disable
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\common.ps1')

function Say([string]$text, [string]$color = 'Gray') { Write-Host "  $text" -ForegroundColor $color }
function Ok([string]$text) { Say "[OK] $text" 'Green' }
function Warn([string]$text) { Say "[!!] $text" 'Yellow' }
function Step([string]$text) { Write-Host "`n  $text" -ForegroundColor Cyan }

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Warn 'Run this from an administrator PowerShell (right-click PowerShell > Run as administrator).'
    exit 1
}
if (-not (Test-Path $ConfigFile)) {
    Warn "No jarvis-config.json in $ProjectDir. Run Setup.cmd first."
    exit 1
}

$TailscaleExe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
$port = Get-JarvisPort

function Save-Config($cfg) {
    $text = $cfg | ConvertTo-Json -Depth 20
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($ConfigFile, $text, $utf8)
    if ($cfg.backupFolder) {
        $backup = Join-Path ([Environment]::ExpandEnvironmentVariables([string]$cfg.backupFolder)) 'jarvis-config.json'
        if (Test-Path (Split-Path $backup)) { [System.IO.File]::WriteAllText($backup, $text, $utf8) }
    }
}

function Set-Access($cfg, [hashtable]$values) {
    if (-not $cfg.PSObject.Properties['access']) {
        $cfg | Add-Member -NotePropertyName access -NotePropertyValue ([pscustomobject]@{})
    }
    foreach ($key in $values.Keys) {
        if ($cfg.access.PSObject.Properties[$key]) { $cfg.access.$key = $values[$key] }
        else { $cfg.access | Add-Member -NotePropertyName $key -NotePropertyValue $values[$key] }
    }
}

# qBittorrent's Web UI address, through its own API (it restarts the Web UI by itself).
function Set-QbtWebUiAddress([string]$address) {
    $cfg = Read-JarvisConfig
    $qbtPort = if ($cfg.qbittorrent.port) { [int]$cfg.qbittorrent.port } else { 8080 }
    $base = "http://127.0.0.1:$qbtPort"
    $session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
    try {
        if ($cfg.qbittorrent.webUiUser -and $cfg.qbittorrent.webUiPassword) {
            Invoke-WebRequest -UseBasicParsing -Uri "$base/api/v2/auth/login" -Method Post -WebSession $session `
                -Headers @{ Referer = $base } -Body @{ username = $cfg.qbittorrent.webUiUser; password = $cfg.qbittorrent.webUiPassword } | Out-Null
        }
        $prefs = @{ web_ui_address = $address; web_ui_upnp = $false } | ConvertTo-Json -Compress
        Invoke-WebRequest -UseBasicParsing -Uri "$base/api/v2/app/setPreferences" -Method Post -WebSession $session `
            -Headers @{ Referer = $base } -Body @{ json = $prefs } | Out-Null
        return $true
    } catch {
        Warn "Could not change qBittorrent's Web UI address ($($_.Exception.Message)). Is qBittorrent running?"
        return $false
    }
}

function Restart-JarvisAndWait {
    & (Join-Path $ProjectDir 'scripts\restart.ps1') | Out-Null
    foreach ($i in 1..40) {
        Start-Sleep -Milliseconds 750
        if (Test-JarvisRunning) { return $true }
    }
    return $false
}

if ($Disable) {
    Step 'Switching Jarvis back to the home network'
    if (Test-Path $TailscaleExe) {
        # Not "serve reset", which would take Jellyfin off the tailnet too.
        foreach ($entry in '--https=443', '--http=80') { Invoke-Native { & $TailscaleExe serve $entry off 2>$null } | Out-Null }
        $left = try { Invoke-Native { & $TailscaleExe serve status --json 2>$null } | Out-String | ConvertFrom-Json } catch { $null }
        if (-not $left) { Warn 'Could not check whether the site is still published. See: tailscale serve status' }
        elseif ($left.TCP -and ($left.TCP.'443' -or $left.TCP.'80')) { Warn 'The site is still published on the tailnet. Run this again, or see: tailscale serve status' }
        else { Ok 'No longer published on the tailnet' }
    }
    $cfg = Read-JarvisConfig
    Set-Access $cfg @{ mode = 'lan' }
    Save-Config $cfg
    Ok 'access.mode = lan'
    if (Restart-JarvisAndWait) { Ok "Jarvis is back on http://<this PC's address>:$port" } else { Warn 'Jarvis did not answer; see logs\jarvis.log' }
    exit 0
}

# --- 1. Tailscale -------------------------------------------------------------------------
Step 'Tailscale'
if (-not (Test-Path $TailscaleExe)) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { Warn 'winget is missing. Install "App Installer" from the Microsoft Store, then run this again.'; exit 1 }
    Say 'Installing Tailscale...'
    winget install --id Tailscale.Tailscale --exact --scope machine --silent --accept-package-agreements --accept-source-agreements | Out-Null
    if (-not (Test-Path $TailscaleExe)) { Warn 'Tailscale did not install. Run: winget install Tailscale.Tailscale'; exit 1 }
}
Ok 'Installed'

function Get-TailscaleStatus {
    try { return (Invoke-Native { & $TailscaleExe status --json 2>$null } | Out-String | ConvertFrom-Json) } catch { return $null }
}

$status = Get-TailscaleStatus
if (-not $status -or $status.BackendState -ne 'Running') {
    Say 'Connecting. If a sign-in link appears below, open it on your phone or any browser and sign in.' 'White'
    & $TailscaleExe up --unattended --hostname=$HostName --accept-dns=true --timeout=10m
    $status = Get-TailscaleStatus
}
if (-not $status -or $status.BackendState -ne 'Running') { Warn "Tailscale is not connected (state: $($status.BackendState))."; exit 1 }
Invoke-Native { & $TailscaleExe set --unattended=true --hostname=$HostName 2>$null } | Out-Null

$dnsName = ([string]$status.Self.DNSName).TrimEnd('.')
$userId = [string]$status.Self.UserID
$owner = ([string]$status.User.$userId.LoginName).ToLower()
if (-not $dnsName -or -not $owner) { Warn 'Tailscale did not report this PC''s name or account.'; exit 1 }
Ok "Connected as $dnsName (account $owner)"
if ($dnsName -notlike "$HostName.*") {
    Warn "Another device already uses the name '$HostName', so this PC is '$($dnsName.Split('.')[0])'. Rename the other one in the Tailscale admin console and run this again to get http://$HostName/."
}

# --- 2. Tailscale Serve ---------------------------------------------------------------------
Step 'Publishing the site on your tailnet'
$serveOut = Invoke-Native { & $TailscaleExe serve --bg --https=443 "http://127.0.0.1:$port" 2>&1 } | Out-String
if ($LASTEXITCODE -ne 0) {
    Warn 'Tailscale Serve refused. HTTPS certificates are probably off for your tailnet:'
    Say '  open https://login.tailscale.com/admin/dns, turn on MagicDNS and HTTPS Certificates, then run this again.' 'White'
    Say $serveOut.Trim()
    exit 1
}
Invoke-Native { & $TailscaleExe serve --bg --http=80 "http://127.0.0.1:$port" 2>&1 } | Out-Null
$publicUrl = "https://$dnsName"
Ok "$publicUrl (and http://$HostName/)"

# --- 3. Jarvis in tailscale mode -------------------------------------------------------------
Step 'Switching Jarvis to Tailscale access'
$cfg = Read-JarvisConfig
$owners = @()
if ($cfg.access -and $cfg.access.owners) { $owners = @($cfg.access.owners) }
if ($owners -notcontains $owner) { $owners = @($owner) + $owners }
$members = if ($cfg.access -and $cfg.access.members) { $cfg.access.members } else { '*' }
Set-Access $cfg @{ mode = 'tailscale'; owners = $owners; members = $members; publicUrl = $publicUrl }
Save-Config $cfg
Ok "Owner: $($owners -join ', '). Everyone else on your tailnet: member."

# --- 4. qBittorrent Web UI on this PC only ----------------------------------------------------
Step 'qBittorrent'
if (Set-QbtWebUiAddress '127.0.0.1') { Ok 'Web UI listens on 127.0.0.1 only' }

# --- 5. Restart and check ---------------------------------------------------------------------
Step 'Restarting Jarvis'
if (-not (Restart-JarvisAndWait)) { Warn 'Jarvis did not come back; see logs\jarvis.log. To undo: run this script with -Disable.'; exit 1 }
try {
    $health = Invoke-RestMethod -Uri "$publicUrl/api/health" -TimeoutSec 20
    if ($health.ok) { Ok "Answering on $publicUrl" }
} catch {
    Warn "Jarvis runs, but $publicUrl did not answer yet ($($_.Exception.Message)). The certificate can take a minute the first time."
}

Write-Host ''
Say 'Next:' 'White'
Say "  Phone: install Tailscale, sign in as $owner, then open http://$HostName/ (or $publicUrl)."
Say '  TV: install Tailscale from Google Play, sign in, then reopen the Jarvis app.'
Say '  Family: invite them to your tailnet in the Tailscale admin console; they join as members.'
