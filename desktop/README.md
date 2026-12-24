# Jarvis Media tray app

`Jarvis Media.exe` sits in the notification area and shows whether Jarvis Media and its services are working:

- **Green**: Jarvis answers and every service it checks is running.
- **Amber**: a service is down, or could not be checked.
- **Red**: Jarvis does not answer.

The colour comes with a shape (tick, exclamation mark, cross) and with words in the tooltip, so it is never the only signal.

Right-click the icon for the menu: **Open Jarvis** (default browser), **Control center**, **Restart Jarvis**, **Open logs folder**, **Update now** and **Quit**. Left-click opens the control center: one card per service (Jarvis Media, Plex, Jellyfin, qBittorrent, Tailscale, go links) with its state in words and the actions that make sense for it.

Quit closes only the tray app. It never stops the server. A restart or update that is already running finishes on its own.

## Build and run

Needs only the Windows PowerShell and C# compiler that Windows 11 already has (.NET Framework 4.8). Nothing is downloaded and no package is installed.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build.ps1         # build
powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build.ps1 -Test   # build and run the tests
```

The output is `desktop\out\Jarvis Media.exe`. That folder is git-ignored; do not commit the exe. Run it from there, or copy it into the Jarvis Media folder (the folder that holds `server.js`). The app finds the project by looking at its own folder and up to four folders above it, then at `%USERPROFILE%\JarvisMedia`.

The app does not start at sign-in and does not install itself. That is the installer's job.

An unsigned exe shows a Windows SmartScreen warning the first time it runs ("More info", then "Run anyway"). A paid code-signing certificate would remove it.

## How it works

- **State**: `/api/health` on `127.0.0.1` with a 3 second timeout, every 10 seconds, off the UI thread. It covers Jarvis, Plex, Jellyfin and qBittorrent. Tailscale is read with `tailscale status --json` (only the backend state is used). Go links are checked by whether `golink.exe` is running, which is not a network check.
- **Ports**: read through `scripts\get-port.ps1`, which uses the existing `common.ps1` helpers. The app never reads `jarvis-config.json` or `.env` itself.
- **Actions**: Restart runs `scripts\restart.ps1` and Update now runs `scripts\update.ps1`, both hidden, with no arguments. The app shows the script's last `RESULT:` line. Both ask first, and their buttons are disabled while one runs. Nothing else is run.
- **One copy**: a second start asks the first to show its control center, then exits.

## Layout

| Path | What it is |
|---|---|
| `src\Core\Status.cs` | Service states, the board, the tray colour and tooltip |
| `src\Core\HealthReader.cs` | Reads and parses `/api/health` |
| `src\Core\ScriptRunner.cs` | Runs the fixed scripts and reads the RESULT line; reads the ports |
| `src\Core\Probes.cs` | Tailscale and go links checks; finds the project folder |
| `src\TrayApp.cs`, `src\ControlCenter.cs`, `src\TrayIcons.cs`, `src\Program.cs` | The window and tray (not unit tested; checked by running the app) |
| `tests\Tests.cs` | Console tests for the core; run by `build.ps1 -Test` |
| `app.manifest` | Per-monitor DPI awareness, Windows 10 and 11, no administrator rights |

The CI workflow is `.github/workflows/desktop.yml`. It builds and tests on Windows for changes under `desktop/` and uploads the exe as an artifact.
