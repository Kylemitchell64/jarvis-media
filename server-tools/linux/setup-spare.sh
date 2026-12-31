#!/bin/bash
# Sets up a spare Linux computer (Ubuntu 24.04 or Linux Mint 22 and later) as a
# Jarvis device: it shares what is in /srv/media and takes downloads. No Plex,
# no search tools, no GitHub sign-in. Safe to run again: that updates Jarvis and
# keeps the settings, the downloads and the tunnel's keys.
#
# First sign this computer in to Tailscale with the owner's account. Then:
#
#   curl -fsSO https://<a computer that runs Jarvis>.ts.net/api/setup/linux.sh
#   sudo bash linux.sh https://<that computer>.ts.net
#
# For an old or weak computer, add --storage-only: it shares its files and takes
# no downloads, so there is no qBittorrent and no tunnel. That also works on a
# 32-bit ARM board. The choice is kept when this is run again.
#
# To keep the media on another drive, mount that drive at /srv/media first.
# It registers a free Cloudflare WARP device for the downloads, which accepts
# Cloudflare's terms: https://www.cloudflare.com/application/terms/
set -Eeuo pipefail
umask 022
trap 'say "Stopped at line $LINENO. Nothing was removed; it is safe to run this again."' ERR

FROM=${1:-}; FROM=${FROM%/}
STORAGE=no
APP=/var/lib/jarvis/app
TOOLS=/opt/jarvis-tools
WARP=/var/lib/jarvis-warp
QBT=/var/lib/qbittorrent/qBittorrent
UNITS=/etc/systemd/system

# Pinned, with the projects' own SHA-256 (GitHub release digests, nodejs.org SHASUMS256).
NODE=22.24.0; WGCF=2.3.1; BOX=1.14.9
case $(uname -m) in
  x86_64) ARCH=amd64; NODE_ARCH=x64
    NODE_SUM=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
    WGCF_SUM=4fb7a136aa470ece11d17949c7db07b040ec9c604742dc8680bcf1889f85d0c8
    BOX_SUM=24cadd90f6907ea0c5786a7dd61a3bfc1aa6b6fd0c4455fcf8737b57f6018f33 ;;
  aarch64) ARCH=arm64; NODE_ARCH=arm64
    NODE_SUM=2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152
    WGCF_SUM=710ab2d8ac145d81a4cf0c11bdb0e05914f77ae2a45f67b87e718d84b4cb7301
    BOX_SUM=4b5430e10694163a03abe0781213a4e1d9120394c21b65edcd6337d1b3a0d505 ;;
  armv7l) ARCH=armv7; NODE_ARCH=armv7l
    NODE_SUM=94948a384274ed827f2c4cdb0e1c0a903fea0dd115d3b26b7118d40df06c6eb7 ;;
  *) ARCH='' ;;
esac

say() { printf '%s\n' "$@"; }
stop() { trap - ERR; say "" "STOPPED: $*"; exit 1; }
# fetch <address> <file> <sha256>
fetch() {
  curl -fsSL --retry 3 --proto '=https' -o "$2" "$1" || stop "could not download $1"
  echo "$3  $2" | sha256sum --check --quiet || stop "$1 is not the expected file. It was not used."
}

