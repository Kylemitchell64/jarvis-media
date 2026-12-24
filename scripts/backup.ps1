# Copies what a new PC needs to become this one to a USB drive or another disk.
# Run it again at any time to refresh the copy; nothing here has to be stopped.
#
#   scripts\backup.ps1 -Destination D:\
#
# Writes <Destination>\JarvisBackup:
#   CLAUDE.md, START-HERE.txt   how to rebuild (docs\RECOVERY.md), for an agent and a person
#   media-server-setup.bundle   this repository with its history
#   jarvis-config.json          settings. HOLDS SECRETS, and a USB stick is not encrypted
#   data\                       lists, notifications, activity, go links (not the copies of other computers)
#   plex\                       library and watch history, and the server's settings
#   jellyfin\                   accounts and watch history, and settings
#   qbittorrent\                settings and search plugins
#   jackett\                    settings and search sites
#   tv-signing\                 the key the TV app is signed with, if it is here (SECRET)
#   server-tools-local\         the scripts and logs in %USERPROFILE%\ServerTools
#   claude-memory\              what the agent has noted about this setup
#   media-list.txt              every movie and episode, to fetch again
#   manifest.sha256             a hash of each file
#
# Not copied: the media itself, Tailscale's keys and the Plex sign-in token. The
# owner signs in again instead, so losing the drive does not give those away.
#
# The new copy is read back from the drive and compared before it replaces the
# one that was there. Ends with one RESULT line. Roll back: delete JarvisBackup.
param([Parameter(Mandatory)][string]$Destination)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\common.ps1"

$MinFreeGB = 2
$check = Join-Path ([IO.Path]::GetTempPath()) "jarvis-backup-check-$PID"
# A run that was cut off left its copy, secrets and all, in the temporary folder.
Get-ChildItem ([IO.Path]::GetTempPath()) -Directory -Filter 'jarvis-backup-check-*' -ErrorAction SilentlyContinue |
    Where-Object { -not (Get-Process -Id ($_.Name -split '-')[-1] -ErrorAction SilentlyContinue) } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
$skipped = New-Object System.Collections.Generic.List[string]

