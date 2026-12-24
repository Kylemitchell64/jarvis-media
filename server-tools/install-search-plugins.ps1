# Installs your own search plugins into qBittorrent. Safe to re-run.
#
# Jarvis ships no plugins. Put the ones you have read and are allowed to use in
# your search sources folder (docs\SOURCES.md):
#   *.py          qBittorrent search plugins, installed as they are
#   sources.json  optional: "switchedOff" names plugins to turn off
#
# Run it from a normal PowerShell window (not from inside a packaged app, whose
# view of AppData qBittorrent cannot see), with qBittorrent running and "Bypass
# authentication for clients on localhost" ticked.
param([string]$SourcesDir)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\common.ps1')
if (-not $SourcesDir) { $SourcesDir = Get-SearchSourcesDir }

$plugins = @(if (Test-Path $SourcesDir) { Get-ChildItem $SourcesDir -Filter *.py })
$list = Join-Path $SourcesDir 'sources.json'
$switchedOff = @()
if (Test-Path $list) {
    # Names only: they go into a request to qBittorrent.
    $switchedOff = @(([IO.File]::ReadAllText($list) | ConvertFrom-Json).switchedOff | Where-Object { $_ -match '^\w+$' })
}
if (-not $plugins.Count -and -not $switchedOff.Count) {
    Write-Host "  [i] No search plugins of your own in $SourcesDir (see docs\SOURCES.md)"
    return
}

$base = "http://localhost:$(Get-EnvValue 'QBT_PORT' '8080')"
$ref = @{ Referer = $base }
$session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
Invoke-WebRequest -Method Post "$base/api/v2/auth/login" -Body 'username=x&password=x' -Headers $ref -WebSession $session -UseBasicParsing | Out-Null

foreach ($file in $plugins) {
    $body = 'sources=' + [uri]::EscapeDataString($file.FullName)
    Invoke-WebRequest -Method Post "$base/api/v2/search/installPlugin" -Body $body -Headers $ref -WebSession $session -UseBasicParsing | Out-Null
    Write-Host "  [OK] installed $($file.BaseName)" -ForegroundColor Green
}
if ($switchedOff.Count) {
    $body = 'names=' + [uri]::EscapeDataString($switchedOff -join '|') + '&enable=false'
    Invoke-WebRequest -Method Post "$base/api/v2/search/enablePlugin" -Body $body -Headers $ref -WebSession $session -UseBasicParsing | Out-Null
    Write-Host "  [OK] switched off $($switchedOff -join ', ')" -ForegroundColor Green
}

Start-Sleep -Seconds 3   # qBittorrent installs plugins in the background
Invoke-RestMethod "$base/api/v2/search/plugins" -Headers $ref -WebSession $session |
    Select-Object name, version, enabled, url | Format-Table -AutoSize
