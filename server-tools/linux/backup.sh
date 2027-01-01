#!/bin/bash
# Copies what a new Linux computer needs to become this main server: the Linux
# side of scripts/backup.ps1 (docs/RECOVERY-LINUX.md). Nothing is stopped.
#
#   sudo /opt/jarvis-tools/backup.sh [--to <folder>]
#
# Takes the updater's lock, so the two never run together.
#
# Writes <folder>/jarvis-<date>-<time>, /var/backups/jarvis unless --to is given:
#   code/              this repository with its history, or its version without git
#   jarvis/            jarvis-config.json, .env and data/ (not the copies of other
#                      computers). HOLDS SECRETS
#   plex/              library and watch history, and the settings without the sign-in
#   jellyfin/          accounts and watch history, and settings
#   qbittorrent/       settings and search plugins
#   jackett/           settings and search sites
#   warp/              the tunnel's keys (SECRET)
#   tv-signing/        the key the TV app is signed with, if it is here (SECRET)
#   units/, polkit/    the systemd units and the polkit rule as installed
#   packages.txt, media-list.txt, backup-info.txt, manifest.sha256
# Not copied: the media itself, Tailscale's keys and the Plex sign-in token.
#
# The copy is read back and compared before it gets its name, and the newest 7
# are kept. Ends with one RESULT line. JARVIS_ROOT puts another folder in front
# of every system path, for the tests.
set -Eeuo pipefail
umask 077

KEEP=7
# Left free on top of what the copy takes: the drive also runs the system.
SPARE_KB=$((1024 * 1024))
# An update is over well within this. The variable is for the tests.
LOCK_SECONDS=${JARVIS_LOCK_SECONDS:-600}

R=${JARVIS_ROOT:-}
HERE=$(cd "$(dirname "$0")" && pwd)
APP=$R/var/lib/jarvis/app
PLEX="$R/var/lib/plexmediaserver/Library/Application Support/Plex Media Server"
PLEXDB="$PLEX/Plug-in Support/Databases"
JF=$R/var/lib/jellyfin
JFCONF=$R/etc/jellyfin
QBT=$R/var/lib/qbittorrent/qBittorrent
JACKETT=$R/var/lib/jarvis-search/jackett
WARP=$R/var/lib/jarvis-warp
UNITS=$R/etc/systemd/system
STATUS=$R/var/lib/jarvis-backup/status.json
DEFAULT=$R/var/backups/jarvis
UPDATE_STATE=$R/var/lib/jarvis-update
# Only folders with such a name and the marker inside are ever deleted.
NAME='jarvis-[0-9]{8}-[0-9]{6}'
MARKER=.jarvis-backup

NEW=''
TO=''
SKIPPED=()

# What Jarvis reads to warn about a late or failed backup: no secrets, and
# readable by anyone, as the disk health files are.
save_status() { # <true|false> <detail>
  local now last=null detail
  [ -z "$TO" ] || return 0
  now=$(date +%s)
  if [ "$1" = true ]; then last=$now; elif [ -f "$STATUS" ]; then
    last=$(sed -n 's/.*"lastOkAt":\([0-9]*\).*/\1/p' "$STATUS")
    last=${last:-null}
  fi
  detail=$(printf '%s' "$2" | tr -d '"\\' | tr '\n\t' '  ' | cut -c1-200)
  install -d -m 755 "${STATUS%/*}" &&
    printf '{"ok":%s,"at":%s,"lastOkAt":%s,"detail":"%s"}\n' "$1" "$now" "$last" "$detail" > "$STATUS.tmp" &&
    chmod 644 "$STATUS.tmp" && mv "$STATUS.tmp" "$STATUS"
}

fail() {
  trap - ERR
  [ -z "$NEW" ] || rm -rf "$NEW"
  save_status false "$1" || true
  echo "RESULT: failed - $1. Earlier backups were left as they were."
  exit 1
}
trap 'fail "stopped at line $LINENO"' ERR
trap 'fail "it was interrupted"' INT TERM

case $# in
  0) ;;
  2) [ "$1" = --to ] && [ -n "$2" ] && TO=$2 || { echo 'RESULT: failed - usage: backup.sh [--to <folder>]'; exit 2; } ;;
  *) echo 'RESULT: failed - usage: backup.sh [--to <folder>]'; exit 2 ;;
