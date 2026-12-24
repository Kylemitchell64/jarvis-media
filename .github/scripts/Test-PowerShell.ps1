# Static checks for every PowerShell script in the repository. Nothing is run.
#
#   1. The file parses (PowerShell's own parser, so syntax errors fail CI
#      instead of failing on the PC at 3 AM).
#   2. The file is ASCII. Windows PowerShell 5.1 reads BOM-less files in the
#      ANSI code page, so a curly quote or dash silently changes the script.
#      A leading UTF-8 byte order mark is allowed.
#
# Usage: pwsh -NoProfile -File .github/scripts/Test-PowerShell.ps1 [-Root <dir>]
param(
    [string]$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
)

$ErrorActionPreference = 'Stop'
$failures = 0

$files = Get-ChildItem -Path $Root -Recurse -File -Include '*.ps1', '*.psm1' |
    Where-Object { $_.FullName -notmatch '[\\/](node_modules|\.git)[\\/]' }

foreach ($file in $files) {
    $relative = $file.FullName.Substring($Root.Length).TrimStart('\', '/')

    $tokens = $null
    $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
    foreach ($e in $errors) {
        Write-Host "${relative}:$($e.Extent.StartLineNumber): parse error: $($e.Message)"
        $failures++
    }

    $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
    $start = 0
    if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { $start = 3 }
    $line = 1
    for ($i = $start; $i -lt $bytes.Length; $i++) {
        if ($bytes[$i] -eq 10) { $line++ }
        elseif ($bytes[$i] -gt 127) {
            Write-Host "${relative}:${line}: non-ASCII byte 0x$('{0:X2}' -f $bytes[$i])"
            $failures++
            break
        }
    }
}

Write-Host "Checked $($files.Count) PowerShell files, $failures problem(s)."
if ($failures) { exit 1 }
