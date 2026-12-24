# Sends torrent traffic and searches through Cloudflare WARP (free), and only
# those: Plex, the Chromecast, phones and everything else on the PC are untouched.
#
#   wgcf      https://github.com/ViRb3/wgcf          (MIT)  registers a free WARP
#             device and writes a standard WireGuard profile.
#   sing-box  https://github.com/SagerNet/sing-box  (GPL-3.0)  connects to WARP with
#             WireGuard inside its own process (no driver, no admin, no system
#             routes) and offers a proxy on 127.0.0.1 only.
#
# Then qBittorrent (peers, trackers, .torrent downloads, search plugins) and
# Jackett use that proxy. If the tunnel is down, they can't connect at all:
# nothing falls back to the home connection.
#
# Safety, as with install-search-tools.ps1: open source, the project's own GitHub
# releases only, the exact version pinned in versions.json, SHA-256 checked
# against the pin, Windows Defender scan before anything runs.
#
# Running it registers a WARP device with Cloudflare, which means accepting
# Cloudflare's terms: https://www.cloudflare.com/application/terms/
#
#   powershell -ExecutionPolicy Bypass -File server-tools\install-warp.ps1
param(
    [string]$ToolsDir = "$env:USERPROFILE\JarvisTools",
    [int]$ProxyPort = 40000,
    # Only point qBittorrent and Jackett at the tunnel (it must already be installed and running).
    [switch]$WireOnly
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$warpDir = Join-Path $ToolsDir 'warp'
New-Item -ItemType Directory -Force $warpDir | Out-Null
# The WARP keys live here: readable by this Windows user only.
icacls $warpDir /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F" /grant:r "SYSTEM:(OI)(CI)F" | Out-Null
$logFile = Join-Path $ToolsDir 'install-warp.log'
function Write-Step([string]$text, [string]$level = 'OK') {
    $line = '{0} [{1}] {2}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $level, $text
    try { Add-Content -Path $logFile -Value $line -ErrorAction Stop } catch { }
    $color = @{ OK = 'Green'; WARN = 'Yellow'; FAIL = 'Red'; INFO = 'Gray' }[$level]
    Write-Host "  [$level] $text" -ForegroundColor $color
}
. (Join-Path $PSScriptRoot 'tool-downloads.ps1')
. (Join-Path $PSScriptRoot '..\scripts\common.ps1')
$qbtUrl = Get-QbtUrl

if (-not $WireOnly) {
# --- Tools -------------------------------------------------------------------
# The versions installed so far, written by this script (and read to skip a re-download).
$wgcfExe = Join-Path $warpDir 'wgcf.exe'
$boxExe = Join-Path $warpDir 'sing-box.exe'
$recordFile = Join-Path $warpDir 'versions.json'
$wgcfPin = Get-ToolPin 'wgcf'
$boxPin = Get-ToolPin 'sing-box'

if ((Test-InstalledVersion $recordFile 'wgcf' $wgcfPin.version) -and (Test-Path $wgcfExe)) {
    Write-Step "wgcf $($wgcfPin.version) is already installed"
} else {
    $wgcfFile = Save-PinnedAsset 'wgcf' $ToolsDir
    Move-Item $wgcfFile $wgcfExe -Force
    Set-InstalledRecord $recordFile 'wgcf' $wgcfPin.version $wgcfPin.sha256
    Write-Step "wgcf $($wgcfPin.version) installed in $warpDir"
}

if ((Test-InstalledVersion $recordFile 'sing-box' $boxPin.version) -and (Test-Path $boxExe)) {
    Write-Step "sing-box $($boxPin.version) is already installed"
} else {
    $boxZip = Save-PinnedAsset 'sing-box' $ToolsDir
    $unpack = Join-Path $ToolsDir 'sing-box-unpack'
    if (Test-Path $unpack) { Remove-Item $unpack -Recurse -Force }
    New-Item -ItemType Directory $unpack | Out-Null
    & "$env:SystemRoot\System32\tar.exe" -xf $boxZip -C $unpack
    $unpacked = ($LASTEXITCODE -eq 0)
    $boxSrc = Get-ChildItem $unpack -Recurse -Filter sing-box.exe | Select-Object -First 1
    if (-not $unpacked -or -not $boxSrc) { throw 'sing-box did not unpack; the installed version was kept' }
    # Stopped only now: downloads wait while the tunnel is down.
    Get-Process sing-box -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$warpDir*" } | Stop-Process -Force -PassThru | Wait-Process -Timeout 10
    Copy-Item $boxSrc.FullName $boxExe -Force
    Remove-Item $unpack, $boxZip -Recurse -Force
    Write-Step "sing-box $($boxPin.version) installed in $warpDir"
}

# --- WARP device and profile -------------------------------------------------
Push-Location $warpDir
try {
    if (-not (Test-Path 'wgcf-account.toml')) {
        cmd /c "`"$wgcfExe`" register --accept-tos >nul 2>&1"
        if ($LASTEXITCODE -ne 0) { throw 'wgcf could not register a WARP device' }
        Write-Step 'registered a free WARP device with Cloudflare'
    }
    cmd /c "`"$wgcfExe`" generate >nul 2>&1"
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path 'wgcf-profile.conf')) { throw 'wgcf could not write the WireGuard profile' }
} finally { Pop-Location }

$profile = Get-Content (Join-Path $warpDir 'wgcf-profile.conf')
function Get-Key([string]$name) { ($profile | Where-Object { $_ -match "^\s*$name\s*=" } | ForEach-Object { ($_ -split '=', 2)[1].Trim() }) }
$privateKey = Get-Key 'PrivateKey'
$addresses = (Get-Key 'Address') -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }
$peerKey = Get-Key 'PublicKey'
if (-not $privateKey -or -not $peerKey -or -not $addresses) { throw 'the WARP profile is missing keys' }