esac
[ "$(id -u)" = 0 ] || { echo 'RESULT: failed - run it with sudo'; exit 1; }
# The server has other work to do.
renice -n 19 $$ >/dev/null 2>&1 || true
ionice -c 3 -p $$ >/dev/null 2>&1 || true

DEST=${TO:-$DEFAULT}
if [ -z "$TO" ]; then
  install -d -m 700 "$DEST"
  chmod 700 "$DEST"
fi
# A drive that is not mounted must not turn into a folder on the system drive.
[ -d "$DEST" ] || fail "there is no $DEST; is the drive mounted?"
exec 9>"$DEST/.lock"
flock -n 9 || { echo 'RESULT: failed - a backup is already running'; exit 1; }
# Held until this script ends, however it ends. An update changes what is copied.
install -d -m 700 "$UPDATE_STATE"
exec 8>"$UPDATE_STATE/update.lock"
flock -w "$LOCK_SECONDS" 8 || fail "an update was still running after $((LOCK_SECONDS / 60)) minutes, so nothing was backed up"
# Tells update.sh that the holder is a backup. The lock lasts only as long as this script.
exec 7>"$UPDATE_STATE/backup.lock"
flock 7

# A run that was cut off left its copy, secrets and all.
for old in "$DEST"/*.partial; do
  [[ ${old##*/} =~ ^$NAME\.partial$ ]] && [ -f "$old/$MARKER" ] && rm -rf "$old"
done

NODE=$R/opt/jarvis-tools/node/bin/node
[ -x "$NODE" ] || NODE=$(command -v node) || fail 'Node.js not found'
DBCOPY=$HERE/backup-db.js
[ -f "$DBCOPY" ] || DBCOPY=$HERE/../../scripts/backup-db.js
[ -f "$DBCOPY" ] || fail 'backup-db.js is not beside this script'
[ -f "$APP/jarvis-config.json" ] || fail "no jarvis-config.json in $APP"

