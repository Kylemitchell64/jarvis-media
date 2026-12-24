# Trial of a new commit before the live server is stopped. update.ps1 dot-sources
# this file. The commit is checked out in a temporary git worktree and started
# beside the live server, on a spare port, in trial mode (JARVIS_TRIAL=1): no
# background job, no contact with Plex, qBittorrent or TMDB, every change refused.
# Only when it answers healthy with the new commit does the live site change.
#
# Nothing here changes the live folder: the worktree lives in the temp folder,
# and the trial reads no config, so it never sees a secret.

$TrialFirstPort = 8091
$TrialLastPort = 8099
$TrialTimeoutSec = 120

# A commit from before trial mode has no switch in its config. Starting it
# would start its background work, so update.ps1 never trials such a commit.
function Test-TrialCapable([string]$Commit, [string]$ProjectDir) {
    $source = git -C $ProjectDir show "$($Commit):src/config.js" 2>$null
    return ($LASTEXITCODE -eq 0 -and (($source -join "`n") -match 'JARVIS_TRIAL'))
}

# The first free port of the trial range that is not the live one, or $null.
function Get-TrialPort([int]$LivePort) {
    foreach ($port in $TrialFirstPort..$TrialLastPort) {
        if ($port -eq $LivePort) { continue }
        if (-not (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) { return $port }
    }
    return $null
}

# A junction is a link to another folder. Remove the link itself (rmdir without
# /s); never recurse through it, which would delete the live node_modules.
# Returns $false when a link is still there afterwards.
function Remove-Junction([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $true }
    $item = Get-Item -LiteralPath $Path -Force
    if (-not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $true }
    cmd /c rmdir "$Path" | Out-Null
    return -not (Test-Path -LiteralPath $Path)
}

# Check the commit out in a new worktree, detached, so the live branch is untouched.
function New-TrialWorktree([string]$Worktree, [string]$Commit, [string]$ProjectDir) {
    git -C $ProjectDir worktree add --detach --quiet $Worktree $Commit | Out-Null
    return ($LASTEXITCODE -eq 0)
}

# Dependencies. When package.json and package-lock.json match the live copy's,
# the trial reads the live node_modules through a junction (nothing is written
# there). Otherwise it runs the same install update.ps1 runs, in the trial folder.
function Set-TrialDependencies([string]$Worktree, [string]$Commit, [string]$LiveCommit, [string]$ProjectDir) {
    $liveModules = Join-Path $ProjectDir 'node_modules'
    git -C $ProjectDir diff --quiet $LiveCommit $Commit -- package.json package-lock.json
    $unchanged = ($LASTEXITCODE -eq 0)
    if ($unchanged -and (Test-Path -LiteralPath $liveModules)) {
        New-Item -ItemType Junction -Path (Join-Path $Worktree 'node_modules') -Target $liveModules | Out-Null
        return (Test-Path -LiteralPath (Join-Path $Worktree 'node_modules'))
    }
    Push-Location $Worktree
    try {
        npm ci --omit=dev --silent | Out-Null
        return ($LASTEXITCODE -eq 0)
    } finally {
        Pop-Location
    }
}

# Starts the trial server. The child inherits this process's environment, so the
# three variables are set only for the start and put back right after.
function Start-TrialServer([string]$Worktree, [int]$Port, [string]$DataDir, [string]$Node) {
    $names = 'PORT', 'JARVIS_TRIAL', 'JARVIS_TRIAL_DATA'
    $before = @{}
    foreach ($name in $names) { $before[$name] = [Environment]::GetEnvironmentVariable($name) }
    try {
        [Environment]::SetEnvironmentVariable('PORT', "$Port")
        [Environment]::SetEnvironmentVariable('JARVIS_TRIAL', '1')
        [Environment]::SetEnvironmentVariable('JARVIS_TRIAL_DATA', $DataDir)
        return Start-Process -FilePath $Node -ArgumentList 'server.js' -WorkingDirectory $Worktree -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput (Join-Path $DataDir 'trial-out.txt') -RedirectStandardError (Join-Path $DataDir 'trial-err.txt')
    } finally {
        foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $before[$name]) }
    }
}

# Healthy means: /api/health answers ok with this commit, and the home page is
# served. Returns $null when healthy, otherwise one short reason.
function Wait-TrialHealthy([int]$Port, [string]$Commit, $Process) {
    $deadline = (Get-Date).AddSeconds($TrialTimeoutSec)
    $seen = ''
    # Windows PowerShell gives no exit code for these processes; the caller adds
    # the server's last line to the reason.
    if (-not $Process) { return 'the trial server did not start' }
    while ((Get-Date) -lt $deadline) {
        if ($Process.HasExited) { return 'the trial server stopped early' }
        try {
            $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 5
            if ($h.ok -and $h.commit -and $Commit.StartsWith([string]$h.commit)) {
                $page = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 5
                if ($page.StatusCode -eq 200) { return $null }
                $seen = "home page answered $($page.StatusCode)"
            } elseif ($h.commit) {
                $seen = "health reports commit $($h.commit)"
            }
        } catch { }
        # A refused connection can take seconds here, so the exit is checked again
        # after each attempt, not only before it.
        if ($Process.HasExited) { return 'the trial server stopped early' }
        Start-Sleep -Seconds 2
    }
    if ($seen) { return "$seen, not $($Commit.Substring(0, 7)), within $TrialTimeoutSec s" }
    return "not healthy within $TrialTimeoutSec s"
}

