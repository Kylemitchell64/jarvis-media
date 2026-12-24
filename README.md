# Jarvis Media

A streaming-style dashboard for a home media PC. Browse what's trending, see what's already in your Plex or Jellyfin library, manage downloads, and clean up, from your phone, computer or TV.

**No content and no download sources are included.** Find Downloads searches only the sources you add yourself ([docs/SOURCES.md](docs/SOURCES.md)). Use it for things you have the right to download.

It runs on the same Windows PC as Plex and qBittorrent and is meant for your home network only. **Never expose it to the internet.**

## Set up (one click)

1. On this repository's GitHub page, click **Code › Download ZIP** and unzip it anywhere.
2. **Restoring a PC?** Put your `jarvis-config.json` in the unzipped folder, or keep it in `Videos\JARVIS-MEDIA\`. On a PC that already has Jarvis, its own config is used instead; `Setup.cmd -Config <file>` puts another one in its place.
3. Double-click **`Setup.cmd`**.

Setup then does everything:

- **installs what's missing** (it asks first): Node.js, Python, qBittorrent, and Plex Media Server,
- **asks only what it can't work out:** your free [TMDB key](https://www.themoviedb.org/settings/api) (it opens the page), and whether you want deleting (with a PIN) and phone notifications,
- **lets you choose the optional parts** (each asked once, then remembered in the config):
  - **stop sharing downloads as soon as they finish** (recommended), or share them for 30 minutes first. Changeable anytime on the Downloads tab,
  - **extra search tools** (Jackett + FlareSolverr, for sites you list yourself),
  - **a free VPN for downloads and searches** (Cloudflare WARP; Plex and the rest of the PC are unaffected),
- **sets up qBittorrent** for you: the Web UI, download folders and any [search sources of your own](docs/SOURCES.md). You don't touch its settings,
- **installs Jarvis** to `%USERPROFILE%\JarvisMedia`, makes it start at every login, and starts it,
- **saves your config** and a backup copy in `Videos\JARVIS-MEDIA\`,
- **opens a page with the link for your phone** and step-by-step setup for a Chromecast or other TV (also at `http://<pc-ip>:8090/connect.html`).

New Plex installs need one manual step: sign in and add your Movies and TV folders. Setup opens Plex and waits for you. To allow deleting from Jarvis, turn on *Settings › Library › Allow media deletion* in Plex.

Run Setup again anytime: it keeps your settings, only fixes what's missing or different, and says what that was. Jarvis restarts only if something it uses changed.

**Updating:** a copy from *Download ZIP* can't update itself. Download the newest ZIP and run `Setup.cmd` again; your settings are kept. A `git clone` copy updates with `scripts\update.ps1`.

**Setting up many PCs:** `Setup.cmd -Unattended` asks nothing and uses the defaults. It needs a config file with `tmdbApiKey` set; `downloads.stopSeedingWhenDone`, `extras.moreSearchSites` and `extras.warp` in that file decide the optional parts (unattended, the extras are only added when the file says `true`). Copy one PC's `jarvis-config.json` to set up the next one exactly the same way.

> Run Setup from File Explorer or a normal PowerShell window, not from inside another app. A packaged app (like the Claude desktop app) gets a private copy of AppData and the registry, which Windows can't see.

### Your config file

Everything about one install lives in **`jarvis-config.json`**: TMDB key, delete PIN, notification topic, port, download folders, qBittorrent login, and which programs Jarvis keeps running. The template is [`jarvis-config.example.json`](jarvis-config.example.json).