# --- Can this work here? Nothing is changed until all of this passes. ---------
[ "$(id -u)" = 0 ] || stop 'run it with sudo.'
[ -n "$ARCH" ] || stop "this processor ($(uname -m)) is not supported."
case ${2:-} in '') ;; --storage-only) STORAGE=yes ;; *) stop "unknown option: $2" ;; esac
[[ $FROM =~ ^https://[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$ ]] || stop 'give the address of a computer that runs Jarvis: sudo bash linux.sh https://<name>.<tailnet>.ts.net'
command -v apt-get >/dev/null && command -v curl >/dev/null && command -v python3 >/dev/null || stop 'this needs Ubuntu or Linux Mint, with curl and python3.'
systemctl is-active --quiet systemd-resolved || stop 'this needs systemd-resolved, which Ubuntu 24.04 and Linux Mint 22 use. The tunnel depends on it.'
# Set up before: it stays what it is. Turning one into the other would leave a
# qBittorrent running that Jarvis no longer looks after, or none where it expects one.
if [ -f "$APP/jarvis-config.json" ]; then
  HAS=$(python3 -I -c 'import json, sys; print("yes" if json.load(open(sys.argv[1])).get("downloads", {}).get("enabled") is False else "no")' "$APP/jarvis-config.json") || stop 'jarvis-config.json here cannot be read.'
  [ "$STORAGE" = no ] || [ "$HAS" = yes ] || stop 'this computer already takes downloads. --storage-only is for a new one.'
  STORAGE=$HAS
fi
[ "$STORAGE" = yes ] || [ "$ARCH" != armv7 ] || stop 'this processor can only share files. Run this again with --storage-only at the end.'
[ ! -e "$APP/.git" ] || stop 'Jarvis is already installed here with git, so this is not a spare computer. Nothing was changed.'
command -v tailscale >/dev/null || stop 'install Tailscale first (https://tailscale.com/download/linux) and sign in with the owner'"'"'s account.'
STATUS=$(tailscale status --json 2>/dev/null || true)
read -r HOST LOGIN < <(python3 -I -c '
import json, sys
try:
    s = json.load(sys.stdin); me = s["Self"]
    ok = s["BackendState"] == "Running" and not me.get("Tags")
    print(me["DNSName"].rstrip("."), s["User"][str(me["UserID"])]["LoginName"].lower()) if ok else print()
except (ValueError, KeyError, TypeError): print()' <<<"$STATUS") || true
[ -n "${LOGIN:-}" ] || stop 'Tailscale is not signed in with a personal account. Run: sudo tailscale up'
[ "https://$HOST" != "$FROM" ] || stop 'that is the address of this computer. Give the address of the one that already runs Jarvis.'

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
CODE=$(curl -sS --max-time 180 -o "$WORK/jarvis.tar.gz" -w '%{http_code}' "$FROM/api/setup/jarvis.tar.gz") || stop "$FROM does not answer. Is that computer on?"
case $CODE in
  200) ;;
  401|403) stop "$FROM did not accept this account. Sign this computer in to Tailscale as the owner." ;;
  *) stop "$FROM could not send Jarvis (HTTP $CODE). It may need an update first." ;;
esac
mkdir "$WORK/app"
tar -xzf "$WORK/jarvis.tar.gz" -C "$WORK/app" --no-same-owner || stop 'the copy of Jarvis arrived damaged. Run this again.'
[ -f "$WORK/app/server.js" ] && [ -f "$WORK/app/package-lock.json" ] || stop 'what was sent is not Jarvis.'
say "Setting up $HOST from $FROM"

# --- Programs -----------------------------------------------------------------
say '1/6 Programs'
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq -o Dpkg::Options::=--force-confold ca-certificates xz-utils ffmpeg smartmontools $([ "$STORAGE" = yes ] || echo qbittorrent-nox) >/dev/null
install -d "$TOOLS"
if [ "$("$TOOLS/node/bin/node" --version 2>/dev/null || true)" != "v$NODE" ]; then
  fetch "https://nodejs.org/dist/v$NODE/node-v$NODE-linux-$NODE_ARCH.tar.xz" "$WORK/node.tar.xz" "$NODE_SUM"
  mkdir "$WORK/node"; tar -xJf "$WORK/node.tar.xz" -C "$WORK/node" --strip-components=1 --no-same-owner
  # Kept until the new version runs. One from a run that was cut off is the Node
  # the version here was running with, so it is not replaced.
  if [ -d "$TOOLS/node.old" ]; then rm -rf "$TOOLS/node"; elif [ -d "$TOOLS/node" ]; then mv "$TOOLS/node" "$TOOLS/node.old"; fi
  mv "$WORK/node" "$TOOLS/node"
