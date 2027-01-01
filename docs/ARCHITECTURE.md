# Architecture

```
Phone / computer / TV app
        │  http://<pc-ip>:8090
        ▼
server.js ── src/app.js (createApp)
   guards: hostGuard → securityHeaders → express.json → originGuard → rate limit
   ├─ routes/catalog.js    /api/home, trending, popular, search, details, discover, now-playing, top-rated ─► src/tmdb.js ─► TMDB
   ├─ routes/downloads.js  /api/qbt/*, /api/library/*                                                ─► src/qbt.js  ─► qBittorrent :8080
   ├─ routes/plex.js       /api/plex/library, owned, home, thumb, info, show, delete                 ─► src/plex.js ─► Plex :32400
   ├─ routes/jellyfin.js   /api/jellyfin/library, thumb, item, info (read only)                      ─► src/jellyfin.js ─► Jellyfin :8096
   ├─ routes/holidays.js   /api/holidays/* (holiday episodes)                                        ─► TMDB, Plex, qBittorrent
   └─ routes/system.js     /api/health, disk, notify/test, watchlist, ratings, tv   and   /tv.apk
   static: public/ (index.html, app.js, nav.js, style.css), /vendor/vue.js from node_modules
```

Naming trap: `/api/library/*` is the qBittorrent search/add API. The Plex library is `/api/plex/*`.

## Server modules (`src/`)