function Fail([string]$detail) {
    foreach ($dir in $new, $check) { Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue }
    Exit-WithResult 'failed' "$detail. An earlier backup there was left as it was."
}
function Copy-Tree([string]$from, [string]$to, [string[]]$options = @()) {
    robocopy $from $to /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP $options | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "copying $from failed (robocopy $LASTEXITCODE)" }
}
function Copy-Database([string]$from, [string]$to, [string[]]$more = @()) {
    New-Item -ItemType Directory -Force (Split-Path $to) | Out-Null
    $said = & $node (Join-Path $PSScriptRoot 'backup-db.js') $from $to $more
    if ($LASTEXITCODE -ne 0) { throw "copying the database $from failed" }
    Write-Host "  $(Split-Path $from -Leaf): $said"
}
function Get-Hashes([string]$root) {
    $prefix = (Resolve-Path -LiteralPath $root).ProviderPath.TrimEnd('\').Length + 1
    Get-ChildItem -LiteralPath $root -Recurse -File -Force | Where-Object { $_.Name -ne 'manifest.sha256' } | Sort-Object FullName |
        ForEach-Object { '{0}  {1}' -f (Get-FileHash -LiteralPath $_.FullName).Hash.ToLower(), $_.FullName.Substring($prefix) }
}

# --- Preconditions ---------------------------------------------------------------------------
if (-not (Test-Path -LiteralPath $Destination)) { Exit-WithResult 'failed' "there is no $Destination; is the drive plugged in?" }
$final = Join-Path $Destination 'JarvisBackup'
$new = Join-Path $Destination 'JarvisBackup.new'
$root = [IO.Path]::GetPathRoot((Resolve-Path -LiteralPath $Destination).ProviderPath)
if ($root -eq [IO.Path]::GetPathRoot($env:SystemRoot)) { Exit-WithResult 'failed' "$root is the Windows drive; a backup there would be lost with it" }
if ((New-Object IO.DriveInfo $root).AvailableFreeSpace -lt $MinFreeGB * 1GB) { Exit-WithResult 'failed' "less than $MinFreeGB GB free on $root" }
$node = Get-NodeExe
if (-not $node) { Exit-WithResult 'failed' 'Node.js not found; run Setup.cmd' }
if (-not (Test-Path $ConfigFile)) { Exit-WithResult 'failed' "no $ConfigFile; run this from the live copy" }
$stamp = Join-Path $final 'backup-info.txt'
Write-Host "  Now: $(if (Test-Path $stamp) { Get-Content $stamp -TotalCount 1 } else { 'no backup there' })"

# --- Copy ------------------------------------------------------------------------------------
try {
    Remove-Item $new -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force $new | Out-Null

    git -C $ProjectDir bundle create --quiet (Join-Path $new 'media-server-setup.bundle') main
    if ($LASTEXITCODE -ne 0) { throw 'saving the repository failed' }
    Copy-Item $ConfigFile $new
    Copy-Tree (Join-Path $ProjectDir 'data') (Join-Path $new 'data') @('/XD', 'tsnet', 'kept', '/XF', 'links.db*')

    $links = Join-Path $ProjectDir 'data\golinks\links.db'
    if (Test-Path $links) { Copy-Database $links (Join-Path $new 'data\golinks\links.db') } else { $skipped.Add('go links') }

    $plexDb = Join-Path $env:LOCALAPPDATA 'Plex Media Server\Plug-in Support\Databases'
    if (Test-Path "$plexDb\com.plexapp.plugins.library.db") {
        Copy-Database "$plexDb\com.plexapp.plugins.library.db" (Join-Path $new 'plex\com.plexapp.plugins.library.db') (Join-Path $new 'media-list.txt')
        Copy-Database "$plexDb\com.plexapp.plugins.library.blobs.db" (Join-Path $new 'plex\com.plexapp.plugins.library.blobs.db')
        # Its settings, without the sign-in and the certificate that comes with it.
        $reg = Join-Path $new 'plex\settings.reg'
        reg export 'HKCU\Software\Plex, Inc.\Plex Media Server' $reg /y | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'saving the Plex settings failed' }
        $keep = @(Get-Content $reg | Where-Object { $_ -notmatch '^"(PlexOnline|Certificate|[^"]*Token)' })
        Set-Content $reg $keep -Encoding Unicode
    } else { $skipped.Add('Plex') }

    $jellyfin = Join-Path $env:ProgramData 'Jellyfin\Server'
    if (Test-Path "$jellyfin\data\jellyfin.db") {
        Copy-Database "$jellyfin\data\jellyfin.db" (Join-Path $new 'jellyfin\data\jellyfin.db')
        foreach ($part in 'config', 'root') { Copy-Tree "$jellyfin\$part" (Join-Path $new "jellyfin\$part") }
    } else { $skipped.Add('Jellyfin') }

    $qbt = Join-Path $env:APPDATA 'qBittorrent'
    if (Test-Path $qbt) {
        Copy-Tree $qbt (Join-Path $new 'qbittorrent\settings') @('/XF', 'lockfile')
        $engines = Join-Path $env:LOCALAPPDATA 'qBittorrent\nova3\engines'
        if (Test-Path $engines) { Copy-Tree $engines (Join-Path $new 'qbittorrent\engines') @('/XD', '__pycache__', '/XF', '*.log') }
    } else { $skipped.Add('qBittorrent') }
    $jackett = Join-Path $env:USERPROFILE 'JarvisTools\Jackett-data'
    if (Test-Path $jackett) { Copy-Tree $jackett (Join-Path $new 'jackett') @('/XD', 'DataProtection', '/XF', 'log.txt*') } else { $skipped.Add('Jackett') }

    $cfg = Read-JarvisConfig
    $saved = if ($cfg.PSObject.Properties['backupFolder'] -and $cfg.backupFolder) { [Environment]::ExpandEnvironmentVariables($cfg.backupFolder) } else { Join-Path $env:USERPROFILE 'Videos\JARVIS-MEDIA' }
    $signing = @(Get-ChildItem $saved -Filter 'tv-signing-key.*' -File -ErrorAction SilentlyContinue)
    if ($signing) {
        New-Item -ItemType Directory -Force (Join-Path $new 'tv-signing') | Out-Null
        $signing | Copy-Item -Destination (Join-Path $new 'tv-signing')
    } else { $skipped.Add('TV app signing key (GitHub has it)') }

    $tools = Join-Path $env:USERPROFILE 'ServerTools'
    if (Test-Path $tools) { Copy-Tree $tools (Join-Path $new 'server-tools-local') }
    $memory = Get-Item "$env:USERPROFILE\.claude\projects\*-media-server-setup\memory" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($memory) { Copy-Tree $memory.FullName (Join-Path $new 'claude-memory') }

    $guide = Join-Path $ProjectDir 'docs\RECOVERY.md'
    Copy-Item $guide (Join-Path $new 'CLAUDE.md')
    Set-Content (Join-Path $new 'START-HERE.txt') -Encoding ascii -Value @(
        'Jarvis Media backup', '',
        '1. On the new Windows PC, install the Claude desktop app and sign in.',
        '2. Plug in this drive. In the Code tab, open the JarvisBackup folder on it.',
        '3. Say: "Set up this PC from the backup. Follow CLAUDE.md."', '',
        'Have ready: your Windows password, and your Tailscale, Plex and GitHub sign-ins.',
        'Keep this drive somewhere safe: it holds passwords and keys, and is not encrypted.')
    Set-Content (Join-Path $new 'backup-info.txt') -Encoding ascii -Value @(
        "Backup of $(Get-Date -Format 'yyyy-MM-dd HH:mm'), commit $(git -C $ProjectDir rev-parse --short main)",
        "Made on a PC where the Windows profile folder was $env:USERPROFILE",
        "Not found on that PC, so not in here: $(if ($skipped.Count) { $skipped -join ', ' } else { 'nothing' })")

    $written = @(Get-Hashes $new)
    [IO.File]::WriteAllLines((Join-Path $new 'manifest.sha256'), [string[]]$written, (New-Object Text.UTF8Encoding $false))
} catch { Fail $_.Exception.Message }

