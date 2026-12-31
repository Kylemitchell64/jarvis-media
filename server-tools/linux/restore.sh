#!/bin/bash
# Puts a backup made by backup.sh back on this computer (docs/RECOVERY-LINUX.md).
#
#   sudo /opt/jarvis-tools/restore.sh <backup folder> [--only jarvis|plex|jellyfin|qbittorrent|jackett|warp]
#   sudo /opt/jarvis-tools/restore.sh <backup folder> --check
#
# The whole backup is checked against its manifest first; a damaged one changes
# nothing. Then one program at a time: it is stopped, what it has is renamed to
# <name>.before-restore-<date>-<time>, the saved files are put in its place, and
# it is started. If it does not come up, the old files go back. Code and systemd
# units are not touched. Ends with one RESULT line. JARVIS_ROOT puts another
# folder in front of every system path, for the tests.
set -uo pipefail
umask 077

PARTS=(warp jackett qbittorrent plex jellyfin jarvis)
# A program on a small computer can take a while to answer after a restore.
TRIES=90

R=${JARVIS_ROOT:-}
APP=$R/var/lib/jarvis/app
PLEX="$R/var/lib/plexmediaserver/Library/Application Support/Plex Media Server"
PLEXDB="$PLEX/Plug-in Support/Databases"
JF=$R/var/lib/jellyfin
JFCONF=$R/etc/jellyfin
QBT=$R/var/lib/qbittorrent/qBittorrent
JACKETT=$R/var/lib/jarvis-search/jackett
WARP=$R/var/lib/jarvis-warp
STAMP=$(date +%Y%m%d-%H%M%S)

say() { printf '%s\n' "$*"; }
finish() { # <ok|failed> <detail>
  say "RESULT: $1 - $2"
  [ "$1" = ok ] && exit 0
  exit 1
}
usage() { finish failed "usage: restore.sh <backup folder> [--only $(IFS='|'; echo "${PARTS[*]}")] [--check]"; }

FROM=''
ONLY=''
CHECK=no
while [ $# -gt 0 ]; do
  case $1 in
    --check) CHECK=yes ;;
    --only) [ $# -ge 2 ] || usage; ONLY=$2; shift ;;
    -*) usage ;;
    *) [ -z "$FROM" ] || usage; FROM=$1 ;;
  esac
  shift
done
[ -n "$FROM" ] || usage
[ -z "$ONLY" ] || [[ " ${PARTS[*]} " = *" $ONLY "* ]] || usage
[ "$(id -u)" = 0 ] || finish failed 'run it with sudo'
[ -f "$FROM/manifest.sha256" ] && [ -f "$FROM/.jarvis-backup" ] || finish failed "$FROM is not a backup made by backup.sh"
FROM=$(cd "$FROM" && pwd) || finish failed "cannot open $FROM"

# --- Check -------------------------------------------------------------------
verify() {
  (cd "$FROM" && sha256sum --check --quiet --strict manifest.sha256 >/dev/null 2>&1) || return 1
  [ -z "$(find "$FROM" ! -type f ! -type d -print -quit)" ] || return 1
  # Nothing that the manifest does not list: it would be restored unchecked.
  [ "$(cd "$FROM" && find . -type f ! -path ./manifest.sha256 | LC_ALL=C sort)" = "$(sed 's/^[0-9a-f]*  //' "$FROM/manifest.sha256" | LC_ALL=C sort)" ]
}
verify || finish failed 'the backup is damaged: its files do not match the manifest. Nothing was changed. Try an older one'
[ "$CHECK" = no ] || finish ok 'every file matches the manifest; nothing was changed'

# --- Putting files in place --------------------------------------------------
# What this run has moved or created, so that it can be undone.
TARGETS=()
OLDS=()