| File | Responsibility |
|---|---|
| `app.js` | Builds the Express app. Takes its network (`fetchImpl`), clock, disk and registry access as arguments, which is how the tests run real routes against fakes |
| `config.js` | Reads and validates `.env` once. Invalid values throw; missing optional values become warnings and switch a feature off |
| `background.js` | The jobs that start once the server listens: the stack, the Plex and Jellyfin scans, qBittorrent cleanup, disk and drive checks, alerts, warmup, source checks. A trial copy (`JARVIS_TRIAL=1`, see `scripts\trial.ps1`) starts none of them and reaches no upstream service |
| `http.js` | `createRequest`: per-attempt timeout (headers only with `stream: true`), retries with exponential backoff and jitter for GET/HEAD only, honours `Retry-After`. `CircuitBreaker` |
| `cache.js` | `TtlCache`: TTL, LRU bound, one loader call per key for concurrent callers, stale-if-error, `refresh` for background warms |
| `tmdb.js` | TMDB client: cache + retry + breaker. A 404 is an answer, not an outage |
| `home.js` | The home screen's rows (`HOME_ROWS`) and `loadHomeRows`, used by `/api/home` and the warmup. Now in Theaters is filtered by cached release dates (`public/release.js`, shared with the page) |
| `warmup.js` | Refreshes the home rows every 12 minutes (inside the 15-minute TTL) and puts their posters on disk, starting 5 s after launch |
| `plex.js` | Plex client. Holds the token (registry or `PLEX_TOKEN`); it is sent as a header only |
| `plexPlayer.js` | Brings the Plex app on one TV to a title, with companion commands through the local Plex server. Picks a local player by the TV's address, does nothing when that is not clear, and leaves alone one that is playing from this server. Playback from another source (a shared server, Plex's own streaming titles) is not detected, so such a player looks idle |
| `plexEvents.js` | Plex's event stream (`/:/eventsource/notifications`). While connected, the library and home caches live 10 minutes and drop on each change; while down, 60 seconds as before. Reconnects with backoff; 90 s of silence counts as down. `/api/health` reports it as `features.plexEvents` |
| `library.js` | Pure functions turning Plex answers into the library, the "owned" map, and home cards |
| `jellyfin.js` | Jellyfin client. Also reads the library a page at a time (only the fields the Library needs) and serves posters; the key is sent as a header only |
| `jellyfinLibrary.js` | Pure function turning Jellyfin's items into the same shapes `library.js` gives the Library tab, so the page reads either |
| `prefs.js` | Each person's Library choice (Plex or Jellyfin, Plex by default). One small JSON file per person, beside their `watchlist.json` |
| `backups.js` | Where titles are stored and backing them up. `spread` (`GET /api/places`, members too) gives the Library's computer and drive filter and a title's page the same counts as the Storage page, never a path |
| `qbtSync.js` | The torrent list kept by qBittorrent's sync API (`/sync/maindata`, only changes after the first call). Serves `/api/qbt/torrents` and the Plex scanner; callers within 1 s share a sync; add, pause and remove mark it stale |
| `qbt.js`, `quality.js` | qBittorrent client and the result labelling moved unchanged from the old `server.js` |
| `pinGuard.js` | Delete PIN check with lockout |
| `importFolder.js` | The import folder beside the Movies library: lists video files, moves one the owner matched to a movie into `<Title> (<year>)\` and asks Plex to scan. Only listed names, never overwrites, refuses a move across drives |
| `settings.js` | Settings the owner changes from the page (low-disk reserve, minutes until finished downloads leave qBittorrent, cleaning captions): applied at once through getters, saved to `jarvis-config.json` and its backup with `updateConfigFile`. Secrets, access and addresses are deliberately not here |
| `computers.js` | Other computers running Jarvis (`computers.others` in the config). Sends a download to one, and lists and manages the downloads there, through fixed paths only. Off while there are none. Also adds and removes computers: both sides save each other |
| `alerts.js` | Alerts with a state: waiting, firing, fixed. Runs every rule each minute, sends a notice once, says when it is over, and reports a check that has not been able to look for an hour. Open alerts are in `data/alerts.json`, so a restart neither repeats nor forgets one. `GET /api/alerts` (owner, agent) |
| `alertRules.js` | What is watched: disk space and forecast, services, programs, the tunnel, drive health, the nightly backup of a Linux server, the other computers, and the alerts those report. A new check is one rule here and one case in `test/alertRules.test.js` |
| `serverBackup.js` | Reads the status file `server-tools/linux/backup.sh` leaves, so that alerts can say a Linux server's backup is late or failed. Only where its timer is installed ([RECOVERY-LINUX.md](RECOVERY-LINUX.md)) |
| `history.js` | A week of processor, memory and free space, one point an hour, in `data/history.json`. Hours that were not measured are absent, and `public/history.js` (loaded on demand) draws them as gaps |
| `snapshot.js` | This computer's own data for a paired computer to keep (`/api/copy`): a named list of files from `data/`, go links and Plex's databases, copied safely while in use. A new file is left out until it is added there. Never the config, tokens or keys |
| `keptCopies.js` | A daily copy of each other computer's snapshot in `data/kept/<computer>/<time>`, the newest seven. One counts only after every hash, list and database row has been read; kept ones are read again weekly |
| `copyCheck.js` | That reading, in a thread of its own so a large database does not hold up the server |
| `share.js` | This computer's library folders for paired computers, read-only (`/api/share`, a small part of WebDAV). Folders come from Plex, or from `media` in the config; only video and subtitle files; mounted folders are never shared again |
| `deviceMedia.js` | Other computers' media in this computer's Plex and Jellyfin: hidden, taken out and put back as they go off and on ([DEVICES.md](DEVICES.md)) |
| `deviceFiles.js` | Deletes titles stored on a contributor by asking its Jarvis, which takes that only from its main server (`computers.mainServer`, [DEVICES.md](DEVICES.md)) |
| `routes/setup.js` | Committed code and the Linux setup script, for setting up another computer from this one. Owner only |
| `tailnet.js` | Reads `tailscale status` for the owner's own computers; the only place a new device's address comes from |
| `requests.js` | Requests: one entry per title in `data/requests.json` with everyone who asked; the owner approves or declines. Deciding only records it and tells the askers (per-person notices, audience `user:<id>`); nothing is added by itself. Asking for a show's holiday episodes is a new ask even if the show was already decided, once per holiday and year |
| `holidays.js`, `holidayShows.js` | Holiday episodes. `holidays.js` is pure: each holiday's day (United States dates), its season, and which episode titles and descriptions are about it. `holidayShows.js` reads the shows a person watches (library, My List and, for the owner only, Plex's watch history) from TMDB once a day, keeping only the matches in `data/holiday-scan.json` |
| `holidayStore.js`, `holidayQueue.js` | `data/holidays.json`: who was asked what, each person's setting and the episodes corrected by hand. The queue finds downloads for the chosen missing episodes, reports their size, and adds them one at a time. The page part is `public/holidays.js`, loaded when first shown |
| `watchlist.js` | My List: one JSON file in `data/`, serialised atomic writes |
| `taste.js` | Thumbs up and down: one `ratings.json` per person, kept as My List is. Turned down titles leave the suggestion rows (`/api/home`, filled up from the next page), TMDB's similar ones rank lower, and Recommended for you is personal. The Library, Continue watching, Downloads, collections and search are not touched |
| `plexRatings.js` | The owner's thumbs as Plex ratings (`/:/rate` on the local server: up 10, down 2), and Plex's ratings read back as thumbs (8 and up, 4 and down). Writes only over no rating or its own; what Plex has yet to hear is in `data/plex-ratings.json` and retried; a thumb on a title the library does not list waits for a listing that does. A thumb read from Plex never causes a request to TMDB. Members' thumbs stay in Jarvis, and nothing goes to plex.tv |
| `replaceFile.js` | How every small state file is saved: whole or not at all, also through a power cut or while another program has it open |
| `episodes.js` | Which seasons and episodes a release name covers. After a pack is added for some missing episodes, switches the others off once its file list is there; what is still to be done is kept in `data/episode-skips.json` |
| `torrentFile.js` | The info-hash of a .torrent file, so an add knows its download before qBittorrent lists it |
| `tvLayout.js` | Which folder a TV download goes to. The show each folder is for is kept in `data/show-folders.json`, since Plex knows it only once episodes are in |
| `update.js` | "Update available" (owner): the newest green commit on main, found the way `scripts\update.ps1` finds it (git and gh, at most every four hours or on demand). Starts that script with fixed arguments, detached, logging to `logs\update.log`; one run at a time. On Linux it asks GitHub's public API and starts `jarvis-update.service`, which runs the root-owned copy of `server-tools/linux/update.sh` ([DEVICES.md](DEVICES.md#updating-on-linux)) |
| `qr.js` | QR codes for the Connect panel, as SVG (`qrcode-generator`, pinned). `GET /api/connect/qr/:target` serves `tailscale` (the download page) or `jarvis` (the public address, owner and members; no public address, 404). The text is never taken from the request |
| `security.js` | Host and origin guards, security headers, rate limit, input validators, the error handler |
| `logger.js` | One line per event to stdout and `logs/jarvis.log`, with secrets redacted |
| `preflight.js` | `node server.js --check` |
| `livetv.js`, `routes/livetv.js` | The Live TV channel: turns a moment of the schedule into a stream, for at most 3 screens at once, and lets a screen go back to an earlier moment. The page part is `public/livetv.js` (tab, player and the page in Settings), loaded when one of them is first opened |
| `tvSchedule.js` | What the channel shows and when: chosen at random, about eight programs ahead, with the last hours kept for going back. A title comes back only after most others had their turn. Films, titles and ads follow the owner's settings. Kept with those settings in `data/livetv.json`, so each computer has its own channel |
| `tvStream.js` | Live TV's own converter, on the graphics chip (Linux, VAAPI, Jellyfin's ffmpeg; the user Jarvis runs as has to be in the group `render`). A small processor cannot convert as fast as it plays. Without such a chip, and for HDR, Plex converts. Pieces are in `cache/livetv` while a screen is on |
| `ads.js` | The commercials Live TV shows: the videos in `data/ads`, made by `scripts/make-ads.js` or added by the owner. `scripts/ads.json` says what each made one is about, who speaks and how it looks (`scripts/ad-styles.js`): in one break no two are of the same kind, look alike or have the same voice |
| `adbreaks.js` | Finds where a TV episode cut to commercials. Chapter marks say it at once. Without them ffmpeg listens to the sound at 6 times playing speed, on one thread at the lowest priority, and looks at the picture only around each silence; `findBreaks` picks up to 4 spread-out times. Live TV does this only while somebody watches, for the program that is on and the next two. Results live in `data/ad-breaks.json`, keyed by a hash of the path with size and modified time, so an unchanged file is never scanned twice. `scripts/dev/find-ad-breaks.js` runs it by hand |
| `captions.js`, `captionText.js` | Takes descriptions of sounds and actions out of English captions ([CAPTIONS.md](CAPTIONS.md)). `captionText.js` is the pure part: what goes and what stays. `captions.js` finds the files, waits until nobody watches, keeps each original as `*.jarvis-original`, and never writes a video. What was done is in `data/captions.json` |

## Rules worth keeping

- **Errors**: throw `AppError(status, message)` for anything the user should read; dependency failures are `UpstreamError`. Anything else is logged and answered as a bare 500. Never put a URL, key or token in an error message.
- **Validation**: every route parameter goes through `intParam`, `textParam`, `mediaType` or a local pattern before it is used in an upstream path.
- **Delete** (`POST /api/plex/delete`) checks, in order: PIN configured, not locked out, PIN correct, key is in the library right now, title still matches. It goes through Plex's own delete, so no file path ever comes from the browser, and it is sent exactly once.
- **Add** (`POST /api/library/add`) only accepts a link this server returned from a search.
- **Two computers**: Serve labels a request with the account of the machine it comes from, so the other computer sees the owner whoever is using this site. This side checks the person's role before it forwards anything. A link is checked and resolved where it was found; `POST /api/computers/receive` takes the magnet or .torrent only from a tailnet address of a computer in its own config, never from a browser, and applies the link rules again. The PIN is checked by the computer that holds the file. A computer that is off is an error, never a reason to use the other one.
- **No login**: the site trusts the home network. `hostGuard` (DNS rebinding) and `originGuard` (cross-site writes) are what stop other websites from driving it. Do not port-forward it.

## Front end (`public/`)

Vue 3 without a build step: `index.html` is the template, `app.js` the logic, `nav.js` the remote-control navigation.

- **Loading screen**: `#app` has `v-cloak`, so the raw template never shows. Its `.boot` block is what is on screen until `app.js` has run; keep its placeholders like the home screen's. `boot.js` offers a retry when a script did not load.
- **Holding a title**: cards that open a title carry `v-hold` (`.out` on suggestions, which leave when turned down). `nav.js` tells a long press of OK or a finger, a right click or the menu key from a press, and `app.js` shows the menu. Such a card opens on release.
- **Layers and Back**: every sheet, dialog and non-home tab is a layer. Opening one calls `pushLayer()` (a history entry); every close control calls `goBack()`. The browser Back button, Escape and the TV remote's Back all end up in `closeTop()`. Overlays carry `data-layer="N"`; the highest N is where arrow keys navigate.
- **Focus**: anything clickable that is not a button needs `tabindex="0"` and `role="button"`; Enter and Space open it. `data-autofocus` marks what a layer focuses first (on a TV, and on a phone when a sheet opens). Focus returns to the opener when a layer closes, or to the card now in its place in the row.
- **Arrows**: the template steers `nav.js` with attributes, not with code per page: `data-nav-bar` (header, notice, tab bar), `data-nav-row` (a row or grid of cards, which is re-entered on the card left), `data-nav-group` and `data-nav-side` (a section and its side buttons, which Up and Down pass by and Right reaches) and `data-nav-message` (a message with a button, such as Undo). Give a new row or side button the same.
- **TV mode**: `nav.js` adds `html.tv` when the user agent is a TV, the Jarvis TV app, or the URL has `?tv=1`.
- **Something is down**: `status.js` words the one line from health, the tunnel and the other computers. `sw.js` keeps only `offline.html`, shown by the installed app when nothing answers (not registered in the TV app).
- **Artwork backgrounds**: behind the title page and the Library, and behind every page with "Artwork behind every page" in Settings (off by default). `.art` layers under a veil of the theme's background (`--veil`, contrast tested in `theme.test.js`). Pages use the small `soft` and `softposter` image presets; no blur is involved. `html.no-art` (OLED, or the switch in Settings) turns them off.
- All `v-for` loops use a `<template v-for>` wrapper with `v-if` on the inner element.
- On phones the header links are hidden; add new tabs to the bottom `.tabbar` as well.