# 162.159.192.1 is engage.cloudflareclient.com: no DNS lookup needed to reach it.
# Hostnames asked for through the proxy are resolved by Cloudflare's DNS inside
# the tunnel, so the home ISP doesn't see those lookups either.
$config = [ordered]@{
    log = @{ level = 'warn'; timestamp = $true }
    dns = @{
        servers = @(@{ type = 'https'; tag = 'warp-dns'; server = '1.1.1.1'; detour = 'warp' })
        strategy = 'prefer_ipv4'
    }
    inbounds = @(@{ type = 'mixed'; tag = 'proxy-in'; listen = '127.0.0.1'; listen_port = $ProxyPort })
    endpoints = @(@{
        type = 'wireguard'; tag = 'warp'; system = $false; mtu = 1280
        address = @($addresses)
        private_key = $privateKey
        peers = @(@{ address = '162.159.192.1'; port = 2408; public_key = $peerKey; allowed_ips = @('0.0.0.0/0', '::/0'); persistent_keepalive_interval = 25 })
    })
    route = @{ final = 'warp'; default_domain_resolver = 'warp-dns' }
}
$configFile = Join-Path $warpDir 'sing-box.json'
[IO.File]::WriteAllText($configFile, ($config | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding $false))
$check = Invoke-Native { & $boxExe check -c $configFile 2>&1 } | Out-String
if ($LASTEXITCODE -ne 0) { throw "sing-box rejected its config: $check" }
# Written down only once it is known to run here: until then the next run fetches it again.
Set-InstalledRecord $recordFile 'sing-box' $boxPin.version $boxPin.sha256
Write-Step "tunnel config written (proxy on 127.0.0.1:$ProxyPort only)"
}

