# Runs Jellyfin beside Plex on this PC, on the same Movies and TV folders, and
# publishes it on the tailnet. Run from an ADMINISTRATOR PowerShell, after
# enable-tailscale.ps1. Run it again at any time: each step is skipped when it
# is already done.
#
#   powershell -ExecutionPolicy Bypass -File scripts\admin\enable-jellyfin.ps1
#
# What it does:
#   1. Installs the Jellyfin version pinned in versions.json (checked against
#      its SHA-256) as the Windows service JellyfinServer, which runs as
#      NETWORK SERVICE and starts before anyone logs in.
#   2. Gives NETWORK SERVICE read-only access to the Plex library folders,
#      which live under the user profile, and to the folder of unfinished
#      downloads: a file moved out of it keeps that folder's permissions.
#   3. Waits while the owner finishes Jellyfin's first-run wizard (the admin
#      account; libraries can be skipped there) and creates an API key.
#      The key is pasted here, checked, and saved in jarvis-config.json.
#   4. Adds a Movies and a TV Shows library on the same folders as Plex.
#   5. Makes Jellyfin listen on this PC only (127.0.0.1) and trust that address
#      as its proxy, then publishes it with Tailscale Serve:
#      https://jarvis.<tailnet>.ts.net:8920 and http://jarvis:8096.
param([string[]]$MediaFolder)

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

$ServiceName = 'JellyfinServer'
$Exe = Join-Path $env:ProgramFiles 'Jellyfin\Server\jellyfin.exe'
$LocalUrl = 'http://127.0.0.1:8096'
$NetworkFile = Join-Path $env:ProgramData 'Jellyfin\Server\config\network.xml'
$HttpsPort = 8920
$HttpPort = 8096
$ServiceAccount = 'NT AUTHORITY\NETWORK SERVICE'
$TailscaleExe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
$StartTimeoutSec = 120
$ClientHeader = 'MediaBrowser Client="Jarvis Media setup", Device="Jarvis", DeviceId="jarvis-setup", Version="1"'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Warn 'Run this from an administrator PowerShell (right-click PowerShell > Run as administrator).'
    Result 'refused' 'not an administrator'
}

function Save-Config($cfg) {
    $text = $cfg | ConvertTo-Json -Depth 20
    [System.IO.File]::WriteAllText($ConfigFile, $text, (New-Object System.Text.UTF8Encoding($false)))
}

function Set-JellyfinSetting($cfg, [string]$name, $value) {
    if (-not $cfg.PSObject.Properties['jellyfin']) {
        $cfg | Add-Member -NotePropertyName jellyfin -NotePropertyValue ([pscustomobject]@{})
    }
    if ($cfg.jellyfin.PSObject.Properties[$name]) { $cfg.jellyfin.$name = $value }
    else { $cfg.jellyfin | Add-Member -NotePropertyName $name -NotePropertyValue $value }
}

function Get-PublicInfo {
    try { return Invoke-RestMethod -Uri "$LocalUrl/System/Info/Public" -TimeoutSec 5 } catch { return $null }
}

function Wait-Jellyfin {
    $deadline = (Get-Date).AddSeconds($StartTimeoutSec)
    while ((Get-Date) -lt $deadline) {
        $info = Get-PublicInfo
        if ($info) { return $info }
        Start-Sleep -Seconds 3
    }
    return $null
}

