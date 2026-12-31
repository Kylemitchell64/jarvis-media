# Recovery: rebuild this server on another PC

A main server on Linux is backed up and rebuilt differently: [RECOVERY-LINUX.md](RECOVERY-LINUX.md).

For an agent (and the owner beside it) with a new Windows PC and the drive `scripts\backup.ps1` wrote. On that drive this file is `CLAUDE.md`, inside `JarvisBackup`. Paths below that start with `BACKUP\` mean that folder.

The result: Jarvis Media, Plex, qBittorrent, Jellyfin and go links as they were, at the same Tailscale addresses. If another computer runs Jarvis too, it has its own identity: never restore this backup onto it. The media is not in the backup; `BACKUP\media-list.txt` says what there was.

## Rules

- `jarvis-config.json`, `tv-signing`, `qbittorrent\settings` and `jackett` hold secrets. Copy them; never print them, read them back into chat, or commit them.
- The owner does every sign-in, password and administrator prompt.
- **Commands marked OWNER run in the owner's own PowerShell window, not from the agent.** The Claude desktop app is a packaged app: what it writes under `AppData` or HKCU goes to a private copy that Windows, Plex and qBittorrent never see. Give the command, wait, then check the result.
- Work through the steps in order and check each one before the next. If the old PC still runs, turn it off first: two servers with one name and one Plex identity confuse every device.
- Leave the backup drive as it is. Only read from it.

## 1. Check the backup

Read `BACKUP\backup-info.txt`: when it was made, and the old profile folder. Then compare every file with its hash:

```powershell
$b = 'D:\JarvisBackup'   # the drive's real letter
$bad = Get-Content "$b\manifest.sha256" -Encoding UTF8 | Where-Object { $h, $f = $_ -split '  ', 2; (Get-FileHash -LiteralPath "$b\$f").Hash -ne $h }
if ($bad) { $bad } else { 'all files match' }
```

A file that does not match is damaged. The bundle and `jarvis-config.json` are the two that matter most; without the rest the server still works, but starts with empty history.

## 2. Tools and code

1. OWNER: `winget install --id Git.Git -e` and `winget install --id GitHub.cli -e`, then `gh auth login` in a new window. GitHub is needed for updates, the TV app and go links, not for the site itself.
2. Clone the bundle twice: the folder to develop in, and the live copy.

```powershell
git clone -b main "$b\media-server-setup.bundle" "$env:USERPROFILE\media-server-setup"
git clone -b main "$b\media-server-setup.bundle" "$env:USERPROFILE\JarvisMedia"
```

3. In both, point `origin` at GitHub instead of the drive: `git remote set-url origin https://github.com/<owner>/media-server-setup.git`. The owner's account name is what `gh api user --jq .login` prints. Then `git pull` for anything newer than the backup.
4. Copy the settings and data into the live copy:

```powershell
Copy-Item "$b\jarvis-config.json" "$env:USERPROFILE\JarvisMedia\"
Copy-Item "$b\data" "$env:USERPROFILE\JarvisMedia\" -Recurse -Force
```

5. If there is a `BACKUP\tv-signing`, copy its files to `%USERPROFILE%\Videos\JARVIS-MEDIA`. GitHub's repository secrets hold the same key, so TV app builds go on working either way.
6. Copy `BACKUP\claude-memory` to the `memory` folder of this project under `%USERPROFILE%\.claude\projects\` once a session has been opened in `media-server-setup`.

From here on, read `AGENTS.md` in the clone too, and your own notes about the old PC if you keep any.

## 3. Setup

Create the media folders first, so Plex can be pointed at them. Best is the same paths as before (the top of `BACKUP\media-list.txt`), which needs the same Windows user name; otherwise use `Videos\Movies` and `Videos\TV Shows` and see step 4.

OWNER: run `%USERPROFILE%\JarvisMedia\Setup.cmd`. It finds the config, installs Node.js, Python, Plex and qBittorrent, your search sources and the extras you chose, registers the login task, and starts everything. At the Plex step the owner signs in and adds a Movies and a TV Shows library.

It ends with one `RESULT:` line. `ok` may name things still to do; do those before going on. On `failed`, fix what it says and run it again: what is already right is left alone.

Check: `http://127.0.0.1:8090/api/health` answers `ok`. The site only listens on this PC until step 5.

Then check the search sources. `BACKUP\qbittorrent\engines` and `BACKUP\jackett\Indexers` show which ones the old PC had. If plugins are missing, OWNER: `powershell -ExecutionPolicy Bypass -File server-tools\install-search-plugins.ps1` in `JarvisMedia`, with qBittorrent running. `server-tools\install-search-tools.ps1` adds the Jackett sites again. The saved settings files are for looking up a preference: Setup writes new ones that match the new PC, so do not copy them over whole.

