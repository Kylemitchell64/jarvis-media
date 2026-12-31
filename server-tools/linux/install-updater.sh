#!/bin/bash
# Installs the updater on a Linux server whose live copy is a git checkout
# (docs/DEVICES.md). Run it as root; safe to run again, which is how a changed
# updater is taken:
#
#   sudo bash /var/lib/jarvis/app/server-tools/linux/install-updater.sh
#
# What it installs belongs to root, so the user jarvis cannot change what runs as
# root afterwards. It copies what is beside it now, so run it on a copy you trust.
set -euo pipefail
umask 022

# A stand-in root folder, for tests.
ROOT=${JARVIS_ROOT:-}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

stop() { printf 'RESULT: failed - %s\n' "$1"; exit 1; }
[ -n "$ROOT" ] || [ "$(id -u)" = 0 ] || stop 'run this with sudo'
for program in git curl python3 flock runuser systemctl; do
  command -v "$program" >/dev/null || stop "$program is needed"
done
[ -d "$ROOT/var/lib/jarvis/app/.git" ] || stop "$ROOT/var/lib/jarvis/app is not a git checkout, so there is nothing to update this way"

install -d "$ROOT/opt/jarvis-tools" "$ROOT/etc/systemd/system" "$ROOT/etc/polkit-1/rules.d"
install -m 755 "$HERE/update.sh" "$ROOT/opt/jarvis-tools/update.sh"
install -m 644 "$HERE/systemd/jarvis-update.service" "$ROOT/etc/systemd/system/jarvis-update.service"
install -m 644 "$HERE/polkit/51-jarvis-update.rules" "$ROOT/etc/polkit-1/rules.d/51-jarvis-update.rules"
systemctl daemon-reload
printf 'RESULT: ok - the updater is installed; the Update button and sudo bash /opt/jarvis-tools/update.sh use it\n'
