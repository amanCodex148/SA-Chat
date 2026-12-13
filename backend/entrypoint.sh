#!/bin/sh
set -eu

mkdir -p /app/var/uploads

if [ "$(id -u)" -eq 0 ]; then
  if [ "$(stat -c '%u:%g' /app/var/uploads)" != "10001:10001" ] || [ -n "$(find /app/var/uploads -mindepth 1 \( ! -user 10001 -o ! -group 10001 \) -print -quit)" ]; then
    chown -R 10001:10001 /app/var/uploads
  fi
  exec python -c '
import os
os.setgroups([])
os.setgid(10001)
os.setuid(10001)
os.environ["HOME"] = "/home/sachat"
os.execvp("sh", ["sh", "-c", "alembic upgrade head && exec uvicorn app.main:app --host 0.0.0.0 --port 8000"])
'
fi

alembic upgrade head
exec uvicorn app.main:app --host 0.0.0.0 --port 8000
