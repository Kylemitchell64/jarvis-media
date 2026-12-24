# Choose which programs Jarvis Media starts and keeps running: your torrent
# client, your media server, and anything else. Jarvis then starts them at
# login (through its one login task), every few minutes, and whenever the site
# or TV app is opened.
#
#   .\configure-stack.ps1                                   # asks
#   .\configure-stack.ps1 -TorrentClient qbittorrent -MediaServer plex
#   .\configure-stack.ps1 -TorrentClient none -MediaServer jellyfin -Extra 'C:\ProgramData\Sonarr\bin\Sonarr.exe'
#
# The default stack (qBittorrent + Plex) lives in stack.example.json, in git.
# Choosing anything else writes stack.json next to it (not in git), which wins.
# An install with a jarvis-config.json keeps the stack in there instead.
#
# Programs added with -Extra before stay unless -Extra is given again (-Extra @()
# removes them). The search helpers and the WARP tunnel stay as they are: Setup adds and removes
# those (extras in jarvis-config.json).
#
# Ends with one RESULT line. Roll back: run it again with the previous choices,
# which it prints first.
param(
    [ValidateSet('qbittorrent', 'transmission', 'deluge', 'none', '')]
    [string]$TorrentClient = '',
    [ValidateSet('plex', 'jellyfin', 'emby', 'none', '')]
    [string]$MediaServer = '',
    [string[]]$Extra = @(),
    [switch]$NoRestart
)
. "$PSScriptRoot\common.ps1"

$node = Get-NodeExe
if (-not $node) { Exit-WithResult 'failed' 'Node.js not found; run Setup.cmd' }
$config = Read-JarvisConfig
if (-not $config -and (Test-Path $ConfigFile)) {
    Exit-WithResult 'failed' "$ConfigFile is not valid JSON; fix it first. Nothing changed."
}
$localFile = Join-Path $ProjectDir 'stack.json'
$HelperPresets = 'jackett', 'flaresolverr', 'warp'

# The presets (install paths, process names) are defined once, in src\stack.js.
Push-Location $ProjectDir
$presets = & $node -e "console.log(JSON.stringify(require('./src/stack').PRESETS))" | ConvertFrom-Json
Pop-Location

function Expand([string]$p) { [Environment]::ExpandEnvironmentVariables($p) }
function Installed([string]$key) { Test-Path (Expand $presets.$key.exe) }

# The stack entries as saved now, from the same place the server reads them.
function Get-SavedServices {
    if ($config -and $config.stack -and $null -ne $config.stack.services) { return @($config.stack.services) }
    foreach ($file in $localFile, (Join-Path $ProjectDir 'stack.example.json')) {
        if (Test-Path $file) {
            try { return @(([IO.File]::ReadAllText($file) | ConvertFrom-Json).services) } catch { return @() }
        }
    }
    return @()
}
function Format-Services($list) {
    $names = @($list | ForEach-Object { if ($_.preset) { $_.preset } else { "$($_.name) ($($_.exe))" } })
    if ($names.Count) { $names -join ', ' } else { 'nothing' }
}

function Choose([string]$title, [string[]]$keys) {
    Write-Host "`n  $title" -ForegroundColor Cyan
    for ($i = 0; $i -lt $keys.Count; $i++) {
        $k = $keys[$i]
        $label = if ($k -eq 'none') { 'None' } elseif ($k -eq 'other') { 'Other (give the path to its .exe)' } else { $presets.$k.name }
        $found = if ($k -notin 'none', 'other' -and (Installed $k)) { '  (installed)' } else { '' }
        $default = if ($i -eq 0) { '  [default]' } else { '' }
        Write-Host ("    {0}. {1}{2}{3}" -f ($i + 1), $label, $found, $default)
    }
    while ($true) {
        $answer = Read-Host "  Pick 1-$($keys.Count)"
        if (-not $answer) { return $keys[0] }
        $n = 0
        if ([int]::TryParse($answer, [ref]$n) -and $n -ge 1 -and $n -le $keys.Count) { return $keys[$n - 1] }
    }
}

function CustomEntry([string]$exe, [string]$role) {
    $exe = $exe.Trim('"')
    if (-not (Test-Path $exe)) { Write-Host "  [!!] $exe does not exist yet; adding it anyway" -ForegroundColor Yellow }
    $name = [IO.Path]::GetFileNameWithoutExtension($exe)
    return [ordered]@{ name = $name; role = $role; exe = $exe; process = [IO.Path]::GetFileName($exe) }
}

$saved = @(Get-SavedServices)
Write-Host "  Now: $(Format-Services $saved)"

# A saved entry with the same program may have a path or name of its own: that stays.
function Get-PresetEntry([string]$preset) {
    $known = $saved | Where-Object { $_.preset -eq $preset } | Select-Object -First 1
    if ($known) { return $known }
    return [ordered]@{ preset = $preset }
}

$interactive = -not $TorrentClient -and -not $MediaServer -and -not $Extra.Count
$services = New-Object System.Collections.ArrayList