# --- Verify ----------------------------------------------------------------------------------
# /J reads past Windows' file cache, so this compares what is really on the drive.
try {
    Write-Host '  Reading it back from the drive...'
    try { Write-VolumeCache -DriveLetter $root.Substring(0, 1) } catch { }
    Copy-Tree $new $check @('/J')
    $read = @(Get-Hashes $check)
    if (Compare-Object $written $read) { throw 'the drive did not give back what was written to it. Try another drive' }
    git -C $ProjectDir bundle verify --quiet (Join-Path $check 'media-server-setup.bundle')
    if ($LASTEXITCODE -ne 0) { throw 'the saved repository is not usable' }
} catch { Fail $_.Exception.Message }
Remove-Item $check -Recurse -Force -ErrorAction SilentlyContinue

try {
    if (Test-Path $final) { Remove-Item $final -Recurse -Force }
    Rename-Item $new 'JarvisBackup'
} catch { Exit-WithResult 'failed' "the new backup is complete but still named $new ($($_.Exception.Message)). Rename it to JarvisBackup." }
$size = (Get-ChildItem $final -Recurse -File -Force | Measure-Object Length -Sum).Sum / 1MB
Exit-WithResult 'ok' ('{0} files, {1:N0} MB in {2}, read back and verified{3}' -f $written.Count, $size, $final, $(if ($skipped.Count) { "; not found here: $($skipped -join ', ')" }))
