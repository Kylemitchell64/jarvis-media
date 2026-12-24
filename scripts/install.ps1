# Jarvis Media: one-step setup for a Windows media PC.
#
# Run Setup.cmd (double-click) rather than this file. It:
#   1. finds your jarvis-config.json (in the install folder, next to Setup.cmd,
#      or in Videos\JARVIS-MEDIA), migrates an old .env, or starts a new one
#   2. installs what is missing with winget: Node.js, Python, your torrent
#      client and media server (it asks first)
#   3. asks only for what it cannot work out (TMDB key, optional PIN), and the
#      optional choices: seeding, extra search sites, WARP (each asked once, then
#      kept in the config)
#   4. configures qBittorrent (Web UI, folders, search sources)
#   5. installs Jarvis, registers the one login task, and starts everything
#   6. saves the config (plus a backup in Videos\JARVIS-MEDIA) and opens a
#      page with the link for your phone and the TV setup guide
#
# Safe to run again at any time: it keeps your settings, only changes what is
# missing or different, says what that is, and reads it back. Jarvis restarts
# only when something it uses changed.
#
# Ends with one RESULT line. Roll back: the config from before is in
# backups\pre-setup in the install folder (Setup.cmd -Config <that file> uses it
# again), and qBittorrent's settings are in the qBittorrent.ini.bak-<time> file it
# names, to copy back while qBittorrent is closed.
#
#   Setup.cmd                                 # normal
#   Setup.cmd -Config D:\jarvis-config.json   # restore from a saved config
#   Setup.cmd -InstallDir D:\JarvisMedia      # install somewhere else
#   Setup.cmd -Unattended                     # no questions: needs a config with tmdbApiKey;
#                                             # downloads.stopSeedingWhenDone, extras.moreSearchSites
#                                             # and extras.warp in it decide the optional parts
param(
    [string]$Config = '',
    [string]$InstallDir = (Join-Path $env:USERPROFILE 'JarvisMedia'),
    # Answer every question with its default and skip waiting for Plex sign-in.
    [switch]$Unattended
)

$ErrorActionPreference = 'Stop'
# Anything unexpected still ends with the RESULT line.
trap {
    Write-Host "RESULT: failed - $($_.Exception.Message)"
    exit 1
}
. "$PSScriptRoot\common.ps1"
$SourceDir = Split-Path -Parent $PSScriptRoot
# The backup sits next to the media (e.g. Videos\JARVIS-MEDIA beside Movies and TV Shows),
# so a PC rebuilt around the same drive finds it. "backupFolder" in the config moves it.
$BackupDir = Join-Path $env:USERPROFILE 'Videos\JARVIS-MEDIA'
$OldBackupDir = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Jarvis Media'

function Say([string]$text, [string]$color = 'Gray') { Write-Host "  $text" -ForegroundColor $color }
function Ok([string]$text) { Say "[OK] $text" 'Green' }
function Warn([string]$text) { Say "[!!] $text" 'Yellow' }
function Step([string]$text) { Write-Host "`n  $text" -ForegroundColor Cyan }
function Ask-YesNo([string]$question, [bool]$default = $true) {
    if ($Unattended) { return $default }
    $hint = if ($default) { '[Y/n]' } else { '[y/N]' }
    $answer = Read-Host "  $question $hint"
    if (-not $answer) { return $default }
    return $answer -match '^(y|yes)$'
}
function Refresh-Path {
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Install-WithWinget([string]$id, [string]$label) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Warn "winget is not available, so $label can't be installed automatically. Install it yourself, then run Setup again."
        return $false
    }
    Say "Installing $label (Windows may ask for permission)..."
    winget install --id $id --exact --silent --accept-package-agreements --accept-source-agreements | Out-Host
    Refresh-Path
    return $LASTEXITCODE -eq 0
}
function New-Secret([int]$bytes = 18) {
    # Letters and digits only. Twice the bytes needed, so stripping + / = can never leave it too short
    # (it used to, now and then, and Setup stopped with a Substring error).
    $length = [Math]::Min(24, [int][Math]::Floor($bytes * 4 / 3))
    $buf = New-Object byte[] ($bytes * 2)
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buf)
    return ([Convert]::ToBase64String($buf) -replace '[+/=]', '').Substring(0, $length)
}
# What was changed, and what is left for the owner; both go in the RESULT line.
$changed = New-Object System.Collections.Generic.List[string]
$attention = New-Object System.Collections.Generic.List[string]
function Need([string]$text) { Warn $text; $attention.Add($text) }