BASE=$(realpath -- "${R:-/}")
BASE=${BASE%/}
set_aside() { # <target>
  local old='' parent
  parent=$(dirname "$1")
  # The service users can write there, and root must not write through a link.
  if [ "$(realpath -m -- "$parent")" != "$BASE$(realpath -ms -- "${parent#"$R"}")" ]; then
    say "  $parent is a link or is under one, which is not followed"
    return 1
  fi
  if [ -e "$1" ] || [ -L "$1" ]; then
    old=$1.before-restore-$STAMP
    [ ! -e "$old" ] || return 1
    mv "$1" "$old" || return 1
  fi
  TARGETS+=("$1")
  OLDS+=("$old")
}
make_dir() { # <folder> <user>: and every missing one above it, all the user's
  [ -d "$1" ] && return 0
  make_dir "$(dirname "$1")" "$2" && mkdir -m 750 "$1" && chown "$2:$2" "$1"
}
# put <saved file or folder> <target> <user> <mode>
put() {
  set_aside "$2" || return 1
  make_dir "$(dirname "$2")" "$3" || return 1
  cp -R --preserve=timestamps "$1" "$2" || return 1
  chown -R "$3:$3" "$2" || return 1
  chmod -R "$4" "$2"
}
# Folders that are never in a backup move across to the new data.
carry_over() { # <from data> <to data>
  local dir rel
  [ -d "$1" ] || return 0
  while IFS= read -r -d '' dir; do
    rel=${dir#"$1"/}
    make_dir "$(dirname "$2/$rel")" jarvis && mv "$dir" "$2/$rel" || return 1
  done < <(find "$1" -type d \( -name kept -o -name tsnet \) -prune -print0)
}
roll_back() {
  local i target old ok=0
  for ((i = ${#TARGETS[@]} - 1; i >= 0; i--)); do
    target=${TARGETS[i]}
    old=${OLDS[i]}
    if [ "$target" = "$APP/data" ] && [ -n "$old" ]; then carry_over "$target" "$old" || ok=1; fi
    rm -rf "$target" || ok=1
    [ -z "$old" ] || mv "$old" "$target" || ok=1
  done
  TARGETS=()
  OLDS=()
  return $ok
}
# Plex's sign-in is not in the backup: the one this computer has stays.
plex_settings() { # <saved> <current> <result>
  python3 -I - "$1" "$2" "$3" <<'PY'
import os, re, sys
import xml.etree.ElementTree as ET
saved, current, result = sys.argv[1:]
tree = ET.parse(saved)
if os.path.isfile(current):
    for name, value in ET.parse(current).getroot().attrib.items():
        if re.search(r'^(PlexOnline|Certificate)|Token', name):
            tree.getroot().set(name, value)
tree.write(result, encoding='utf-8', xml_declaration=True)
PY
}

files_jarvis() {
  put "$FROM/jarvis/jarvis-config.json" "$APP/jarvis-config.json" jarvis u=rw,go= || return 1
  if [ -f "$FROM/jarvis/.env" ]; then put "$FROM/jarvis/.env" "$APP/.env" jarvis u=rw,go= || return 1; fi
  if [ -d "$FROM/jarvis/data" ]; then
    put "$FROM/jarvis/data" "$APP/data" jarvis u=rwX,go= || return 1
    carry_over "$APP/data.before-restore-$STAMP" "$APP/data" || return 1
  fi
}
files_plex() {
  local db merged
  if [ -f "$FROM/plex/Preferences.xml" ]; then
    merged=$(mktemp) || return 1
    plex_settings "$FROM/plex/Preferences.xml" "$PLEX/Preferences.xml" "$merged" &&
      put "$merged" "$PLEX/Preferences.xml" plex u=rw,go= || { rm -f "$merged"; return 1; }
    rm -f "$merged"
  fi
  for db in com.plexapp.plugins.library.db com.plexapp.plugins.library.blobs.db; do
    [ -f "$FROM/plex/$db" ] || continue
    # The old log files belong to the old database.
    set_aside "$PLEXDB/$db-wal" && set_aside "$PLEXDB/$db-shm" || return 1
    put "$FROM/plex/$db" "$PLEXDB/$db" plex u=rw,go=r || return 1
  done
}
files_jellyfin() {
  set_aside "$JF/data/jellyfin.db-wal" && set_aside "$JF/data/jellyfin.db-shm" || return 1
  put "$FROM/jellyfin/data/jellyfin.db" "$JF/data/jellyfin.db" jellyfin u=rw,go=r || return 1
  if [ -d "$FROM/jellyfin/config" ]; then put "$FROM/jellyfin/config" "$JFCONF" jellyfin u=rwX,go=rX || return 1; fi
  if [ -d "$FROM/jellyfin/root" ]; then put "$FROM/jellyfin/root" "$JF/root" jellyfin u=rwX,go=rX || return 1; fi
}
files_qbittorrent() {
  put "$FROM/qbittorrent/config" "$QBT/config" qbittorrent u=rwX,g=rX,o= || return 1
  if [ -d "$FROM/qbittorrent/engines" ]; then put "$FROM/qbittorrent/engines" "$QBT/data/nova3/engines" qbittorrent u=rwX,g=rX,o= || return 1; fi
}
files_jackett() { put "$FROM/jackett" "$JACKETT" jarvis-search u=rwX,go=; }
files_warp() {
  local f
  for f in sing-box.json wgcf-account.toml wgcf-profile.conf; do
    [ ! -f "$FROM/warp/$f" ] || put "$FROM/warp/$f" "$WARP/$f" jarvis-warp u=rw,go= || return 1
  done
}

# --- Services ------------------------------------------------------------------
unit_of() {
  case $1 in
    plex) echo plexmediaserver ;;
    jellyfin) echo jellyfin ;;
    jarvis) echo jarvis-media ;;
    *) echo "jarvis-$1" ;;
  esac
}
saved() { # <part>: whether the backup has it
  case $1 in
    jarvis) [ -f "$FROM/jarvis/jarvis-config.json" ] ;;
    plex) [ -f "$FROM/plex/com.plexapp.plugins.library.db" ] ;;
    jellyfin) [ -f "$FROM/jellyfin/data/jellyfin.db" ] ;;
    qbittorrent) [ -d "$FROM/qbittorrent/config" ] ;;
    warp) [ -f "$FROM/warp/sing-box.json" ] ;;
    *) [ -d "$FROM/$1" ] ;;
  esac
}
answers() { # <part>
  local port
  case $1 in
    jarvis)
      port=$(python3 -I -c 'import json, sys; print(int(json.load(open(sys.argv[1], encoding="utf-8-sig")).get("port") or 8090))' "$APP/jarvis-config.json" 2>/dev/null) || port=8090
      curl -sf -o /dev/null --max-time 5 "http://127.0.0.1:$port/api/health" ;;
    plex) curl -sf -o /dev/null --max-time 5 http://127.0.0.1:32400/identity ;;
    jellyfin) curl -sf -o /dev/null --max-time 5 http://127.0.0.1:8096/health ;;
    # Any answer will do: these two ask for a password.
    qbittorrent) curl -s -o /dev/null --max-time 5 http://127.0.0.1:8080/ ;;
    jackett) curl -s -o /dev/null --max-time 5 http://127.0.0.1:9117/ ;;
    warp) true ;;
  esac
}
healthy() { # <part> <unit>
  local i
  # A tunnel with a bad config stops at once, and has no page to ask.
  [ "$1" != warp ] || sleep 8
  for ((i = 0; i < TRIES; i++)); do
    systemctl is-active --quiet "$2" && answers "$1" && return 0
    sleep 1
  done
  return 1
}

