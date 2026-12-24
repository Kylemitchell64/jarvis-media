# Read-only health check for the qBittorrent setup. Changes nothing.
# Ends with one RESULT line: ok, or failed with what is wrong.
. "$PSScriptRoot\common.ps1"
$ini = "$env:APPDATA\qBittorrent\qBittorrent.ini"
$eng = "$env:LOCALAPPDATA\qBittorrent\nova3\engines"
$problems = New-Object System.Collections.Generic.List[string]

function Show([string]$label, $value) { '{0,-20}: {1}' -f $label, $value }

$running = [bool](Get-Process qbittorrent -ErrorAction SilentlyContinue)
Show 'qBittorrent running' $running
if (-not $running) { $problems.Add('qBittorrent is not running') }

Show 'Web UI password set' ([bool](Select-String -Path $ini -Pattern '^(WebUI\\)?Password_PBKDF2=.+' -Quiet -ErrorAction SilentlyContinue))

# The Web UI must listen on loopback only: localhost logins skip the password.
$qbtPort = Get-QbtPort
$listen = @(Get-NetTCPConnection -LocalPort $qbtPort -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $_.LocalAddress } | Sort-Object -Unique)
Show "Port $qbtPort listens on" ($(if ($listen.Count) { $listen -join ', ' } else { 'nothing' }))
if (-not $listen.Count) { $problems.Add("nothing listens on port $qbtPort") }
$wide = @($listen | Where-Object { $_ -notin '127.0.0.1', '::1' })
if ($wide.Count) { $problems.Add("Web UI is reachable beyond this PC ($($wide -join ', ')); run configure-qbt.ps1 with qBittorrent closed") }

try {
    $r = Invoke-WebRequest -Uri "$(Get-QbtUrl)/" -UseBasicParsing -TimeoutSec 8
    Show 'Web UI on localhost' "HTTP $($r.StatusCode)"
} catch {
    Show 'Web UI on localhost' "FAILED: $($_.Exception.Message)"
    $problems.Add("Web UI does not answer on 127.0.0.1:$qbtPort")
}

# No task of its own: the JarvisMedia task starts Jarvis, which starts
# and watches qBittorrent (src/stack.js). It starts at boot or at sign-in.
$task = Get-ScheduledTask -TaskName 'JarvisMedia' -ErrorAction SilentlyContinue
$startMode = Get-JarvisStartMode $task
Show 'Autostart (Jarvis)' ($(if ($task) { "$($task.State), starts $(if ($startMode -eq 'boot') { 'at boot' } elseif ($startMode -eq 'login') { 'at sign-in' } else { 'nowhere' })" } else { 'missing' }))
if (-not $task) { $problems.Add('scheduled task JarvisMedia is missing, so nothing starts qBittorrent after a reboot') }
elseif (-not $startMode) { $problems.Add('scheduled task JarvisMedia has no trigger that starts it, so nothing starts qBittorrent after a reboot') }

Show 'Search plugins' ((Get-ChildItem $eng -Filter *.py -ErrorAction SilentlyContinue | ForEach-Object { $_.BaseName }) -join ', ')
Show 'Python line in log' (Select-String -Path "$env:LOCALAPPDATA\qBittorrent\logs\qbittorrent.log" -Pattern 'Found Python executable' -ErrorAction SilentlyContinue | Select-Object -Last 1).Line
$d = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='C:'"
Show 'C: free' ('{0:N1} GB' -f ($d.FreeSpace / 1GB))

if ($problems.Count) {
    "RESULT: failed - $($problems -join '; ')"
    exit 1
}
"RESULT: ok - qBittorrent is running, on localhost only, and starts $(if ($startMode -eq 'boot') { 'at boot' } else { 'at sign-in' })"
exit 0
