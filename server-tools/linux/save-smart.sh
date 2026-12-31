#!/bin/sh
# Saves each disk's SMART answer where Jarvis (not root) can read it: internal
# ones as sda.json, those on USB as sdb.usb.json.
# No folder without a disk to read: Jarvis then knows there is nothing to watch.
OUT=${JARVIS_SMART_DIR:-/run/jarvis-smart}
DISKS=$(lsblk -bdnro NAME,TYPE,SIZE,TRAN) || exit 1

save() { # <disk> <file>
  mkdir -p "$OUT"
  # Without -d: an adapter that smartctl does not know is left alone, because
  # some drop off the bus when they are sent commands they do not understand.
  timeout -k 5 30 smartctl --json -H -i -A "/dev/$1" > "$OUT/.$2.tmp"
  # Nothing written: the disk did not answer in time. Its last answer stays.
  [ -s "$OUT/.$2.tmp" ] || { rm -f "$OUT/.$2.tmp"; return; }
  chmod 644 "$OUT/.$2.tmp"
  mv "$OUT/.$2.tmp" "$OUT/$2.json"
}

# An external disk that was pulled out is not a disk whose answer is late.
for file in "$OUT"/*.usb.json; do
  [ -e "$file" ] || continue
  name=${file##*/}; name=${name%.usb.json}
  printf '%s\n' "$DISKS" | grep -q "^$name disk [1-9][0-9]* usb$" || rm -f "$file"
done

# Internal disks first, so that a USB drive that hangs cannot keep them waiting.
printf '%s\n' "$DISKS" | while read -r name type _ tran; do
  [ "$type" = disk ] || continue
  case $tran in sata|nvme) save "$name" "$name" ;; esac
done
# A card reader without a card is a disk of size 0.
printf '%s\n' "$DISKS" | while read -r name type size tran; do
  [ "$type" = disk ] && [ "$tran" = usb ] && [ "$size" != 0 ] || continue
  save "$name" "$name.usb"
done
exit 0
