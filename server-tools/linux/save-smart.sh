#!/bin/sh
# Saves each internal disk's SMART answer where Jarvis (not root) can read it.
# No folder without such a disk: Jarvis then knows there is nothing to watch.
lsblk -dnro NAME,TYPE,TRAN | while read -r name type tran; do
  [ "$type" = disk ] && { [ "$tran" = sata ] || [ "$tran" = nvme ]; } || continue
  mkdir -p /run/jarvis-smart
  smartctl --json -H -i -A "/dev/$name" > "/run/jarvis-smart/.$name.tmp"
  chmod 644 "/run/jarvis-smart/.$name.tmp"
  mv "/run/jarvis-smart/.$name.tmp" "/run/jarvis-smart/$name.json"
done
