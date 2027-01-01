#!/bin/bash
# Updates a Linux server whose live copy is a git checkout (docs/DEVICES.md), and
# goes back by itself if the new version is not healthy.
#
#   sudo bash /opt/jarvis-tools/update.sh                  the newest commit on main that passed CI
#   sudo bash /opt/jarvis-tools/update.sh <full commit>    that commit (on main and passed CI)
#   add --even-if-down to repair a server that does not answer
#
# Run the installed copy, never the one in the live folder: the user jarvis can
# write there, and this runs as root. install-updater.sh puts it in place, with
# the unit jarvis-update.service that the Update button starts.
#
# Everything that touches the live folder (git, npm, the trial, restoring data)
# runs as jarvis. Root only stops and starts the service and keeps the backups and
# the marker in /var/lib/jarvis-update, where jarvis cannot change them.
set -uo pipefail
umask 022

# A stand-in root folder, for tests. The unit sets no environment.
ROOT=${JARVIS_ROOT:-}
APP=$ROOT/var/lib/jarvis/app
PREP=$ROOT/var/lib/jarvis/update-new
TRIAL_DATA=$ROOT/var/lib/jarvis/update-trial-data
OLD_MODULES=$ROOT/var/lib/jarvis/update-old-modules
RESTORE=$ROOT/var/lib/jarvis/update-restore
STATE=$ROOT/var/lib/jarvis-update
BACKUPS=$STATE/backups
MARKER=$STATE/deploy-in-progress
SERVICE=jarvis-media.service
SELF=${BASH_SOURCE[0]}

# A slow start has taken about 2 minutes; rolling back over that would undo a good update.
HEALTH_SECONDS=${JARVIS_HEALTH_SECONDS:-180}
TRIAL_SECONDS=${JARVIS_TRIAL_SECONDS:-120}
# /api/health waits on Plex, which can take most of a minute to give up.
HEALTH_ANSWER_SECONDS=60
BACKUPS_KEPT=10
GREEN_RUNS_CHECKED=30

FROM='' TO='' NOTE='' TRIAL_PID=''

say() { printf '%s\n' "$*"; }
short() { printf '%s' "${1:0:7}"; }

# As the user who owns the live folder, and never as root.
j() { runuser -u jarvis -- env HOME="$ROOT/var/lib/jarvis" PATH="$PATH" "$@"; }
g() { j git -C "$APP" "$@"; }

# The one way out: one line in logs/deploy.log and one RESULT line.
# finish <ok|failed> <word for the log> <what happened>
finish() {
  if [ -d "$APP/logs" ]; then
    printf '%s %s %s -> %s %s\n' "$(date +%Y-%m-%dT%H:%M:%S)" "$2" "$(short "$FROM")" "$(short "$TO")" "$3$NOTE" |
      j tee -a "$APP/logs/deploy.log" >/dev/null || say 'logs/deploy.log could not be written.'
  fi
  say "RESULT: $1 - $3$NOTE"
  [ "$1" = ok ] && exit 0
  exit 1
}
refuse() { finish failed refused "$1; nothing changed"; }

stop_trial() {
  [ -z "$TRIAL_PID" ] || { kill "$TRIAL_PID" 2>/dev/null; wait "$TRIAL_PID" 2>/dev/null; }
  TRIAL_PID=''
}
cleanup() {
  stop_trial
  [ ! -e "$PREP" ] && [ ! -e "$TRIAL_DATA" ] && [ ! -e "$RESTORE" ] || j rm -rf "$PREP" "$TRIAL_DATA" "$RESTORE"
}

# The port server.js takes: "port" of jarvis-config.json, or PORT of .env when there
# is no config file. Only jarvis needs to be able to read either.
live_port() {
  if j test -e "$APP/jarvis-config.json"; then
    j cat "$APP/jarvis-config.json" 2>/dev/null | python3 -I -c '
import json, sys
try: print(int(json.loads(sys.stdin.buffer.read().decode("utf-8-sig")).get("port") or 8090))
except Exception: print(8090)'
  else
    j cat "$APP/.env" 2>/dev/null | python3 -I -c '
import re, sys
port = "8090"
for line in sys.stdin.buffer.read().decode("utf-8-sig", "replace").splitlines():
    m = re.match(r"\s*(?:export\s+)?PORT\s*=\s*([\x22\x27`]?)\s*(\d+)\s*\1\s*(?:#.*)?$", line)
    if m: port = m[2]
print(port)'
  fi
}

