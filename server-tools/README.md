# Server tools

Optional programs that run beside Jarvis. Nothing here is needed for browsing, the library or the TV app.

| Script | What it does |
|---|---|
| `install-search-plugins.ps1` | Installs your own search plugins into qBittorrent ([docs/SOURCES.md](../docs/SOURCES.md)) |
| `install-search-tools.ps1` | Installs Jackett and FlareSolverr, and adds the sites you list |
| `install-warp.ps1` | Sends downloads and searches through Cloudflare WARP |
| `check-tool-versions.ps1` | Says which pinned tools are behind; `-Update` moves the pins |
| `linux/` | systemd units, the updater for a Linux server (`update.sh`, `install-updater.sh`), and the setup script for a spare Linux computer ([docs/DEVICES.md](../docs/DEVICES.md)) |
| `linux/backup.sh`, `linux/restore.sh` | Back up a Linux main server every night, and put a backup back ([docs/RECOVERY-LINUX.md](../docs/RECOVERY-LINUX.md)) |

## Pinned tool versions

The tools are pinned in `versions.json` at the repo root: a release tag, the asset name and its SHA-256. Each script installs exactly that version, refuses a download that does not match, and scans it with Windows Defender. If the version recorded in `%USERPROFILE%\JarvisTools` already matches the pin, the download is skipped.

`check-tool-versions.ps1` compares the pins with the newest release of each tool that is at least 7 days old. It changes nothing unless `-Update` is passed, which rewrites only the entries that are behind; then run the install scripts again. The hash is GitHub's published digest for the asset, read from the API. A release is only taken once it is a week old, so a bad one is normally pulled before anyone pins it.
