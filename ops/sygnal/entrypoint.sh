#!/bin/sh
set -eu

mkdir -p /data /public
chmod 755 /public

python3 - <<'PY'
import base64
import json
import os
import stat
from pathlib import Path
from cryptography.hazmat.primitives import serialization
from py_vapid import Vapid02
import yaml

priv_path = Path('/data/vapid_private.pem')
conf_path = Path('/data/sygnal.yaml')
pub_json_path = Path('/public/vapid.json')

# Generate VAPID private key once and preserve across restarts/rebuilds.
if not priv_path.exists():
    old_umask = os.umask(0o077)
    try:
        vapid = Vapid02()
        vapid.generate_keys()
        vapid.save_key(str(priv_path))
    finally:
        os.umask(old_umask)

os.chmod(priv_path, stat.S_IRUSR | stat.S_IWUSR)

# Derive ONLY the public applicationServerKey (uncompressed EC P-256 point) for browsers.
loaded = Vapid02.from_file(private_key_file=str(priv_path))
pub_bytes = loaded.public_key.public_bytes(
    encoding=serialization.Encoding.X962,
    format=serialization.PublicFormat.UncompressedPoint,
)
vapid_public_key = base64.urlsafe_b64encode(pub_bytes).rstrip(b'=').decode('ascii')

app_id = os.environ.get('SYGNAL_APP_ID', 'chat.sa.webpush').strip() or 'chat.sa.webpush'
contact_email = os.environ.get('SYGNAL_VAPID_CONTACT_EMAIL', 'notifications@sa-chat.local').strip() or 'notifications@sa-chat.local'
gateway_notify_url = (
    os.environ.get('SYGNAL_PUBLIC_NOTIFY_URL', '').strip()
    or 'http://sygnal:5000/_matrix/push/v1/notify'
)

config = {
    'http': {
        'bind_addresses': ['0.0.0.0'],
        'port': 5000,
    },
    'log': {
        'setup': {
            'version': 1,
            'disable_existing_loggers': False,
            'formatters': {
                'normal': {
                    'format': '%(asctime)s [%(levelname)s] %(name)s: %(message)s',
                },
            },
            'handlers': {
                'console': {
                    'class': 'logging.StreamHandler',
                    'formatter': 'normal',
                    'stream': 'ext://sys.stdout',
                },
            },
            'root': {
                'handlers': ['console'],
                'level': 'INFO',
            },
        },
        'access': {
            'enabled': True,
            'x_forwarded_for': False,
        },
    },
    'apps': {
        app_id: {
            'type': 'webpush',
            'vapid_private_key': str(priv_path),
            'vapid_contact_email': contact_email,
            'ttl': 900,
            'allowed_endpoints': [
                'fcm.googleapis.com',
                '*.push.apple.com',
                'updates.push.services.mozilla.com',
                '*.notify.windows.com',
            ],
        },
    },
}

conf_path.write_text(yaml.safe_dump(config, sort_keys=False), encoding='utf-8')
os.chmod(conf_path, stat.S_IRUSR | stat.S_IWUSR | stat.S_IRGRP)

pub_payload = {
    'enabled': True,
    'appId': app_id,
    'vapidPublicKey': vapid_public_key,
    'gatewayNotifyUrl': gateway_notify_url,
}
pub_json_path.write_text(json.dumps(pub_payload), encoding='utf-8')
os.chmod(pub_json_path, stat.S_IRUSR | stat.S_IWUSR | stat.S_IRGRP | stat.S_IROTH)
PY

export SYGNAL_CONF=/data/sygnal.yaml
exec python -m sygnal.sygnal