## TV app (`android-tv/`)

A single-activity WebView shell (plain Java, no libraries). It loads `<server>/?tv=1`, forwards Back to `JarvisNav.back()`, exposes `JarvisTVBridge.openPlex(machineId, ratingKey)`, sets `window.JarvisTVAddresses` on the page (Plex ignores that link when it is already running, so the server then finds the TV's Plex player by address and opens the title there: `src/plexPlayer.js`), and shows a native screen to change the server address when the page cannot load. When the server does not answer it says why with one button (`Diagnosis.java`: no network, Tailscale not installed or not connected, the computer off, Jarvis down) and comes back by itself. A Tailscale that is off is first sent its own connect broadcast (`com.tailscale.ipn.CONNECT_VPN` to `IPNReceiver`); without a VPN a few seconds later the screen offers to open it. Neither the broadcast nor the screen has been tried on a TV box. Only the configured server may be loaded in the WebView. Built by `.github/workflows/tv-app.yml`; published to the `tv-latest` release from `main`.

## Desktop tray app (`desktop/`)

`Jarvis Media.exe`: a WinForms tray icon and control center on .NET Framework 4.8, built by `desktop/build.ps1` with the `csc.exe` that ships with Windows (C# 5, no packages). It reads state, it does not own it: `/api/health` on 127.0.0.1 covers Jarvis, Plex, Jellyfin and qBittorrent; Tailscale comes from `tailscale status --json` (BackendState only); go links from the `golink` process. Anything it cannot check is "Not checked", never a guess.

- Restart and Update run `scripts/restart.ps1` and `scripts/update.ps1`, hidden, with no arguments, and show the last `RESULT:` line. The ports come from `scripts/get-port.ps1`, which goes through `common.ps1`, so the app never reads `jarvis-config.json` or `.env`.
- `src/Core/` has no window code and is covered by `desktop/tests/Tests.cs` (`build.ps1 -Test`). CI: `.github/workflows/desktop.yml`.
- It does not start at sign-in and is not installed by the scripts. There is no installer for it yet.

## Tests

`npm run test:browser` runs `test/browser/`: the home screen in Chrome or Edge (`playwright-core`, no download) against the preview server (`scripts/dev/preview.js`, ports 8130-8139). CI's Browser job runs it and keeps the screenshots in `browser-screenshots/` for seven days; set `JARVIS_BROWSER_CHANNEL=msedge` to pick a browser on a PC.

`npm test` runs `node:test` suites in `test/` (not `test/browser/`). QR codes are checked by decoding them with `jsqr`, a dev dependency, in `test/helpers.js`. `app.test.js` starts the real app on a random port with a fake upstream (`test/helpers.js`), so guards, validation, caching, the delete flow and error handling are tested end to end without touching TMDB, Plex or qBittorrent. Never test delete against real media.
