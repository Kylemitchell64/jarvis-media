# Builds the Jarvis Media tray app into desktop\out with the C# compiler that comes with
# Windows (.NET Framework 4.8). Nothing is downloaded and no package is installed.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build.ps1          build the app
#   powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build.ps1 -Test    build, then run the tests
#
# Exit code 0 when everything built (and the tests passed); 1 otherwise.
param(
    [switch]$Test
)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$repo = Split-Path -Parent $here
$out = Join-Path $here 'out'

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
    Write-Host "The C# compiler was not found at $csc. It comes with Windows 11 (.NET Framework 4.8)."
    exit 1
}
New-Item -ItemType Directory -Force $out | Out-Null

$core = @(Get-ChildItem (Join-Path $here 'src\Core') -Filter *.cs | ForEach-Object { $_.FullName })
$ui = @(Get-ChildItem (Join-Path $here 'src') -Filter *.cs | ForEach-Object { $_.FullName })
$exe = Join-Path $out 'Jarvis Media.exe'
$manifest = Join-Path $here 'app.manifest'

Write-Host "Building $exe"
$appArgs = @(
    '/nologo', '/target:winexe', '/optimize+', '/platform:anycpu',
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Runtime.Serialization.dll',
    "/win32manifest:$manifest", "/out:$exe"
) + $core + $ui
& $csc @appArgs
if ($LASTEXITCODE -ne 0) {
    Write-Host 'The app did not build.'
    exit 1
}

if ($Test) {
    $testExe = Join-Path $out 'JarvisTray.Tests.exe'
    $testFiles = @(Get-ChildItem (Join-Path $here 'tests') -Filter *.cs | ForEach-Object { $_.FullName })
    Write-Host "Building $testExe"
    $testArgs = @(
        '/nologo', '/target:exe', '/optimize-', '/platform:anycpu',
        '/r:System.Runtime.Serialization.dll', "/out:$testExe"
    ) + $core + $testFiles
    & $csc @testArgs
    if ($LASTEXITCODE -ne 0) {
        Write-Host 'The tests did not build.'
        exit 1
    }

    # The repository root lets the tests run scripts/get-port.ps1 for real.
    & $testExe $repo
    if ($LASTEXITCODE -ne 0) {
        Write-Host 'Tests failed.'
        exit 1
    }
    Write-Host 'Tests passed.'
}

Write-Host "Built $exe"
exit 0
