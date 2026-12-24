# Deploys the newest commit on main whose CI passed, and rolls back by itself
# if the server does not come up healthy on it.
#
#   scripts\update.ps1              deploy the newest green commit on main
#   scripts\update.ps1 -DryRun      say what would be deployed, change nothing
#   scripts\update.ps1 -Commit abc1234
#                                   deploy that commit (it must be on main and green)
#   scripts\update.ps1 -SkipCiCheck deploy the tip of main without asking GitHub
#                                   (for when GitHub is unreachable; use with care)
#   scripts\update.ps1 -SkipTrial   deploy without first starting the commit beside
#                                   the live server (see scripts\trial.ps1)
#
# Steps: refuse over local changes; pick the target; trial it beside the live
# server (a temporary worktree, trial mode, a spare port: it must answer healthy
# with the new commit); copy the config and data/ to
# backups\pre-deploy\<time>-<commit>; fast-forward; npm ci; restart; wait for
# /api/health. If install, restart or health fails, check out the previous
# commit again, restore the config, reinstall and restart. Every deploy is one
# line in logs\deploy.log.
#
# A failed trial stops the deploy before the live site is touched. A commit from
# before trial mode is deployed without one, since it would start background work.
#
# Ends with one RESULT line. Roll back by hand: -Commit <the previous commit>,
# which logs\deploy.log names; the config and data/ from before each deploy are
# in backups\pre-deploy.
param(
    [string]$Commit,
    [switch]$DryRun,
    [switch]$SkipCiCheck,
    [switch]$SkipTrial
)

. "$PSScriptRoot\common.ps1"
. "$PSScriptRoot\trial.ps1"
Set-Location $ProjectDir

# A slow start has taken about 2 minutes; rolling back over that would undo a good deploy.
$HealthTimeoutSec = 180
$BackupsKept = 10
$GreenRunsChecked = 30
$BackupRoot = Join-Path $ProjectDir 'backups\pre-deploy'
$DeployLog = Join-Path $ProjectDir 'logs\deploy.log'
# Holds the last good commit from the checkout until the deploy or its rollback is
# healthy. Found at the start, it means the last run was cut off (a power cut, a
# closed window): the checkout then says nothing about what is installed or running.
$InProgress = Join-Path $ProjectDir 'logs\deploy-in-progress'

# In a window that stays open, a script that ends does not let go of its files.
function Close-DeployLock { if ($script:deployLock) { $script:deployLock.Dispose(); $script:deployLock = $null } }
trap { Close-DeployLock; break }
function Finish([string]$status, [string]$message) { Close-DeployLock; Exit-WithResult $status $message }
function Fail([string]$message) { Finish 'failed' $message }
function Short([string]$sha) { if ($sha) { $sha.Substring(0, [Math]::Min(7, $sha.Length)) } else { '' } }

function Write-DeployLog([string]$result, [string]$from, [string]$to, [string]$detail = '') {
    New-Item -ItemType Directory -Force (Split-Path $DeployLog) | Out-Null
    $line = '{0} {1} {2} -> {3} {4}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss'), $result, (Short $from), (Short $to), $detail
    Add-Content -Path $DeployLog -Value $line.TrimEnd() -Encoding ascii
}

# Healthy means /api/health answers ok and, when the server reports its
# commit, that it is the one just deployed (not an old process still running).
function Wait-Healthy([string]$sha) {
    $deadline = (Get-Date).AddSeconds($HealthTimeoutSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $h = Invoke-RestMethod -Uri "http://127.0.0.1:$(Get-JarvisPort)/api/health" -TimeoutSec 5
            if ($h.ok -and (-not $h.commit -or $sha.StartsWith([string]$h.commit))) { return $true }
        } catch { }
        Start-Sleep -Seconds 2
    }
    return $false
}

