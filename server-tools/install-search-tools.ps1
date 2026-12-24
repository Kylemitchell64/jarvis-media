# Installs (or updates) the extra search tools, so Find Downloads can search
# more sites:
#
#   Jackett       https://github.com/Jackett/Jackett            (GPL-2.0)
#                 One program that searches the sites you add to it.
#                 qBittorrent's own official "jackett" search plugin talks to it.
#   FlareSolverr  https://github.com/FlareSolverr/FlareSolverr  (MIT)
#                 Gets Jackett past the "checking your browser" pages some
#                 sites put up.
#
# Safety:
#   - Both are open source and come only from the project's own GitHub
#     releases, built there by the project's public CI from that source.
#   - Only the version pinned in versions.json is installed, so every PC runs
#     the same release and a new one arrives only when the pin is changed.
#   - Each download must match the SHA-256 pinned in versions.json, and is
#     scanned by Windows Defender, before anything is unpacked or run.
#   - Both listen on this PC only (127.0.0.1), never on the home network.
#     Jackett's own self-updater is switched off; to update, change the pin
#     (server-tools\check-tool-versions.ps1 -Update) and run this script again.
#
# Run from a normal PowerShell window (not inside the Claude app, whose
# private copy of AppData qBittorrent can't see), with qBittorrent running:
#   powershell -ExecutionPolicy Bypass -File server-tools\install-search-tools.ps1
param(
    [string]$ToolsDir = "$env:USERPROFILE\JarvisTools",
    [switch]$SkipFlareSolverr,
    # Only (re)do the site setup; download nothing.
    [switch]$SitesOnly
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
New-Item -ItemType Directory -Force $ToolsDir | Out-Null
$logFile = Join-Path $ToolsDir 'install-search-tools.log'
function Write-Step([string]$text, [string]$level = 'OK') {
    $line = '{0} [{1}] {2}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $level, $text
    try { Add-Content -Path $logFile -Value $line -ErrorAction Stop } catch { } # a viewer holding the log open must not stop the install
    $color = @{ OK = 'Green'; WARN = 'Yellow'; FAIL = 'Red'; INFO = 'Gray' }[$level]
    Write-Host "  [$level] $text" -ForegroundColor $color
}

. (Join-Path $PSScriptRoot '..\scripts\common.ps1')
# The sites to add in Jackett: the ids in jackett-sites.json in the search
# sources folder (docs\SOURCES.md). None ship with Jarvis. Each is tested after
# adding and removed again if it doesn't answer.
$siteList = Join-Path (Get-SearchSourcesDir) 'jackett-sites.json'
$Indexers = @()
# (Assigned first: Windows PowerShell 5.1 hands a JSON array on as one item.)
if (Test-Path $siteList) { $listed = [IO.File]::ReadAllText($siteList) | ConvertFrom-Json; $Indexers = @($listed) }

. (Join-Path $PSScriptRoot 'tool-downloads.ps1')

function Wait-Http([string]$url, [int]$seconds) {
    for ($i = 0; $i -lt $seconds; $i++) {
        try { Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 3 | Out-Null; return $true } catch { Start-Sleep 1 }
    }
    return $false
}

Write-Step "installing search tools into $ToolsDir" 'INFO'

# --- FlareSolverr ------------------------------------------------------------
$flareExe = Join-Path $ToolsDir 'flaresolverr\flaresolverr.exe'
# The versions installed so far, written by this script (and read to skip a re-download).
$recordFile = Join-Path $ToolsDir 'versions.json'
$flarePin = Get-ToolPin 'flaresolverr'
if (-not $SkipFlareSolverr -and -not $SitesOnly) {
    if ((Test-InstalledVersion $recordFile 'flaresolverr' $flarePin.version) -and (Test-Path $flareExe)) {
        Write-Step "FlareSolverr $($flarePin.version) is already installed"
    } else {
        $flareZip = Save-PinnedAsset 'flaresolverr' $ToolsDir
        Get-Process flaresolverr -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$ToolsDir*" } | Stop-Process -Force
        Start-Sleep 2
        if (Test-Path (Join-Path $ToolsDir 'flaresolverr')) { Remove-Item (Join-Path $ToolsDir 'flaresolverr') -Recurse -Force }
        tar.exe -xf $flareZip -C $ToolsDir
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path $flareExe)) { throw 'FlareSolverr did not unpack' }
        Remove-Item $flareZip -Force
        Set-InstalledRecord $recordFile 'flaresolverr' $flarePin.version $flarePin.sha256
        Write-Step "FlareSolverr $($flarePin.version) unpacked"
    }
}

# --- Jackett -----------------------------------------------------------------
$jackettDir = Join-Path $ToolsDir 'Jackett'
$jackettExe = Join-Path $jackettDir 'JackettConsole.exe'
$jackettData = Join-Path $ToolsDir 'Jackett-data'
$jackettPin = Get-ToolPin 'jackett'
if (-not $SitesOnly) {
    if ((Test-InstalledVersion $recordFile 'jackett' $jackettPin.version) -and (Test-Path $jackettExe)) {
        Write-Step "Jackett $($jackettPin.version) is already installed"
    } else {
        $jackettZip = Save-PinnedAsset 'jackett' $ToolsDir
        Get-Process JackettConsole, JackettTray, JackettUpdater -ErrorAction SilentlyContinue | Stop-Process -Force
        Start-Sleep 2
        if (Test-Path $jackettDir) { Remove-Item $jackettDir -Recurse -Force }
        tar.exe -xf $jackettZip -C $ToolsDir
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path $jackettExe)) { throw 'Jackett did not unpack' }
        Remove-Item $jackettZip -Force
        Set-InstalledRecord $recordFile 'jackett' $jackettPin.version $jackettPin.sha256
        Write-Step "Jackett $($jackettPin.version) unpacked"
    }
    New-Item -ItemType Directory -Force $jackettData | Out-Null
}

