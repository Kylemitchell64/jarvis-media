# Prints the ports the tray app needs, one per line: jarvis=<port> and plex=<port>.
# Read-only. The values come from common.ps1, the same helpers the other scripts use,
# so the tray app never parses jarvis-config.json or .env itself.
. "$PSScriptRoot\common.ps1"

"jarvis=$(Get-JarvisPort)"
"plex=$(Get-EnvValue 'PLEX_PORT' '32400')"