## 4. Plex history

Restores what was watched, and the server's identity, so apps keep seeing the same server. Optional: skip it and Plex works, with an empty history.

1. In Plex's settings, Library, turn off "Empty trash automatically after every scan". The restored library lists files that are not here yet, and this keeps their entries.
2. OWNER, with the drive's letter filled in:

```powershell
$b = 'D:\JarvisBackup'
$plex = "$env:LOCALAPPDATA\Plex Media Server\Plug-in Support\Databases"
Stop-ScheduledTask JarvisMedia; Get-Process node, 'Plex*' -ErrorAction SilentlyContinue | Stop-Process -Force
Copy-Item $plex "$plex.before-restore" -Recurse
Remove-Item "$plex\*.db-wal", "$plex\*.db-shm" -ErrorAction SilentlyContinue
Copy-Item "$b\plex\*.db" $plex -Force
reg import "$b\plex\settings.reg"
Start-ScheduledTask JarvisMedia
```

   Jarvis is stopped as well because it starts Plex again when it is down. Close other Node.js programs first.
3. Open `http://localhost:32400/web`. If Plex asks, the owner signs in and claims the server.
4. If the profile folder is different, edit each library in Plex: add the new folder, then remove the old one.

To undo, stop both the same way and put `Databases.before-restore` back.

## 5. Tailscale, Jellyfin, go links

1. The owner deletes the old `jarvis` and `go` devices at https://login.tailscale.com/admin/machines. While they exist the new PC becomes `jarvis-1`, and the phone, the TV app and go links all look for `jarvis`.
2. OWNER, in an **administrator** PowerShell in `%USERPROFILE%\JarvisMedia`, one at a time. Each ends by saying whether it worked:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\admin\enable-tailscale.ps1
powershell -ExecutionPolicy Bypass -File scripts\admin\enable-jellyfin.ps1
powershell -ExecutionPolicy Bypass -File scripts\admin\enable-golinks.ps1
```

   Jellyfin asks for a new admin account and an API key; go links asks for a one-off Tailscale key. The saved links are used, since `data\golinks\links.db` is already in place.
3. Jellyfin's old accounts and history are in `BACKUP\jellyfin`. Use them only if the owner wants them and the installed version is the one in `versions.json`: stop the `JellyfinServer` service, keep a copy of `C:\ProgramData\Jellyfin\Server`, put the saved `data\jellyfin.db`, `config` and `root` in it (remove `jellyfin.db-wal` and `-shm`), start the service, and run `enable-jellyfin.ps1` again.

## 6. This PC as a server

- Windows must not sleep on mains power: `powercfg /change standby-timeout-ac 0`.
- The stack starts at Windows startup, with nobody signed in, once the owner has run `scripts\admin\enable-boot-start.ps1` (administrator, then reboot without signing in). Until then it starts at sign-in, so after a power cut the owner signs in, or turns on auto-login with `netplwiz`. When boot start has been proven, `scripts\admin\disable-autologin.ps1` turns auto-login off.
- Trade-off of boot start: programs it starts run in session 0, so qBittorrent and Plex show no window or tray icon. Use the qBittorrent Web UI on this PC, and do not open a second qBittorrent from the Start menu while it runs that way.
- `BACKUP\server-tools-local` holds the old PC's own scripts (fan logger, power modes). They are made for that hardware: do not install them on another model without reading them.

## 7. Check it

- `scripts\verify.ps1` ends with `RESULT: ok`.
- `/api/health` reports `ok` for TMDB, Plex, qBittorrent and Jellyfin.
- On the phone, with Tailscale on, the usual address opens Jarvis, and the TV app connects.
- Restart the PC, sign in, and check once more.

Then put your media back, going by `BACKUP\media-list.txt`. Set up a new backup: `scripts\backup.ps1 -Destination <drive>`.

## If the USB stick is missing or old

The other server keeps a daily copy of this PC's lists, go links and Plex watch history, in `data/kept/<this PC's name>/<time>` of its Jarvis folder. It has no secrets, so settings, passwords, keys and Jellyfin's accounts still come from the stick or are made anew.

1. On the other server, take the newest folder. `manifest.json` says when it was made and what was missing.
2. Copy its `data` folder over the one in the new Jarvis folder, with Jarvis stopped.
3. The two files in its `plex` folder are the same databases as `BACKUP\plex`: follow the Plex steps above with them.