fi
if [ "$STORAGE" = no ] && [ "$(cat "$TOOLS/warp/version" 2>/dev/null || true)" != "$WGCF $BOX" ]; then
  install -d "$TOOLS/warp"
  fetch "https://github.com/ViRb3/wgcf/releases/download/v$WGCF/wgcf_${WGCF}_linux_$ARCH" "$WORK/wgcf" "$WGCF_SUM"
  fetch "https://github.com/SagerNet/sing-box/releases/download/v$BOX/sing-box-$BOX-linux-$ARCH.tar.gz" "$WORK/box.tar.gz" "$BOX_SUM"
  mkdir "$WORK/box"; tar -xzf "$WORK/box.tar.gz" -C "$WORK/box" --strip-components=1 --no-same-owner
  install -m 755 "$WORK/wgcf" "$TOOLS/warp/wgcf"
  install -m 755 "$WORK/box/sing-box" "$TOOLS/warp/sing-box"
  [ ! -f "$WORK/box/libcronet.so" ] || install -m 644 "$WORK/box/libcronet.so" "$TOOLS/warp/libcronet.so"
  echo "$WGCF $BOX" > "$TOOLS/warp/version"
fi

# --- Accounts and folders -----------------------------------------------------
say '2/6 Accounts and folders'
getent group media >/dev/null || groupadd --system media
for u in jarvis $([ "$STORAGE" = yes ] || echo qbittorrent jarvis-warp); do
  id "$u" >/dev/null 2>&1 || useradd --system --user-group --home-dir "/var/lib/$u" --shell /usr/sbin/nologin "$u"
  install -d -m 750 -o "$u" -g "$u" "/var/lib/$u"
done
usermod -aG media jarvis
# The graphics chip: Live TV converts on it (src/tvStream.js).
if getent group render >/dev/null; then usermod -aG render jarvis; fi
[ "$STORAGE" = yes ] || { chmod 700 "$WARP"; usermod -aG media qbittorrent; }
install -d -m 755 /srv/media
for d in Movies 'TV Shows' incomplete incomplete/audio-check; do install -d -m 2775 -o root -g media "/srv/media/$d"; done

# --- The tunnel ---------------------------------------------------------------
[ "$STORAGE" = yes ] && say '3/6 No tunnel: this computer takes no downloads' || say '3/6 The tunnel for downloads'
as_warp() { runuser -u jarvis-warp -- env HOME="$WARP" sh -c "cd $WARP && umask 077 && $1"; }
if [ "$STORAGE" = no ] && [ ! -f "$WARP/sing-box.json" ]; then
  [ -f "$WARP/wgcf-account.toml" ] || as_warp "$TOOLS/warp/wgcf register --accept-tos >/dev/null 2>&1" || stop 'Cloudflare did not register a tunnel. Try again in a few minutes.'
  as_warp "$TOOLS/warp/wgcf generate >/dev/null 2>&1"
  runuser -u jarvis-warp -- python3 -I - "$WARP" <<'P'
import json, os, re, sys
w = sys.argv[1]; prof = open(w + '/wgcf-profile.conf').read()
get = lambda n: re.findall(r'(?m)^\s*' + n + r'\s*=\s*(.+?)\s*$', prof)
cfg = {
 'log': {'level': 'warn', 'timestamp': False},
 'dns': {'servers': [{'type': 'https', 'tag': 'warp-dns', 'server': '1.1.1.1', 'detour': 'warp'},
                     {'type': 'udp', 'tag': 'tailnet', 'server': '100.100.100.100'}],
         'rules': [{'domain_suffix': ['ts.net'], 'server': 'tailnet'}], 'final': 'warp-dns', 'strategy': 'prefer_ipv4'},
 'inbounds': [{'type': 'mixed', 'tag': 'proxy-in', 'listen': '127.0.0.1', 'listen_port': 40000},
              {'type': 'direct', 'tag': 'dns-in', 'listen': '127.0.0.2', 'listen_port': 53}],
 'endpoints': [{'type': 'wireguard', 'tag': 'warp', 'system': False, 'mtu': 1280,
   'address': [a.strip() for line in get('Address') for a in line.split(',')], 'private_key': get('PrivateKey')[0],
   'peers': [{'address': '162.159.192.1', 'port': 2408, 'public_key': get('PublicKey')[0],
              'allowed_ips': ['0.0.0.0/0', '::/0'], 'persistent_keepalive_interval': 25}]}],
 'route': {'rules': [{'inbound': 'dns-in', 'action': 'hijack-dns'}], 'final': 'warp', 'default_domain_resolver': 'warp-dns'}}
