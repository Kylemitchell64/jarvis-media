# Devices: adding and removing computers

What it is for:

1. Any spare computer can join as a server: its media shows in Plex and Jellyfin, and downloads can be sent to it.
2. A device that is off does not show its media. Nothing is listed that cannot be played.

## Words

- **Device**: a computer running Jarvis, signed in to the owner's tailnet.
- **Main server**: the one that is always on, with the Plex and Jellyfin people use.

## Adding a device

1. On the new computer: install Tailscale, sign in, run Setup. That part cannot be skipped: a sign-in is the owner's.
2. On any Jarvis site: Settings, Devices. It lists computers on the tailnet that belong to the owner and answer as Jarvis. Tap Add.
3. Both sides save each other in `computers.others` and use it at once, with no restart.

How the pairing is kept safe:

- Finding: `tailscale status --json`, same user only, then `GET /api/health` over https with a short timeout. No address is ever taken from a page.
- `POST /api/computers/pair` on the other side takes a name and an address, only from the owner's account through Serve, never from a browser, and only if that address belongs to the calling machine (the `isFromComputer` check). So a machine can add itself and nothing else.
- Removing takes the entry out on both sides. If the other is off, it is removed here and the page says the other side still has it. Files are never touched.

## Sharing media

Each Jarvis serves its own library folders, read-only, to paired devices: `GET /api/share/<library>/<path>`, with folder listings and byte ranges.

- Chosen over Taildrive because that needs a policy edit by hand for each device.
- Folders come from Plex's own library locations, never from a request. A path is resolved and must stay inside its folder, links included. Only video and subtitle files are served.
- The main server mounts each device with rclone at `/mnt/jarvis/<device>`, one systemd template unit per device. Installing that unit needs an administrator password once; later devices do not.
- On Windows a mount would need WinFsp, a driver, so a Windows PC shares but does not mount.

## Hiding what cannot be played

`src/deviceMedia.js` on the main server asks each device every 30 seconds whether it is on.

- Off for two checks: its titles leave Jarvis's own pages. A title that also has a copy on another device stays.
- Off for 10 minutes: its folders are taken out of the Plex and Jellyfin libraries through their APIs, and the libraries are scanned. Longer than a restart, so a Windows update does not empty them. Removing a device in Settings does this at once.
- Back, and its folder can be read and is not empty: the folders go back in.
- While it is on, its files are compared every 2 minutes, and a folder where something came or went is scanned.
- Only folders under `/mnt/jarvis/` are ever added or removed. The one exception is the first hand-made mount (`/mnt/<device>/movies`), which is replaced in the same step. A library is never left without a folder of the main server's own.

Tested with throwaway libraries, taking a folder out and putting it back:

| | Watched, progress, rating | Added date |
|---|---|---|
| Plex, identified titles (films and episodes) | kept | lost |
| Plex, titles it could not identify | lost | lost |
| Jellyfin | kept | kept |

So the module writes down what Plex loses (`data/device-titles.json`, kept 90 days) before it takes a folder out, and puts it back after. If that cannot be written, nothing is taken out. Marks of people other than the owner are not saved for titles Plex could not identify. Plex gives returning titles new keys, so a Plex playlist may lose them. Jellyfin loses playlist entries, and its "User data cleanup task" forgets marks after 90 days.

Moving from the hand-made mount to `/mnt/jarvis` is the one step where Jellyfin loses something. It knows a title without a provider id by its path, so its watched marks and progress are forgotten when the path changes. The install step on the main server therefore saves every person's Jellyfin marks first, waits for the switch, and writes them back by file name. Turning a device off and on keeps the path, so this happens only once.

Taking a mount away and scanning does not work: Plex and Jellyfin keep every title when a whole folder is missing.

Plex and Jellyfin cannot fetch a list live when somebody opens the app: they show their own database. Scanning on every change, within a minute or so, is as close as they get. Jarvis's own Library can hide a title at once.

## A spare computer without Plex

Ubuntu 24.04 or Linux Mint 22 and later. Sign it in to Tailscale as the owner, then:

```
curl -fsSO https://<a computer that runs Jarvis>.ts.net/api/setup/linux.sh
sudo bash linux.sh https://<that computer>.ts.net
```

**An old or weak computer**: add `--storage-only` to the second line. It then only shares the files put in `/srv/media`: no qBittorrent, no tunnel, and it is not offered as a place to download to. It needs a 64-bit PC, or a 64-bit or 32-bit (ARMv7) ARM board, with one of the systems above or a matching Ubuntu. In a config written by hand this is `"downloads": { "enabled": false }`.

Android phones cannot join yet. The setup needs systemd and Tailscale's Serve, which an ordinary phone does not have.

`setup-spare.sh` installs Node, qBittorrent behind its own WARP tunnel, and Jarvis, each with a systemd unit. Run it again to update: the settings, data and tunnel keys stay, and the old version goes back if the new one does not start. Before qBittorrent starts it checks that the computer enforces the network limit that keeps downloads in the tunnel; if it does not, qBittorrent stays off. It does not pair by itself: add the computer in Settings, Devices.

Not tested yet: a computer that is really signed in to Tailscale, publishing its site with Serve, and pairing it afterwards.

- `media` in `jarvis-config.json` lists its folders: `"media": { "movies": ["/srv/media/Movies"], "tv": ["/srv/media/TV Shows"] }`. They are shared, and TV downloads go to the first `tv` folder. Leave both empty on a computer with Plex.
- It gets Jarvis from a computer that already runs it, not from GitHub: `GET /api/setup/jarvis.tar.gz` is the committed code of the commit running there, with a `COMMIT` file, and `GET /api/setup/linux.sh` is the setup script. Both are for the owner only, and git never includes the config or data.
