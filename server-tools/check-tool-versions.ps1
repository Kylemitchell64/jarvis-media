# Compares the tools pinned in versions.json (Jackett, FlareSolverr, wgcf,
# sing-box) with the newest release of each that is at least -MinAgeDays old,
# and says which pins are behind. Changes nothing unless -Update is passed,
# which rewrites only the entries that are behind.
#
# The new SHA-256 is GitHub's published digest for the asset, the same value the
# install scripts check the download against. Nothing is downloaded here.
#
#   powershell -ExecutionPolicy Bypass -File server-tools\check-tool-versions.ps1
#   powershell -ExecutionPolicy Bypass -File server-tools\check-tool-versions.ps1 -Update
#
# Ends with one RESULT line: ok (all current, or updated with -Update), behind
# (some pins are older than the newest eligible release), or failed.
param(
    [int]$MinAgeDays = 7,
    [switch]$Update
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\common.ps1')

$ToolPinsFile = Join-Path $ProjectDir 'versions.json'
$Tools = @('jackett', 'flaresolverr', 'wgcf', 'sing-box')
$gh = @{ 'User-Agent' = 'jarvis-media-setup'; Accept = 'application/vnd.github+json' }
$cutoff = (Get-Date).ToUniversalTime().AddDays(-$MinAgeDays)

# The newest release that is not a draft or prerelease and is at least
# $MinAgeDays old. Newest by version, not by date: a fix for an older line can be
# published after a newer version. It comes with the asset the pin names (for wgcf and sing-box the file
# name carries the version, so it is worked out from the new tag).
function Get-NewestPin([string]$tool, $pin) {
    $releases = Invoke-RestMethod "https://api.github.com/repos/$($pin.repo)/releases?per_page=30" -Headers $gh
    $release = $releases |
        Where-Object { -not $_.draft -and -not $_.prerelease -and ([datetime]$_.published_at).ToUniversalTime() -le $cutoff } |
        Where-Object { $_.tag_name -match '^v\d+\.\d+\.\d+$' } |
        Sort-Object { [version]$_.tag_name.TrimStart('v') } -Descending |
        Select-Object -First 1
    if (-not $release) { throw "no $($pin.repo) release is $MinAgeDays days old yet" }
    $oldNumber = $pin.version.TrimStart('v')
    $newNumber = $release.tag_name.TrimStart('v')
    $assetName = $pin.asset.Replace($oldNumber, $newNumber)
    $asset = $release.assets | Where-Object { $_.name -eq $assetName } | Select-Object -First 1
    if (-not $asset) { throw "$($pin.repo) $($release.tag_name) has no asset named $assetName (the asset name changed: fix the pin by hand)" }
    if ($asset.digest -notmatch '^sha256:([0-9a-f]{64})$') { throw "$($pin.repo) $($release.tag_name): GitHub publishes no SHA-256 for $assetName" }
    return [pscustomobject]@{
        Tool = $tool; Repo = $pin.repo; Tag = $release.tag_name; Asset = $assetName
        Sha256 = $Matches[1]; Published = ([datetime]$release.published_at).ToUniversalTime().ToString('yyyy-MM-dd')
    }
}

# One entry of versions.json, written the same way the file is laid out by hand.
function Format-PinBlock($new) {
    @(
        "  `"$($new.Tool)`": {",
        "    `"repo`": `"$($new.Repo)`",",
        "    `"version`": `"$($new.Tag)`",",
        "    `"asset`": `"$($new.Asset)`",",
        "    `"sha256`": `"$($new.Sha256)`",",
        "    `"hashFrom`": `"GitHub release digest, published $($new.Published)`"",
        "  }"
    ) -join "`n"
}

$versions = Get-Content $ToolPinsFile -Raw | ConvertFrom-Json
$behind = @()
$failed = @()
foreach ($tool in $Tools) {
    $pin = $versions.$tool
    try {
        if (-not $pin -or -not $pin.repo -or -not $pin.version -or -not $pin.asset -or $pin.sha256 -notmatch '^[0-9a-f]{64}$') {
            throw 'versions.json has no valid entry'
        }
        $new = Get-NewestPin $tool $pin
        if ($new.Tag -eq $pin.version) {
            if ($new.Sha256 -ne $pin.sha256) { throw "the pinned sha256 is not GitHub's digest for $($pin.version)" }
            Write-Host "  [OK] $tool $($pin.version) is the newest release at least $MinAgeDays days old"
        } else {
            $behind += $new
            Write-Host "  [!!] $tool pinned $($pin.version), newest $($new.Tag) (published $($new.Published)), sha256 $($new.Sha256)"
        }
    } catch {
        $failed += $tool
        Write-Host "  [!!] $tool could not be checked: $($_.Exception.Message)" -ForegroundColor Yellow
    }
}

if ($Update -and $behind) {
    $text = [IO.File]::ReadAllText($ToolPinsFile)
    foreach ($new in $behind) {
        $pattern = '(?ms)^  "' + [regex]::Escape($new.Tool) + '": \{\r?\n.*?^  \}'
        if (-not [regex]::IsMatch($text, $pattern)) { throw "versions.json: no $($new.Tool) block to update" }
        $text = [regex]::Replace($text, $pattern, { param($m) Format-PinBlock $new })
    }
    # Parse the result before writing, so a bad edit never reaches the file.
    $null = $text | ConvertFrom-Json
    [IO.File]::WriteAllText($ToolPinsFile, $text, (New-Object Text.UTF8Encoding $false))
    Write-Host "  Updated versions.json: $(($behind | ForEach-Object { $_.Tool }) -join ', ')"
}

$names = @($behind | ForEach-Object { $_.Tool })
if ($failed) { Exit-WithResult 'failed' "could not check: $($failed -join ', ')" }
if ($names -and -not $Update) { Exit-WithResult 'behind' "$($names -join ', ') behind the newest release; run with -Update to change versions.json" }
if ($names) { Exit-WithResult 'ok' "updated $($names -join ', ') in versions.json; run the install scripts to install them" }
Exit-WithResult 'ok' "all $($Tools.Count) pins are the newest release at least $MinAgeDays days old"
