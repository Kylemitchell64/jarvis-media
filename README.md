# Jarvis Media

Your own movies and shows, on your own server, with a streaming-style home screen. Put your Blu-ray and DVD rips and home videos on a PC at home, and browse and play them from your phone, computer or TV through [Plex](https://www.plex.tv) or [Jellyfin](https://jellyfin.org).

- **Bring your own media.** Drop a video in the Import folder, say which movie it is, and Jarvis names it, files it and tells Plex.
- **One place for everyone at home:** a home screen, search, My List, a TV app, and a Live TV channel made from your own episodes.
- **Private.** It runs on your PC and is reached from your home network or your own [Tailscale](https://tailscale.com) network. **Never expose it to the internet.**

No media is included. Jarvis can also manage downloads through qBittorrent; it comes with no search plugins or site lists of its own ([docs/DOWNLOADS.md](docs/DOWNLOADS.md)). Use it only for media you have the right to copy or download.

What is being worked on next: [docs/ROADMAP.md](docs/ROADMAP.md).

## Add your own movies

1. Make a video file from a disc you own, with the tool you prefer and where your law allows it. Jarvis does not rip or decrypt discs.
2. Put the file (`.mkv`, `.mp4`, `.m4v`, `.avi`, `.mov`, `.wmv`, `.ts` or `.m2ts`) in a folder named `Import` beside your Movies library folder, on the same drive.
3. Open Jarvis, go to **Library**, and tap **Which movie?** next to the file.

Jarvis moves it to `Movies\<Title> (<year>)\` and asks Plex to scan it. It never overwrites a movie you already have. Importing needs Plex and handles movies; put TV episodes in `TV Shows\<Show>\Season NN\` yourself, then tap **Refresh** in the Library.

## Set up (one click)

1. On this repository's GitHub page, click **Code › Download ZIP** and unzip it anywhere.
2. **Restoring a PC?** Put your `jarvis-config.json` in the unzipped folder, or keep it in `Videos\JARVIS-MEDIA\`. On a PC that already has Jarvis, its own config is used instead; `Setup.cmd -Config <file>` puts another one in its place.
3. Double-click **`Setup.cmd`**.

Setup then does everything:

- **installs what's missing** (it asks first): Node.js, Python, qBittorrent, and Plex Media Server,
- **asks only what it can't work out:** your free [TMDB key](https://www.themoviedb.org/settings/api) (it opens the page), and whether you want deleting (with a PIN),
- **lets you choose the optional parts** (each asked once, then remembered in the config):
  - **stop sharing downloads as soon as they finish** (recommended), or share them for 30 minutes first. Changeable anytime on the Downloads tab,
  - **extra search tools** (Jackett + FlareSolverr, for sites you list yourself),
  - **Cloudflare WARP for downloads and searches** ([docs/DOWNLOADS.md](docs/DOWNLOADS.md)),
- **sets up qBittorrent** for you: the Web UI, download folders and any [search sources of your own](docs/SOURCES.md). You don't touch its settings,
- **installs Jarvis** to `%USERPROFILE%\JarvisMedia`, makes it start at every login, and starts it,
- **saves your config** and a backup copy in `Videos\JARVIS-MEDIA\`,
- **opens a page with the link for your phone** and step-by-step setup for an Android TV device (also at `http://<pc-ip>:8090/connect.html`).

New Plex installs need one manual step: sign in and add your Movies and TV folders. Setup opens Plex and waits for you. To allow deleting from Jarvis, turn on *Settings › Library › Allow media deletion* in Plex.

Run Setup again anytime: it keeps your settings, only fixes what's missing or different, and says what that was. Jarvis restarts only if something it uses changed.

**Updating:** a copy from *Download ZIP* can't update itself. Download the newest ZIP and run `Setup.cmd` again; your settings are kept. A `git clone` copy updates with `scripts\update.ps1`; on a Linux server see [Updating on Linux](docs/DEVICES.md#updating-on-linux).

**Setting up many PCs:** `Setup.cmd -Unattended` asks nothing and uses the defaults. It needs a config file with `tmdbApiKey` set; `downloads.stopSeedingWhenDone`, `extras.moreSearchSites` and `extras.warp` in that file decide the optional parts (unattended, the extras are only added when the file says `true`). Copy one PC's `jarvis-config.json` to set up the next one exactly the same way.

> Run Setup from File Explorer or a normal PowerShell window, not from inside another app. A packaged app (like the Claude desktop app) gets a private copy of AppData and the registry, which Windows can't see.

### Your config file

Everything about one install lives in **`jarvis-config.json`**: TMDB key, delete PIN, port, download folders, qBittorrent login, and which programs Jarvis keeps running. The template is [`jarvis-config.example.json`](jarvis-config.example.json).

- **Keep the backup** in `Videos\JARVIS-MEDIA\`, next to your Movies and TV Shows folders. Copy it somewhere safe too (a USB stick or cloud drive). To rebuild a PC, or set up another media server the same way, run Setup with that file. `backupFolder` in the config changes where the backup goes.
- **It holds secrets,** so don't share or commit it. It's gitignored.
- **Older installs** that used `.env` are converted automatically the first time Setup runs.

## What it does

- **Browse**: trending, popular, genres, streaming services, Hot Picks, and a 100+ movie browser. Titles you already have are marked or hidden.
- **Title page**: cast, trailer, where it streams, Play in Plex, My List, thumbs up and down, and what you have per season (aired episodes only). A title you have also says which computer or drive it is on.
- **Thumbs and holding a title**: a title you turn down leaves the suggestions but stays in search and your Library; the *Turned down* list in Settings undoes it. Thumbs are each person's own. Hold a title (long press, right click or the menu key) to add it to My List or turn it down.
- **Holiday episodes**: a week before a holiday and again on the day, Jarvis offers that holiday's episodes of the shows you watch (in the library or on My List; for the owner, also watched before). A seasonal icon in the header lists them, and a show's page has buttons for its holiday episodes. Add them all, by show or one by one, after seeing the size; members send a request instead. Episodes are found by title and description, and the owner can correct them by hand. Settings switches the question off, altogether or per holiday.
- **Import**: files your own rips into the Movies library under the right title and year.
- **Downloads (optional)**: manage downloads in qBittorrent, with progress on the title page ([docs/DOWNLOADS.md](docs/DOWNLOADS.md)).
- **Library**: everything in Plex with sizes and free space, filtered by computer or drive when there is more than one. Refresh asks Plex to scan for new files.
- **Delete**: remove a movie, show, season or episode, or a download and its file. Deletes ask for your PIN, and 5 wrong tries lock deleting for 15 minutes.
- **My List**, **TV mode** (remote-friendly), and **notifications** under the bell.

## It looks after itself

- **One task starts everything.** The `JarvisMedia` scheduled task runs `scripts\start.ps1`, which keeps the site running. It starts at sign-in, or at Windows startup once `scripts\admin\enable-boot-start.ps1` has been run. The site then starts your torrent client and media server, and restarts either if it stops. It checks every 5 minutes and whenever someone opens the site.
- **Start at boot (optional, administrator).** With it, Jarvis, Plex and qBittorrent come up with nobody signed in, so Windows auto-login can be turned off (`scripts\admin\disable-autologin.ps1`, after a reboot has proven it). The trade-off: a program started at boot runs in session 0, so qBittorrent and Plex show no window or tray icon. Use the qBittorrent Web UI on this PC, and do not open a second qBittorrent from the Start menu while it runs that way.
- **Search sources stay up to date.** Every day Jarvis updates the official qBittorrent plugins. It does **not** contact download sites on its own: sites are only searched when you search. `POST /api/sources/check` test-searches every source on demand and switches dead ones off (and recovered ones back on). Community plugins are never auto-installed; you get a notice to review an update instead. Details are in [docs/SOURCES.md](docs/SOURCES.md).
- **Jackett + FlareSolverr (optional).** `server-tools\install-search-tools.ps1` installs [Jackett](https://github.com/Jackett/Jackett), which searches the sites you add to it, and [FlareSolverr](https://github.com/FlareSolverr/FlareSolverr), which Jackett uses for sites with a browser check. No sites are added unless you list them ([docs/SOURCES.md](docs/SOURCES.md)). Both come only from their own GitHub releases: the version pinned in `versions.json`, checked against the pinned SHA-256 and scanned by Windows Defender before anything runs. They listen on this PC only, and Jarvis keeps them running. The same release listed by several sites shows once.
- **Updates reach every screen.** After `scripts\update.ps1`, open pages (including the TV app) reload themselves once nothing is open.

**Different setup?** Run `scripts\configure-stack.ps1` and pick your torrent client (qBittorrent, Transmission, Deluge, other) and media server (Plex, Jellyfin, Emby, other), plus extras like Sonarr. Note that Find Downloads needs qBittorrent and the Library tab needs Plex; other programs are just kept running.

## Security model

Jarvis is built for a trusted home network and has no login. What protects it:

- **Only this network:** the server answers only to its own addresses and names, never to a site pretending to be it. Changes must come from the Jarvis page itself; another website can't make your browser send them.
- **Deleting needs the PIN.** Five wrong guesses lock that device for 15 minutes, and 20 across all devices lock everyone.
- **Search results are untrusted.** Only magnet links and public web addresses are handed to qBittorrent: no local files, no network shares, no addresses on your network. Site plugins run with Python by full path.
- **Secrets stay put.** The Plex token is read from Windows and never sent to the browser, and torrent trackers and paths aren't either. `jarvis-config.json` and its backup are readable only by your Windows user.

Don't forward the port on your router or put Jarvis on the internet.

## Watch on the TV (Android TV or Google TV)

1. On the PC, once: `powershell -ExecutionPolicy Bypass -File scripts\get-tv-app.ps1`
2. On the TV, install **Downloader** (by AFTVnews) from the Play Store. Then go to *Settings › System › About* and click *Android TV OS build* 7 times, and under *Settings › Apps › Security & restrictions › Unknown sources* allow Downloader.
3. In Downloader, open the address the script printed and install it: `http://<pc-ip>:8090/tv.apk`, or with Tailscale access `<your Jarvis address>/tv.apk` (the TV needs Tailscale signed in first).

The app shows the live site, so fixes reach it without reinstalling. To update the app itself, open the same address in Downloader again; the new version installs over the old one. Builds are signed with a fixed key, kept in the repository secrets `TV_KEYSTORE_B64` and `TV_KEYSTORE_PASSWORD`. Builds made before that key existed must be uninstalled once first. No sideloading? Open `http://<pc-ip>:8090/?tv=1` in any TV browser. A DHCP reservation for the PC in your router keeps the address from changing.

## Settings (`jarvis-config.json`)

Edit the file, then run `scripts\restart.ps1`, or just run Setup again.

| Setting | Default | What it does |
|---|---|---|
| `tmdbApiKey` | *(required)* | Movie and TV data |
| `deletePin` | *(off)* | PIN for deleting (4+ characters). Empty turns deleting off |
| `port` | `8090` | Port this site uses |
| `downloads.folder` / `incompleteFolder` | `Videos\Movies\Downloads` / `Videos\incomplete` | Where qBittorrent saves; keep it inside a Plex library folder |
| `downloads.tvFolder` | the Plex TV library's folder | Where TV downloads go, as `<Show>\Season NN\` (an existing show folder is reused) |
| `downloads.firstDrive` | none | An extra drive for films and shows: `{ "folder": "/mnt/extra/media", "keepFreeGB": 5 }`. Make `movies` and `tv` folders in it yourself and add them to the libraries. Downloads are made in this computer's own folders. Settings, Storage chooses a backup drive and can copy what was watched there, and free up this computer's own disk after that ([details](docs/DEVICES.md#storage-and-backups)). What this computer has no room for is downloaded straight to the drive, which can be slow. Unplugged, its titles leave Plex and Jellyfin until it is back |
| `downloads.stopSeedingWhenDone` | `true` | Stop sharing a download the moment it finishes (qBittorrent's share limit). `false` = share until it leaves qBittorrent. Also on the Downloads tab |
| `downloads.seedRemoveMinutes` | `30` | Minutes after finishing before a torrent leaves qBittorrent (file kept). `0` = never |
| `downloads.searchSourcesFolder` | `search-sources` in the Jarvis folder | Your own search sources ([docs/SOURCES.md](docs/SOURCES.md)) |
| `extras.moreSearchSites` / `extras.warp` | `false` / `false` | Setup installs Jackett + FlareSolverr / the WARP tunnel and adds them to the stack. `false` removes them from the stack |
| `qbittorrent.host` / `port` / `webUiUser` / `webUiPassword` | `localhost` / `8080` / made by Setup | qBittorrent's Web UI |
| `plex.host` / `port` / `token` | `127.0.0.1` / `32400` / *(read from Windows)* | Plex; the token is only needed if Plex runs under another Windows user |
| `disk.mediaDrive` / `lowDiskGB` | this drive / `10` | Free-space display and low-space alert |
| `captions.removeDescriptions` | `false` | Take descriptions of sounds and actions out of English captions. Also in Settings, Downloads ([details](docs/CAPTIONS.md)) |
| `allowedHosts` | `[]` | Extra names the site may be opened by |
| `stack.services` | qBittorrent + Plex | Programs Jarvis starts and keeps running (`scripts\configure-stack.ps1`) |

Paths may use `%USERPROFILE%` and other Windows variables. Without a config file, Jarvis falls back to the older `.env`, which uses the same settings by their old names (`TMDB_API_KEY`, `DELETE_PIN`, …).

## Scripts

| Script | What it does |
|---|---|
| `Setup.cmd` (`scripts\install.ps1`) | Set up or repair everything; restore from a config file |
| `scripts\restart.ps1` | Restart the site and print its status |
| `scripts\update.ps1` | Get the latest version. First it starts that version beside the live site on another port (trial mode: no background jobs, no contact with Plex, qBittorrent or TMDB, no changes) and deploys only if it comes up healthy; then restart and refresh the TV app. `-SkipTrial` skips the trial, `-DryRun` changes nothing |
| `scripts\backup.ps1 -Destination D:\` | Copy everything but the media to a USB drive and check it; `docs/RECOVERY.md` rebuilds a PC from it. The drive then holds passwords: keep it safe |
| `server-tools/linux/backup.sh`, `restore.sh` | The same for a Linux server: a nightly backup and a tested way back ([docs/RECOVERY-LINUX.md](docs/RECOVERY-LINUX.md)) |
| `scripts\configure-stack.ps1` | Choose your torrent client, media server and extras; the search helpers and WARP stay as Setup left them |
| `scripts\admin\enable-boot-start.ps1` | Administrator, once: start Jarvis at Windows startup, before sign-in. `-Undo` goes back to sign-in. Does not restart the server; reboot after it |
| `scripts\admin\disable-autologin.ps1` | Administrator, once, after a reboot has proven boot start: turn off Windows auto-login. Refuses unless Jarvis is up, healthy and started at boot. `-RemoveStoredPassword` also removes the stored password |
| `scripts\get-tv-app.ps1` | Download the newest TV app, if this PC does not have it yet |
| `server-tools\install-search-plugins.ps1` | Install your own search plugins into qBittorrent |
| `server-tools\install-search-tools.ps1` | Install or update Jackett + FlareSolverr (verified, local-only) and add the sites you list |
| `server-tools\install-warp.ps1` | Send torrents and searches through Cloudflare WARP (free); `-WireOnly` just re-points qBittorrent and Jackett |

These end with one `RESULT: ok` or `RESULT: failed` line that says what happened.

A failed trial (`RESULT: failed - the trial of ...`) leaves the live site as it was. The trial's temporary folder and data are deleted either way. Each deploy adds one line to `logs\deploy.log`, and a failed trial is written there too.

### Roll back

| To undo | Do |
|---|---|
| A Setup run | `Setup.cmd -Config <file>` with the config from before, kept in `backups\pre-setup` in the install folder. For qBittorrent, close it and copy the `qBittorrent.ini.bak-<time>` file Setup named over `qBittorrent.ini` |
| An update | `scripts\update.ps1 -Commit <previous commit>`; `logs\deploy.log` names it. A deploy that is not healthy goes back by itself |
| A stack choice | Run `scripts\configure-stack.ps1` again with the previous choices; it prints them first as `Now:` |
| Start at boot | `scripts\admin\enable-boot-start.ps1 -Undo` (administrator) puts the sign-in start back. The task as it was is saved in `backups\boot-start` |
| Auto-login off | Owner runs `netplwiz` and ticks *Users must enter a user name and password*, then enters the password. Only the owner can do this |
| A TV app download | Nothing to undo on the PC: a failed download keeps the current build. Android does not install an older version over a newer one, so uninstall the app on the TV first |

## If something's wrong

- **Run `node server.js --check`.** It tests the config, TMDB, qBittorrent, Plex, your stack and disk space, and says what's wrong.
- **Logs** are in `logs\jarvis.log`.
- **Search finds little or nothing:** open `http://<pc-ip>:8090/api/sources` to see which sources work. `POST /api/sources/check` re-tests them now.
- **A movie doesn't appear in Plex:** tap *Library › Refresh*.

## Development

```powershell
npm install
npm run check      # lint + typecheck + tests
npm run dev        # restart on change
```

The **Setup test (clean Windows)** workflow runs Setup on a fresh Windows machine on GitHub, as a new user would after *Download ZIP*, and checks the result. Run it from the Actions tab after changing Setup.

How the code is organised: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). How to propose a change: [CONTRIBUTING.md](CONTRIBUTING.md). Security problems: [SECURITY.md](SECURITY.md).

Movie data comes from [TMDB](https://www.themoviedb.org). This product uses the TMDB API but is not endorsed or certified by TMDB. Jarvis Media is not affiliated with Plex, Jellyfin, qBittorrent, Tailscale or Cloudflare.

## License

[MIT](LICENSE). Programs that Setup installs keep their own licenses.
