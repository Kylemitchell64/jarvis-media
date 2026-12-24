# Shared helpers for the Jarvis Media scripts. Dot-source this file:
#   . "$PSScriptRoot\common.ps1"

$ProjectDir = Split-Path -Parent $PSScriptRoot

function Get-NodeExe {
    $default = 'C:\Program Files\nodejs\node.exe'
    if (Test-Path $default) { return $default }
    $found = Get-Command node -ErrorAction SilentlyContinue
    if ($found) { return $found.Source }
    return $null
}

$ConfigFile = Join-Path $ProjectDir 'jarvis-config.json'

# Where each setting lives in jarvis-config.json.
$ConfigPaths = @{
    TMDB_API_KEY = 'tmdbApiKey'; DELETE_PIN = 'deletePin'; PORT = 'port'
    QBT_HOST = 'qbittorrent.host'; QBT_PORT = 'qbittorrent.port'
    PLEX_HOST = 'plex.host'; PLEX_PORT = 'plex.port'; PLEX_TOKEN = 'plex.token'
    MEDIA_DRIVE = 'disk.mediaDrive'; LOW_DISK_GB = 'disk.lowDiskGB'
    SEED_REMOVE_MINUTES = 'downloads.seedRemoveMinutes'
    SEARCH_SOURCES_DIR = 'downloads.searchSourcesFolder'
    ACCESS_MODE = 'access.mode'; PUBLIC_URL = 'access.publicUrl'
}

function Read-JarvisConfig {
    if (-not (Test-Path $ConfigFile)) { return $null }
    # ReadAllText reads UTF-8; Get-Content would garble accents in a path.
    try { return [IO.File]::ReadAllText($ConfigFile) | ConvertFrom-Json } catch { return $null }
}

# Runs a program that may print warnings. With ErrorActionPreference 'Stop', Windows
# PowerShell takes redirected error output of a program for an error and ends the script.
function Invoke-Native([scriptblock]$Command) {
    $ErrorActionPreference = 'Continue'
    & $Command
}

# The name and value of one .env line, read as the server reads it: what follows
# a # is a comment, unless the value is quoted. Nothing for any other line.
function ConvertFrom-EnvLine([string]$Line) {
    if ($Line -notmatch '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') { return $null }
    $name = $matches[1]
    $value = $matches[2]
    if ($value -match '^"([^"]*)"' -or $value -match "^'([^']*)'") { $value = $matches[1] }
    else { $value = ($value -split '#', 2)[0].Trim() }
    return [pscustomobject]@{ Name = $name; Value = $value }
}

# One setting by its .env name: from jarvis-config.json when it exists
# (it is the source of truth), otherwise from .env.
function Get-EnvValue([string]$Name, [string]$Default = '') {
    $config = Read-JarvisConfig
    if ($config) {
        $value = $config
        foreach ($part in ($ConfigPaths[$Name] -split '\.')) {
            if ($null -eq $value -or -not $part) { $value = $null; break }
            $value = $value.$part
        }
        if ($null -ne $value -and "$value" -ne '') { return [Environment]::ExpandEnvironmentVariables("$value") }
        return $Default
    }
    $envFile = Join-Path $ProjectDir '.env'
    if (-not (Test-Path $envFile)) { return $Default }
    $setting = Get-Content $envFile | ForEach-Object { ConvertFrom-EnvLine $_ } | Where-Object { $_.Name -ceq $Name } | Select-Object -Last 1
    if ($setting -and $setting.Value) { return $setting.Value } else { return $Default }
}

# qBittorrent's Web UI, on the port the config says.
function Get-QbtPort { [int](Get-EnvValue 'QBT_PORT' '8080') }
function Get-QbtUrl { "http://127.0.0.1:$(Get-QbtPort)" }

