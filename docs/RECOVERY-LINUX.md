# Recovery: a Linux main server

How a main server on Linux Mint is backed up, and how to rebuild it on another computer from that backup. The Windows steps are in [RECOVERY.md](RECOVERY.md). A spare computer needs neither: [set it up again](DEVICES.md).

The layout is the one in `server-tools/linux/systemd`: Jarvis in `/var/lib/jarvis/app` (user `jarvis`), Plex and Jellyfin as packages, qBittorrent in `/var/lib/qbittorrent`, Jackett in `/var/lib/jarvis-search`, WARP in `/var/lib/jarvis-warp`, the media in `/srv/media`, and root-owned tools in `/opt/jarvis-tools`.

## Backing up

### Install

Once. The scripts run as root, so they run from root-owned copies, installed from a fresh clone that only you can write to: never from the live copy, which the web server can write to. Run this again, with a new clone, after an update that changes them.

```bash
src=$(mktemp -d)
git clone https://github.com/<owner>/<repository>.git "$src"
sudo install -d -m 755 /opt/jarvis-tools
sudo install -m 755 "$src/server-tools/linux/backup.sh" "$src/server-tools/linux/restore.sh" /opt/jarvis-tools/
sudo install -m 644 "$src/scripts/backup-db.js" /opt/jarvis-tools/
sudo install -m 644 "$src/server-tools/linux/systemd/jarvis-backup.service" "$src/server-tools/linux/systemd/jarvis-backup.timer" /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now jarvis-backup.timer
sudo systemctl start jarvis-backup     # the first backup, now
journalctl -u jarvis-backup -n 20      # ends with RESULT: ok
rm -rf "$src"
```

It needs Node.js 22.16 or newer and Python 3.

### What it does

- Every night around 03:30, at the lowest priority and with nothing stopped. A night the computer was off is made up at the next start.
- Into `/var/backups/jarvis/jarvis-<date>-<time>`, readable by root only. The newest 7 are kept. A new one is read back and compared before it counts.
- It never runs beside an update: it waits up to 10 minutes for one to finish, then fails. An update started during a backup is refused.
- It refuses when the drive would have less than 1 GB left.
- Jarvis warns the owner when the last nightly backup failed, or the newest good one is over 3 days old. A `--to` copy does not count either way.

It holds what the Windows backup holds (settings, lists, go links, Plex and Jellyfin history, qBittorrent, Jackett), plus the WARP keys, the installed systemd units, the package versions and a list of the media. The media itself, Tailscale's keys and the Plex sign-in are not in it.

**A backup on the same drive does not survive that drive.** Copy one to a USB drive now and then, with `sudo /opt/jarvis-tools/backup.sh --to /media/<you>/<drive>`. It holds passwords and keys and is not encrypted: keep it somewhere safe.

### Putting one back on the same computer

```bash
sudo ls /var/backups/jarvis
sudo /opt/jarvis-tools/restore.sh /var/backups/jarvis/<folder> --check       # only checks the files
sudo /opt/jarvis-tools/restore.sh /var/backups/jarvis/<folder>               # everything
sudo /opt/jarvis-tools/restore.sh /var/backups/jarvis/<folder> --only plex   # or jarvis, jellyfin, qbittorrent, jackett, warp
```

A damaged backup changes nothing. What a restore replaces is renamed to `<name>.before-restore-<date>-<time>` beside it, and put back by itself if the program does not come up. Delete those once all is well. Code and systemd units are not restored by the script.

## Rebuilding on a new computer

If the old computer still runs, turn it off first: two servers with one name and one Plex identity confuse every device. Never restore onto another computer that runs its own Jarvis. Never print the backup's files, or paste them anywhere.

Steps marked **OWNER** need the owner's own sign-in.

### 1. Linux Mint and the backup

Install Linux Mint 22 or later and its updates. Plug in the USB drive, then:

```bash
B=/media/<you>/<drive>/jarvis-<date>-<time>
sudo sh -c 'cd "$1" && sha256sum --check --quiet manifest.sha256' sh "$B" && echo 'all files match'
sudo cat "$B/backup-info.txt" "$B/packages.txt"
```

### 2. Packages

```bash
sudo apt update
sudo apt install git curl ca-certificates xz-utils python3 ffmpeg smartmontools qbittorrent-nox rclone fuse3 xvfb
```

Then install, from each project's own package repository:

