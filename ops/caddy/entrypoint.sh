#!/bin/sh
set -eu

if [ "$(id -u)" -eq 0 ]; then
  mkdir -p /data /config
  if [ "$(stat -c '%u:%g' /data)" != "65534:65534" ] || [ -n "$(find /data -mindepth 1 \( ! -user 65534 -o ! -group 65534 \) -print -quit)" ]; then
    chown -R 65534:65534 /data
  fi
  if [ "$(stat -c '%u:%g' /config)" != "65534:65534" ] || [ -n "$(find /config -mindepth 1 \( ! -user 65534 -o ! -group 65534 \) -print -quit)" ]; then
    chown -R 65534:65534 /config
  fi
  exec su -s /bin/sh nobody -c "HOME=/tmp XDG_DATA_HOME=/data XDG_CONFIG_HOME=/config exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile"
fi

exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