# The commit /api/health reports on a port; nothing unless the server says it is ok.
health_commit() {
  curl -sf --max-time "$HEALTH_ANSWER_SECONDS" "http://127.0.0.1:$1/api/health" 2>/dev/null | python3 -I -c '
import json, sys
try:
    h = json.load(sys.stdin)
    if h.get("ok") is True: print(h.get("commit") or "")
except Exception: pass'
}

# The connection is refused. A server that is only slow to answer is not down.
server_down() {
  curl -s --max-time 5 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1
  [ $? = 7 ]
}

# wait_healthy <commit>: the live server answers, and it is this commit.
wait_healthy() {
  local deadline=$((SECONDS + HEALTH_SECONDS)) seen
  while :; do
    seen=$(health_commit "$PORT")
    [ -n "$seen" ] && [[ $1 == "$seen"* ]] && return 0
    [ $SECONDS -lt $deadline ] || return 1
    sleep 2
  done
}

# What one of Jarvis's own questions answers: yes, no or unknown.
ask() {
  curl -sf --max-time 30 "http://127.0.0.1:$PORT$1" 2>/dev/null | python3 -I -c '
import json, sys
try:
    a = json.load(sys.stdin)
    v = a[sys.argv[1]]
    if sys.argv[1] == "items": print("no" if v == [] else "yes" if isinstance(v, list) else "unknown")
    else: print("yes" if v is True else "no" if v is False else "unknown")
except Exception: print("unknown")' "$2"
}

# Nothing changes while somebody watches, or while that cannot be asked.
check_playing() {
  local plex any
  plex=$(ask /api/plex/playing items)
  [ "$plex" != yes ] || refuse 'something is playing'
  if [ "${plex:-unknown}" != no ]; then
    # A cut-off update can leave a server that does not start: that is what this run repairs.
    { [ "$EVEN_IF_DOWN" = yes ] || [ "$INTERRUPTED" = yes ]; } && server_down && return 0
    refuse 'Jarvis could not say whether something is playing (--even-if-down repairs a server that is down)'
  fi
  # The same question as before a restart, which counts Jellyfin, Live TV and shared files too.
  any=$(ask /api/restart watching)
  [ "$any" = no ] || refuse 'something is playing, or Jarvis cannot tell'
}