fd = os.open(w + '/sing-box.new', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, 'w') as f: json.dump(cfg, f, indent=1)
P
  as_warp "$TOOLS/warp/sing-box check -c sing-box.new && mv sing-box.new sing-box.json"
fi

# --- Jarvis -------------------------------------------------------------------
say '4/6 Jarvis'
NEW=/var/lib/jarvis/app.new; OLD=/var/lib/jarvis/app.old
# If the last run was cut off in the middle of the swap, the copy with the settings is here.
[ -d "$APP" ] || [ ! -d "$OLD" ] || mv "$OLD" "$APP"
rm -rf "$OLD" "$NEW"; mv "$WORK/app" "$NEW"
install -d -m 700 /var/lib/jarvis/config-backup
if [ ! -f "$APP/jarvis-config.json" ]; then
  python3 -I - "$NEW/jarvis-config.json" "$HOST" "$LOGIN" "$STORAGE" "$FROM" <<'P'
import json, os, socket, sys
file, host, login, storage, main = sys.argv[1:]
cfg = {
 'port': 8090, 'backupFolder': '/var/lib/jarvis/config-backup',
 'downloads': {'folder': '/srv/media/Movies', 'incompleteFolder': '/srv/media/incomplete', 'tvFolder': '/srv/media/TV Shows', 'seedRemoveMinutes': 30, 'stopSeedingWhenDone': True},
 'extras': {'moreSearchSites': False, 'warp': True},
 'qbittorrent': {'host': 'localhost', 'port': 8080},
 'disk': {'mediaDrive': '/srv/media', 'lowDiskGB': 10},
 'media': {'movies': ['/srv/media/Movies'], 'tv': ['/srv/media/TV Shows']},
 'access': {'mode': 'tailscale', 'owners': [login], 'members': '*', 'publicUrl': 'https://' + host},
 'computers': {'name': socket.gethostname()[:30], 'others': [], 'mainServer': main},
 'stack': {'services': [{'preset': 'qbittorrent'}, {'preset': 'warp'}]}}
if storage == 'yes':
    cfg['downloads'] = {'enabled': False}
    cfg['extras']['warp'] = False
    cfg['stack'] = {'services': []}
    del cfg['qbittorrent']
