# Downloads the latest TV app build from this repo's GitHub releases into tv\.
# The server then offers it at /tv.apk for the TV to install.
#
# Does nothing when the newest build is already here. A new one is downloaded
# beside the old one and only replaces it once it looks complete, so a failed
# download leaves the current build in place. Ends with one RESULT line.
. "$PSScriptRoot\common.ps1"

$dest = Join-Path $ProjectDir 'tv'
$apk = Join-Path $dest 'jarvis-tv.apk'
$versionFile = Join-Path $dest 'jarvis-tv.version'

function Read-Version([string]$path) {
    if (Test-Path $path) { "$(Get-Content $path -TotalCount 1)".Trim() } else { '' }
}
# An APK is a zip file, which starts with the letters PK.
function Test-Apk([string]$path) {
    if (-not (Test-Path $path)) { return $false }
    $head = @(Get-Content $path -Encoding Byte -TotalCount 2)
    return ($head.Count -eq 2 -and $head[0] -eq 0x50 -and $head[1] -eq 0x4B)
}

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
    Exit-WithResult 'failed' 'GitHub CLI (gh) is needed to download the TV app. Install it and sign in.'
}
Set-Location $ProjectDir
$current = Read-Version $versionFile
Write-Host "  Now: $(if (Test-Apk $apk) { if ($current) { "version $current" } else { 'a build with no version file' } } else { 'no TV app' })"

$temp = Join-Path ([IO.Path]::GetTempPath()) "jarvis-tv-$PID"
New-Item -ItemType Directory -Force $temp, $dest | Out-Null
$status = 'failed'
try {
    gh release download tv-latest --pattern 'jarvis-tv.version' --dir $temp --clobber
    $newest = Read-Version (Join-Path $temp 'jarvis-tv.version')
    if ($LASTEXITCODE -ne 0 -or $newest -notmatch '^\d+(\.\d+)+$') {
        $detail = "could not get the newest version. Is 'gh' signed in, and has the 'TV app' workflow run on main?"
    } elseif ($newest -eq $current -and (Test-Apk $apk)) {
        $status = 'ok'
        $detail = "already on the newest build ($current), nothing changed"
    } else {
        gh release download tv-latest --pattern 'jarvis-tv.apk' --dir $temp --clobber
        $newApk = Join-Path $temp 'jarvis-tv.apk'
        if ($LASTEXITCODE -ne 0 -or -not (Test-Apk $newApk)) {
            $detail = "downloading version $newest failed; the current build was kept"
        } else {
            Move-Item $newApk $apk -Force -ErrorAction Stop
            Move-Item (Join-Path $temp 'jarvis-tv.version') $versionFile -Force -ErrorAction Stop
            $status = 'ok'
            $detail = 'version {0} ready ({1:N1} MB)' -f $newest, ((Get-Item $apk).Length / 1MB)
        }
    }
} catch {
    $detail = $_.Exception.Message
} finally {
    Remove-Item $temp -Recurse -Force -ErrorAction SilentlyContinue
}

if ($status -eq 'ok') { Write-Host "  On the TV, download:  $(Get-JarvisAddress)/tv.apk" }
Exit-WithResult $status $detail
