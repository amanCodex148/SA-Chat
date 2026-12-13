#!/bin/sh
set -eu

: "${SYNAPSE_DB_PASSWORD:?SYNAPSE_DB_PASSWORD must be set}"

if [ ! -f /data/homeserver.yaml ]; then
  umask 077
  python - <<'PY'
import os
import yaml

with open('/config/homeserver.yaml', encoding='utf-8') as source:
    config = yaml.safe_load(source)

config['server_name'] = os.environ['SYNAPSE_SERVER_NAME']
config['public_baseurl'] = os.environ['MATRIX_PUBLIC_BASEURL']
config['database']['args']['password'] = os.environ['SYNAPSE_DB_PASSWORD']

with open('/data/homeserver.yaml', 'w', encoding='utf-8') as target:
    yaml.safe_dump(config, target, sort_keys=False)
PY
fi

chown 991:991 /data/homeserver.yaml
chmod 640 /data/homeserver.yaml
python - <<'PY'
import yaml

path = '/data/homeserver.yaml'
with open(path, encoding='utf-8') as source:
    config = yaml.safe_load(source)
config['report_stats'] = False
with open(path, 'w', encoding='utf-8') as target:
    yaml.safe_dump(config, target, sort_keys=False)
PY
chown 991:991 /data/homeserver.yaml
chmod 640 /data/homeserver.yaml
chown 991:991 /data
exec /start.py "$@"
