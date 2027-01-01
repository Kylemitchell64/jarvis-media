# Downloads

Jarvis can find and manage torrent downloads through qBittorrent. BitTorrent is an ordinary way to share files, used for Linux images, public domain films and Creative Commons work. **You are responsible for having the right to download what you add.**

Jarvis comes with no search plugins or site lists. Find Downloads uses whatever plugins your qBittorrent has: ones that come with qBittorrent, and ones you add yourself ([SOURCES.md](SOURCES.md)).

## What it does

- **Find Downloads**: searches every working source and ranks results by quality and seeds. Results from slower sites keep arriving for about 30 seconds. A movie search leaves out releases named as a season or episode (unless the movie's own title reads that way), and a file far too small for the movie's length is listed but never marked BEST, FASTEST or HQ.
- **Movies that are not out yet**: posters say *Not out yet*, and the title page says so (or that it is in theaters only), with *Search anyway* in place of Find Downloads. The Now in Theaters row holds only movies that are in theaters and nowhere else, judged by TMDB's release dates.
- **Quality rules**: cam, telesync and telecine releases are never shown. For movies, anything below 1080p is hidden while a 1080p or 4K release exists; when none does yet, a banner says why (not out on digital yet, just released, or the sources don't have it), and the lower ones are a tap away.
- **Download progress**: a progress bar with speed and time left on the title page, on poster badges, and on the Downloads tab. Things you already have show **View download**, not Add.
- **Missing episodes**: *Get missing* on a season searches that season and downloads only the episodes you don't have (ones you have are skipped inside a season pack, whatever their quality). *Catch up* finds and adds the best download for every incomplete season by itself. A show opened from the Library has the same seasons on its page.

## How a download flows

1. **Find Downloads → Add.** Movies save to `downloads.folder`. TV saves into your TV library the way Plex wants it, `TV Shows\<Show>\Season NN\`, reusing the show's folder if you have one; a multi-season pack goes in the show folder as it comes. "Added" only shows once the torrent is really in qBittorrent. If a site hands back a web page, Jarvis gets the real link through that site's plugin, the same way qBittorrent's own search does. Jarvis won't add a download that would leave less than `disk.lowDiskGB` free.
2. **Watch it** on the title page or the Downloads tab, with connected seeds and peers so a stalled download is obvious.
3. **When it finishes**, Jarvis asks Plex to scan that download's folder within seconds, so it appears in Recently Added. You don't need Plex's automatic scanning. If Plex is down, it keeps trying. Then it checks that Plex matched the right title, using the TMDB id from the title page you added it on. If Plex was thrown by the file name (a site name in front, for example), Jarvis does Fix Match and refreshes the metadata itself.
4. **Sharing:** by default it stops sharing the moment it finishes (`downloads.stopSeedingWhenDone`, or the choice on the Downloads tab). Either way, **30 minutes later** it leaves qBittorrent; the file stays. Change that with `downloads.seedRemoveMinutes`.
5. **Done with it?** Delete it from the Library or Downloads tab. The file is removed from disk and Plex drops it. On Windows, Plex puts deleted files in the Recycle Bin, so Jarvis then empties exactly those files out of it and the space is freed at once. Anything else in the bin is left alone.

Changed your mind mid-download? **Stop download** warns you first, then removes it and deletes the partial file.

Housekeeping only touches downloads Jarvis added; they carry the qBittorrent tag `jarvis`. Anything you add to qBittorrent yourself, such as private-tracker torrents that must keep seeding, is left alone. Among Jarvis's own downloads, a magnet that never gets its file list within an hour is removed, and you get one phone notice for a download stuck with no seeds for hours.

## Torrents through a VPN (optional, free)

`server-tools\install-warp.ps1` sends **only** torrent traffic and searches through Cloudflare WARP. Plex, the TV, phones and the rest of the PC are untouched, and no admin rights or system-wide VPN are needed.

- [wgcf](https://github.com/ViRb3/wgcf) registers a free WARP device (this accepts Cloudflare's terms) and [sing-box](https://github.com/SagerNet/sing-box) connects to it with WireGuard inside its own process, offering a proxy on 127.0.0.1:40000. Both are open source, verified like the search tools, and kept in `%USERPROFILE%\JarvisTools\warp` (readable by your Windows user only). Jarvis keeps the tunnel running (stack preset `warp`).
- qBittorrent (peers, trackers, `.torrent` downloads, search plugins), Jackett with FlareSolverr, and the plugins Jarvis runs itself all use it. **If the tunnel is down they can't connect at all**: nothing falls back to the home connection. A **VPN** dot in the header shows the state; it is green only when a request through the tunnel really exits via WARP.
- To make the proxy mandatory, qBittorrent runs in anonymous mode, which also turns off DHT, UDP trackers and incoming connections. HTTP(S) trackers are added to every download so peers are still found. Expect popular torrents at full speed and rare ones slower.
- WARP is a privacy tool, not an anonymity service: your ISP sees only encrypted traffic to Cloudflare and other peers see a Cloudflare address, but Cloudflare (a US company) could link connections to the WARP device if compelled.