# Root copies these, and the service users can write there: a link could point
# at any file on the computer.
BASE=$(realpath -- "${R:-/}")
BASE=${BASE%/}
no_link() { [ "$(realpath -- "$1")" = "$BASE$(realpath -ms -- "${1#"$R"}")" ] || fail "$1 is a link or is under one, which is not followed"; }

# --- Room --------------------------------------------------------------------
need=0
for path in "$APP/data" "$APP/.git" "$PLEXDB"/com.plexapp.plugins.library{,.blobs}.db{,-wal} "$JF"/data/jellyfin.db{,-wal} "$JF/root" "$JFCONF" "$QBT/config" "$QBT/data/nova3/engines" "$JACKETT"; do
  [ -e "$path" ] || continue
  size=$(du -sk --exclude=kept --exclude=tsnet "$path" 2>/dev/null | cut -f1) || true
  need=$((need + ${size:-0}))
done
free=$(df -Pk "$DEST" | awk 'NR == 2 { print $4 }')
[ "$free" -ge $((need + SPARE_KB)) ] || fail "not enough room in $DEST: $((free / 1024)) MB free, and $(((need + SPARE_KB) / 1024)) MB are needed"

# --- Copy ----------------------------------------------------------------------
stamp=$(date +%Y%m%d-%H%M%S)
FINAL=$DEST/jarvis-$stamp
[ ! -e "$FINAL" ] || fail "there is already a $FINAL"
NEW=$FINAL.partial
mkdir "$NEW"
: > "$NEW/$MARKER"

copy_file() { # <file> <path in the backup>
  no_link "$1"
  mkdir -p "$NEW/$(dirname "$2")"
  cp --preserve=mode,timestamps "$1" "$NEW/$2"
}
copy_tree() { # <folder> <path in the backup> [tar options]
  local from=$1 to=$NEW/$2 code=()
  shift 2
  no_link "$from"
  mkdir -p "$to"
  set +e
  trap - ERR
  tar -C "$from" "$@" -cf - . | tar -C "$to" -xf - --no-same-owner --no-same-permissions
  code=("${PIPESTATUS[@]}")
  trap 'fail "stopped at line $LINENO"' ERR
  set -e
  # 1 is a file that changed while it was read, as logs do.
  [ "${code[0]}" -le 1 ] && [ "${code[1]}" = 0 ] || fail "copying $from failed"
}
copy_database() { # <database> <path in the backup> [media list]
  local said
  no_link "$1"
  mkdir -p "$NEW/$(dirname "$2")"
  said=$("$NODE" "$DBCOPY" "$1" "$NEW/$2" ${3:+"$3"} 2>/dev/null) || fail "copying the database $1 failed"
  echo "  ${1##*/}: $said"
}

echo "Backing up to $FINAL"
if [ -d "$APP/.git" ]; then
  # As jarvis, which owns the repository: its git settings must not run as root.
  mkdir "$NEW/code"
  runuser -u jarvis -- git -C "$APP" bundle create --quiet - --all 7>&- 8>&- > "$NEW/code/jarvis.bundle" || fail 'saving the repository failed'
else
  mkdir "$NEW/code"
  no_link "$APP/package.json"
  [ ! -f "$APP/COMMIT" ] || no_link "$APP/COMMIT"
  {
    sed -n 's/.*"version": *"\([^"]*\)".*/version \1/p' "$APP/package.json" | head -n 1
    [ ! -f "$APP/COMMIT" ] || echo "commit $(head -c 100 "$APP/COMMIT")"
  } > "$NEW/code/version.txt"
fi

copy_file "$APP/jarvis-config.json" jarvis/jarvis-config.json
[ ! -f "$APP/.env" ] || copy_file "$APP/.env" jarvis/.env
if [ -d "$APP/data" ]; then
  copy_tree "$APP/data" jarvis/data --exclude=kept --exclude=tsnet --exclude='links.db*'
fi
if [ -f "$APP/data/golinks/links.db" ]; then
  no_link "$APP/data/golinks"
  copy_database "$APP/data/golinks/links.db" jarvis/data/golinks/links.db
else SKIPPED+=('go links'); fi

# Where Setup keeps the TV app's signing key, when it is on this computer.
saved=$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8-sig")).get("backupFolder") or "")' "$APP/jarvis-config.json" 2>/dev/null) || fail 'jarvis-config.json cannot be read'
if [[ $saved = /* ]]; then
  for key in "$R$saved"/tv-signing-key.*; do
    [ ! -f "$key" ] || copy_file "$key" "tv-signing/${key##*/}"
  done
fi
[ -d "$NEW/tv-signing" ] || SKIPPED+=('TV app signing key (GitHub has it)')

media=$NEW/media-list.txt
if [ -f "$PLEXDB/com.plexapp.plugins.library.db" ]; then
  copy_database "$PLEXDB/com.plexapp.plugins.library.db" plex/com.plexapp.plugins.library.db "$media"
  [ ! -f "$PLEXDB/com.plexapp.plugins.library.blobs.db" ] || copy_database "$PLEXDB/com.plexapp.plugins.library.blobs.db" plex/com.plexapp.plugins.library.blobs.db
  if [ -f "$PLEX/Preferences.xml" ]; then
    no_link "$PLEX/Preferences.xml"
    # Without the sign-in and the certificate that comes with it.
    python3 -I - "$PLEX/Preferences.xml" "$NEW/plex/Preferences.xml" <<'PY' || fail 'saving the Plex settings failed'
import re, sys
import xml.etree.ElementTree as ET
tree = ET.parse(sys.argv[1])
root = tree.getroot()
for name in [n for n in root.attrib if re.search(r'^(PlexOnline|Certificate)|Token', n)]:
    del root.attrib[name]
tree.write(sys.argv[2], encoding='utf-8', xml_declaration=True)
PY
  fi
else
  SKIPPED+=(Plex)
  if [ -d "$R/srv/media" ]; then
    find "$R/srv/media" -path "$R/srv/media/incomplete" -prune -o -type f -printf '%s bytes  %P\n' > "$media" || true
  fi
fi

if [ -f "$JF/data/jellyfin.db" ]; then
  copy_database "$JF/data/jellyfin.db" jellyfin/data/jellyfin.db
  [ ! -d "$JFCONF" ] || copy_tree "$JFCONF" jellyfin/config
  [ ! -d "$JF/root" ] || copy_tree "$JF/root" jellyfin/root
else SKIPPED+=(Jellyfin); fi

if [ -d "$QBT/config" ]; then
  copy_tree "$QBT/config" qbittorrent/config --exclude=lockfile --exclude=ipc-socket
  [ ! -d "$QBT/data/nova3/engines" ] || copy_tree "$QBT/data/nova3/engines" qbittorrent/engines --exclude=__pycache__ --exclude='*.log'
else SKIPPED+=(qBittorrent); fi

if [ -d "$JACKETT" ]; then copy_tree "$JACKETT" jackett --exclude='log.txt*' --exclude='*.log'; else SKIPPED+=(Jackett); fi

if [ -f "$WARP/sing-box.json" ]; then
  for f in sing-box.json wgcf-account.toml wgcf-profile.conf; do
    [ ! -f "$WARP/$f" ] || copy_file "$WARP/$f" "warp/$f"
  done
else SKIPPED+=(WARP); fi

mkdir "$NEW/units" "$NEW/polkit"
for unit in "$UNITS"/jarvis-* "$UNITS"/plexmediaserver.service.d; do
  [ ! -e "$unit" ] || cp -rL --preserve=mode,timestamps "$unit" "$NEW/units/"
done
rule=$R/etc/polkit-1/rules.d/50-jarvis-restart.rules
if [ -f "$rule" ]; then cp "$rule" "$NEW/polkit/"; else SKIPPED+=('polkit rule'); fi

{
  # Fails when any of them is missing; the others are still listed.
  dpkg-query -W -f='${Package} ${Version}\n' plexmediaserver jellyfin jellyfin-server jellyfin-web jellyfin-ffmpeg7 qbittorrent-nox nodejs ffmpeg tailscale rclone smartmontools 2>/dev/null || true
  echo "node $("$NODE" --version)"
  [ ! -f "$R/opt/jarvis-tools/warp/version" ] || echo "wgcf and sing-box $(cat "$R/opt/jarvis-tools/warp/version")"
} > "$NEW/packages.txt"

{
  echo "Jarvis backup of $(date '+%Y-%m-%d %H:%M')"
  echo "Not found on this computer, so not in here: ${SKIPPED[*]:-nothing}"
} > "$NEW/backup-info.txt"

# Restoring checks every file, and a link would not be one.
find "$NEW" ! -type f ! -type d -delete
(cd "$NEW" && find . -type f ! -name manifest.sha256 -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) > "$NEW/manifest.sha256"

# --- Verify --------------------------------------------------------------------
echo '  Reading it back...'
sync
# Out of the cache, so that this compares what is really on the drive.
find "$NEW" -type f -exec sh -c 'for f; do dd if="$f" iflag=nocache count=0 status=none 2>/dev/null || :; done' sh {} +
(cd "$NEW" && sha256sum --check --quiet --strict manifest.sha256 >/dev/null) || fail 'the drive did not give back what was written to it'
if [ -f "$NEW/code/jarvis.bundle" ]; then
  check=$NEW/.bundle-check
  git clone --quiet --mirror "$NEW/code/jarvis.bundle" "$check" >/dev/null 2>&1 || fail 'the saved repository is not usable'
  rm -rf "$check"
fi

mv "$NEW" "$FINAL"
NEW=''
sync

# --- Retention -----------------------------------------------------------------
made=()
for dir in "$DEST"/jarvis-*; do
  [[ ${dir##*/} =~ ^$NAME$ ]] && [ -f "$dir/$MARKER" ] && [ ! -L "$dir" ] && made+=("$dir")
done
# The glob is in name order, which is date order.
for ((i = 0; i < ${#made[@]} - KEEP; i++)); do rm -rf "${made[i]}"; done

files=$(grep -c . "$FINAL/manifest.sha256")
size=$(du -sm "$FINAL" | cut -f1)
detail="$files files, $size MB, read back and verified"
[ ${#SKIPPED[@]} -eq 0 ] || detail="$detail; skipped, not found here: $(IFS=,; echo "${SKIPPED[*]}" | sed 's/,/, /g')"
save_status true "$detail"
echo "RESULT: ok - $detail, in $FINAL"
