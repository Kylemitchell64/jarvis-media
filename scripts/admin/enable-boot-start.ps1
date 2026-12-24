# Starts Jarvis Media when Windows starts, before anyone signs in, so that
# Windows auto-login can be turned off (scripts\admin\disable-autologin.ps1).
# Run once, from an ADMINISTRATOR PowerShell signed in as the owner:
#
#   powershell -ExecutionPolicy Bypass -File scripts\admin\enable-boot-start.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\admin\enable-boot-start.ps1 -Undo   # back to sign-in
#
# The JarvisMedia task keeps its action (conhost, then scripts\start.ps1) and
# changes only how it starts:
#   - trigger: at startup, 30 s after it, instead of at sign-in
#   - principal: the owner's account, logon type S4U ("run whether the user is
#     signed in or not"), so no password is stored; run level Limited as before
# Why the owner's account and not a service: Jarvis reads Plex's token from the
# owner's registry, and the stack programs keep their settings in the owner's
# AppData. A service would not see either.
#
# Trade-off: a program started at boot runs in session 0, so qBittorrent and Plex
# show no window or tray icon. Use the qBittorrent Web UI on this PC, and do not
# open a second qBittorrent from the Start menu while it runs that way.
#
# This does not restart or stop the running server. Reboot, wait without signing
# in, and check the site from the phone. Then run disable-autologin.ps1.
#
# Ends with one RESULT line. Before a change, the task as it was is saved in
# backups\boot-start\<time>\JarvisMedia.xml; put it back with
#   Register-ScheduledTask -TaskName JarvisMedia -Xml (Get-Content <file> -Raw) -Force
param([switch]$Undo)

$ErrorActionPreference = 'Stop'
# Anything unexpected still ends with the RESULT line.
trap {
    Write-Host "RESULT: failed - $($_.Exception.Message)"
    exit 1
}
. (Join-Path $PSScriptRoot '..\common.ps1')

$TaskName = 'JarvisMedia'
$BackupRoot = Join-Path $ProjectDir 'backups\boot-start'

function Say([string]$text, [string]$color = 'Gray') { Write-Host "  $text" -ForegroundColor $color }
function Ok([string]$text) { Say "[OK] $text" 'Green' }
function Warn([string]$text) { Say "[!!] $text" 'Yellow' }
function Step([string]$text) { Write-Host "`n  $text" -ForegroundColor Cyan }

# The SID of an account name (or of a SID string already), or '' when it is unknown.
function Get-AccountSid([string]$account) {
    if (-not $account) { return '' }
    if ($account -match '^S-1-') { return $account }
    try { return (New-Object Security.Principal.NTAccount $account).Translate([Security.Principal.SecurityIdentifier]).Value }
    catch { return '' }
}

function Describe-Start($t) {
    $logon = [string]$t.Principal.LogonType
    $level = [string]$t.Principal.RunLevel
    "starts at '$(Get-JarvisStartMode $t)', logon type $logon, run level $level, time limit $($t.Settings.ExecutionTimeLimit)"
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Warn 'Run this from an administrator PowerShell (right-click PowerShell > Run as administrator).'
    Exit-WithResult 'refused' 'not an administrator'
}

# The owner is whoever already runs the task. An administrator prompt can come
# from another account, and that account must not take the task over.
Step 'Checking the account'
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) { Exit-WithResult 'refused' "there is no scheduled task $TaskName; run scripts\install.ps1 first" }
$owner = [string]$task.Principal.UserId
$ownerSid = Get-AccountSid $owner
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if (-not $ownerSid -or $ownerSid -ne $currentSid) {
    Exit-WithResult 'refused' "the task runs as another account than this one; run this from the account that owns it"
}
Ok "Owner: this account"

Step 'Current state'
Say (Describe-Start $task)

$form = if ($Undo) { 'login' } else { 'boot' }
$alreadyRight = if ($Undo) { (Get-JarvisStartMode $task) -eq 'login' } else { Test-JarvisBootForm $task }
if ($alreadyRight) {
    Ok 'Already set that way; nothing changed'
    Exit-WithResult 'ok' "already starts $(if ($Undo) { 'at sign-in' } else { 'at startup' }); nothing changed"
}

if ($Undo) {
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $owner
    $runAs = New-ScheduledTaskPrincipal -UserId $owner -LogonType Interactive -RunLevel Limited
} else {
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $trigger.Delay = $JarvisStartupDelay
    # S4U: runs with nobody signed in and stores no password.
    $runAs = New-ScheduledTaskPrincipal -UserId $owner -LogonType S4U -RunLevel Limited
}
# Same as install.ps1, plus IgnoreNew (Windows' default) so a second start cannot run beside the first.
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew

Step 'Saving the task as it is now'
$dir = Join-Path $BackupRoot (Get-Date -Format 'yyyyMMdd-HHmmss')
New-Item -ItemType Directory -Force $dir | Out-Null
$xmlFile = Join-Path $dir "$TaskName.xml"
[IO.File]::WriteAllText($xmlFile, (Export-ScheduledTask -TaskName $TaskName), (New-Object Text.UTF8Encoding $false))
Ok "Saved: $xmlFile"

Step "Applying: start at $(if ($Undo) { 'sign-in' } else { 'startup' })"
try {
    Set-ScheduledTask -TaskName $TaskName -Trigger $trigger -Principal $runAs -Settings $settings | Out-Null
} catch {
    Exit-WithResult 'failed' "could not change the task ($($_.Exception.Message)); the task as it was is saved in $dir"
}

$after = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
$readBack = if ($Undo) { (Get-JarvisStartMode $after) -eq 'login' } else { Test-JarvisBootForm $after }
Say "Now: $(Describe-Start $after)"
if (-not $readBack) { Exit-WithResult 'failed' "the task did not read back as $form; the task as it was is saved in $dir" }
Ok 'Read back and checked'

if ($Undo) {
    Exit-WithResult 'ok' "Jarvis starts at sign-in again. Nothing was restarted, so the running server keeps running until the next start. Saved: $xmlFile"
}
Warn 'Programs started at boot run in session 0: qBittorrent and Plex show no window or tray icon.'
Warn 'Use the qBittorrent Web UI on this PC, and do not open a second qBittorrent from the Start menu while it runs that way.'
Say 'Next: reboot, wait without signing in, and check the site from the phone. Then run disable-autologin.ps1.' 'White'
Exit-WithResult 'ok' "Jarvis starts at Windows startup for $owner, with nobody signed in. Nothing was restarted. Saved: $xmlFile"
