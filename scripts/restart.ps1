# Restarts the Jarvis Media server on the configured port.
. "$PSScriptRoot\common.ps1"

# The supervisor may be in a pause of minutes after crashes; the task below would
# not start a second one, so wake the first.
New-Item -ItemType File -Force $WakeFile | Out-Null

$proc = Get-JarvisProcess
if ($proc) { Stop-Process -Id $proc.ProcessId -Force }

# A running start.ps1 supervisor brings the server back by itself; give it a moment.
$up = $false
foreach ($i in 1..12) {
    Start-Sleep -Milliseconds 500
    if (Test-JarvisRunning) { $up = $true; break }
}
if (-not $up) {
    # Prefer the scheduled task: the server starts the rest of the stack, and a
    # program started from inside a packaged app (the Claude desktop app is one)
    # would get a private copy of AppData and HKCU instead of the real ones.
    if (Get-ScheduledTask -TaskName 'JarvisMedia' -ErrorAction SilentlyContinue) {
        Start-ScheduledTask -TaskName 'JarvisMedia'
    } else {
        $startScript = Join-Path $PSScriptRoot 'start.ps1'
        Start-Process powershell.exe -WindowStyle Hidden -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$startScript`""
    }
    foreach ($i in 1..30) {
        Start-Sleep -Milliseconds 500
        if (Test-JarvisRunning) { $up = $true; break }
    }
}

Remove-Item $WakeFile -Force -ErrorAction SilentlyContinue

if ($up) {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$(Get-JarvisPort)/api/health" -TimeoutSec 5
    Write-Host "Jarvis Media $($h.version) running on port $(Get-JarvisPort)  (tmdb: $($h.services.tmdb), plex: $($h.services.plex), qbt: $($h.services.qbt))"
    Write-Host "RESULT: ok - running commit $($h.commit)"
    exit 0
}
Write-Host "Server did not come up. See logs\jarvis.log, or run: node server.js --check" -ForegroundColor Red
Write-Host 'RESULT: failed - server did not come up'
exit 1