# Stops exactly the process Start-TrialServer returned, by its id, and waits for it to exit.
function Stop-TrialServer($Process) {
    if (-not $Process -or $Process.HasExited) { return }
    Stop-Process -Id $Process.Id -Force -ErrorAction SilentlyContinue
    $Process.WaitForExit(10000) | Out-Null
}

# The last line the trial server wrote, to say why it failed. One line, short.
function Get-TrialLastLine([string]$DataDir) {
    foreach ($name in 'trial-err.txt', 'trial-out.txt') {
        $file = Join-Path $DataDir $name
        if (-not (Test-Path -LiteralPath $file)) { continue }
        $last = Get-Content -LiteralPath $file -ErrorAction SilentlyContinue | Where-Object { $_.Trim() } | Select-Object -Last 1
        if ($last) {
            $text = ($last -replace '\s+', ' ').Trim()
            return $text.Substring(0, [Math]::Min(160, $text.Length))
        }
    }
    return ''
}

# Removes the trial's worktree and temp data. The node_modules link goes first,
# so nothing below walks into the live node_modules. Returns $null when all is
# gone, otherwise why something was kept.
function Remove-TrialFiles([string]$Worktree, [string]$DataDir, [string]$ProjectDir) {
    if ($Worktree -and (Test-Path -LiteralPath $Worktree)) {
        if (-not (Remove-Junction (Join-Path $Worktree 'node_modules'))) {
            return 'the trial folder was kept: its node_modules link could not be removed'
        }
        git -C $ProjectDir worktree remove --force $Worktree 2>$null | Out-Null
        if (Test-Path -LiteralPath $Worktree) { Remove-Item -LiteralPath $Worktree -Recurse -Force }
    }
    git -C $ProjectDir worktree prune 2>$null | Out-Null
    if ($DataDir -and (Test-Path -LiteralPath $DataDir)) { Remove-Item -LiteralPath $DataDir -Recurse -Force }
    if (($Worktree -and (Test-Path -LiteralPath $Worktree)) -or ($DataDir -and (Test-Path -LiteralPath $DataDir))) {
        return 'some trial files could not be removed'
    }
    return $null
}

# Runs the whole trial for one commit. Returns $null when the commit starts healthy
# in trial mode, otherwise one line saying why. Everything it made is removed in
# every case.
function Invoke-Trial([string]$Commit, [string]$LiveCommit, [string]$ProjectDir, [int]$LivePort) {
    $port = Get-TrialPort $LivePort
    if (-not $port) { return "no free port from $TrialFirstPort to $TrialLastPort" }
    $node = Get-NodeExe
    if (-not $node) { return 'node.exe was not found' }

    $stamp = Get-Date -Format 'yyyyMMddHHmmss'
    $short = $Commit.Substring(0, 7)
    $temp = [IO.Path]::GetTempPath()
    $worktree = Join-Path $temp "jarvis-trial-$stamp-$short"
    $dataDir = Join-Path $temp "jarvis-trial-data-$stamp-$short"
    $process = $null
    # The result is set here and returned after the finally, so the cleanup runs
    # before the caller sees it.
    $result = $null
    try {
        Write-Host "Trial: starting $short beside the live server on port $port (trial mode)"
        if (-not (New-TrialWorktree $worktree $Commit $ProjectDir)) {
            $result = "could not check out $short in a temporary folder"
        } elseif (-not (Set-TrialDependencies $worktree $Commit $LiveCommit $ProjectDir)) {
            $result = 'npm ci failed in the trial folder'
        } else {
            New-Item -ItemType Directory -Force $dataDir | Out-Null
            $process = Start-TrialServer $worktree $port $dataDir $node
            $result = Wait-TrialHealthy $port $Commit $process
            if ($result) {
                $tail = Get-TrialLastLine $dataDir
                if ($tail) { $result = "$result; last line: $tail" }
            }
        }
    } catch {
        $result = "trial error: $($_.Exception.Message -replace '\s+', ' ')"
    } finally {
        Stop-TrialServer $process
        # A folder that cannot be removed is reported, not fatal: the live site is
        # still untouched, and the next trial prunes the worktree record.
        $left = Remove-TrialFiles $worktree $dataDir $ProjectDir
        if ($left) { Write-Host "Trial cleanup: $left" -ForegroundColor Yellow }
    }
    return $result
}
