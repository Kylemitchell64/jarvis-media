# Shared by install-search-tools.ps1 and install-warp.ps1. Dot-source it; it
# uses Write-Step from the calling script and Invoke-Native from scripts\common.ps1.
#
# Each tool installs exactly the release pinned in versions.json, not whatever
# is newest: two PCs set up at different times would otherwise run different
# versions, and a bad release would arrive on its own. A pin is changed on
# purpose, with server-tools\check-tool-versions.ps1 -Update.

$ToolPinsFile = Join-Path (Split-Path -Parent $PSScriptRoot) 'versions.json'

# The pinned entry for one tool. Throws if it is missing or incomplete.
function Get-ToolPin([string]$name) {
    $versions = Get-Content $ToolPinsFile -Raw | ConvertFrom-Json
    $pin = $versions.$name
    if (-not $pin -or -not $pin.repo -or -not $pin.version -or -not $pin.asset -or $pin.sha256 -notmatch '^[0-9a-f]{64}$') {
        throw "versions.json has no valid $name entry"
    }
    return $pin
}

function Invoke-DefenderScan([string]$target) {
    $mp = Join-Path $env:ProgramFiles 'Windows Defender\MpCmdRun.exe'
    if (-not (Test-Path $mp)) { Write-Step "Windows Defender isn't available, so $target wasn't scanned" 'WARN'; return }
    $out = Invoke-Native { & $mp -Scan -ScanType 3 -File $target -DisableRemediation 2>&1 } | Out-String
    if ($LASTEXITCODE -eq 2) { throw "Windows Defender flagged $target`n$out" }
    if ($LASTEXITCODE -ne 0) { Write-Step "Defender scan of $target ended with code $LASTEXITCODE`n$out" 'WARN'; return }
    Write-Step "Windows Defender found no threats in $(Split-Path $target -Leaf)"
}

# Downloads the pinned asset into $destDir, checks it against the pinned SHA-256
# and scans it with Defender before anything is unpacked or run. Returns the path.
function Save-PinnedAsset([string]$name, [string]$destDir) {
    $pin = Get-ToolPin $name
    $file = Join-Path $destDir ('download-' + $pin.asset)
    $url = "https://github.com/$($pin.repo)/releases/download/$($pin.version)/$($pin.asset)"
    Write-Step "downloading $name $($pin.version) ($($pin.asset))" 'INFO'
    Invoke-WebRequest $url -OutFile $file -UseBasicParsing -Headers @{ 'User-Agent' = 'jarvis-media-setup' }
    $actual = (Get-FileHash $file -Algorithm SHA256).Hash.ToLower()
    if ($actual -ne $pin.sha256) {
        Remove-Item $file -Force
        throw "$($pin.asset) checksum mismatch (pinned $($pin.sha256), got $actual): not installed"
    }
    Write-Step "$($pin.asset) matches the SHA-256 pinned in versions.json"
    Invoke-DefenderScan $file
    return $file
}

# Unpacks a tool beside the installed one and swaps them only once the new one is
# complete, so a full disk or a broken file leaves the working copy in place.
# $folder is the folder inside the zip; $stop ends the running tool.
function Expand-Tool([string]$zip, [string]$toolsDir, [string]$folder, [string]$exe, [scriptblock]$stop) {
    $unpack = Join-Path $toolsDir "$folder-unpack"
    $target = Join-Path $toolsDir $folder
    $old = Join-Path $toolsDir "$folder-old"
    if (Test-Path $unpack) { Remove-Item $unpack -Recurse -Force }
    New-Item -ItemType Directory $unpack | Out-Null
    # Windows' own: a tar from Git earlier in PATH takes C: for a computer name.
    & "$env:SystemRoot\System32\tar.exe" -xf $zip -C $unpack
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path (Join-Path $unpack "$folder\$exe"))) {
        Remove-Item $unpack -Recurse -Force -ErrorAction SilentlyContinue
        throw "$folder did not unpack; the installed version was kept"
    }
    & $stop
    if (Test-Path $old) { Remove-Item $old -Recurse -Force }
    if (Test-Path $target) { Move-Item $target $old }
    try { Move-Item (Join-Path $unpack $folder) $target }
    catch {
        if (Test-Path $old) { Move-Item $old $target }
        throw
    }
    Remove-Item $unpack, $old, $zip -Recurse -Force -ErrorAction SilentlyContinue
}

# True when the install record says this tool's pinned version is already installed.
function Test-InstalledVersion([string]$recordFile, [string]$tool, [string]$version) {
    if (-not (Test-Path $recordFile)) { return $false }
    try { $record = Get-Content $recordFile -Raw | ConvertFrom-Json } catch { return $false }
    return ($record.$tool.version -eq $version)
}

# Records one tool's installed version, keeping the other tools' entries.
function Set-InstalledRecord([string]$recordFile, [string]$tool, [string]$version, [string]$sha256) {
    $record = [ordered]@{}
    if (Test-Path $recordFile) {
        try { foreach ($p in (Get-Content $recordFile -Raw | ConvertFrom-Json).PSObject.Properties) { $record[$p.Name] = $p.Value } } catch { }
    }
    $record.installed = (Get-Date).ToString('s')
    $record[$tool] = @{ version = $version; sha256 = $sha256 }
    $record | ConvertTo-Json -Depth 3 | Set-Content $recordFile -Encoding utf8
}