# Where qBittorrent.ini keeps the Web UI settings, as a "section|key prefix".
# qBittorrent 5.3 (settings version 11) moved them to a section of their own and
# no longer reads the old place. A file with no version yet is one it will migrate.
function Get-QbtWebUiPrefix([string]$IniFile) {
    $version = 0
    if (Test-Path $IniFile) {
        $line = [IO.File]::ReadAllLines($IniFile) | Where-Object { $_ -match '^MigrationVersion=\d+$' } | Select-Object -First 1
        if ($line) { $version = [int]($line -split '=')[1] }
    }
    if ($version -ge 11) { return 'WebUI|' }
    return 'Preferences|WebUI\'
}

# Ends the calling script with the one line that says how it went.
function Exit-WithResult([string]$Status, [string]$Detail) {
    Write-Host "RESULT: $Status - $Detail"
    if ($Status -eq 'ok') { exit 0 } else { exit 1 }
}

# The address other devices open. In tailscale mode the server listens on
# 127.0.0.1 only, so this PC's LAN address would not answer.
function Get-JarvisAddress {
    if ((Get-EnvValue 'ACCESS_MODE' 'lan') -eq 'tailscale') {
        return (Get-EnvValue 'PUBLIC_URL' 'http://jarvis').TrimEnd('/')
    }
    $ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { ($_.PrefixOrigin -eq 'Dhcp' -or $_.PrefixOrigin -eq 'Manual') -and $_.IPAddress -notlike '169.254*' } |
        Select-Object -First 1).IPAddress
    if (-not $ip) { $ip = '127.0.0.1' }
    return "http://${ip}:$(Get-JarvisPort)"
}

# This install's own search sources (docs\SOURCES.md). The folder may not exist.
function Get-SearchSourcesDir { Get-EnvValue 'SEARCH_SOURCES_DIR' (Join-Path $ProjectDir 'search-sources') }

function Get-JarvisPort { [int](Get-EnvValue 'PORT' '8090') }

# True when a Jarvis Media server answers on the configured port.
function Test-JarvisRunning {
    try {
        $r = Invoke-RestMethod -Uri "http://127.0.0.1:$(Get-JarvisPort)/api/health" -TimeoutSec 4
        return [bool]$r.ok
    } catch { return $false }
}

# The node.exe process listening on the configured port, if any.
function Get-JarvisProcess {
    $conn = Get-NetTCPConnection -State Listen -LocalPort (Get-JarvisPort) -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $conn) { return $null }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)" -ErrorAction SilentlyContinue
    if ($proc -and $proc.Name -eq 'node.exe') { return $proc }
    return $null
}

# The JarvisMedia task starts Jarvis in one of two forms:
#   'boot'  at Windows startup, before anyone signs in (scripts\admin\enable-boot-start.ps1).
#           Only a principal of type S4U runs a task with nobody signed in and no stored password.
#   'login' at sign-in (what install.ps1 registers at first).
#   ''      neither: nothing starts Jarvis after a reboot.
function Get-JarvisStartMode($Task) {
    if (-not $Task) { return '' }
    $enabled = @($Task.Triggers | Where-Object { $_ -and $_.Enabled })
    $boot = @($enabled | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger' }).Count -gt 0
    if ($boot -and [string]$Task.Principal.LogonType -eq 'S4U') { return 'boot' }
    if (@($enabled | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' }).Count -gt 0) { return 'login' }
    return ''
}

# The boot form as enable-boot-start.ps1 writes it: S4U with a limited run level,
# and the startup delay that lets Windows settle first.
$JarvisStartupDelay = 'PT30S'
function Test-JarvisBootForm($Task) {
    if ((Get-JarvisStartMode $Task) -ne 'boot') { return $false }
    $boot = @($Task.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger' })[0]
    return ([string]$Task.Principal.RunLevel -eq 'Limited') -and ([string]$boot.Delay -eq $JarvisStartupDelay) -and
        ([string]$Task.Settings.ExecutionTimeLimit -eq 'PT0S')
}

# Asks start.ps1 to stop waiting and start the server now.
$WakeFile = Join-Path $ProjectDir 'logs\start-now'
