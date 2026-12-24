#!/usr/bin/python3 -I
"""Mount every paired device's shared media at /mnt/jarvis/<device>, read-only.

Runs every minute as root (jarvis-devices.timer). It reads `computers.others` from
Jarvis's config, starts one jarvis-device@<device> unit for each, and stops the units
of devices that were removed. The config belongs to the `jarvis` account, so nothing
in it is trusted: only a plain name and an https address on the tailnet get through.

rclone keeps the last file list for as long as it runs, so a scan while a device is off
still finds every file. The list is read again every two minutes, only while the device
answers. This never scans or changes a library.
"""
import json, os, re, subprocess, sys, time, urllib.request

CONFIG = '/var/lib/jarvis/app/jarvis-config.json'
RUN = '/run/jarvis-devices'
MOUNTS = '/mnt/jarvis'
REFRESH_SECONDS = 120
MAX_DEVICES = 10


def plan(config):
    """Device id to share address. The id is made the same way as in src/computers.js."""
    wanted = {}
    for item in ((config.get('computers') or {}).get('others') or [])[:MAX_DEVICES]:
        if not isinstance(item, dict):
            continue
        name = re.sub(r'[^a-z0-9]+', '-', str(item.get('name') or '').lower()).strip('-')
        url = str(item.get('url') or '').rstrip('/')
        if re.fullmatch(r'[a-z0-9][a-z0-9-]{0,29}', name) and re.fullmatch(r'https://([a-z0-9-]+\.)+ts\.net', url):
            wanted.setdefault(name, url + '/api/share')
    return wanted


def rclone_config(url):
    return f'[device]\ntype = webdav\nvendor = other\nurl = {url}\n'


def systemctl(*args):
    return subprocess.run(['systemctl', *args], capture_output=True, text=True)


def answers(url):
    try:
        req = urllib.request.Request(url + '/', method='PROPFIND', headers={'Depth': '0'})
        with urllib.request.urlopen(req, timeout=8) as res:
            return res.status == 207
    except OSError:
        return False


def read(file):
    try:
        with open(file, encoding='utf-8') as f:
            return f.read()
    except FileNotFoundError:
        return None


def refresh(name, url):
    """Forget the old list and read the new one, so that it is there when the device goes off."""
    stamp = f'{RUN}/{name}.read'
    if os.path.exists(stamp) and time.time() - os.path.getmtime(stamp) < REFRESH_SECONDS:
        return
    if not answers(url):
        return
    systemctl('kill', '--kill-whom=main', '-s', 'HUP', f'jarvis-device@{name}')
    time.sleep(1)
    errors = []
    count = sum(len(files) for _, _, files in os.walk(f'{MOUNTS}/{name}', onerror=errors.append))
    if errors:
        print(f'{name}: {len(errors)} folders could not be read; trying again next time')
        return
    with open(stamp, 'w', encoding='utf-8'):
        pass
    print(f'{name}: {count} files')


def main():
    try:
        with open(CONFIG, encoding='utf-8') as f:
            wanted = plan(json.load(f))
    except (OSError, ValueError, AttributeError, TypeError) as err:
        # Jarvis may be saving it right now. Unmounting on a bad read would take titles away.
        print('the config could not be read; nothing changed:', type(err).__name__)
        return
    os.makedirs(RUN, mode=0o700, exist_ok=True)
    for file in os.listdir(RUN):
        name, ext = os.path.splitext(file)
        if ext == '.conf' and name not in wanted:
            systemctl('stop', f'jarvis-device@{name}')
            for leftover in (f'{RUN}/{name}.conf', f'{RUN}/{name}.read'):
                if os.path.exists(leftover):
                    os.remove(leftover)
            print(f'{name}: removed')
    for name, url in wanted.items():
        file, text = f'{RUN}/{name}.conf', rclone_config(url)
        changed = read(file) != text
        if changed:
            with open(file, 'w', encoding='utf-8') as f:
                f.write(text)
        if changed or systemctl('is-active', f'jarvis-device@{name}').stdout.strip() in ('inactive', 'failed'):
            if os.path.exists(f'{RUN}/{name}.read'):
                os.remove(f'{RUN}/{name}.read')  # a new mount has no list yet
            systemctl('restart', f'jarvis-device@{name}')
        if systemctl('is-active', f'jarvis-device@{name}').stdout.strip() == 'active':
            refresh(name, url)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--plan']:
        with open(sys.argv[2], encoding='utf-8') as f:
            print(json.dumps(plan(json.load(f))))
    else:
        main()