- [Plex Media Server](https://support.plex.tv/articles/235974187-enable-repository-updating-for-supported-linux-server-distributions/)
- [Jellyfin](https://jellyfin.org/docs/general/installation/linux), the version in `packages.txt` or newer: an older one cannot read the saved database
- [Tailscale](https://tailscale.com/download/linux)

The distribution's own qBittorrent service must not run beside Jarvis's: `sudo systemctl disable --now 'qbittorrent-nox@*' 2>/dev/null || true`.

### 3. Accounts and folders

```bash
sudo groupadd --system media
for u in jarvis qbittorrent jarvis-search jarvis-warp; do
  sudo useradd --system --user-group --home-dir /var/lib/$u --shell /usr/sbin/nologin $u
  sudo install -d -m 750 -o $u -g $u /var/lib/$u
done
sudo chmod 700 /var/lib/jarvis-warp
for u in jarvis qbittorrent plex jellyfin; do sudo usermod -aG media $u; done
sudo usermod -aG render jarvis      # Live TV converts on the graphics chip
```

If the media is on another drive, mount it at `/srv/media` now (in `/etc/fstab`). Then:

```bash
sudo install -d -m 755 /srv/media
for d in Movies 'TV Shows' incomplete incomplete/audio-check; do sudo install -d -m 2775 -o root -g media "/srv/media/$d"; done
```

`media-list.txt` in the backup says what there was.

### 4. Jarvis and its tools

```bash
sudo git clone -b main "$B/code/jarvis.bundle" /var/lib/jarvis/app
sudo chown -R jarvis:jarvis /var/lib/jarvis/app
sudo -u jarvis git -C /var/lib/jarvis/app remote set-url origin https://github.com/<owner>/<repository>.git
sudo install -d -m 700 -o jarvis -g jarvis /var/lib/jarvis/app/data /var/lib/jarvis/app/logs /var/lib/jarvis/config-backup
```

If the backup has a `tv-signing` folder, `sudo sh -c 'install -m 600 -o jarvis -g jarvis "$1"/tv-signing/* /var/lib/jarvis/config-backup/' sh "$B"`.

A backup made without git holds only `code/version.txt`: clone that version from GitHub instead.

What root installs comes from a second clone that only you can write to, never from the live copy, which `jarvis` can write to:

```bash
src=$(mktemp -d)
git clone https://github.com/<owner>/<repository>.git "$src"
```

Install Node.js into `/opt/jarvis-tools/node`: the version and checksum pinned at the top of `$src/server-tools/linux/setup-spare.sh`, from nodejs.org. Then, in the same terminal:

```bash
tools=/opt/jarvis-tools
sudo -u jarvis env HOME=/var/lib/jarvis PATH=$tools/node/bin:/usr/bin:/bin sh -c 'cd /var/lib/jarvis/app && npm ci --omit=dev'
sudo install -m 755 "$src"/server-tools/linux/{save-smart.sh,search-python,jarvis-devices.py,backup.sh,restore.sh} $tools/
sudo install -m 644 "$src/scripts/backup-db.js" $tools/
for k in tunnel jarvis; do
  sudo install -d $tools/resolve-$k
  for f in stub-resolv.conf resolv.conf; do sudo install -m 644 "$src/server-tools/linux/resolv/$k.conf" $tools/resolve-$k/$f; done
done
rm -rf "$src"
```

The downloads' tunnel and search helpers, at the versions in `versions.json`, in their Linux builds. Compare each download's `sha256sum` with the digest on its GitHub release page before using it.

| Program | Where |
|---|---|
| sing-box | `/opt/jarvis-tools/warp/sing-box` |
| wgcf | `/opt/jarvis-tools/warp/wgcf` |
| Jackett | `/opt/jarvis-tools/Jackett/` |
| FlareSolverr | `/opt/jarvis-tools/flaresolverr/` |

The tunnel's keys come from the backup: do not register a new device.

### 5. Units

```bash
sudo cp -r "$B"/units/. /etc/systemd/system/
sudo install -m 644 "$B/polkit/50-jarvis-restart.rules" /etc/polkit-1/rules.d/
sudo install -d /etc/systemd/system/jarvis-media.service.d
printf '[Service]\nExecStart=\nExecStart=/opt/jarvis-tools/node/bin/node server.js\n' | sudo tee /etc/systemd/system/jarvis-media.service.d/node.conf
sudo systemctl daemon-reload
```

The Update button's script and polkit rule are not in the backup. Install them as under [Updating on Linux](DEVICES.md#updating-on-linux).

On a laptop, keep it running with the lid closed:

```bash
sudo install -d /etc/systemd/logind.conf.d
printf '[Login]\nHandleLidSwitch=ignore\nHandleLidSwitchExternalPower=ignore\nHandleLidSwitchDocked=ignore\n' | sudo tee /etc/systemd/logind.conf.d/jarvis-server.conf
```

### 6. Restore

```bash
sudo /opt/jarvis-tools/restore.sh "$B"
```

It ends with `RESULT: ok`. On `failed` it names the program: read `journalctl -u <its service>`, fix that, and run it again with `--only`.

Then in Plex (`http://localhost:32400/web`), Settings, Library, turn off "Empty trash automatically after every scan" until the media is back: the restored library lists files that are not here yet.

Start everything at boot:

```bash
sudo systemctl enable --now jarvis-warp jarvis-flaresolverr jarvis-jackett jarvis-qbittorrent plexmediaserver jellyfin jarvis-media jarvis-smart.timer jarvis-devices.timer jarvis-backup.timer
```

### 7. Sign-ins

- **OWNER:** delete the old computer's device at https://login.tailscale.com/admin/machines, then `sudo tailscale up`. With the old name free, the phone and the TV app find the server where it was.
- **OWNER:** publish the two sites on the tailnet:
  ```bash
  sudo tailscale serve --bg --https=443 http://127.0.0.1:8090
  sudo tailscale serve --bg --https=8920 http://127.0.0.1:8096
  ```
  Never use Funnel, and never publish qBittorrent.
- **OWNER:** open Plex at `http://localhost:32400/web`, sign in and claim the server. If the media folders moved, add each new folder to its library, then remove the old one.

The TV app's file and go links' own server are not part of this: download the APK from the latest GitHub build and, from the folder it is in, run `sudo install -D -m 644 jarvis-tv.apk /var/lib/jarvis/app/tv/jarvis-tv.apk`. The saved links are in `data/golinks`.

### 8. Check

- `curl -s http://127.0.0.1:8090/api/health` reports `ok` for TMDB, Plex, qBittorrent and Jellyfin.
- On the phone, with Tailscale on, the usual address opens Jarvis, and the TV app connects.
- In Jellyfin's dashboard, Networking, it still listens on `127.0.0.1` only.
- `sudo systemctl start jarvis-backup` ends with `RESULT: ok`.
- Restart the computer and check once more.