if (-not $TorrentClient) { $TorrentClient = Choose 'Torrent client' @('qbittorrent', 'transmission', 'deluge', 'other', 'none') }
if ($TorrentClient -eq 'other') {
    [void]$services.Add((CustomEntry (Read-Host '  Path to the torrent client .exe') 'torrent'))
} elseif ($TorrentClient -ne 'none') {
    [void]$services.Add((Get-PresetEntry $TorrentClient))
}

if (-not $MediaServer) { $MediaServer = Choose 'Media server' @('plex', 'jellyfin', 'emby', 'other', 'none') }
if ($MediaServer -eq 'other') {
    [void]$services.Add((CustomEntry (Read-Host '  Path to the media server .exe') 'media'))
} elseif ($MediaServer -ne 'none') {
    [void]$services.Add((Get-PresetEntry $MediaServer))
}

foreach ($e in $Extra) { [void]$services.Add((CustomEntry $e 'other')) }
if (-not $interactive -and -not $PSBoundParameters.ContainsKey('Extra')) {
    foreach ($other in @($saved | Where-Object { -not $_.preset -and $_.role -notin 'torrent', 'media' })) { [void]$services.Add($other) }
}
if ($interactive) {
    Write-Host "`n  Anything else to keep running (Sonarr, Radarr, a VPN app...)?" -ForegroundColor Cyan
    while ($true) {
        $exe = Read-Host '  Path to its .exe (Enter to finish)'
        if (-not $exe) { break }
        [void]$services.Add((CustomEntry $exe 'other'))
    }
}

foreach ($helper in @($saved | Where-Object { $_.preset -in $HelperPresets })) { [void]$services.Add($helper) }

if ((ConvertTo-Json @($services) -Depth 8 -Compress) -ceq (ConvertTo-Json $saved -Depth 8 -Compress)) {
    Exit-WithResult 'ok' "already configured ($(Format-Services $saved)), nothing changed"
}

$isDefault = $services.Count -eq 2 -and $services[0].preset -eq 'qbittorrent' -and $services[1].preset -eq 'plex'
if ($config) {
    # The install's jarvis-config.json holds the stack (one file for everything).
    $stackValue = [pscustomobject]@{ services = @($services) }
    if ($config.PSObject.Properties['stack']) { $config.stack = $stackValue } else { $config | Add-Member -NotePropertyName stack -NotePropertyValue $stackValue }
    [IO.File]::WriteAllText($ConfigFile, ($config | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding $false))
    if (Test-Path $localFile) { Remove-Item $localFile }
    Write-Host "`n  [OK] Saved the stack in $ConfigFile" -ForegroundColor Green
    Write-Host "       Running Setup.cmd again also updates the backup copy (Videos\JARVIS-MEDIA by default)." -ForegroundColor Yellow
} elseif ($isDefault) {
    if (Test-Path $localFile) { Remove-Item $localFile }
    Write-Host "`n  [OK] Using the default stack from stack.example.json (qBittorrent + Plex)" -ForegroundColor Green
} else {
    $json = [ordered]@{ services = @($services) } | ConvertTo-Json -Depth 5
    # UTF-8 without a BOM (Windows PowerShell's -Encoding utf8 adds one).
    [IO.File]::WriteAllText($localFile, $json + "`n", (New-Object Text.UTF8Encoding $false))
    Write-Host "`n  [OK] Wrote $localFile" -ForegroundColor Green
}

# Read it back the way the server does.
Push-Location $ProjectDir
$loaded = & $node -e "const s = require('./src/stack').loadStackConfig(process.cwd()); console.log(JSON.stringify({ count: s.services.length, error: s.error || '' }))" | ConvertFrom-Json
Pop-Location
if (-not $loaded -or $loaded.error -or $loaded.count -ne $services.Count) {
    Exit-WithResult 'failed' "the saved stack did not read back as written. $($loaded.error)"
}

foreach ($s in $services) {
    $label = if ($s.preset) { $presets.($s.preset).name } else { $s.name }
    $exe = if ($s.preset) { Expand $presets.($s.preset).exe } else { $s.exe }
    $state = if (Test-Path $exe) { 'found' } else { 'NOT FOUND - install it or fix the path in stack.json' }
    Write-Host "       $label : $state"
}
if ($TorrentClient -ne 'qbittorrent') { Write-Host "  [!!] Find Downloads talks to qBittorrent only; other clients are started and kept running, nothing more." -ForegroundColor Yellow }
if ($MediaServer -ne 'plex') { Write-Host "  [!!] The Library tab and Plex rows read Plex only; other servers are started and kept running, nothing more." -ForegroundColor Yellow }

if (-not $NoRestart -and (Test-JarvisRunning)) {
    Write-Host "`n  Restarting Jarvis Media so it picks up the change..."
    # Its own RESULT line would be a second one here.
    & "$PSScriptRoot\restart.ps1" 6>$null
    if ($LASTEXITCODE -ne 0) { Exit-WithResult 'failed' 'the stack is saved, but Jarvis has not come back up yet; see logs\jarvis.log' }
    Exit-WithResult 'ok' "stack is now $(Format-Services $services), and Jarvis restarted"
}
Exit-WithResult 'ok' "stack is now $(Format-Services $services), used from the next start of Jarvis"
