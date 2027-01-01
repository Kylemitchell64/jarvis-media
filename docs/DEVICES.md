# Devices: adding and removing computers

What it is for:

1. Any spare computer can join as a server: its media shows in Plex and Jellyfin, and downloads can be sent to it.
2. A device that is off does not show its media. Nothing is listed that cannot be played.

## Words

- **Device**: a computer running Jarvis, signed in to the owner's tailnet.
- **Main server**: the one that is always on, with the Plex and Jellyfin people use.
- **Contributor**: every other device. It stores files and takes downloads for the main server.

## Adding a device

1. On the new computer: install Tailscale, sign in, run Setup. That part cannot be skipped: a sign-in is the owner's.
2. On any Jarvis site: Settings, Devices. It lists computers on the tailnet that belong to the owner and answer as Jarvis. Tap Add.
3. Both sides save each other in `computers.others` and use it at once, with no restart.

How the pairing is kept safe:

- Finding: `tailscale status --json`, same user only, then `GET /api/health` over https with a short timeout. No address is ever taken from a page.
- `POST /api/computers/pair` on the other side takes a name and an address, only from the owner's account through Serve, never from a browser, and only if that address belongs to the calling machine (the `isFromComputer` check). So a machine can add itself and nothing else.
- Removing takes the entry out on both sides. If the other is off, it is removed here and the page says the other side still has it. Files are never touched.

## What a contributor runs

`"mainServer": "https://<main server>.ts.net"` under `computers` in `jarvis-config.json` makes a computer a contributor. `setup-spare.sh` sets it. It is empty on the main server.

| | Main server | Contributor |
|---|---|---|
| Jarvis | yes | yes: it shares the files and takes the downloads |
| qBittorrent and the WARP tunnel | yes | yes, unless it only shares files |
| Plex and Jellyfin | yes | no: the main server's list its files |
| Jackett and FlareSolverr | yes | no: the main server searches and sends the chosen result |

The tunnel stays on a contributor because the download itself runs there, over that computer's own connection. Search needs nothing there.

With `mainServer` set, Jarvis uses no Plex or Jellyfin on that computer, even one that is still installed and signed in, and reports them as not set up instead of down. Its page has a line that leads to the main server. The `media` folders must be listed, since there is no Plex to ask; Jarvis does not start without them.

To turn a computer that had its own Plex into a contributor:

1. On the main server, check that every title of that computer is listed and plays.
2. In its `jarvis-config.json`: set `computers.mainServer`, list its library folders in `media`, take `plex`, `jellyfin`, `jackett` and `flaresolverr` out of `stack.services`, and set `extras.moreSearchSites` to false. Restart Jarvis.
3. Stop Plex and Jellyfin there and keep them from starting. Leave them installed: undoing this is the old config and starting them again.
4. On each TV and phone, choose the main server in Plex once.

## Deleting from the main server

Delete a title in Jarvis on the main server, with the PIN, wherever it is stored. A title with files on several computers is deleted on all of them.

- The mounts stay read-only, so Plex's own app cannot delete these files. Jarvis asks the contributor's Jarvis (`POST /api/computers/delete-files`), which deletes the files, their subtitles and the folders left empty.
- The contributor accepts this only from the machine named in its `computers.mainServer`, proved by its tailnet address, never from a browser, and only for video and subtitle files in its own library folders. It needs no PIN of its own: the main server has checked it.
- Every computer involved has to be on. If one is off, nothing is deleted anywhere.
- The title leaves Jarvis's library at once. Plex and Jellyfin follow when the mount has been read again, in about five minutes. The main server's Plex keeps entries whose files are missing, so Jarvis writes down what it deleted (`data/deleted-files.json`) and asks Plex to drop exactly those.

## Sharing media

Each Jarvis serves its own library folders, read-only, to paired devices: `GET /api/share/<library>/<path>`, with folder listings and byte ranges.