# The commits of the last green runs of ci.yml on main, from GitHub's public API.
green_commits() {
  local url slug
  url=$(g config --get remote.origin.url) || return 1
  [[ $url =~ ^(https://github\.com/|git@github\.com:|ssh://git@github\.com/)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$ ]] || return 1
  slug=${BASH_REMATCH[2]%.git}
  curl -sf --max-time 30 -H 'Accept: application/vnd.github+json' -H 'User-Agent: jarvis-media' \
    "https://api.github.com/repos/$slug/actions/workflows/ci.yml/runs?branch=main&status=success&per_page=$GREEN_RUNS_CHECKED" |
    python3 -I -c '
import json, re, sys
for run in json.load(sys.stdin)["workflow_runs"]:
    if re.fullmatch("[0-9a-f]{40}", str(run.get("head_sha"))): print(run["head_sha"])'
}

free_port() {
  local port
  for port in $(seq 8091 8099); do
    [ "$port" != "$PORT" ] || continue
    (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null || { say "$port"; return 0; }
  done
  return 1
}

# The new commit beside the live server, in trial mode: no background job, no
# other program or service, every change refused. Sets WHY when it fails.
trial() {
  local port seen deadline
  port=$(free_port) || { WHY='no free port from 8091 to 8099'; return 1; }
  j mkdir -p "$TRIAL_DATA" || { WHY='no folder for the trial data'; return 1; }
  # Not through j: $! has to be runuser, which passes the stop on. The lock (9)
  # stays with this script, and timeout ends a trial that outlives it.
  runuser -u jarvis -- env HOME="$ROOT/var/lib/jarvis" PATH="$PATH" PORT="$port" JARVIS_TRIAL=1 JARVIS_TRIAL_DATA="$TRIAL_DATA" NODE_ENV=production \
    sh -c 'cd "$1" && exec timeout "$2" node server.js' sh "$PREP" "$((TRIAL_SECONDS + 60))" >"$STATE/trial.log" 2>&1 9>&- &
  TRIAL_PID=$!
  deadline=$((SECONDS + TRIAL_SECONDS))
  while :; do
    kill -0 "$TRIAL_PID" 2>/dev/null || { WHY="the trial server stopped early: $(tail -n 1 "$STATE/trial.log" | cut -c1-160)"; return 1; }
    seen=$(health_commit "$port")
    if [ -n "$seen" ] && [[ $TO == "$seen"* ]] && curl -sf --max-time 5 -o /dev/null "http://127.0.0.1:$port/"; then
      stop_trial
      return 0
    fi
    [ $SECONDS -lt $deadline ] || { WHY="not healthy within $TRIAL_SECONDS s"; return 1; }
    sleep 1
  done
}

# Fetch the new code and its packages into a folder of their own. The live site is not touched.
prepare() {
  j rm -rf "$PREP" "$TRIAL_DATA" && j mkdir -p "$PREP" || { WHY='no folder to prepare in'; return 1; }
  g archive --format=tar "$TO" | j tar -xf - -C "$PREP" || { WHY='the new code could not be unpacked'; return 1; }
  # The trial copy has no .git, so this is how it knows its commit.
  say "$TO" | j tee "$PREP/COMMIT" >/dev/null || { WHY='the new code could not be unpacked'; return 1; }
  j npm ci --prefix "$PREP" --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error ||
    { WHY='npm ci failed'; return 1; }
  j mkdir -p "$PREP/node_modules" || { WHY='npm ci failed'; return 1; }
  if ! g grep -q JARVIS_TRIAL "$TO" -- src/config.js; then
    say "$(short "$TO") predates trial mode, so it is deployed without a trial."
    return 0
  fi
  trial
}

# --- Settings and data -------------------------------------------------------
state_items() {
  local item
  for item in jarvis-config.json .env stack.json data; do
    j test -e "$APP/$item" && say "$item"
  done
}

# save_state <file>. The other computers' data (data/kept) does not change with
# an update and would be kept ten times over.
save_state() {
  local items
  mapfile -t items < <(state_items)
  # -T /dev/null lets tar write an empty archive where there is nothing to keep.
  j tar -cf - -C "$APP" --exclude=data/kept -T /dev/null "${items[@]}" >"$1.part" && mv "$1.part" "$1"
}

backup() {
  local dir
  dir="$BACKUPS/$(date +%Y%m%d-%H%M%S)-$(short "$FROM")"
  install -d -m 700 "$BACKUPS" "$dir" && save_state "$dir/state.tar" || return 1
  BACKUP=$dir
  say "$FROM $BACKUP" >"$MARKER"
  find "$BACKUPS" -mindepth 1 -maxdepth 1 -type d | sort -r | tail -n +$((BACKUPS_KEPT + 1)) | while read -r dir; do rm -rf "$dir"; done
}

# The backup is unpacked beside the live folder first, and the settings files are
# renamed into place: the server is never without them, not even after a power cut.
restore_state() {
  [ -f "$BACKUP/state.tar" ] || return 1
  [ -f "$BACKUP/failed-state.tar" ] || save_state "$BACKUP/failed-state.tar" || say 'The failed version'"'"'s data could not be kept.'
  j rm -rf "$RESTORE" && j mkdir -p "$RESTORE" && j tar -xpf - -C "$RESTORE" <"$BACKUP/state.tar" &&
    j sh -c 'cd "$1" || exit 1
      restored=" "
      for f in jarvis-config.json .env stack.json; do
        [ -e "$2/$f" ] || continue
        mv -f "$2/$f" "$f" || exit 1
        restored="$restored$f "
      done
      for f in jarvis-config.json .env stack.json; do
        case $restored in *" $f "*) ;; *) rm -f "$f" || exit 1 ;; esac
      done
      [ ! -d data ] || find data -mindepth 1 -maxdepth 1 ! -name kept -exec rm -rf {} + || exit 1
      [ ! -d "$2/data" ] || { mkdir -p data && find "$2/data" -mindepth 1 -maxdepth 1 -exec mv -t data {} +; }' sh "$APP" "$RESTORE"
}

# --- The switch --------------------------------------------------------------
clear_marker() { j rm -f "$APP/logs/deploy-in-progress"; rm -f "$MARKER"; }

switch_over() {
  if j test -d "$OLD_MODULES"; then
    # Left by a cut-off run: those are the good packages, and these are not to be trusted.
    j rm -rf "$APP/node_modules" || return 1
  elif j test -d "$APP/node_modules"; then
    j mv "$APP/node_modules" "$OLD_MODULES" || return 1
  fi
  g -c advice.detachedHead=false checkout --quiet -B main "$TO" || return 1
  j mv "$PREP/node_modules" "$APP/node_modules"
}

# go_back <why>: the old code, packages, settings and data, and say how it went.
go_back() {
  local ok=yes
  say "Update failed ($1). Going back to $(short "$FROM")..."
  # A third word in the marker: the settings and data are not put back yet.
  say "$FROM $BACKUP $TO" >"$MARKER" || ok=no
  systemctl stop "$SERVICE" || ok=no
  if j test -d "$OLD_MODULES"; then
    j rm -rf "$APP/node_modules" && j mv "$OLD_MODULES" "$APP/node_modules" || ok=no
  fi
  g checkout --quiet --force -B main "$FROM" || ok=no
  restore_state ||
    finish failed rolled-back "$(short "$TO") was rolled back ($1), but the settings and data could not be put back, so Jarvis is left stopped. Free some space if the disk is full, then run sudo bash /opt/jarvis-tools/update.sh. The backup is in $BACKUP"
  say "$FROM $BACKUP" >"$MARKER"
  PORT=$(live_port)
  systemctl start "$SERVICE" || ok=no
  if [ $ok = yes ] && wait_healthy "$FROM"; then
    clear_marker
    finish failed rolled-back "$(short "$TO") was rolled back ($1). Back on $(short "$FROM") and healthy; see journalctl -u jarvis-media"
  fi
  finish failed rolled-back "$(short "$TO") was rolled back ($1), but $(short "$FROM") is not healthy either. See journalctl -u jarvis-media; the backup is in $BACKUP"
}

# The installed updater is only replaced by hand, so say when the repository has another one.
updater_note() {
  local path installed
  while read -r path installed; do
    g cat-file -e "$TO:$path" 2>/dev/null || continue
    g show "$TO:$path" | cmp -s - "$installed" && continue
    printf '. The updater itself has changed; reinstall it from a fresh clone (docs/DEVICES.md, Updating on Linux)'
    return
  done <<EOF
server-tools/linux/update.sh $SELF
server-tools/linux/systemd/jarvis-update.service $ROOT/etc/systemd/system/jarvis-update.service
server-tools/linux/polkit/51-jarvis-update.rules $ROOT/etc/polkit-1/rules.d/51-jarvis-update.rules
EOF
}

main() {
  local wanted='' arg head branch running green sha
  EVEN_IF_DOWN=no INTERRUPTED=no BACKUP=''
  for arg in "$@"; do
    case $arg in
      --even-if-down) EVEN_IF_DOWN=yes ;;
      *) [[ $arg =~ ^[0-9a-f]{40}$ ]] && [ -z "$wanted" ] || { say "RESULT: failed - give nothing, a full commit id, or --even-if-down; not '$arg'"; exit 1; }
         wanted=$arg ;;
    esac
  done
  [ -n "$ROOT" ] || [ "$(id -u)" = 0 ] || { say 'RESULT: failed - run this with sudo'; exit 1; }
  [ ! -d "$ROOT/opt/jarvis-tools/node/bin" ] || PATH=$ROOT/opt/jarvis-tools/node/bin:$PATH
  # npm will not start in a folder jarvis cannot read, such as the caller's home.
  cd / || exit 1
  [ -d "$APP/.git" ] || { say "RESULT: failed - $APP is not a git checkout; nothing changed"; exit 1; }

  install -d -m 700 "$STATE" || { say "RESULT: failed - $STATE could not be made"; exit 1; }
  exec 9>"$STATE/update.lock"
  if ! flock -n 9; then
    flock -n "$STATE/backup.lock" true || refuse 'a backup is running, try again in a few minutes'
    # Not logged: the update that holds the lock writes the line.
    say 'RESULT: failed - another update is running; nothing changed'
    exit 1
  fi
  trap cleanup EXIT

  PORT=$(live_port)
  if [ -f "$MARKER" ]; then
    read -r FROM BACKUP TO <"$MARKER" || true
    if [[ $FROM =~ ^[0-9a-f]{40}$ ]]; then
      # A checkout cut off halfway leaves a lock and changed files. They are kept in a stash.
      j rm -f "$APP/.git/index.lock"
      [ -z "$(g status --porcelain)" ] ||
        g -c user.name=jarvis -c user.email=jarvis@localhost stash push --quiet --include-untracked -m 'left by a cut-off update'
      if [ -n "$(health_commit "$PORT")" ]; then
        # What runs now works, and its data is newer than any backup: nothing is put back.
        [ -z "$TO" ] || NOTE=". An earlier roll-back did not finish; its backup is kept in $BACKUP"
        say 'The last update was cut off, but Jarvis is healthy, so nothing is put back.'
        clear_marker
        j rm -rf "$OLD_MODULES"
        FROM='' BACKUP='' TO=''
      else
        INTERRUPTED=yes
        say "The last update was cut off, so this one is done in full. Before it: $(short "$FROM")."
      fi
    else
      FROM='' BACKUP='' TO=''
    fi
  fi

  [ -z "$(g status --porcelain || say unknown)" ] || refuse "$APP has uncommitted changes. Commit or discard them first"
  branch=$(g rev-parse --abbrev-ref HEAD)
  [ "$branch" = main ] || refuse "the live copy is on '$branch', and only main is updated"
  if [ -n "$TO" ]; then
    check_playing
    go_back 'the last rollback was not finished'
  fi
  g fetch --quiet origin main || refuse 'git fetch failed. Is this computer online?'
  head=$(g rev-parse HEAD)
  g merge-base --is-ancestor "$head" origin/main || refuse 'the live copy has commits that are not on main'
  [ $INTERRUPTED = yes ] || FROM=$head

  green=$(green_commits) || refuse 'GitHub could not say which commits passed CI'
  if [ -n "$wanted" ]; then
    g merge-base --is-ancestor "$wanted" origin/main 2>/dev/null || refuse "$(short "$wanted") is not on main"
    grep -qx "$wanted" <<<"$green" || refuse "CI has not passed on $(short "$wanted")"
    TO=$wanted
  else
    for sha in $(g rev-list --max-count=$GREEN_RUNS_CHECKED origin/main); do
      if grep -qx "$sha" <<<"$green"; then TO=$sha; break; fi
    done
    [ -n "$TO" ] || refuse "none of the last $GREEN_RUNS_CHECKED commits on main has passed CI"
    # Forward only: going back is for someone who names the commit.
    if [ "$TO" != "$FROM" ] && ! g merge-base --is-ancestor "$FROM" "$TO"; then
      [ $INTERRUPTED = yes ] || finish ok current "already newer than the newest commit that passed CI, nothing changed$(updater_note)"
      TO=$FROM
    fi
  fi

  running=$(health_commit "$PORT")
  if [ $INTERRUPTED = no ] && [ "$TO" = "$head" ]; then
    [ -n "$running" ] && [[ $head == "$running"* ]] && finish ok current "already on $(short "$head"), nothing changed$(updater_note)"
    [ -n "$running" ] || [ $EVEN_IF_DOWN = yes ] ||
      refuse "already on $(short "$head"), but Jarvis does not answer. See journalctl -u jarvis-media"
  fi

  check_playing
  say "Updating $(short "$FROM") -> $(short "$TO")"
  [ $INTERRUPTED = yes ] || j rm -rf "$OLD_MODULES"
  if ! prepare; then
    # A cut-off run may have left the site half switched, which "not changed" would leave broken.
    if [ $INTERRUPTED = yes ] && [ -f "$BACKUP/state.tar" ] && { [ "$head" != "$FROM" ] || j test -d "$OLD_MODULES"; }; then
      go_back "$WHY"
    fi
    finish failed trial-failed "the trial of $(short "$TO") failed ($WHY). The live site was not changed"
  fi
  # Preparing takes minutes, so somebody may have started watching.
  check_playing

  say "$FROM $BACKUP" >"$MARKER" || refuse "$MARKER could not be written"
  j mkdir -p "$APP/logs" && say "$FROM" | j tee "$APP/logs/deploy-in-progress" >/dev/null || refuse 'logs/deploy-in-progress could not be written'
  systemctl stop "$SERVICE" || { systemctl start "$SERVICE"; refuse "$SERVICE did not stop"; }
  # After a cut-off switch the data may already be the new version's: the backup from before it stands.
  if [ $INTERRUPTED = no ] || [ "$head" = "$FROM" ] || [ ! -f "$BACKUP/state.tar" ]; then
    if ! backup; then
      [ $INTERRUPTED = yes ] || clear_marker
      systemctl start "$SERVICE"
      finish failed refused "the settings and data could not be saved, so nothing was changed"
    fi
    say "Backup: $BACKUP"
  fi

  switch_over || go_back 'the switch failed'
  systemctl start "$SERVICE" || go_back "$SERVICE did not start"
  wait_healthy "$TO" || go_back "not healthy within $HEALTH_SECONDS s"
  clear_marker
  j rm -rf "$OLD_MODULES"
  finish ok ok "updated to $(short "$TO") and healthy$(updater_note)"
}

main "$@"