# The commit the server reports, or '' when it does not answer or does not say.
function Get-RunningCommit {
    try { return [string](Invoke-RestMethod -Uri "http://127.0.0.1:$(Get-JarvisPort)/api/health" -TimeoutSec 5).commit } catch { return '' }
}

function Install-Packages {
    $global:LASTEXITCODE = 1 # a missing npm sets no exit code, and the last one was git's 0
    # Caught here, or the trap above would end the script where it has to roll back.
    try { npm ci --omit=dev --silent } catch { Write-Host "npm ci: $($_.Exception.Message)" -ForegroundColor Red; return $false }
    return ($LASTEXITCODE -eq 0)
}

# Its output is hidden: it gives up sooner than Wait-Healthy, so its own RESULT
# line can say failed for a server that is still starting. Wait-Healthy decides.
function Restart-Site {
    try { & "$PSScriptRoot\restart.ps1" 6>$null } catch { Write-Host "restart.ps1: $($_.Exception.Message)" -ForegroundColor Yellow }
}

# --- Preconditions ---------------------------------------------------------------------------
if (-not (Test-Path (Join-Path $ProjectDir '.git')) -or -not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Host "This copy wasn't installed with git (for example from Download ZIP), so it can't update itself." -ForegroundColor Yellow
    Write-Host "To update: download the newest ZIP, unzip it, and run Setup.cmd again. Your settings are kept." -ForegroundColor Yellow
    Fail 'this copy was not installed with git; nothing changed'
}
if (-not $DryRun) {
    # One deploy at a time: two would check out and install over each other.
    New-Item -ItemType Directory -Force (Split-Path $DeployLog) | Out-Null
    try { $deployLock = [IO.File]::Open((Join-Path $ProjectDir 'logs\deploy.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
    catch {
        $sharingViolation = 32
        if (($_.Exception.GetBaseException().HResult -band 0xFFFF) -eq $sharingViolation) { Fail 'another deploy is running; nothing changed. See logs\deploy.log when it is done.' }
        Fail "logs\deploy.lock could not be opened; nothing changed. $($_.Exception.GetBaseException().Message)"
    }
}
if (git status --porcelain) {
    if (Test-Path $InProgress) { Write-Host 'The last deploy was cut off, which may be where these changes come from.' -ForegroundColor Yellow }
    Fail 'This folder has uncommitted changes. Commit or discard them first.'
}
$branch = git rev-parse --abbrev-ref HEAD
if ($branch -ne 'main') { Fail "This copy is on branch '$branch'. The live copy deploys main only." }

git fetch --quiet origin main
if ($LASTEXITCODE -ne 0) { Fail 'git fetch failed. Is the PC online?' }
$current = git rev-parse HEAD
$interrupted = $false
if (Test-Path $InProgress) {
    $lastGood = git rev-parse --verify --quiet "$("$(Get-Content $InProgress -TotalCount 1)".Trim())^{commit}"
    if ($lastGood) {
        $interrupted = $true
        $current = $lastGood
        Write-Host "The last deploy was cut off, so this one is done in full. Before it: $(Short $current)." -ForegroundColor Yellow
    }
}

# Jarvis starts at boot or at sign-in through the JarvisMedia task. Its trigger was
# once found missing (cause unknown), which leaves Jarvis off after a reboot, so
# every deploy puts a sign-in trigger back if the task has no trigger at all.
# A task with a trigger, in either form, is left as it is.
$task = Get-ScheduledTask -TaskName 'JarvisMedia' -ErrorAction SilentlyContinue
if (-not $DryRun -and $task -and -not (Get-JarvisStartMode $task) -and -not @($task.Triggers | Where-Object { $_ -and $_.Enabled }).Count) {
    try {
        $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        Set-ScheduledTask -TaskName 'JarvisMedia' -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) -ErrorAction Stop | Out-Null
        Write-Host "Startup: the JarvisMedia task had no start trigger; added the sign-in one back" -ForegroundColor Yellow
        Write-DeployLog 'startup-trigger-restored' '' ''
    } catch {
        Write-Host "Startup: the JarvisMedia task has no start trigger and it could not be added. Run scripts\install.ps1." -ForegroundColor Red
    }
} elseif (-not $DryRun -and $task -and -not (Get-JarvisStartMode $task)) {
    # Has triggers, but none that starts Jarvis (a startup trigger under an account that
    # cannot run without a sign-in, say). Left alone: the fix is the owner's choice.
    Write-Host "Startup: the JarvisMedia task has triggers, but none starts Jarvis. Run scripts\admin\enable-boot-start.ps1 or scripts\install.ps1." -ForegroundColor Yellow
}

# --- Pick the target -------------------------------------------------------------------------
if ($SkipCiCheck) {
    $target = if ($Commit) { git rev-parse --verify --quiet "$Commit^{commit}" } else { git rev-parse origin/main }
    if (-not $target) { Fail "No commit '$Commit'." }
    Write-Host 'Skipping the CI check, as asked.' -ForegroundColor Yellow
} else {
    if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { Fail 'GitHub CLI (gh) is needed to check CI. Install it, or use -SkipCiCheck.' }
    $runs = gh run list --workflow ci.yml --branch main --status success --limit $GreenRunsChecked --json headSha 2>$null | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $null -eq $runs) { Fail 'Could not ask GitHub which commits passed CI (gh auth status?). Use -SkipCiCheck to deploy anyway.' }
    $green = @{}
    foreach ($r in @($runs)) { $green[[string]$r.headSha] = $true }

    $target = $null
    if ($Commit) {
        $full = git rev-parse --verify --quiet "$Commit^{commit}"
        if (-not $full) { Fail "No commit '$Commit'." }
        git merge-base --is-ancestor $full origin/main
        if ($LASTEXITCODE -ne 0) { Fail "$(Short $full) is not on main." }
        if (-not $green[$full]) { Fail "CI has not passed on $(Short $full)." }
        $target = $full
    } else {
        foreach ($sha in (git rev-list --max-count=$GreenRunsChecked origin/main)) {
            if ($green[$sha]) { $target = $sha; break }
        }
        if (-not $target) { Fail "None of the last $GreenRunsChecked commits on main has passed CI." }
        $tip = git rev-parse origin/main
        if ($target -ne $tip) {
            Write-Host "The newest commit, $(Short $tip), has not passed CI (yet); using $(Short $target)." -ForegroundColor Yellow
        }
    }
}

$running = Get-RunningCommit
$behind = $running -and -not $target.StartsWith($running)
if ($target -eq $current -and -not $interrupted -and -not $behind) {
    if (Test-JarvisRunning) { Finish 'ok' "already on $(Short $current) and running, nothing changed" }
    Fail "already on $(Short $current), but Jarvis does not answer. Run scripts\restart.ps1; see logs\jarvis.log."
}
git merge-base --is-ancestor $current $target
$forward = ($LASTEXITCODE -eq 0)
$summary = git log --oneline "$current..$target" 2>$null
Write-Host "Deploying $(Short $current) -> $(Short $target)$(if (-not $forward) { ' (older: a rollback)' })"
if ($summary) { $summary | ForEach-Object { Write-Host "  $_" } }
if ($DryRun) { Finish 'ok' "dry run: would deploy $(Short $target), nothing changed" }

# --- Trial -----------------------------------------------------------------------------------
# The target starts beside the live server first, in trial mode, and only a
# healthy trial lets the live site change. Its worktree and data are removed
# whatever happens.
$trialNote = 'no trial'
if ($interrupted) {
    # The trial may borrow the live node_modules, which the cut-off install can have left broken.
    Write-Host 'No trial: the packages of the cut-off deploy cannot be trusted.' -ForegroundColor Yellow
} elseif ($SkipTrial) {
    Write-Host 'Trial skipped, as asked.' -ForegroundColor Yellow
} elseif (-not (Test-TrialCapable $target $ProjectDir)) {
    Write-Host "$(Short $target) predates trial mode, so it is deployed without a trial." -ForegroundColor Yellow
} else {
    $trialFailure = Invoke-Trial $target $current $ProjectDir (Get-JarvisPort)
    if ($trialFailure) {
        Write-DeployLog 'trial-failed' $current $target $trialFailure
        Fail "the trial of $(Short $target) failed ($trialFailure). The live site was not changed."
    }
    $trialNote = 'trial ok'
    Write-Host "Trial: $(Short $target) starts and is healthy in trial mode." -ForegroundColor Green
}

# --- Back up ---------------------------------------------------------------------------------
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $BackupRoot "$stamp-$(Short $current)"
New-Item -ItemType Directory -Force $backup | Out-Null
# These copies hold the same secrets as the config: for this Windows user only.
icacls $BackupRoot /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F" /grant:r '*S-1-5-18:(OI)(CI)F' /Q | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "Could not limit who can read $BackupRoot." -ForegroundColor Yellow }
foreach ($item in 'jarvis-config.json', '.env', 'stack.json', 'data') {
    $path = Join-Path $ProjectDir $item
    if (Test-Path $path) { Copy-Item $path $backup -Recurse -Force }
}
# The other computers' data (src/keptCopies.js) does not change with a deploy, and would be kept ten times over.
Remove-Item (Join-Path $backup 'data\kept') -Recurse -Force -ErrorAction SilentlyContinue
Get-ChildItem $BackupRoot -Directory | Sort-Object Name -Descending | Select-Object -Skip $BackupsKept |
    ForEach-Object { Remove-Item $_.FullName -Recurse -Force }
Write-Host "Backup: $backup"

# --- Deploy ----------------------------------------------------------------------------------
$failure = $null
New-Item -ItemType Directory -Force (Split-Path $InProgress) | Out-Null
Set-Content -Path $InProgress -Value $current -Encoding ascii
git -c advice.detachedHead=false checkout --quiet -B main $target
if ($LASTEXITCODE -ne 0) { $failure = 'checkout failed' }
elseif (-not (Install-Packages)) { $failure = 'npm ci failed' }
else {
    Restart-Site
    if (-not (Wait-Healthy $target)) { $failure = "not healthy within $HealthTimeoutSec s" }
}

if (-not $failure) {
    Remove-Item $InProgress -Force
    Write-DeployLog 'ok' $current $target $trialNote
} else {
    Write-Host "Deploy failed ($failure). Rolling back to $(Short $current)..." -ForegroundColor Red
    git checkout --quiet -B main $current
    $config = Join-Path $backup 'jarvis-config.json'
    if (Test-Path $config) { Copy-Item $config (Join-Path $ProjectDir 'jarvis-config.json') -Force }
    $restored = (Install-Packages)
    Restart-Site
    $healthy = $restored -and (Wait-Healthy $current)
    Write-DeployLog 'rolled-back' $current $target $failure
    if ($healthy) { Remove-Item $InProgress -Force }
    if ($healthy) { Fail "$(Short $target) was rolled back ($failure). Back on $(Short $current) and healthy; see logs\jarvis.log." }
    Fail "$(Short $target) was rolled back ($failure), but $(Short $current) is not healthy either. See logs\jarvis.log; the backup is in $backup."
}

# Keep the TV app the PC serves at /tv.apk on the newest build. Not fatal:
# the TV app shows the live site, so site fixes reach it without a new APK.
$gotTvApp = $false
try { & "$PSScriptRoot\get-tv-app.ps1" 6>$null; $gotTvApp = $LASTEXITCODE -eq 0 } catch { }
$tvApp = if ($gotTvApp) { 'TV app on the newest build' } else { 'TV app not refreshed, the current build was kept' }
Finish 'ok' "deployed $(Short $target) and healthy ($trialNote); $tvApp"