- Chosen over Taildrive because that needs a policy edit by hand for each device.
- Folders come from Plex's own library locations, or from `media` on a computer without Plex, never from a request. A path is resolved and must stay inside its folder, links included. Only video and subtitle files are served.
- The main server mounts each device with rclone at `/mnt/jarvis/<device>`, one systemd template unit per device. Installing that unit needs an administrator password once; later devices do not.
- On Windows a mount would need WinFsp, a driver, so a Windows PC shares but does not mount.

## Storage and backups

Storage on a title in the Library tab says which drives it is on, and has one button: "Choose backup drive", and after that "Back up to" that drive. Settings, Storage has the rest: every drive with its free space, health and a test, the backup drive, and two switches.

- **The backup drive** is the same for every title. The pop-up lists the drives connected to this computer and the other devices over the network, each with its free space. A drive that is full, or would keep too little free (`lowDiskGB`, or `downloads.firstDrive.keepFreeGB` on the extra drive), cannot be chosen; room that other backups and downloads will still take is counted. Another device that has the title already is left out when choosing from a title.
- **A drive that reports it may fail soon** (SMART, or Windows' "Predictive Failure") can still be chosen, with a warning in the pop-up, in Settings and on the title. Another device says so itself, about any drive in it, because nothing tells which one holds its library. It needs this version for that.
- **The button on a title** copies all of it, watched or not.
- **Automatically back up media after you've finished watching** (off) copies whatever is finished in Plex or Jellyfin from the moment it is turned on.
- **Free up the internal drive after automatic backups** (off, and only with the one above) removes what was backed up that way from this computer's own disk, once the copy on its extra drive is there and has the right size. Nothing else is ever removed.
- **Test** writes up to 256 MB to a drive of this computer, reads it back, compares it and shows both speeds. Health comes from the drive itself (SMART), which most USB sticks do not report.

How it works:

- Files are copied one after another, while nobody is watching (`src/backups.js`). Every copy is read back and compared before it gets its name.
- On Linux an NTFS drive answers from memory unless Jarvis may read its device, and then the comparison says little about the drive. A udev rule gives that right: `RUN+="/usr/bin/setfacl -m u:jarvis:r $devnode"`. Without it the test says that reading was not checked. Windows always says so.
- A drive that fills up later puts its backups on hold. The owner is told once, and they go on when there is room.
- To another device, this computer only says which file it has (`POST /api/computers/fetch-file`). The device fetches it from the shared folders above, so nothing can be written there from outside. It takes the question only from a paired device, never from a browser, only for video and subtitle files, only into its own library folders, and never over a file that is there (`src/incoming.js`).
- Both devices need this version. An older one is listed as such and cannot be chosen.

## Restarting from the page

Settings restarts the computer whose Jarvis is open, and names it. It offers "Restart Jarvis" where something starts it again: systemd, or `scripts\start.ps1` on Windows. Restarting the whole computer works on Windows as it is; Jarvis is back there once somebody has signed in. On Linux it needs `server-tools/linux/polkit/50-jarvis-restart.rules` in `/etc/polkit-1/rules.d/`, which lets the user `jarvis` restart the computer and nothing else. Both are for the owner only and take two presses.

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

## Updating on Linux

For a Linux server whose live copy is a git checkout of `main` in `/var/lib/jarvis/app`, owned by the user `jarvis` and run by `jarvis-media.service`. A spare computer set up by the script below is not one: it is updated by running that script again.

Install the updater once, as root (it needs git, curl, python3 and `flock`). Do it from a fresh clone that only you can write to, never from the live copy: `jarvis` can write there, and this runs as root. As yourself, with the repository the live copy comes from:

```
src=$(mktemp -d)
git clone https://github.com/<owner>/<repository>.git "$src"
sudo bash "$src/server-tools/linux/install-updater.sh"
rm -rf "$src"
```

Then "Update available" works as it does on Windows, and the button starts `jarvis-update.service`. By hand:

```
sudo bash /opt/jarvis-tools/update.sh                  # the newest commit on main that passed CI
sudo bash /opt/jarvis-tools/update.sh <full commit>    # that one: the way back to an older version
```

- It refuses while something is playing, over local changes or local commits, and while another update or a [backup](RECOVERY-LINUX.md) runs. Live TV and files streaming to another computer count. A server that cannot say whether something is playing is refused too; `--even-if-down` is for repairing one that does not answer, and changes nothing while it does.
- Before anything stops, the new version's packages are installed in a folder of their own and it is started on a spare port in trial mode. A failure here leaves the live site alone.
- Then it stops Jarvis, saves the settings and `data/` (without `data/kept`) in `/var/lib/jarvis-update/backups`, ten kept, switches, starts and waits for `/api/health`. If the new version is not healthy, the old code, packages, settings and data go back by themselves; what the failed one wrote is kept as `failed-state.tar` beside the backup.
- Cut off halfway (a power cut), the next run finishes the job. If Jarvis is healthy when that run starts, no settings or data are put back from an older backup, also after a rollback that did not finish: the result says so and names the backup that was kept.
- If a rollback cannot put the settings and data back (a full disk), Jarvis is left stopped; free some space and run the command again, which finishes it from the same backup, as long as Jarvis still does not answer.
- It ends with one `RESULT:` line, and each update is a line in `logs/deploy.log`. The full output of a run started by the button is in `journalctl -u jarvis-update`; a run by hand prints it in the terminal.

The unit runs the copy in `/opt/jarvis-tools`, which belongs to root, never a script from the live folder that `jarvis` can write to. So a newer updater is not taken by itself: the result says when the repository has another one, and the install commands above, with a new clone, take it. The polkit rule lets `jarvis` start that one unit and nothing else.

## A spare computer without Plex

Settings, Devices, Add a computer shows both commands with the right address, and the page says when the computer has joined.

Ubuntu 24.04 or Linux Mint 22 and later. Sign it in to Tailscale as the owner, then:

```
curl -fsSO https://<a computer that runs Jarvis>.ts.net/api/setup/linux.sh
sudo bash linux.sh https://<that computer>.ts.net
```

**An old or weak computer**: add `--storage-only` to the second line. It then only shares the files put in `/srv/media`: no qBittorrent, no tunnel, and it is not offered as a place to download to. It needs a 64-bit PC, or a 64-bit or 32-bit (ARMv7) ARM board, with one of the systems above or a matching Ubuntu. In a config written by hand this is `"downloads": { "enabled": false }`.

Android phones cannot join yet. The setup needs systemd and Tailscale's Serve, which an ordinary phone does not have.

`setup-spare.sh` installs Node, qBittorrent behind its own WARP tunnel, and Jarvis, each with a systemd unit. Run it again to update: the settings, data and tunnel keys stay, and the old version goes back if the new one does not start. Before qBittorrent starts it checks that the computer enforces the network limit that keeps downloads in the tunnel; if it does not, qBittorrent stays off. At the end it adds itself to the computer it was set up from (`POST /api/computers/add` on its own Jarvis, so the checks under Adding a device still apply). If that fails it says so: add it in Settings, Devices. Running it again adds it again.

Not tested yet: a computer that is really signed in to Tailscale, publishing its site with Serve, and pairing it afterwards.

- `media` in `jarvis-config.json` lists its folders: `"media": { "movies": ["/srv/media/Movies"], "tv": ["/srv/media/TV Shows"] }`. They are shared, and TV downloads go to the first `tv` folder. Leave both empty on a computer with Plex.
- It gets Jarvis from a computer that already runs it, not from GitHub: `GET /api/setup/jarvis.tar.gz` is the committed code of the commit running there, with a `COMMIT` file, and `GET /api/setup/linux.sh` is the setup script. Both are for the owner only, and git never includes the config or data.
