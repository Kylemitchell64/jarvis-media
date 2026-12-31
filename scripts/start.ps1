# Starts Jarvis Media hidden and keeps it running: if the server exits
# unexpectedly it is started again, with a growing pause between attempts.
# Run at startup or sign-in by the scheduled task "JarvisMedia". Exits at once if a server
# is already answering on the port; otherwise it stays, so its RESULT line only
# appears when there is nothing (left) for it to supervise.
. "$PSScriptRoot\common.ps1"

if (Test-JarvisRunning) { Exit-WithResult 'ok' "already running on port $(Get-JarvisPort), nothing started" }
$node = Get-NodeExe
if (-not $node) { Exit-WithResult 'failed' 'Node.js not found; run Setup.cmd' }

# Tells the server that it is started again when it ends, so Settings can offer a restart.
$env:JARVIS_SUPERVISED = '1'
$MaxPauseSeconds = 300
$pause = 2
Remove-Item $WakeFile -Force -ErrorAction SilentlyContinue
while ($true) {
    $started = Get-Date
    $proc = Start-Process -FilePath $node -ArgumentList 'server.js' -WorkingDirectory $ProjectDir -WindowStyle Hidden -PassThru
    $proc.WaitForExit()
    # Someone else (restart.ps1, another supervisor) may already have it running again.
    Start-Sleep -Seconds 1
    if (Test-JarvisRunning) { Exit-WithResult 'ok' 'the server is running under another supervisor' }
    # It ran for a while before dying: treat the next attempt as a fresh start.
    if (((Get-Date) - $started).TotalMinutes -gt 5) { $pause = 2 }
    # In short steps, so restart.ps1 can end a long pause after the cause is fixed.
    $woken = $false
    foreach ($i in 1..$pause) {
        if (Test-Path $WakeFile) { $woken = $true; break }
        Start-Sleep -Seconds 1
    }
    Remove-Item $WakeFile -Force -ErrorAction SilentlyContinue
    if ($woken) { $pause = 2 } else { $pause = [Math]::Min($pause * 2, $MaxPauseSeconds) }
}