with os.fdopen(os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as f: json.dump(cfg, f, indent=2)
P
fi
chown -R jarvis:jarvis "$NEW" /var/lib/jarvis/config-backup; chmod 750 "$NEW"
# From the public npm registry, exactly the versions in package-lock.json.
runuser -u jarvis -- env HOME=/var/lib/jarvis PATH="$TOOLS/node/bin:/usr/bin:/bin" sh -c "cd $NEW && npm ci --omit=dev --no-audit --no-fund --no-update-notifier --loglevel=error >/dev/null"
SRC=$NEW/server-tools/linux
install -m 755 "$SRC/save-smart.sh" "$TOOLS/save-smart.sh"
[ "$STORAGE" = yes ] || for k in tunnel jarvis; do install -d "$TOOLS/resolve-$k"; for f in stub-resolv.conf resolv.conf; do install -m 644 "$SRC/resolv/$k.conf" "$TOOLS/resolve-$k/$f"; done; done
# --- Checks -------------------------------------------------------------------
if [ "$STORAGE" = yes ]; then say '5/6 No downloads, so nothing to check'; else
say '5/6 Checking that downloads cannot leave outside the tunnel'
# Before qBittorrent starts. The first try, without the limit, shows that the
# second one fails because of it, and not because this check does not work here.
probe() { systemd-run --quiet --wait --pipe --collect --uid=qbittorrent "$@" curl -s -o /dev/null --max-time 8 https://1.1.1.1; }
probe || probe || stop 'could not check that downloads stay inside the tunnel: the test page did not answer. Is this computer online? Run this again.'
if probe -p IPAddressDeny=any -p 'IPAddressAllow=127.0.0.1/32 ::1/128'; then
  systemctl disable --now --quiet jarvis-qbittorrent || true
  stop 'this computer does not enforce the network limit, so downloads could show your home address. qBittorrent was turned off.'
fi
fi

# --- Services ------------------------------------------------------------------
install -d "$WORK/units"
RUN='jarvis-media jarvis-smart'; [ "$STORAGE" = yes ] || RUN="jarvis-warp jarvis-qbittorrent $RUN"
for u in $RUN; do
  for was in "$u.service" "$u.service.d"; do [ ! -e "$UNITS/$was" ] || cp -a "$UNITS/$was" "$WORK/units/"; done
  install -m 644 "$SRC/systemd/$u.service" "$UNITS/"
  [ ! -d "$SRC/systemd/$u.service.d" ] || { install -d "$UNITS/$u.service.d"; install -m 644 "$SRC/systemd/$u.service.d"/*.conf "$UNITS/$u.service.d/"; }
done
install -m 644 "$SRC/systemd/jarvis-smart.timer" "$UNITS/"
printf '[Service]\nExecStart=\nExecStart=%s/node/bin/node server.js\n' "$TOOLS" > "$UNITS/jarvis-media.service.d/node.conf"
if [ "$STORAGE" = yes ]; then
  # Lookups go the normal way without a tunnel, and there is no qbittorrent group:
  # systemd does not start a service that names a missing one.
  rm -f "$UNITS/jarvis-media.service.d/dns.conf"
  printf '[Service]\nSupplementaryGroups=\nSupplementaryGroups=media\n' > "$UNITS/jarvis-media.service.d/storage-only.conf"
elif [ ! -f "$QBT/config/qBittorrent.conf" ]; then
  install -d -m 750 -o qbittorrent -g qbittorrent "$QBT" "$QBT/config"
  # Without the version number, qBittorrent 4.6 takes this for an old file and
  # turns HostnameLookupEnabled off.
  cat > "$QBT/config/qBittorrent.conf" <<'X'
[Meta]
MigrationVersion=6

[LegalNotice]
Accepted=true

[BitTorrent]
Session\AnonymousModeEnabled=true
Session\DefaultSavePath=/srv/media/Movies
Session\ProxyPeerConnections=true
Session\TempPath=/srv/media/incomplete
Session\TempPathEnabled=true

[Network]
PortForwardingEnabled=false
Proxy\HostnameLookupEnabled=true
Proxy\IP=127.0.0.1
Proxy\Port=40000
Proxy\Profiles\BitTorrent=true
Proxy\Profiles\Misc=true
Proxy\Profiles\RSS=true
Proxy\Type=SOCKS5

[Preferences]
WebUI\Address=127.0.0.1
WebUI\Enabled=true
WebUI\LocalHostAuth=false
WebUI\Port=8080
WebUI\UseUPnP=false
X
  chown qbittorrent:qbittorrent "$QBT/config/qBittorrent.conf"; chmod 640 "$QBT/config/qBittorrent.conf"
fi
# A laptop used as a server must keep running with its lid closed.
install -d /etc/systemd/logind.conf.d
printf '[Login]\nHandleLidSwitch=ignore\nHandleLidSwitchExternalPower=ignore\nHandleLidSwitchDocked=ignore\n' > /etc/systemd/logind.conf.d/jarvis-server.conf
systemctl kill -s HUP systemd-logind || true

# --- Start --------------------------------------------------------------------
say '6/6 Starting'
systemctl daemon-reload
# Settings and data are copied only once Jarvis has stopped, so that nothing it
# saved while the new version was being installed is lost.
# back: the version that was here, with the Node and the units it ran with.
back() {
  systemctl stop jarvis-media 2>/dev/null || true
  if [ -d "$OLD" ]; then rm -rf "$NEW"; [ ! -d "$APP" ] || mv "$APP" "$NEW"; mv "$OLD" "$APP"; fi
  if [ -d "$TOOLS/node.old" ]; then rm -rf "$TOOLS/node"; mv "$TOOLS/node.old" "$TOOLS/node"; fi
  for was in "$WORK/units"/*; do
    [ -e "$was" ] || continue
    rm -rf "$UNITS/${was##*/}"; cp -a "$was" "$UNITS/"
  done
  systemctl daemon-reload || true
  systemctl start jarvis-media || true
}
trap 'back; say "Stopped at line $LINENO. The version that was here is running; it is safe to run this again."' ERR
systemctl stop jarvis-media 2>/dev/null || true
for keep in jarvis-config.json data logs; do [ ! -e "$APP/$keep" ] || cp -a "$APP/$keep" "$NEW/"; done
install -d -m 700 -o jarvis -g jarvis "$NEW/data" "$NEW/logs"
rm -rf "$OLD"; [ ! -d "$APP" ] || mv "$APP" "$OLD"
mv "$NEW" "$APP"
# shellcheck disable=SC2086 # a list of names
systemctl enable --quiet $RUN jarvis-smart.timer
# shellcheck disable=SC2086
systemctl restart $RUN jarvis-smart.timer
healthy() { for _ in $(seq 45); do curl -sf -o /dev/null http://127.0.0.1:8090/api/health && return 0; sleep 1; done; return 1; }
if ! healthy; then
  if [ -d "$OLD" ]; then
    back
    stop 'the new version did not start, so the old one was put back. See: journalctl -u jarvis-media'
  fi
  stop 'Jarvis did not start. See: journalctl -u jarvis-media'
fi
rm -rf "$OLD" "$TOOLS/node.old"
trap 'say "Stopped at line $LINENO. Jarvis is running; it is safe to run this again."' ERR

TUNNEL=$STORAGE
[ "$TUNNEL" = yes ] || for _ in $(seq 15); do
  if curl -s --max-time 8 --socks5-hostname 127.0.0.1:40000 https://www.cloudflare.com/cdn-cgi/trace | grep -q '^warp=on'; then TUNNEL=yes; break; fi
  sleep 2
done
[ "$TUNNEL" = yes ] || say 'WARNING: the tunnel is not up yet. Downloads wait until it is; nothing goes around it.'
SERVE=$(timeout 60 tailscale serve --bg --https=443 http://127.0.0.1:8090 2>&1) || stop "Tailscale would not publish the site: ${SERVE:-no answer}. If it mentions HTTPS, turn on HTTPS certificates at https://login.tailscale.com/admin/dns and run this again."

# This computer's own Jarvis does the pairing: the other one lets a computer add
# itself and nothing else. Needs the site above, so it comes last.
join() {
  local answer
  for _ in 1 2 3; do
    answer=$(curl -s --max-time 60 -H 'Content-Type: application/json' -d "{\"host\":\"${FROM#https://}\"}" http://127.0.0.1:8090/api/computers/add || true)
    case $answer in *'"saved":true'*) echo "  It is added to $FROM."; return 0 ;; esac
    sleep 3
  done
  echo "  Last step: open $FROM, then Settings, Devices, and add $HOST"
}

say '' 'DONE. This computer runs Jarvis.' "  Its site: https://$HOST" '  Its media: /srv/media/Movies and /srv/media/TV Shows' \
  "$(join)"
