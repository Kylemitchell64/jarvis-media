# Turns off Windows auto-login, so the PC waits at the sign-in screen after a
# power cut. Jarvis, Plex and qBittorrent still start: they start at boot
# (scripts\admin\enable-boot-start.ps1). Run once, from an ADMINISTRATOR PowerShell
# signed in as the owner, only after a reboot has shown that Jarvis came up
# without anyone signing in:
#
#   powershell -ExecutionPolicy Bypass -File scripts\admin\disable-autologin.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\admin\disable-autologin.ps1 -RemoveStoredPassword
#
# It refuses unless all of this is true:
#   - the JarvisMedia task is in the boot form (enable-boot-start.ps1)
#   - the node.exe that answers on the port is in session 0 and started after the
#     last boot, so the boot task started it and nobody's sign-in did
#   - /api/health answers ok, with plex and qbt "ok"
# Then it sets AutoAdminLogon to 0 in HKLM Winlogon and reads it back.
#
# The stored password (DefaultPassword) is never read or printed. Only its name
# is checked. With it present, auto-login is off but the password stays in the
# registry; -RemoveStoredPassword removes it.
#
# Rollback (the owner's own step, it asks for the password): run netplwiz, tick
# "Users must enter a user name and password to use this computer", and sign in
# with the password when asked.
#
# Ends with one RESULT line.
param([switch]$RemoveStoredPassword)

$ErrorActionPreference = 'Stop'
# Anything unexpected still ends with the RESULT line.
trap {
    Write-Host "RESULT: failed - $($_.Exception.Message)"
    exit 1
}
. (Join-Path $PSScriptRoot '..\common.ps1')

$WinlogonKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'

function Say([string]$text, [string]$color = 'Gray') { Write-Host "  $text" -ForegroundColor $color }
function Ok([string]$text) { Say "[OK] $text" 'Green' }
function Warn([string]$text) { Say "[!!] $text" 'Yellow' }
function Step([string]$text) { Write-Host "`n  $text" -ForegroundColor Cyan }

# Why auto-login must stay on, or '' when Jarvis has shown that it starts without
# a sign-in. Pure: the caller gathers the task, the process, the boot time and the health.
function Get-AutoLogonRefusal($Task, $Process, $LastBoot, $Health) {
    if (-not (Test-JarvisBootForm $Task)) { return 'the JarvisMedia task does not start at boot yet; run scripts\admin\enable-boot-start.ps1' }
    if (-not $Process) { return 'no Jarvis server is running on the port' }
    # A server started by a sign-in would pass the health check too, so who started it matters.
    if ([int]$Process.SessionId -ne 0) { return "the running server is in session $($Process.SessionId), so a sign-in started it" }
    if ($Process.CreationDate -lt $LastBoot) { return 'the running server started before the last boot' }
    if (-not $Health) { return 'the server does not answer /api/health' }
    if (-not $Health.ok -or $Health.services.plex -ne 'ok' -or $Health.services.qbt -ne 'ok') {
        return "health is not ok (plex: $($Health.services.plex), qbt: $($Health.services.qbt))"
    }
    return ''
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Warn 'Run this from an administrator PowerShell (right-click PowerShell > Run as administrator).'
    Exit-WithResult 'refused' 'not an administrator'
}

Step 'Checking that Jarvis started at boot'
$task = Get-ScheduledTask -TaskName 'JarvisMedia' -ErrorAction SilentlyContinue
$proc = Get-JarvisProcess
$lastBoot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime
$health = $null
if ($proc) {
    try { $health = Invoke-RestMethod -Uri "http://127.0.0.1:$(Get-JarvisPort)/api/health" -TimeoutSec 8 } catch { $health = $null }
}
$why = Get-AutoLogonRefusal $task $proc $lastBoot $health
if ($why) { Exit-WithResult 'refused' "$why; reboot without signing in, check the site from the phone, and try again" }
Ok 'The JarvisMedia task starts at boot; the running server started at boot (session 0) and is healthy'

Step 'Auto-login'
$autoLogon = (Get-ItemProperty -Path $WinlogonKey -Name AutoAdminLogon -ErrorAction SilentlyContinue).AutoAdminLogon
Say "AutoAdminLogon now: $(if ($null -eq $autoLogon) { '(not set)' } else { $autoLogon })"
if ($autoLogon -ne '0') {
    Set-ItemProperty -Path $WinlogonKey -Name AutoAdminLogon -Value '0' -Type String
    $readBack = (Get-ItemProperty -Path $WinlogonKey -Name AutoAdminLogon).AutoAdminLogon
    if ($readBack -ne '0') { Exit-WithResult 'failed' 'AutoAdminLogon did not read back as 0' }
    Ok 'AutoAdminLogon set to 0'
} else {
    Ok 'Auto-login is already off'
}

# Names only: reading the value would put the password on screen or in a log.
$hasStored = (Get-Item -Path $WinlogonKey).Property -contains 'DefaultPassword'
$storedNote = ''
if ($hasStored) {
    if ($RemoveStoredPassword) {
        Remove-ItemProperty -Path $WinlogonKey -Name DefaultPassword
        if ((Get-Item -Path $WinlogonKey).Property -contains 'DefaultPassword') { Exit-WithResult 'failed' 'the stored password did not go' }
        Ok 'Stored password removed'
    } else {
        Warn 'A stored password (DefaultPassword) is still in Winlogon. Run again with -RemoveStoredPassword to remove it.'
        $storedNote = '; a stored password is still in the registry (see the warning above)'
    }
}

Exit-WithResult 'ok' "auto-login is off; Jarvis starts at boot without a sign-in$storedNote. To undo, the owner runs netplwiz"
