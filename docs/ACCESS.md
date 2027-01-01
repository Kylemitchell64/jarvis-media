# Access

Who can open Jarvis Media, how they are identified, and what to do when the usual way in is down. The code is `src/access.js`; the permission rules are its `RULES` table.

## Modes

`access.mode` in `jarvis-config.json` (or `ACCESS_MODE` in `.env`).

| | `lan` (default) | `tailscale` |
|---|---|---|
| Reachable from | any device on the home network, `http://<pc-ip>:8090` | devices on your tailnet, `https://jarvis.<tailnet>.ts.net` or `http://jarvis/` |
| Server listens on | every interface | `127.0.0.1` only |
| Who you are | everyone who can reach it is the household owner | your Tailscale account |
| Away from home | no | yes, with no port forwarding |

`scripts\admin\enable-tailscale.ps1` (administrator PowerShell) switches a PC from `lan` to `tailscale`; `-Disable` switches it back. qBittorrent's Web UI stays on the PC only, and Jellyfin stays on the tailnet. While Tailscale stays connected in `lan` mode, every device on the tailnet reaches the server too, and counts as the owner.

## How identity works in tailscale mode

```
phone (Tailscale app) --WireGuard--> Tailscale on the PC --Serve--> http://127.0.0.1:8090
                                     adds Tailscale-User-Login,
                                     Tailscale-User-Name,
                                     X-Forwarded-For
```

Tailscale Serve terminates HTTPS with a certificate for the PC's tailnet name and forwards to the server with the caller's identity. The server believes those headers only on loopback connections, and in this mode it accepts nothing else.

| Request | Role |
|---|---|
| Login listed in `access.owners` | owner |
| Any other login, when `access.members` is `"*"` or lists it | member |
| Any other login | refused |
| Forwarded by Serve without a login (tagged or shared-in devices) | refused |
| From the PC itself, not through Serve | owner |
| `Authorization: Bearer jm_...` (either mode) | agent |

## What each role can do

| | owner | member | agent |
|---|---|---|---|
| Browse, search the catalog, view the library, play | ✓ | ✓ | read only |
| Their own My List, thumbs, notifications, holiday question and setting | ✓ | ✓ | |
| See download progress | ✓ | ✓ | ✓ |
| Find and add downloads, delete, change settings | ✓ | | |
| Stack, sources, settings status | ✓ | | ✓ |
| Audit log, access tokens | ✓ | | |

A route that is not in `RULES` is owner-only, so a new route is never opened by accident. Deleting still asks for the PIN on top of the owner role: the PIN is there to stop accidents.

## Access tokens

For scripts and AI agents that should read status and change nothing.

```powershell
# as the owner, from the site's console or any HTTP client on the tailnet
Invoke-RestMethod -Method Post -Uri https://jarvis.<tailnet>.ts.net/api/access/tokens `
  -ContentType application/json -Headers @{ 'X-Requested-With' = 'jarvis' } -Body '{"label":"status agent"}'
```

The token is shown once. Only its SHA-256 is stored, in `data\access-tokens.json`. Revoke with `DELETE /api/access/tokens/<id>`.

## Audit log

Every request that changes something, refused ones included, is one JSON line in `data\audit.log`: time, person, role, method, path, status, and the title or id involved. PINs, links and tokens are never written. The owner reads it at `GET /api/audit`. It rotates at 5 MB, keeping one older file.

## Break-glass: when the usual way in is down

| Down | Symptom | Way in |
|---|---|---|
| Tailscale on your phone | site does not load | turn Tailscale on in the app; at home, `-Disable` from the PC brings back `http://<pc-ip>:8090` |
| Tailscale on the PC | no device can open the site | sit at the PC and open `http://127.0.0.1:8090` (owner); `Restart-Service Tailscale` from an administrator PowerShell |
| Tailscale's coordination service | new connections fail, existing ones usually keep working | the PC itself, as above; or `-Disable` for LAN access |
| HTTPS certificate | browser warning on `https://jarvis...` | `tailscale cert` renews; `http://jarvis/` still works |
| Jarvis itself | page loads but says the server is unreachable | `scripts\restart.ps1`; `logs\jarvis.log` |
| Plex | Library tab empty, Play fails | the stack restarts it within 5 minutes; Plex at `http://127.0.0.1:32400/web` |
| qBittorrent | Downloads tab says unreachable | the stack restarts it; its Web UI is `http://127.0.0.1:8080` on the PC only |
| TV app | a screen saying what is wrong, black or the setup screen | do what that screen says; check Tailscale is signed in on the TV; the setup screen accepts `http://jarvis` |

