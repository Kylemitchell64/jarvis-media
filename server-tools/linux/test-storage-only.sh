#!/bin/bash
# Runs setup-spare.sh --storage-only for real, on a throwaway Ubuntu machine (CI).
# It installs programs and services, so never run it on a computer you use.
# Tailscale and the main server are stand-ins; everything else is the real thing.
set -Eeuo pipefail
[ "${CI:-}" = true ] && [ "$(id -u)" = 0 ] || { echo 'Only for CI, as root.'; exit 1; }
trap 'echo "FAILED at line $LINENO"; journalctl -u jarvis-media -n 30 --no-pager -o cat || true' ERR

HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd)
MAIN=main.example.ts.net; W=$(mktemp -d)
APP=/var/lib/jarvis/app
check() { echo "ok: $1"; }
# "! command" never stops a script, even with set -e.
absent() { if "$@" >/dev/null 2>&1; then echo "should have failed: $*"; return 1; fi; }
open_port() { ss -Hltn 'sport = :8090' | grep -E '0\.0\.0\.0:8090|\[::\]:8090|\*:8090'; }

# The main server: the two files setup asks for, over https with a trusted name.
mkdir -p "$W/site/api/setup"
git config --global --add safe.directory "$ROOT"
git -C "$ROOT" archive --format=tar.gz -o "$W/site/api/setup/jarvis.tar.gz" HEAD
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$MAIN" -addext "subjectAltName=DNS:$MAIN" -keyout "$W/key.pem" -out "$W/cert.pem" 2>/dev/null
cp "$W/cert.pem" /usr/local/share/ca-certificates/jarvis-test.crt; update-ca-certificates >/dev/null
echo "127.0.0.1 $MAIN" >> /etc/hosts
python3 -I - "$W" <<'P' &
import functools, http.server, ssl, sys
w = sys.argv[1]
s = http.server.ThreadingHTTPServer(('127.0.0.1', 443), functools.partial(http.server.SimpleHTTPRequestHandler, directory=w + '/site'))
c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(w + '/cert.pem', w + '/key.pem')
s.socket = c.wrap_socket(s.socket, server_side=True); s.serve_forever()
P
SITE=$!; trap 'kill $SITE' EXIT
curl -sf --retry 10 --retry-connrefused -o /dev/null "https://$MAIN/api/setup/jarvis.tar.gz"

cat > /usr/local/bin/tailscale <<'X'
#!/bin/bash
case $1 in
  status) echo '{"BackendState":"Running","Self":{"DNSName":"spare.example.ts.net.","UserID":1},"User":{"1":{"LoginName":"owner@example.com"}}}' ;;
  serve) echo "$*" >> /tmp/served ;;
esac
X
chmod +x /usr/local/bin/tailscale

api() { curl -sf --max-time 10 "http://127.0.0.1:8090/api/$1" -H 'Tailscale-User-Login: owner@example.com' -H 'X-Forwarded-For: 100.64.0.9' -H 'Host: spare.example.ts.net'; }

bash "$HERE/setup-spare.sh" "https://$MAIN" --storage-only
systemctl is-active --quiet jarvis-media; check 'Jarvis runs'
api health | grep -q '"qbt":"unconfigured"'; check 'it expects no qBittorrent'
api disk | grep -q '"downloads":false'; check 'it tells the main server that it takes no downloads'
absent id qbittorrent; absent id jarvis-warp; absent command -v qbittorrent-nox; [ ! -e /opt/jarvis-tools/warp ]
[ ! -e /etc/systemd/system/jarvis-warp.service ]; [ ! -e /etc/systemd/system/jarvis-qbittorrent.service ]; check 'no qBittorrent and no tunnel'
ss -Hltn 'sport = :8090' | grep -q '127.0.0.1:8090'; absent open_port; check 'only this computer can reach the port'
grep -q -- '--https=443 http://127.0.0.1:8090' /tmp/served; check 'published through Serve'

# Again, without the option: an update keeps the choice, the settings and the data.
sha256sum "$APP/jarvis-config.json" > "$W/before"; echo keep > "$APP/data/marker"
bash "$HERE/setup-spare.sh" "https://$MAIN"
sha256sum --check --quiet "$W/before"; grep -qx keep "$APP/data/marker"; absent id qbittorrent
systemctl is-active --quiet jarvis-media; api health >/dev/null; check 'running it again updates and keeps everything'

# A computer that takes downloads is not turned into one that does not.
python3 -I - "$APP/jarvis-config.json" <<'P'
import json, sys
c = json.load(open(sys.argv[1])); del c['downloads']['enabled']; json.dump(c, open(sys.argv[1], 'w'))
P
if bash "$HERE/setup-spare.sh" "https://$MAIN" --storage-only > "$W/said"; then echo 'it should have refused'; exit 1; fi
grep -q 'already takes downloads' "$W/said"; systemctl is-active --quiet jarvis-media; check 'refuses to change what a computer is'
echo 'ALL OK'