PART=''
UNIT=''
interrupted() {
  trap '' INT TERM HUP
  if [ -n "$PART" ]; then
    systemctl stop "$UNIT" || true
    roll_back || true
    systemctl start "$UNIT" || true
  fi
  finish failed "interrupted${PART:+; the old files of $PART were put back}"
}
trap interrupted INT TERM HUP

DONE=()
FAILED=()
SKIPPED=()
for part in ${ONLY:-${PARTS[@]}}; do
  unit=$(unit_of "$part")
  if ! saved "$part"; then
    [ -z "$ONLY" ] || finish failed "the backup has no $part"
    SKIPPED+=("$part (not in the backup)")
    continue
  fi
  if ! systemctl cat "$unit" >/dev/null 2>&1 || { [ "$part" = jarvis ] && [ ! -f "$APP/server.js" ]; }; then
    [ -z "$ONLY" ] || finish failed "$part is not installed here"
    SKIPPED+=("$part (not installed here)")
    continue
  fi
  say "Restoring $part..."
  if ! systemctl stop "$unit"; then
    FAILED+=("$part (it could not be stopped, so it was not changed)")
    continue
  fi
  PART=$part UNIT=$unit
  TARGETS=()
  OLDS=()
  if "files_$part" && systemctl start "$unit" && healthy "$part" "$unit"; then
    DONE+=("$part")
  else
    say "  $part did not come up. Putting the old files back..."
    systemctl stop "$unit" || true
    if ! roll_back; then
      FAILED+=("$part (not all old files could be put back; look for *.before-restore-$STAMP)")
    elif systemctl start "$unit" && healthy "$part" "$unit"; then
      FAILED+=("$part (the old files are back and it runs)")
    else
      FAILED+=("$part (the old files are back, but it does not run; see journalctl -u $unit)")
    fi
  fi
  PART=''
done

join() { local IFS=';'; echo "$*" | sed 's/;/, /g'; }
detail="restored: $( [ ${#DONE[@]} -gt 0 ] && join "${DONE[@]}" || echo nothing)"
[ ${#SKIPPED[@]} -eq 0 ] || detail="$detail; skipped: $(join "${SKIPPED[@]}")"
[ ${#FAILED[@]} -eq 0 ] || finish failed "$detail; failed: $(join "${FAILED[@]}")"
[ ${#DONE[@]} -gt 0 ] || finish failed "$detail"
finish ok "$detail. What was here before is kept as *.before-restore-$STAMP"