# One call to Jellyfin's API with the saved key. The key is sent in a header only.
function Invoke-Jellyfin([string]$method, [string]$path, $body) {
    $headers = @{ Authorization = "$ClientHeader, Token=`"$script:apiKey`"" }
    $params = @{ Method = $method; Uri = "$LocalUrl$path"; Headers = $headers; TimeoutSec = 30 }
    if ($null -ne $body) { $params.Body = ($body | ConvertTo-Json -Depth 20); $params.ContentType = 'application/json' }
    return Invoke-RestMethod @params
}

# Whether its settings file says to listen on this PC only.
function Test-LoopbackOnly([string]$file) {
    if (-not (Test-Path -LiteralPath $file)) { return $false }
    $xml = New-Object System.Xml.XmlDocument
    $xml.Load($file)
    return (@($xml.SelectNodes('/*/LocalNetworkAddresses/*') | ForEach-Object { $_.InnerText }) -join ',') -eq '127.0.0.1'
}

# Makes Jellyfin listen on this PC only, in its own settings file: its API takes
# the setting only once there is an account. False when it has no settings folder.
function Set-LoopbackOnly([string]$file) {
    if (-not (Test-Path -LiteralPath (Split-Path $file))) { return $false }
    $xml = New-Object System.Xml.XmlDocument
    if (Test-Path -LiteralPath $file) { $xml.Load($file) }
    else { $xml.LoadXml('<?xml version="1.0" encoding="utf-8"?><NetworkConfiguration />') }
    $node = $xml.DocumentElement.SelectSingleNode('LocalNetworkAddresses')
    if (-not $node) { $node = $xml.DocumentElement.AppendChild($xml.CreateElement('LocalNetworkAddresses')) }
    $node.RemoveAll()
    $node.AppendChild($xml.CreateElement('string')).InnerText = '127.0.0.1'
    $xml.Save($file)
    return $true
}

# The folders of Plex's movie and show libraries, from Plex itself.
function Get-PlexFolders {
    $token = (Get-ItemProperty 'HKCU:\Software\Plex, Inc.\Plex Media Server' -ErrorAction SilentlyContinue).PlexOnlineToken
    if (-not $token) { return @() }
    try {
        $xml = [xml](Invoke-WebRequest -Uri 'http://127.0.0.1:32400/library/sections' -Headers @{ 'X-Plex-Token' = $token } -UseBasicParsing -TimeoutSec 10).Content
    } catch { return @() }
    foreach ($dir in $xml.MediaContainer.Directory) {
        if ($dir.type -notin @('movie', 'show')) { continue }
        foreach ($loc in @($dir.Location)) {
            [pscustomobject]@{ Kind = $(if ($dir.type -eq 'movie') { 'movies' } else { 'tvshows' }); Path = [string]$loc.path }
        }
    }
}

# --- 0. Preconditions --------------------------------------------------------------------------
Step 'Checking Tailscale'
if (-not (Test-Path $TailscaleExe)) { Result 'refused' 'Tailscale is not installed; run scripts\admin\enable-tailscale.ps1 first' }
$status = Invoke-Native { & $TailscaleExe status --json 2>$null } | ConvertFrom-Json
if (-not $status -or $status.BackendState -ne 'Running') { Result 'refused' 'Tailscale is not connected; run scripts\admin\enable-tailscale.ps1 first' }
$dnsName = $status.Self.DNSName.TrimEnd('.')
Ok "Connected as $dnsName"

# --- 1. Install ---------------------------------------------------------------------------------
Step 'Installing Jellyfin'
$versions = Get-Content (Join-Path $ProjectDir 'versions.json') -Raw | ConvertFrom-Json
$pin = $versions.jellyfin
if (-not $pin -or -not $pin.version -or $pin.sha256 -notmatch '^[0-9a-f]{64}$') { Result 'failed' 'versions.json has no valid jellyfin entry' }
$installed = if (Test-Path $Exe) { (Get-Item $Exe).VersionInfo.ProductVersion } else { '' }
if ($installed -and $installed.StartsWith([string]$pin.version)) {
    Ok "Jellyfin $installed is installed"
} else {
    $download = Join-Path ([System.IO.Path]::GetTempPath()) ('jellyfin-' + [guid]::NewGuid() + '.exe')
    try {
        Say "Downloading Jellyfin $($pin.version)..."
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -Uri $pin.installer -OutFile $download -UseBasicParsing
        $hash = (Get-FileHash $download -Algorithm SHA256).Hash.ToLower()
        if ($hash -ne $pin.sha256) { Result 'failed' 'the Jellyfin installer does not match the SHA-256 in versions.json' }
        # Silent install: a service as NETWORK SERVICE, started, data in ProgramData.
        $setup = Start-Process -FilePath $download -ArgumentList '/S' -Wait -PassThru
        if ($setup.ExitCode -ne 0) { Result 'failed' "the Jellyfin installer exited with code $($setup.ExitCode)" }
    } finally {
        Remove-Item $download -Force -ErrorAction SilentlyContinue
    }
    Ok "Installed Jellyfin $((Get-Item $Exe).VersionInfo.ProductVersion)"
}
$service = Get-Service $ServiceName -ErrorAction SilentlyContinue
if (-not $service) { Result 'failed' "no $ServiceName service after the install" }
if ($service.StartType -ne 'Automatic') { Set-Service $ServiceName -StartupType Automatic; Ok 'Service set to start automatically' }
# Until the wizard is done, whoever opens the site first becomes its admin. So
# before anything else, and always: the address to reach it on is Tailscale's.
if (-not (Test-LoopbackOnly $NetworkFile)) {
    Stop-Service $ServiceName
    if (Set-LoopbackOnly $NetworkFile) { Ok 'Only this PC can open Jellyfin until it is published' }
    else { Warn "No folder for $NetworkFile, so other devices at home can open Jellyfin until the wizard is done. Finish it now." }
}
if ((Get-Service $ServiceName).Status -ne 'Running') { Start-Service $ServiceName }
$info = Wait-Jellyfin
if (-not $info) { Result 'failed' "Jellyfin did not answer on $LocalUrl within $StartTimeoutSec s" }
Ok "Service running, Jellyfin $($info.Version) answers"

# --- 2. Media folders ---------------------------------------------------------------------------
Step 'Giving Jellyfin read access to the media folders'
$folders = @()
if ($MediaFolder) {
    $folders = foreach ($f in $MediaFolder) { [pscustomobject]@{ Kind = ''; Path = $f } }
} else {
    $folders = @(Get-PlexFolders)
}
if (-not $folders) { Result 'failed' 'could not read the library folders from Plex; pass them with -MediaFolder' }
# Not one of $folders: those become libraries further down.
$cfg = Read-JarvisConfig
$unfinished = if ($cfg -and $cfg.downloads -and $cfg.downloads.incompleteFolder) { $cfg.downloads.incompleteFolder } else { '%USERPROFILE%\Videos\incomplete' }
$readable = @($folders) + [pscustomobject]@{ Kind = ''; Path = [Environment]::ExpandEnvironmentVariables($unfinished) }
foreach ($f in $readable) {
    if (-not (Test-Path -LiteralPath $f.Path)) { Warn "Missing: $($f.Path)"; continue }
    $acl = Get-Acl -LiteralPath $f.Path
    $has = $acl.Access | Where-Object {
        $_.IdentityReference.Value -eq $ServiceAccount -and $_.AccessControlType -eq 'Allow' -and
        ($_.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::ReadAndExecute) -eq [System.Security.AccessControl.FileSystemRights]::ReadAndExecute
    }
    if ($has) { Ok "Already readable: $($f.Path)"; continue }
    # A path that ends in \ would take the quote behind it along.
    & icacls.exe ($f.Path -replace '(?<=[^:])\\+$', '') /grant "*S-1-5-20:(OI)(CI)RX" /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { Result 'failed' "could not grant read access on $($f.Path)" }
    Ok "Read-only for Jellyfin: $($f.Path)"
}

# --- 3. Wizard and API key ----------------------------------------------------------------------
Step 'First-run wizard'
if (-not (Get-PublicInfo).StartupWizardCompleted) {
    Say 'In the browser that opens:' 'White'
    Say '  1. Pick your language, then create the admin account (your own password).' 'White'
    Say '  2. Skip "Set up your media libraries": this script adds them next.' 'White'
    Say '  3. Leave remote access on, and finish.' 'White'
    Start-Process 'http://localhost:8096'
    Read-Host '  Press Enter here when the wizard is finished'
    if (-not (Get-PublicInfo).StartupWizardCompleted) { Result 'waiting' 'the Jellyfin wizard is not finished; run this script again when it is' }
}
Ok 'Wizard finished'

Step 'API key for Jarvis'
$cfg = Read-JarvisConfig
if (-not $cfg) { Result 'failed' "no $ConfigFile (run Setup first)" }
$script:apiKey = if ($cfg.PSObject.Properties['jellyfin'] -and $cfg.jellyfin.apiKey) { [string]$cfg.jellyfin.apiKey } else { '' }
$keyWorks = $false
if ($script:apiKey) { try { Invoke-Jellyfin 'GET' '/System/Info' $null | Out-Null; $keyWorks = $true } catch { Warn 'The saved Jellyfin API key was refused.' } }
if (-not $keyWorks) {
    Say 'In Jellyfin: Dashboard > API Keys > +, name it "Jarvis", then copy the key.' 'White'
    Start-Process 'http://localhost:8096/web/#/dashboard/keys'
    $secure = Read-Host '  Paste the API key' -AsSecureString
    $script:apiKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)).Trim()
    if ($script:apiKey -notmatch '^[0-9a-fA-F]{32}$') { Result 'failed' 'that does not look like a Jellyfin API key (32 hex characters)' }
    try { Invoke-Jellyfin 'GET' '/System/Info' $null | Out-Null } catch { Result 'failed' 'Jellyfin refused that API key' }
    Set-JellyfinSetting $cfg 'apiKey' $script:apiKey
    Save-Config $cfg
    Ok 'Key checked and saved in jarvis-config.json'
} else {
    Ok 'Saved key works'
}

# --- 4. Libraries -------------------------------------------------------------------------------
Step 'Libraries'
# PowerShell 5.1 hands back an empty JSON list as one empty item, so drop empties.
$libraries = @(Invoke-Jellyfin 'GET' '/Library/VirtualFolders' $null | Where-Object { $_ })
$known = @($libraries | ForEach-Object { @($_.Locations) } | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\').ToLower() })
$names = @{ movies = 'Movies'; tvshows = 'TV Shows' }
foreach ($kind in @('movies', 'tvshows')) {
    $paths = @($folders | Where-Object { $_.Kind -eq $kind -and (Test-Path -LiteralPath $_.Path) } | ForEach-Object { $_.Path })
    $missing = @($paths | Where-Object { $known -notcontains $_.TrimEnd('\').ToLower() })
    if (-not $paths) { continue }
    if (-not $missing) { Ok "$($names[$kind]): already added"; continue }
    $existing = $libraries | Where-Object { $_.CollectionType -eq $kind } | Select-Object -First 1
    if ($existing) {
        foreach ($p in $missing) {
            Invoke-Jellyfin 'POST' '/Library/VirtualFolders/Paths?refreshLibrary=false' @{ Name = $existing.Name; PathInfo = @{ Path = $p } } | Out-Null
        }
        Ok "$($existing.Name): added $($missing -join ', ')"
    } else {
        $query = "name=$([uri]::EscapeDataString($names[$kind]))&collectionType=$kind&refreshLibrary=false"
        foreach ($p in $missing) { $query += "&paths=$([uri]::EscapeDataString($p))" }
        Invoke-Jellyfin 'POST' "/Library/VirtualFolders?$query" @{ LibraryOptions = @{} } | Out-Null
        Ok "$($names[$kind]): $($missing -join ', ')"
    }
}

# --- 5. Network ---------------------------------------------------------------------------------
Step 'Listening on this PC only'
$net = Invoke-Jellyfin 'GET' '/System/Configuration/network' $null
$changed = $false
foreach ($pair in @(@('LocalNetworkAddresses', @('127.0.0.1')), @('KnownProxies', @('127.0.0.1')))) {
    $name = $pair[0]; $want = [string[]]$pair[1]
    if (-not $net.PSObject.Properties[$name]) { Warn "This Jellyfin has no $name setting; left as it is"; continue }
    if ((@($net.$name) -join ',') -ne ($want -join ',')) { $net.$name = $want; $changed = $true }
}
if ($changed) {
    Invoke-Jellyfin 'POST' '/System/Configuration/network' $net | Out-Null
    Restart-Service $ServiceName
    if (-not (Wait-Jellyfin)) { Result 'failed' 'Jellyfin did not come back after the network change' }
    Ok 'Set, and Jellyfin restarted'
} else {
    Ok 'Already set'
}

# After any restart above: a restart cancels a scan that is running.
Invoke-Jellyfin 'POST' '/Library/Refresh' $null | Out-Null
Ok 'Library scan started (it runs in the background)'

Step 'Publishing on the tailnet'
$serveOut = Invoke-Native { & $TailscaleExe serve --bg "--https=$HttpsPort" $LocalUrl 2>&1 } | Out-String
if ($LASTEXITCODE -ne 0) { Warn $serveOut.Trim(); Result 'failed' 'Tailscale Serve refused the HTTPS port' }
Invoke-Native { & $TailscaleExe serve --bg "--http=$HttpPort" $LocalUrl 2>&1 } | Out-Null
if ($LASTEXITCODE -ne 0) { Result 'failed' 'Tailscale Serve refused the HTTP port' }
$publicUrl = "https://${dnsName}:$HttpsPort"
$cfg = Read-JarvisConfig
Set-JellyfinSetting $cfg 'publicUrl' $publicUrl
Save-Config $cfg
try {
    $remote = Invoke-RestMethod -Uri "$publicUrl/System/Info/Public" -TimeoutSec 20
    Ok "$publicUrl answers (Jellyfin $($remote.Version))"
} catch {
    Result 'failed' "Jellyfin does not answer on $publicUrl"
}
# Folders given by hand do not say whether they hold movies or shows.
$todo = if ($MediaFolder) { ' Add a library for the folders you gave in Jellyfin (Dashboard > Libraries): this script could not tell movies from shows.' } else { '' }
Result 'ok' "Jellyfin at $publicUrl and http://jarvis:$HttpPort (go/jellyfin). Restart Jarvis to pick up the key.$todo"