# --- Start both (local only) -------------------------------------------------
# Jarvis keeps them running from now on (stack presets "flaresolverr" and "jackett").
if (-not $SkipFlareSolverr -and -not (Get-Process flaresolverr -ErrorAction SilentlyContinue)) {
    $env:HOST = '127.0.0.1'; $env:PORT = '8191'; $env:LOG_LEVEL = 'info'
    Start-Process $flareExe -WorkingDirectory (Split-Path $flareExe) -WindowStyle Hidden
    if (Wait-Http 'http://127.0.0.1:8191/' 90) { Write-Step 'FlareSolverr is running on 127.0.0.1:8191' } else { Write-Step "FlareSolverr didn't answer; sites behind browser checks may fail" 'WARN' }
}
if (-not (Get-Process JackettConsole -ErrorAction SilentlyContinue)) {
    Start-Process $jackettExe -ArgumentList "--DataFolder `"$jackettData`" --NoUpdates" -WorkingDirectory $jackettDir -WindowStyle Hidden
}
if (-not (Wait-Http 'http://127.0.0.1:9117/UI/Login' 90)) { throw "Jackett didn't start; see $jackettData\log.txt" }
Write-Step 'Jackett is running on 127.0.0.1:9117'

# Jackett's admin API: with no admin password, opening the dashboard signs in.
$js = New-Object Microsoft.PowerShell.Commands.WebRequestSession
Invoke-WebRequest 'http://127.0.0.1:9117/UI/Dashboard' -WebSession $js -UseBasicParsing | Out-Null
$api = 'http://127.0.0.1:9117/api/v2.0'
$cfg = Invoke-RestMethod "$api/server/config" -WebSession $js
$cfg.external = $false
$cfg.updatedisabled = $true
if (-not $SkipFlareSolverr) { $cfg.flaresolverrurl = 'http://127.0.0.1:8191' }
Invoke-RestMethod "$api/server/config" -Method Post -WebSession $js -ContentType 'application/json' -Body ($cfg | ConvertTo-Json -Depth 5) | Out-Null
$apiKey = $cfg.api_key
Write-Step 'Jackett set to local-only, self-updates off, FlareSolverr connected'

# --- Indexers ----------------------------------------------------------------
$available = @{}
# (Assigned first: Windows PowerShell 5.1 hands a JSON array to foreach as one item.)
$all = Invoke-RestMethod "$api/indexers" -WebSession $js
foreach ($i in $all) { $available[[string]$i.id] = $i }
Write-Step "Jackett knows $($available.Count) sites" 'INFO'
$working = @()
foreach ($id in $Indexers) {
    $ix = $available[$id]
    if (-not $ix) { Write-Step "$id isn't in this Jackett version" 'INFO'; continue }
    if ($ix.type -ne 'public') { Write-Step "$id isn't a public site; skipped" 'INFO'; continue }
    try {
        if (-not $ix.configured) {
            $conf = Invoke-RestMethod "$api/indexers/$id/config" -WebSession $js
            Invoke-RestMethod "$api/indexers/$id/config" -Method Post -WebSession $js -ContentType 'application/json' -Body (ConvertTo-Json @($conf) -Depth 6) | Out-Null
        }
        Invoke-RestMethod "$api/indexers/$id/test" -Method Post -WebSession $js -TimeoutSec 120 | Out-Null
        $working += $id
        Write-Step "$($ix.name): works"
    } catch {
        $why = $_.ErrorDetails.Message; if (-not $why) { $why = $_.Exception.Message }
        Write-Step "$($ix.name): doesn't work from here, removed ($($why -replace '\s+', ' ' | Select-Object -First 1))" 'WARN'
        try { Invoke-RestMethod "$api/indexers/$id" -Method Delete -WebSession $js | Out-Null } catch { }
    }
}
if ($Indexers.Count) { Write-Step "$($working.Count) Jackett sites working: $($working -join ', ')" }
else { Write-Step "no sites listed in $siteList; add your own in Jackett (http://127.0.0.1:9117)" 'INFO' }

# --- qBittorrent's jackett plugin ---------------------------------------------
$engines = Join-Path $env:LOCALAPPDATA 'qBittorrent\nova3\engines'
if (Test-Path $engines) {
    @{ api_key = $apiKey; url = 'http://127.0.0.1:9117'; tracker_first = $false; thread_count = 20 } |
        ConvertTo-Json | Set-Content (Join-Path $engines 'jackett.json') -Encoding ascii
    Write-Step "qBittorrent's jackett plugin now points at this Jackett"
    try {
        $qs = New-Object Microsoft.PowerShell.Commands.WebRequestSession
        Invoke-WebRequest -Method Post 'http://localhost:8080/api/v2/auth/login' -Body 'username=x&password=x' -Headers @{ Referer = 'http://localhost:8080' } -WebSession $qs -UseBasicParsing | Out-Null
        Invoke-WebRequest -Method Post 'http://localhost:8080/api/v2/search/enablePlugin' -Body 'names=jackett&enable=true' -Headers @{ Referer = 'http://localhost:8080' } -WebSession $qs -UseBasicParsing | Out-Null
        Write-Step "qBittorrent's jackett plugin is switched on"
    } catch { Write-Step "couldn't switch on the jackett plugin in qBittorrent: $($_.Exception.Message)" 'WARN' }
} else {
    Write-Step "qBittorrent's search plugins folder wasn't found ($engines); install qBittorrent's search first" 'WARN'
}
Write-Step 'done' 'INFO'