## Go links

Short names for sites on the tailnet: `go/jarvis` opens Jarvis Media, and anything after the name is passed on (`go/jarvis/api/health`). `go/` lists, creates and edits links; `go/.export` returns every link as JSON lines.

- The server is [Tailscale golink](https://github.com/tailscale/golink), running on this PC as its own tailnet device named `go`. It is only reachable on the tailnet.
- CI builds it for Windows from the commit pinned in `versions.json` and publishes the release `golink-<commit>`. To update, change the commit in `versions.json`, merge, then run the setup script again.
- Set up with `scripts\admin\enable-golinks.ps1` (administrator). The first run asks for a one-off auth key from https://login.tailscale.com/admin/settings/keys; it is used once and not stored.
- It runs as the scheduled task `JarvisMedia-GoLinks` (SYSTEM, at startup, restarted if it stops). Links and the device identity are in `data\golinks`, which the pre-deploy backup includes.
- Starter links (`jarvis`, `plex`, `jellyfin`) are added at each start when missing. Existing links are never changed, so a deleted starter link returns at the next start; point it elsewhere instead of deleting it.

### Roll back

| To | Do |
|---|---|
| Stop go links, keep the links | `scripts\admin\enable-golinks.ps1 -Disable` |
| Remove the `go` device from the tailnet | Delete it in the Tailscale admin console (Machines) |
| Start over | Both of the above, then delete `data\golinks` |

## Jellyfin

Jellyfin runs beside Plex on the same Movies and TV folders. `scripts\admin\enable-jellyfin.ps1` (administrator PowerShell, after `enable-tailscale.ps1`) sets it up and can be run again at any time:

- Installs the version pinned in `versions.json`, checked against its SHA-256, as the Windows service `JellyfinServer`. The service runs as NETWORK SERVICE and starts before anyone logs in. Its data is in `C:\ProgramData\Jellyfin\Server`.
- Gives NETWORK SERVICE read-only access to the Plex library folders. Jellyfin cannot delete media; deletes stay in Jarvis, through Plex, behind the PIN.
- The owner creates the admin account in Jellyfin's first-run wizard and an API key named "Jarvis". The script checks the key and saves it in `jarvis-config.json` (`jellyfin.apiKey`).
- Adds a Movies and a TV Shows library on Plex's folders.
- Jellyfin listens on 127.0.0.1 only. Tailscale Serve publishes it as `https://jarvis.<tailnet>.ts.net:8920` (for the Jellyfin apps) and `http://jarvis:8096` (for `go/jellyfin`).

Jarvis talks to Jellyfin with that key: it shows Jellyfin in `/api/health`, tells it about each folder it asks Plex to scan, re-identifies titles whose TMDB id differs from Plex's for the same files (`src/jellyfinMatch.js`), and shows **Play in Jellyfin** on a title's page on phones and computers.

Jellyfin accounts are separate from Tailscale identities: each person signs in to Jellyfin with an account the owner creates there.

## DNS and ad blocking

With MagicDNS on, Tailscale answers DNS on tailnet devices. Set the filtering DNS (for example AdGuard DNS) under **DNS > Global nameservers** in the admin console and turn on **Override DNS servers**: every tailnet device then uses it, at home and away, and tailnet names such as `jarvis` and `go` still resolve first. Devices without Tailscale keep the home network's DNS.