- **Keep the backup** in `Videos\JARVIS-MEDIA\`, next to your Movies and TV Shows folders. Copy it somewhere safe too (a USB stick or cloud drive). To rebuild a PC, or set up another media server the same way, run Setup with that file. `backupFolder` in the config changes where the backup goes.
- **It holds secrets,** so don't share or commit it. It's gitignored.
- **Older installs** that used `.env` are converted automatically the first time Setup runs.

## What it does

- **Browse**: trending, popular, genres, streaming services, Hot Picks, and a 100+ movie browser. Titles you already have are marked or hidden.
- **Title page**: cast, trailer, where it streams, Play in Plex, My List, and what you have per season (aired episodes only).
- **Missing episodes**: *Get missing* on a season searches that season and downloads only the episodes you don't have (ones you have are skipped inside a season pack, whatever their quality). *Catch up* finds and adds the best download for every incomplete season by itself. In the Library, *Missing episodes* on a show opens this view.
- **Quality rules**: cam, telesync and telecine releases are never shown. For movies, anything below 1080p is hidden while a 1080p or 4K release exists; when none does yet, a banner says why (not out on digital yet, just released, or the sources don't have it), and the lower ones are a tap away.
- **Find Downloads**: searches every working source and ranks results by quality and seeds. Results from slower sites keep arriving for about 30 seconds.
- **Download progress**: a progress bar with speed and time left on the title page, on poster badges, and on the Downloads tab. Things you already have show **View download**, not Add.
- **Library**: everything in Plex with sizes and free space. Refresh asks Plex to scan for new files.
- **Delete**: remove a movie, show, season or episode, or a download and its file. Deletes ask for your PIN, and 5 wrong tries lock deleting for 15 minutes.
- **My List**, **TV mode** (remote-friendly), and optional **phone notifications** through [ntfy.sh](https://ntfy.sh).

## How a download flows

1. **Find Downloads → Add.** Movies save to `downloads.folder`. TV saves into your TV library the way Plex wants it, `TV Shows\<Show>\Season NN\`, reusing the show's folder if you have one; a multi-season pack goes in the show folder as it comes. "Added" only shows once the torrent is really in qBittorrent. If a site hands back a web page, Jarvis gets the real link through that site's plugin, the same way qBittorrent's own search does. Jarvis won't add a download that would leave less than `disk.lowDiskGB` free.
2. **Watch it** on the title page or the Downloads tab, with connected seeds and peers so a stalled download is obvious.
3. **When it finishes**, Jarvis asks Plex to scan that download's folder within seconds, so it appears in Recently Added. You don't need Plex's automatic scanning. If Plex is down, it keeps trying. Then it checks that Plex matched the right title, using the TMDB id from the title page you added it on. If Plex was thrown by the file name (a site name in front, for example), Jarvis does Fix Match and refreshes the metadata itself.
4. **Sharing:** by default it stops sharing the moment it finishes (`downloads.stopSeedingWhenDone`, or the choice on the Downloads tab). Either way, **30 minutes later** it leaves qBittorrent; the file stays. Change that with `downloads.seedRemoveMinutes`.
5. **Done with it?** Delete it from the Library or Downloads tab. The file is removed from disk and Plex drops it. On Windows, Plex puts deleted files in the Recycle Bin, so Jarvis then empties exactly those files out of it and the space is freed at once. Anything else in the bin is left alone.

Changed your mind mid-download? **Stop download** warns you first, then removes it and deletes the partial file.

Housekeeping only touches downloads Jarvis added; they carry the qBittorrent tag `jarvis`. Anything you add to qBittorrent yourself, such as private-tracker torrents that must keep seeding, is left alone. Among Jarvis's own downloads, a magnet that never gets its file list within an hour is removed, and you get one phone notice for a download stuck with no seeds for hours.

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

### Torrents through a VPN (optional, free)

`server-tools\install-warp.ps1` sends **only** torrent traffic and searches through Cloudflare WARP. Plex, the Chromecast, phones and the rest of the PC are untouched, and no admin rights or system-wide VPN are needed.

- [wgcf](https://github.com/ViRb3/wgcf) registers a free WARP device (this accepts Cloudflare's terms) and [sing-box](https://github.com/SagerNet/sing-box) connects to it with WireGuard inside its own process, offering a proxy on 127.0.0.1:40000. Both are open source, verified like the search tools, and kept in `%USERPROFILE%\JarvisTools\warp` (readable by your Windows user only). Jarvis keeps the tunnel running (stack preset `warp`).
- qBittorrent (peers, trackers, `.torrent` downloads, search plugins), Jackett with FlareSolverr, and the plugins Jarvis runs itself all use it. **If the tunnel is down they can't connect at all**: nothing falls back to the home connection. A **VPN** dot in the header shows the state; it is green only when a request through the tunnel really exits via WARP.
- To make the proxy mandatory, qBittorrent runs in anonymous mode, which also turns off DHT, UDP trackers and incoming connections. HTTP(S) trackers are added to every download so peers are still found. Expect popular torrents at full speed and rare ones slower.
- WARP is a privacy tool, not an anonymity service: your ISP sees only encrypted traffic to Cloudflare and other peers see a Cloudflare address, but Cloudflare (a US company) could link connections to the WARP device if compelled.

## Watch on the TV (Chromecast with Google TV / Android TV)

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
| `ntfyTopic` | *(off)* | Phone notifications through ntfy.sh. Use a long random name |
| `port` | `8090` | Port this site uses |
| `downloads.folder` / `incompleteFolder` | `Videos\Movies\Downloads` / `Videos\incomplete` | Where qBittorrent saves; keep it inside a Plex library folder |
| `downloads.tvFolder` | the Plex TV library's folder | Where TV downloads go, as `<Show>\Season NN\` (an existing show folder is reused) |
| `downloads.stopSeedingWhenDone` | `true` | Stop sharing a download the moment it finishes (qBittorrent's share limit). `false` = share until it leaves qBittorrent. Also on the Downloads tab |
| `downloads.seedRemoveMinutes` | `30` | Minutes after finishing before a torrent leaves qBittorrent (file kept). `0` = never |
| `downloads.searchSourcesFolder` | `search-sources` in the Jarvis folder | Your own search sources ([docs/SOURCES.md](docs/SOURCES.md)) |
| `extras.moreSearchSites` / `extras.warp` | `false` / `false` | Setup installs Jackett + FlareSolverr / the WARP tunnel and adds them to the stack. `false` removes them from the stack |
| `qbittorrent.host` / `port` / `webUiUser` / `webUiPassword` | `localhost` / `8080` / made by Setup | qBittorrent's Web UI |
| `plex.host` / `port` / `token` | `127.0.0.1` / `32400` / *(read from Windows)* | Plex; the token is only needed if Plex runs under another Windows user |
| `disk.mediaDrive` / `lowDiskGB` | this drive / `10` | Free-space display and low-space alert |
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