function Read-Json([string]$path) {
    # ReadAllText reads UTF-8; Get-Content would garble accents in a path.
    try { return [IO.File]::ReadAllText($path) | ConvertFrom-Json }
    catch { throw "$path is not valid JSON; fix it first. Nothing changed." }
}
function Format-Json($object) { ConvertTo-Json $object -Depth 8 -Compress }
# The config holds secrets: only this Windows user (and the system) may read a copy.
function Protect-File([string]$path) {
    icacls $path /inheritance:r /grant:r "$($env:USERNAME):(F)" "SYSTEM:(F)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "could not limit who can read $path" }
}
# Writes the config only when its content differs, and reads it back.
function Save-Config($object, [string]$path) {
    $wanted = Format-Json $object
    $same = $false
    if (Test-Path -LiteralPath $path) { try { $same = (Format-Json (Read-Json $path)) -ceq $wanted } catch { } }
    if (-not $same) {
        New-Item -ItemType Directory -Force (Split-Path $path) | Out-Null
        [IO.File]::WriteAllText($path, ($object | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding $false))
        if ((Format-Json (Read-Json $path)) -cne $wanted) { throw "$path did not read back as written" }
    }
    Protect-File $path
    return (-not $same)
}
# The config as "downloads.folder" = value pairs, to show what a run changes.
function Get-Settings($node, [string]$prefix = '') {
    $flat = @{}
    if ($null -eq $node) { return $flat }
    foreach ($prop in $node.PSObject.Properties) {
        $name = "$prefix$($prop.Name)"
        if ($prop.Value -is [pscustomobject]) {
            $inner = Get-Settings $prop.Value "$name."
            foreach ($key in $inner.Keys) { $flat[$key] = $inner[$key] }
        } else { $flat[$name] = ConvertTo-Json @($prop.Value) -Depth 8 -Compress }
    }
    return $flat
}
function Format-Setting([string]$name, $value) {
    if ($null -eq $value -or $value -in '[]', '[""]', '[null]') { return '(empty)' }
    # Never print a secret, only whether there is one.
    if ($name -match 'key|pin$|password|token|topic|secret') { return '(set)' }
    return $value.Substring(1, $value.Length - 2)
}
function Show-ConfigChanges($before, $after) {
    $old = Get-Settings $before
    $new = Get-Settings $after
    foreach ($name in @(@($old.Keys) + @($new.Keys) | Sort-Object -Unique)) {
        if ($old[$name] -ceq $new[$name]) { continue }
        Say "change   $name : $(Format-Setting $name $old[$name]) -> $(Format-Setting $name $new[$name])"
    }
}

Write-Host "`n  Jarvis Media setup" -ForegroundColor Magenta
Write-Host "  ==================" -ForegroundColor Magenta

# --- 1. Settings --------------------------------------------------------------
Step 'Settings'
if ($Config -and -not (Test-Path -LiteralPath $Config -PathType Leaf)) { throw "there is no config file $Config. Nothing changed." }
$example = Read-Json (Join-Path $SourceDir 'jarvis-config.example.json')
# The installed config comes before one next to Setup.cmd: that may be the old file this PC was
# first set up from, and would undo every setting changed since. -Config puts a file above both.
# @() keeps it a list: with one match PowerShell returns a bare string, and [0] would be its first letter.
$candidates = @(@($Config, (Join-Path $InstallDir 'jarvis-config.json'), (Join-Path $SourceDir 'jarvis-config.json'), (Join-Path $BackupDir 'jarvis-config.json'), (Join-Path $OldBackupDir 'jarvis-config.json')) |
    Where-Object { $_ -and (Test-Path $_) })
