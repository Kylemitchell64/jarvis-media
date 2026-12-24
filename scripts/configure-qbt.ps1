# Applies Jarvis's qBittorrent settings to qBittorrent.ini, then reads every
# value back. Safe to run again: values already right are left alone and said so.
# Ends with one RESULT line. Roll back: copy the qBittorrent.ini.bak-<time>
# file it prints back over qBittorrent.ini while qBittorrent is closed.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\common.ps1"
$ini = "$env:APPDATA\qBittorrent\qBittorrent.ini"

function Result([string]$status, [string]$detail) {
    Write-Output "RESULT: $status - $detail"
    if ($status -eq 'ok') { exit 0 } else { exit 1 }
}

if (Get-Process qbittorrent -ErrorAction SilentlyContinue) {
    Result 'skipped' 'qBittorrent is running and would overwrite the ini when it exits. Close it and run again.'
}
if (-not (Test-Path $ini)) {
    Result 'skipped' "no $ini yet. Open qBittorrent once so it creates it, close it, and run again."
}

$esc = { param($p) $p.Replace('\', '\\') }

$lines = New-Object System.Collections.Generic.List[string]
[IO.File]::ReadAllLines($ini) | ForEach-Object { $lines.Add($_) }

function Get-IniValue([string]$section, [string]$key) {
    $start = $lines.IndexOf("[$section]")
    if ($start -lt 0) { return $null }
    for ($i = $start + 1; $i -lt $lines.Count -and -not $lines[$i].StartsWith('['); $i++) {
        if ($lines[$i].StartsWith("$key=")) { return $lines[$i].Substring($key.Length + 1) }
    }
    return $null
}

# The folder from jarvis-config.json; without one, what qBittorrent uses already.
function Get-DownloadFolder([string]$setting, [string]$iniKey, [string]$default) {
    $cfg = Read-JarvisConfig
    if ($cfg -and $cfg.downloads -and $cfg.downloads.$setting) { return [Environment]::ExpandEnvironmentVariables([string]$cfg.downloads.$setting) }
    $current = Get-IniValue 'BitTorrent' $iniKey
    if ($current) { return $current.Replace('\\', '\') }
    return Join-Path $env:USERPROFILE $default
}
$save = Get-DownloadFolder 'folder' 'Session\DefaultSavePath' 'Videos\Movies\Unsorted\Need To Watch'
$temp = Get-DownloadFolder 'incompleteFolder' 'Session\TempPath' 'Videos\incomplete'

$webUi = Get-QbtWebUiPrefix $ini
$wanted = [ordered]@{
    'BitTorrent|Session\DefaultSavePath' = (& $esc $save)
    'BitTorrent|Session\TempPath'        = (& $esc $temp)
    'BitTorrent|Session\TempPathEnabled' = 'true'
    "${webUi}Enabled"          = 'true'
    # Localhost only: with LocalHostAuth off, any wider address would skip the password.
    "${webUi}Address"          = '127.0.0.1'
    "${webUi}Port"             = "$(Get-QbtPort)"
    "${webUi}UseUPnP"          = 'false'
    # false = "Bypass authentication for clients on localhost": Jarvis logs in without a password.
    "${webUi}LocalHostAuth"    = 'false'
    'Preferences|Search\SearchEnabled'   = 'true'
    'Application|FileLogger\Enabled'     = 'true'
}

function Set-IniValue([string]$section, [string]$key, [string]$value) {
    $header = "[$section]"
    $start = $lines.IndexOf($header)
    if ($start -lt 0) {
        if ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -ne '') { $lines.Add('') }
        $lines.Add($header)
        $lines.Add("$key=$value")
        return
    }
    $end = $lines.Count
    for ($i = $start + 1; $i -lt $lines.Count; $i++) {
        if ($lines[$i].StartsWith('[')) { $end = $i; break }
    }
    for ($i = $start + 1; $i -lt $end; $i++) {
        if ($lines[$i].StartsWith("$key=")) { $lines[$i] = "$key=$value"; return }
    }
    # insert after last non-blank line of the section
    $ins = $end
    while ($ins -gt $start + 1 -and $lines[$ins - 1] -eq '') { $ins-- }
    $lines.Insert($ins, "$key=$value")
}

$changes = 0
foreach ($entry in $wanted.GetEnumerator()) {
    $section, $key = $entry.Key.Split('|', 2)
    $current = Get-IniValue $section $key
    if ($current -ceq $entry.Value) { Write-Output "  same     $key = $current"; continue }
    Write-Output "  change   $key : '$current' -> '$($entry.Value)'"
    Set-IniValue $section $key $entry.Value
    $changes++
}

if ($changes -eq 0) { Result 'ok' 'already configured, nothing changed' }

New-Item -ItemType Directory -Force $save, $temp | Out-Null
$backup = "$ini.bak-" + (Get-Date -Format 'yyyyMMdd-HHmmss')
Copy-Item $ini $backup
Write-Output "backup: $backup"
[IO.File]::WriteAllLines($ini, $lines, (New-Object System.Text.UTF8Encoding($false)))

# Read back from disk to verify.
$lines = New-Object System.Collections.Generic.List[string]
[IO.File]::ReadAllLines($ini) | ForEach-Object { $lines.Add($_) }
$wrong = @($wanted.GetEnumerator() | Where-Object {
    $section, $key = $_.Key.Split('|', 2)
    (Get-IniValue $section $key) -cne $_.Value
} | ForEach-Object { $_.Key })
if ($wrong.Count) { Result 'failed' "these did not read back as written: $($wrong -join ', ')" }
Result 'ok' "$changes setting(s) changed and verified"