# --- Use it ------------------------------------------------------------------
# Jarvis keeps the tunnel running (stack preset "warp"); start it now if it isn't
# yet, then check it really exits through WARP.
$boxExe = Join-Path $warpDir 'sing-box.exe'
if (-not (Get-Process sing-box -ErrorAction SilentlyContinue) -and (Test-Path $boxExe)) {
    Start-Process $boxExe -ArgumentList 'run', '-c', "`"$(Join-Path $warpDir 'sing-box.json')`"" -WorkingDirectory $warpDir -WindowStyle Hidden
}
$ok = $false
for ($i = 0; $i -lt 60 -and -not $ok; $i++) {
    $trace = curl.exe -s --max-time 15 --socks5-hostname "127.0.0.1:$ProxyPort" https://www.cloudflare.com/cdn-cgi/trace 2>$null
    if ($trace -match 'warp=on') { $ok = $true } else { Start-Sleep 3 }
}
if (-not $ok) { throw ("The WARP tunnel isn't answering on 127.0.0.1:$ProxyPort. " + 'Add { "preset": "warp" } to stack.services in jarvis-config.json, restart Jarvis, and run this again with -WireOnly.') }
Write-Step 'the tunnel is up and exits through Cloudflare WARP'

# qBittorrent: every connection through the tunnel. Anonymous mode makes the
# proxy mandatory in libtorrent 1.2 (no direct fallback, no incoming
# connections), so a dead tunnel means no torrent traffic, not a leak.
$qs = New-Object Microsoft.PowerShell.Commands.WebRequestSession
Invoke-WebRequest -Method Post "$qbtUrl/api/v2/auth/login" -Body 'username=x&password=x' -Headers @{ Referer = $qbtUrl } -WebSession $qs -UseBasicParsing | Out-Null
$prefs = [ordered]@{
    proxy_type = 'SOCKS5'; proxy_ip = '127.0.0.1'; proxy_port = $ProxyPort; proxy_auth_enabled = $false
    proxy_hostname_lookup = $true; proxy_peer_connections = $true
    proxy_bittorrent = $true; proxy_rss = $true; proxy_misc = $true
    anonymous_mode = $true; upnp = $false
    # Anonymous mode turns off DHT and the sockets UDP trackers use, so give every
    # download HTTP(S) trackers too (they work over the tunnel); tested 2026-12-01.
    add_trackers_enabled = $true
    # Behind WARP nobody can connect in, so every peer has to be found and dialled
    # from here: announce to all trackers, not just the first that answers in each tier.
    announce_to_all_trackers = $true
    add_trackers = (@(
        'http://tracker.opentrackr.org:1337/announce', 'https://tracker.zhuqiy.top:443/announce',
        'http://tracker.renfei.net:8080/announce',
        'https://tracker.ghostchu-services.top:443/announce', 'http://tracker.mywaifu.best:6969/announce',
        'https://tracker.yemekyedim.com:443/announce'
    ) -join "`n")
}
$body = 'json=' + [uri]::EscapeDataString(($prefs | ConvertTo-Json -Compress))
Invoke-WebRequest -Method Post "$qbtUrl/api/v2/app/setPreferences" -Body $body -ContentType 'application/x-www-form-urlencoded' -Headers @{ Referer = $qbtUrl } -WebSession $qs -UseBasicParsing | Out-Null
$now = Invoke-RestMethod "$qbtUrl/api/v2/app/preferences" -Headers @{ Referer = $qbtUrl } -WebSession $qs
if ($now.proxy_type -ne 'SOCKS5' -or "$($now.proxy_port)" -ne "$ProxyPort" -or -not $now.anonymous_mode) { throw 'qBittorrent did not take the proxy settings' }
Write-Step 'qBittorrent: peers, trackers, downloads and search plugins go through the tunnel only (anonymous mode on, UPnP off)'

# Jackett: its site requests (and the FlareSolverr requests it makes) through the tunnel.
try {
    $js = New-Object Microsoft.PowerShell.Commands.WebRequestSession
    Invoke-WebRequest 'http://127.0.0.1:9117/UI/Dashboard' -WebSession $js -UseBasicParsing | Out-Null
    $cfg = Invoke-RestMethod 'http://127.0.0.1:9117/api/v2.0/server/config' -WebSession $js
    # 0 = HTTP proxy (the tunnel speaks both). Jackett's SOCKS mode goes through an internal bridge that failed here.
    $cfg.proxy_type = 0; $cfg.proxy_url = '127.0.0.1'; $cfg.proxy_port = $ProxyPort
    Invoke-RestMethod 'http://127.0.0.1:9117/api/v2.0/server/config' -Method Post -WebSession $js -ContentType 'application/json' -Body ($cfg | ConvertTo-Json -Depth 5) | Out-Null
    Write-Step 'Jackett: site requests go through the tunnel'
} catch { Write-Step "Jackett isn't running, so it wasn't pointed at the tunnel (run this again with -WireOnly once it is)" 'WARN' }
Write-Step 'done' 'INFO'