$cfg = $null
# Fill anything a saved config lacks (older version, trimmed by hand) from the template.
function Merge-Defaults($target, $defaults) {
    foreach ($prop in $defaults.PSObject.Properties) {
        if ($prop.Name -eq '_about') { continue }
        $have = $target.PSObject.Properties[$prop.Name]
        if (-not $have) { $target | Add-Member -NotePropertyName $prop.Name -NotePropertyValue $prop.Value }
        elseif ($prop.Value -is [pscustomobject] -and $have.Value -is [pscustomobject] -and $prop.Name -ne 'stack') { Merge-Defaults $have.Value $prop.Value }
    }
}
# Choices the saved config already has are not asked again (checked before the template fills gaps).
$known = @{ seeding = $false; searchSites = $false; warp = $false }
if ($candidates) {
    $cfg = Read-Json $candidates[0]
    $known.seeding = [bool]($cfg.downloads -and $cfg.downloads.PSObject.Properties['stopSeedingWhenDone'])
    $known.searchSites = [bool]($cfg.extras -and $cfg.extras.PSObject.Properties['moreSearchSites'])
    $known.warp = [bool]($cfg.extras -and $cfg.extras.PSObject.Properties['warp'])
    Merge-Defaults $cfg $example
    Ok "Using your config file: $($candidates[0])"
} else {
    $cfg = $example
    $cfg.PSObject.Properties.Remove('_about')
    # Coming from an older install? Bring its .env (and stack.json) along.
    $oldEnv = @((Join-Path $InstallDir '.env'), (Join-Path $SourceDir '.env')) | Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($oldEnv) {
        $vals = @{}
        foreach ($line in Get-Content $oldEnv) {
            $setting = ConvertFrom-EnvLine $line
            if ($setting) { $vals[$setting.Name] = $setting.Value }
        }
        if ($vals.TMDB_API_KEY -and $vals.TMDB_API_KEY -ne 'your_tmdb_api_key_here') { $cfg.tmdbApiKey = $vals.TMDB_API_KEY }
        if ($vals.DELETE_PIN) { $cfg.deletePin = $vals.DELETE_PIN }
        if ($vals.PORT) { $cfg.port = [int]$vals.PORT }
        if ($vals.QBT_HOST) { $cfg.qbittorrent.host = $vals.QBT_HOST }
        if ($vals.QBT_PORT) { $cfg.qbittorrent.port = [int]$vals.QBT_PORT }
        if ($vals.PLEX_HOST) { $cfg.plex.host = $vals.PLEX_HOST }
        if ($vals.PLEX_PORT) { $cfg.plex.port = [int]$vals.PLEX_PORT }
        if ($vals.PLEX_TOKEN) { $cfg.plex.token = $vals.PLEX_TOKEN }
        if ($vals.MEDIA_DRIVE) { $cfg.disk.mediaDrive = $vals.MEDIA_DRIVE }
        if ($vals.LOW_DISK_GB) { $cfg.disk.lowDiskGB = [int]$vals.LOW_DISK_GB }
        if ($vals.SEED_REMOVE_MINUTES) { $cfg.downloads.seedRemoveMinutes = [int]$vals.SEED_REMOVE_MINUTES }
        # Left out, a site that only the tailnet could open would be open to the whole home network.
        $list = { param($text) @($text -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }
        if ($vals.ACCESS_MODE) { $cfg.access.mode = $vals.ACCESS_MODE }
        if ($vals.ACCESS_OWNERS) { $cfg.access.owners = @(& $list $vals.ACCESS_OWNERS) }
        if ($vals.ACCESS_MEMBERS) { $cfg.access.members = if ($vals.ACCESS_MEMBERS -eq '*') { '*' } else { @(& $list $vals.ACCESS_MEMBERS) } }
        elseif ($vals.ACCESS_MODE) { $cfg.access.members = @() } # what the server took a missing one for; the template says everyone
        if ($vals.PUBLIC_URL) { $cfg.access.publicUrl = $vals.PUBLIC_URL }
        if ($vals.ALLOWED_HOSTS) { $cfg.allowedHosts = @(& $list $vals.ALLOWED_HOSTS) }
        $oldStack = Join-Path (Split-Path $oldEnv) 'stack.json'
        if (Test-Path $oldStack) { $cfg.stack = Read-Json $oldStack }
        Ok "Brought your settings over from $oldEnv"
    } else {
        Say 'No config file found, so this is a new setup. A few questions follow.'
    }
}
foreach ($entry in @{ 'port' = $cfg.port; 'qbittorrent.port' = $cfg.qbittorrent.port }.GetEnumerator()) {
    $number = 0
    if (-not [int]::TryParse("$($entry.Value)", [ref]$number) -or $number -lt 1 -or $number -gt 65535) {
        throw "$($entry.Key) in the config must be a number from 1 to 65535, not '$($entry.Value)'. Nothing changed."
    }
}

# --- 2. Install folder ----------------------------------------------------------
Step 'Jarvis Media files'
$src = (Resolve-Path $SourceDir).Path.TrimEnd('\')
$dst = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
if ($src -ne $dst) {
    New-Item -ItemType Directory -Force $dst | Out-Null
    # Copy everything (including .git, so updates work) except installed packages and local state.
    robocopy $src $dst /E /NFL /NDL /NJH /NJS /NP /XD node_modules data logs tv cache backups /XF jarvis-config.json .env | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Copying the files to $dst failed (robocopy $LASTEXITCODE)" }
    # Bit 1 means files were copied; without it everything was already the same.
    if ($LASTEXITCODE -band 1) { $changed.Add('files'); Ok "Installed to $dst" } else { Ok "The files in $dst are already these" }
} else {
    Ok "Running from the install folder $dst"
}
Set-Location $dst
# Again, so its paths point at the install folder.
. "$dst\scripts\common.ps1"

# --- 3. Programs ----------------------------------------------------------------
Step 'Programs'
if (-not (Get-NodeExe)) {
    if (-not (Install-WithWinget 'OpenJS.NodeJS.LTS' 'Node.js')) { throw 'Node.js is required. Install it from https://nodejs.org and run Setup again.' }
    $changed.Add('Node.js')
}
Ok "Node.js: $(Get-NodeExe)"

# This window may have been opened before an earlier run installed it.
Refresh-Path
$python = Get-Command python -ErrorAction SilentlyContinue | Where-Object { $_.Source -notmatch 'WindowsApps' } | Select-Object -First 1
if (-not $python) {
    Say "qBittorrent's search needs Python."
    if (Ask-YesNo 'Install Python now?') { if (Install-WithWinget 'Python.Python.3.12' 'Python') { $changed.Add('Python') } }
    $python = Get-Command python -ErrorAction SilentlyContinue | Where-Object { $_.Source -notmatch 'WindowsApps' } | Select-Object -First 1
}
if ($python) { Ok "Python: $($python.Source)" } else { Need 'no Python: Find Downloads will not work until it is installed' }

$stackPresets = @($cfg.stack.services | ForEach-Object { $_.preset }) | Where-Object { $_ }
$apps = @{
    qbittorrent  = @{ label = 'qBittorrent'; winget = 'qBittorrent.qBittorrent'; exe = "$env:ProgramFiles\qBittorrent\qbittorrent.exe" }
    transmission = @{ label = 'Transmission'; winget = 'Transmission.Transmission'; exe = "$env:ProgramFiles\Transmission\transmission-qt.exe" }
    plex         = @{ label = 'Plex Media Server'; winget = 'Plex.PlexMediaServer'; exe = "$env:ProgramFiles\Plex\Plex Media Server\Plex Media Server.exe" }
    jellyfin     = @{ label = 'Jellyfin'; winget = 'Jellyfin.Server'; exe = "$env:ProgramFiles\Jellyfin\Server\jellyfin.exe" }
}
$newPlex = $false
foreach ($preset in $stackPresets) {
    $app = $apps[$preset]
    if (-not $app) { continue }
    if (Test-Path $app.exe) { Ok "$($app.label) is installed"; continue }
    Say "$($app.label) isn't installed."
    if (Ask-YesNo "Install $($app.label) now?") {
        if (Install-WithWinget $app.winget $app.label) {
            $changed.Add($app.label)
            if ($preset -eq 'plex') { $newPlex = $true }
        } else { Need "$($app.label) was not installed" }
    } else {
        Warn "Skipped $($app.label). Run scripts\configure-stack.ps1 to choose a different program."
    }
}
$plexExe = $apps.plex.exe
if ($stackPresets -contains 'plex' -and (Test-Path $plexExe) -and -not (Get-Process 'Plex Media Server' -ErrorAction SilentlyContinue)) {
    # A silent install doesn't always start the server, and the sign-in page needs it running.
    Start-Process $plexExe
    foreach ($i in 1..40) { Start-Sleep -Milliseconds 750; if (Get-NetTCPConnection -LocalPort 32400 -State Listen -ErrorAction SilentlyContinue) { break } }
}
if ($newPlex -and $Unattended) {
    Need 'sign in to Plex at http://localhost:32400/web and add your Movies and TV folders'
} elseif ($newPlex) {
    Say 'Plex needs you to sign in and add your Movies and TV folders once:' 'White'
    Say '  1. A browser opens at Plex. Sign in or create a free account.' 'White'
    Say '  2. Name the server, then add a Movies library and a TV Shows library.' 'White'
    Start-Process "http://localhost:32400/web"
    Read-Host '  Press Enter here when that is done'
}

# --- 4. Questions -----------------------------------------------------------------
Step 'Your details'
if (-not $cfg.tmdbApiKey -and $Unattended) { throw 'No TMDB key: -Unattended needs a jarvis-config.json with "tmdbApiKey" set.' }
if (-not $cfg.tmdbApiKey) {
    Say 'Jarvis needs a free TMDB key for movie and TV information.'
    Say 'Create an account, then copy the "API Key" (v3) from the page that opens.'
    Start-Process 'https://www.themoviedb.org/settings/api'
    while (-not $cfg.tmdbApiKey) { $cfg.tmdbApiKey = (Read-Host '  Paste your TMDB API key').Trim() }
}
# Catch a mistyped key now rather than as an empty site later.
function Test-TmdbKey([string]$key) {
    try { Invoke-RestMethod "https://api.themoviedb.org/3/configuration?api_key=$([uri]::EscapeDataString($key))" -TimeoutSec 15 | Out-Null; return 'ok' }
    catch {
        $code = 0; if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
        if ($code -eq 401) { return 'rejected' } else { return 'unreachable' }
    }
}
$keyState = Test-TmdbKey $cfg.tmdbApiKey
while ($keyState -eq 'rejected' -and -not $Unattended) {
    Warn 'TMDB says that key is wrong. Copy the "API Key" (not the long "Read Access Token").'
    $cfg.tmdbApiKey = (Read-Host '  Paste your TMDB API key').Trim()
    $keyState = Test-TmdbKey $cfg.tmdbApiKey
}
if ($keyState -eq 'ok') { Ok 'TMDB key works' }
elseif ($keyState -eq 'rejected') { Need 'TMDB rejected the key; fix tmdbApiKey in jarvis-config.json' }
else { Warn "Couldn't reach TMDB to check the key; it's saved and will be used anyway" }
if (-not $cfg.deletePin -and -not $Unattended -and (Ask-YesNo 'Allow deleting movies from Jarvis (asks for a PIN each time)?')) {
    do { $cfg.deletePin = (Read-Host '  Choose a PIN (4 or more characters)').Trim() } while ($cfg.deletePin.Length -lt 4)
}
if ($cfg.deletePin) { Ok 'Delete PIN set' } else { Say 'Deleting is off (add "deletePin" to the config later to turn it on).' }
# Notifications now live in the site itself (the bell); older configs may still name an ntfy topic.
if ($cfg.PSObject.Properties['ntfyTopic']) { $cfg.PSObject.Properties.Remove('ntfyTopic') }
if (-not $known.seeding) {
    Say 'When a download finishes, Jarvis can stop sharing it right away (more private),'
    Say "or keep sharing it for $($cfg.downloads.seedRemoveMinutes) minutes first. You can change this later on the Downloads tab."
    $cfg.downloads.stopSeedingWhenDone = Ask-YesNo 'Stop sharing each download as soon as it finishes?' $true
}
if ($cfg.downloads.stopSeedingWhenDone) { Ok 'Finished downloads stop sharing right away' } else { Ok "Finished downloads are shared for $($cfg.downloads.seedRemoveMinutes) minutes" }
if (-not $known.searchSites) {
    Say 'Optional: search the sites you list in your search sources folder (docs\SOURCES.md). This adds two open-source'
    Say 'helpers, Jackett and FlareSolverr (about 420 MB, checked and virus-scanned before they run).'
    # Unattended installs add them only when the config asks for them.
    $cfg.extras.moreSearchSites = Ask-YesNo 'Add the extra search sites?' (-not $Unattended)
}
if (-not $known.warp) {
    Say 'Optional: send downloads and searches through Cloudflare WARP, a free VPN, so your internet'
    Say 'provider and other downloaders see Cloudflare instead of you. Plex and the rest of the PC are not affected.'
    Say 'This registers a free WARP device and accepts Cloudflare''s terms: https://www.cloudflare.com/application/terms/' 'White'
    $cfg.extras.warp = Ask-YesNo 'Use WARP for downloads and searches?' $false
}
# The extras run as stack programs, which Jarvis starts and keeps running.
function Set-StackPreset([string]$name, [bool]$on) {
    $list = @($cfg.stack.services)
    # Already right: leave the entry where it is, with any options it has.
    if ($on -eq [bool]@($list | Where-Object { $_.preset -eq $name }).Count) { return }
    if ($on) { $list += [pscustomobject]@{ preset = $name } } else { $list = @($list | Where-Object { $_.preset -ne $name }) }
    $cfg.stack.services = $list
}
Set-StackPreset 'warp' ([bool]$cfg.extras.warp)
Set-StackPreset 'flaresolverr' ([bool]$cfg.extras.moreSearchSites)
Set-StackPreset 'jackett' ([bool]$cfg.extras.moreSearchSites)

# --- 5. qBittorrent -----------------------------------------------------------------
if ($stackPresets -contains 'qbittorrent' -and (Test-Path $apps.qbittorrent.exe)) {
    Step 'qBittorrent'
    $ini = Join-Path $env:APPDATA 'qBittorrent\qBittorrent.ini'
    New-Item -ItemType Directory -Force (Split-Path $ini) | Out-Null
    $lines = New-Object System.Collections.Generic.List[string]
    function Read-Ini {
        $lines.Clear()
        if (Test-Path $ini) { [IO.File]::ReadAllLines($ini) | ForEach-Object { $lines.Add($_) } }
    }
    Read-Ini

    function Get-Ini([string]$section, [string]$key) {
        $start = $lines.IndexOf("[$section]")
        if ($start -lt 0) { return $null }
        for ($i = $start + 1; $i -lt $lines.Count -and -not $lines[$i].StartsWith('['); $i++) {
            if ($lines[$i].StartsWith("$key=")) { return $lines[$i].Substring($key.Length + 1) }
        }
        return $null
    }
    function Set-Ini([string]$section, [string]$key, [string]$value) {
        $start = $lines.IndexOf("[$section]")
        if ($start -lt 0) { $lines.Add(''); $lines.Add("[$section]"); $lines.Add("$key=$value"); return }
        $end = $lines.Count
        for ($i = $start + 1; $i -lt $lines.Count; $i++) { if ($lines[$i].StartsWith('[')) { $end = $i; break } }
        for ($i = $start + 1; $i -lt $end; $i++) { if ($lines[$i].StartsWith("$key=")) { $lines[$i] = "$key=$value"; return } }
        $lines.Insert($end, "$key=$value")
    }
    $iniPath = { param($p) [Environment]::ExpandEnvironmentVariables($p).Replace('\', '\\') }

    # Keep the folders this PC already downloads to; otherwise use the config's.
    $currentSave = Get-Ini 'BitTorrent' 'Session\DefaultSavePath'
    if ($currentSave -and -not $candidates) { $cfg.downloads.folder = $currentSave.Replace('\\', '\') }
    $saveDir = [Environment]::ExpandEnvironmentVariables($cfg.downloads.folder)
    $tempDir = [Environment]::ExpandEnvironmentVariables($cfg.downloads.incompleteFolder)
    New-Item -ItemType Directory -Force $saveDir, $tempDir | Out-Null

    $webUi = Get-QbtWebUiPrefix $ini
    $wanted = [ordered]@{
        'BitTorrent|Session\DefaultSavePath' = (& $iniPath $saveDir)
        'BitTorrent|Session\TempPath'        = (& $iniPath $tempDir)
        'BitTorrent|Session\TempPathEnabled' = 'true'
        "${webUi}Enabled"          = 'true'
        # Localhost only: with LocalHostAuth off, any wider address would skip the password.
        "${webUi}Address"          = '127.0.0.1'
        "${webUi}Port"             = "$($cfg.qbittorrent.port)"
        "${webUi}UseUPnP"          = 'false'
        "${webUi}LocalHostAuth"    = 'false'
        'Preferences|Search\SearchEnabled'   = 'true'
    }
    # qBittorrent's first-run notice is a pop-up that holds back its Web UI until
    # someone clicks it, so it is shown here and the answer is saved instead.
    if ((Get-Ini 'LegalNotice' 'Accepted') -ne 'true') {
        Say 'qBittorrent notice: qBittorrent is a file-sharing program. While a torrent runs, its data is' 'White'
        Say 'uploaded to others, and you alone are responsible for what you share.' 'White'
        if (Ask-YesNo 'Do you understand and accept this?') { $wanted['LegalNotice|Accepted'] = 'true' }
        else { Warn 'Not accepted: qBittorrent will ask again when it opens, and Find Downloads waits until then.' }
    }
    # The Web UI will not start without a login. Jarvis never needs it (it is
    # allowed in from this PC without one), so a random one is made and kept in
    # the config in case you want to open qBittorrent's Web UI yourself.
    $section, $key = "${webUi}Password_PBKDF2" -split '\|', 2
    if (-not (Get-Ini $section $key)) {
        if (-not $cfg.qbittorrent.webUiPassword) { $cfg.qbittorrent.webUiPassword = New-Secret }
        $salt = New-Object byte[] 16
        [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($salt)
        $kdf = New-Object Security.Cryptography.Rfc2898DeriveBytes($cfg.qbittorrent.webUiPassword, $salt, 100000, [Security.Cryptography.HashAlgorithmName]::SHA512)
        $wanted["${webUi}Username"] = $cfg.qbittorrent.webUiUser
        $wanted["${webUi}Password_PBKDF2"] = '"@ByteArray(' + [Convert]::ToBase64String($salt) + ':' + [Convert]::ToBase64String($kdf.GetBytes(64)) + ')"'
    }
    function Get-IniChanges { @($wanted.Keys | Where-Object { $s, $k = $_ -split '\|', 2; (Get-Ini $s $k) -cne $wanted[$_] }) }
    $changes = @(Get-IniChanges)
    if ($changes.Count) {
        foreach ($key in $changes) {
            $s, $k = $key -split '\|', 2
            if ($k -match 'Password') { Say "change   $k : (empty) -> (set)" } else { Say "change   $k : '$(Get-Ini $s $k)' -> '$($wanted[$key])'" }
        }
        # qBittorrent rewrites its settings file when it exits, so close it first.
        $running = Get-Process qbittorrent -ErrorAction SilentlyContinue
        if ($running) {
            Say 'Closing qBittorrent to update its settings...'
            try { Invoke-WebRequest -Method Post "http://localhost:$($cfg.qbittorrent.port)/api/v2/app/shutdown" -Headers @{ Referer = "http://localhost:$($cfg.qbittorrent.port)" } -UseBasicParsing -TimeoutSec 5 | Out-Null } catch { }
            $running | ForEach-Object { $_.CloseMainWindow() | Out-Null }
            if (@($running | Where-Object { -not $_.WaitForExit(20000) }).Count) { $running | Stop-Process -Force -ErrorAction SilentlyContinue }
            # What it saved on the way out must not be overwritten with the older copy read above.
            Read-Ini
        }
        if (Test-Path $ini) {
            $iniBackup = "$ini.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
            Copy-Item $ini $iniBackup
            Say "backup: $iniBackup"
        }
        foreach ($key in $changes) { $s, $k = $key -split '\|', 2; Set-Ini $s $k $wanted[$key] }
        [IO.File]::WriteAllLines($ini, $lines, (New-Object Text.UTF8Encoding $false))
        Read-Ini
        $wrong = @(Get-IniChanges)
        if ($wrong.Count) { throw "these qBittorrent settings did not read back as written: $($wrong -join ', ')" }
        $changed.Add('qBittorrent settings')
        Ok "qBittorrent configured ($($changes.Count) setting(s) changed; downloads go to $saveDir)"
    } else {
        Ok "qBittorrent already set up (downloads go to $saveDir)"
    }
}

# --- 6. Save the config ---------------------------------------------------------------
Step 'Saving your config'
if ($cfg.backupFolder) { $BackupDir = [Environment]::ExpandEnvironmentVariables($cfg.backupFolder) }
$configPath = Join-Path $dst 'jarvis-config.json'
$installed = $null
if (Test-Path $configPath) { $installed = Read-Json $configPath }
if ($installed -and (Format-Json $installed) -cne (Format-Json $cfg)) {
    $kept = Join-Path $dst "backups\pre-setup\$(Get-Date -Format yyyyMMdd-HHmmss)\jarvis-config.json"
    New-Item -ItemType Directory -Force (Split-Path $kept) | Out-Null
    Copy-Item $configPath $kept
    Protect-File $kept
    Show-ConfigChanges $installed $cfg
    Say "backup: $kept"
}
if (Save-Config $cfg $configPath) { $changed.Add('config'); Ok "Saved $configPath" } else { Ok "$configPath is already right" }
Save-Config $cfg (Join-Path $BackupDir 'jarvis-config.json') | Out-Null
Ok "Backup: $(Join-Path $BackupDir 'jarvis-config.json')"
Say 'Keep that backup: to set up this or another PC again, run Setup.cmd and it is used automatically.' 'White'

# --- 7. Install and start Jarvis ---------------------------------------------------------
Step 'Starting Jarvis Media'
$packagesOk = $false
if ($changed -notcontains 'files' -and (Test-Path 'node_modules')) {
    & npm ls --omit=dev --silent | Out-Null
    $packagesOk = ($LASTEXITCODE -eq 0)
}
if ($packagesOk) { Ok 'Packages are already installed' }
else {
    & npm ci --omit=dev --silent
    # Without touching package-lock.json: a changed file would make update.ps1 refuse to run.
    if ($LASTEXITCODE -ne 0) { & npm install --omit=dev --no-package-lock --silent }
    if ($LASTEXITCODE -ne 0) { throw 'Installing Jarvis packages (npm) failed. Check your internet connection and run Setup again.' }
    $changed.Add('packages')
    Ok 'Packages installed'
}

$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)
$startArgs = "--headless powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$dst\scripts\start.ps1`""
# Either start form is right (at sign-in, or at boot after enable-boot-start.ps1).
function Test-StartTask {
    $task = Get-ScheduledTask -TaskName 'JarvisMedia' -ErrorAction SilentlyContinue
    if (-not $task) { return $false }
    $action = @($task.Actions)[0]
    return ($task.State -ne 'Disabled' -and (Get-JarvisStartMode $task) -ne '' -and $action.Execute -eq 'conhost.exe' -and
        $action.Arguments -eq $startArgs -and $task.Settings.ExecutionTimeLimit -eq 'PT0S')
}
if (-not (Test-StartTask)) {
    $existing = Get-ScheduledTask -TaskName 'JarvisMedia' -ErrorAction SilentlyContinue
    if ($existing -and (Get-JarvisStartMode $existing) -eq 'boot') {
        # Keep the boot form (its trigger and account); only the program path is out of date.
        Set-ScheduledTask -TaskName 'JarvisMedia' -Action (New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $startArgs) | Out-Null
    } else {
        Register-ScheduledTask -TaskName 'JarvisMedia' -Action (New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $startArgs) -Trigger $trigger -Settings $settings -Force | Out-Null
    }
    if (-not (Test-StartTask)) { throw 'the JarvisMedia task did not read back as registered' }
    $changed.Add('start task')
}
# The server watches the disk itself now; remove the old separate watchdog task.
if (Get-ScheduledTask -TaskName 'JarvisMedia-DiskWatchdog' -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName 'JarvisMedia-DiskWatchdog' -Confirm:$false
}
$startMode = Get-JarvisStartMode (Get-ScheduledTask -TaskName 'JarvisMedia' -ErrorAction SilentlyContinue)
Ok "Starts $(if ($startMode -eq 'boot') { 'at startup, before anyone signs in' } else { 'at every sign-in' }) (scheduled task 'JarvisMedia')"

# A restart interrupts whoever is using the site, so only for something the server reads.
$restart = @($changed | Where-Object { $_ -in 'files', 'config', 'packages' }).Count -gt 0
$up = Test-JarvisRunning
if (-not $up) {
    # start.ps1 may be in its pause after a crash; the task would not start a second one.
    New-Item -ItemType File -Force $WakeFile | Out-Null
    Start-ScheduledTask -TaskName 'JarvisMedia'; $changed.Add('started Jarvis')
}
elseif ($restart) {
    # Its own RESULT line would be a second one here, and it gives up sooner than the wait below.
    & "$dst\scripts\restart.ps1" 6>$null
    $up = $false
}
# A slow start has taken about 2 minutes.
$deadline = (Get-Date).AddSeconds(180)
while (-not $up -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 750; $up = Test-JarvisRunning }
if ($up) { Ok "Jarvis Media is running on port $(Get-JarvisPort)" } else { Warn 'Jarvis did not answer yet; see logs\jarvis.log' }

# Search sources need qBittorrent running with its Web UI on.
if ($stackPresets -contains 'qbittorrent' -and (Test-Path $apps.qbittorrent.exe)) {
    if (-not (Get-Process qbittorrent -ErrorAction SilentlyContinue)) { Start-Process $apps.qbittorrent.exe }
    $qbtUp = $false
    foreach ($i in 1..40) {
        Start-Sleep -Milliseconds 750
        if (Get-NetTCPConnection -LocalPort $cfg.qbittorrent.port -State Listen -ErrorAction SilentlyContinue) { $qbtUp = $true; break }
    }
    if ($qbtUp) {
        try { & "$dst\server-tools\install-search-plugins.ps1" | Out-Null; Ok 'Search sources checked' } catch { Need "search sources: $($_.Exception.Message)" }
    } else {
        Need "qBittorrent's Web UI did not start; run server-tools\install-search-plugins.ps1 later"
    }
}

# True when qBittorrent sends its traffic to the proxy install-warp.ps1 sets up.
function Test-WarpProxyLeft([string]$iniFile) {
    if (-not (Test-Path $iniFile)) { return $false }
    $text = [IO.File]::ReadAllText($iniFile)
    return ($text -match '(?m)^Proxy\\Type=SOCKS5\s*$') -and ($text -match '(?m)^Proxy\\IP=127\.0\.0\.1\s*$')
}

# Optional extras (asked above, saved in the config as "extras"). Installed once;
# their scripts update them when run again.
$tools = Join-Path $env:USERPROFILE 'JarvisTools'
if ($cfg.extras.moreSearchSites) {
    if (Test-Path (Join-Path $tools 'Jackett\JackettConsole.exe')) { Ok 'Extra search sites already installed (server-tools\install-search-tools.ps1 updates them)' }
    else {
        Say 'Installing the extra search sites (a few minutes)...'
        try { & "$dst\server-tools\install-search-tools.ps1"; $changed.Add('extra search sites'); Ok 'Extra search sites added' } catch { Need "extra search sites: $($_.Exception.Message). Run server-tools\install-search-tools.ps1 later." }
    }
}
if ($cfg.extras.warp) {
    $warpReady = Test-Path (Join-Path $tools 'warp\sing-box.json')
    Say 'Setting up WARP for downloads and searches...'
    try {
        if ($warpReady) { & "$dst\server-tools\install-warp.ps1" -WireOnly } else { & "$dst\server-tools\install-warp.ps1" }
        Ok 'Downloads and searches go through WARP (the VPN dot in Jarvis shows it)'
    } catch { Need "WARP: $($_.Exception.Message). Run server-tools\install-warp.ps1 later." }
} elseif ((Test-Path (Join-Path $tools 'warp')) -and (Test-WarpProxyLeft (Join-Path $env:APPDATA 'qBittorrent\qBittorrent.ini'))) {
    # Not changed here: it would put the home address in front of every peer.
    Need 'WARP is off, but qBittorrent (and Jackett, if installed) still use its proxy, so nothing downloads. Turn WARP on again, or set the proxy to (None) in qBittorrent under Tools > Options > Connection and in Jackett'
}

# The TV app the TV downloads from this PC (connect.html links to it).
$apk = Join-Path $dst 'tv\jarvis-tv.apk'
# Only a git clone knows where it came from; a "Download ZIP" copy has no .git folder.
if ((Test-Path (Join-Path $dst '.git')) -and (Get-Command git -ErrorAction SilentlyContinue)) {
    if (Get-Command gh -ErrorAction SilentlyContinue) {
        # Keeps the current build unless a newer one downloads completely.
        & "$dst\scripts\get-tv-app.ps1" 6>$null
    } elseif (-not (Test-Path $apk) -and "$(& git -C $dst config --get remote.origin.url)" -match 'github\.com[:/]([^/]+)/([^/.]+)') {
        # A public repository needs no GitHub CLI.
        New-Item -ItemType Directory -Force (Split-Path $apk) | Out-Null
        try {
            Invoke-WebRequest "https://github.com/$($matches[1])/$($matches[2])/releases/download/tv-latest/jarvis-tv.apk" -OutFile "$apk.part" -UseBasicParsing
            Move-Item "$apk.part" $apk -Force
        } catch { Remove-Item "$apk.part" -ErrorAction SilentlyContinue }
    }
}
if (Test-Path $apk) { Ok 'TV app ready to install from the TV' } else { Warn 'TV app not downloaded; run scripts\get-tv-app.ps1 later' }

# --- 8. Done -----------------------------------------------------------------------------
$did = if ($changed.Count) { "changed: $($changed -join ', ')" } else { 'already set up, no settings changed' }
$todo = if ($attention.Count) { ". Still to do: $($attention -join '; ')" } else { '' }
if (-not $up) { Exit-WithResult 'failed' "Jarvis does not answer on port $(Get-JarvisPort); see logs\jarvis.log ($did)$todo" }

$address = Get-JarvisAddress
Write-Host "`n  All set." -ForegroundColor Green
Write-Host "  On your phone, open:  $address" -ForegroundColor White
Say 'A page with that link and the TV setup guide is opening now.'
Start-Process "http://localhost:$(Get-JarvisPort)/connect.html"
Exit-WithResult 'ok' "Jarvis answers at $address; $did$todo"
