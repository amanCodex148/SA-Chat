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
db_user = os.environ.get('SYNAPSE_DB_USER', '').strip()
db_name = os.environ.get('SYNAPSE_DB_NAME', '').strip()
if db_user:
    config['database']['args']['user'] = db_user
if db_name:
    config['database']['args']['database'] = db_name

with open('/data/homeserver.yaml', 'w', encoding='utf-8') as target:
    yaml.safe_dump(config, target, sort_keys=False)
PY
fi

chown 991:991 /data/homeserver.yaml
chmod 640 /data/homeserver.yaml
python - <<'PY'
import os
import re
import yaml

DURATION_RE = re.compile(r'^\d+[smhdw]$')


def parse_duration(env_name, default):
    raw = os.environ.get(env_name, '').strip()
    if not raw:
        return None
    if raw.lower() in ('none', 'null', 'infinity'):
        return None if env_name == 'SYNAPSE_SESSION_LIFETIME' else default
    if not DURATION_RE.match(raw):
        raise SystemExit(f"Invalid {env_name}={raw!r}; expected Synapse duration such as 5m, 24h, 30d, or 90d")
    return raw


def parse_float(env_name):
    raw = os.environ.get(env_name, '').strip()
    if not raw:
        return None
    value = float(raw)
    if value <= 0:
        raise SystemExit(f"Invalid {env_name}={raw!r}; must be positive")
    return value


def parse_int(env_name):
    raw = os.environ.get(env_name, '').strip()
    if not raw:
        return None
    value = int(raw)
    if value <= 0:
        raise SystemExit(f"Invalid {env_name}={raw!r}; must be positive")
    return value


path = '/data/homeserver.yaml'
with open(path, encoding='utf-8') as source:
    config = yaml.safe_load(source)

config['report_stats'] = False
config['url_preview_enabled'] = False

push_cfg = config.setdefault('push', {})
if not isinstance(push_cfg, dict):
    push_cfg = {}
    config['push'] = push_cfg
push_cfg['enabled'] = True
push_cfg['include_content'] = False
push_cfg.setdefault('group_unread_count_by_room', True)

# Keep strict federation private-IP blocking while allowing only internal Sygnal HTTP push callbacks.
config['federation_ip_range_blacklist'] = [
    '127.0.0.0/8',
    '10.0.0.0/8',
    '172.16.0.0/12',
    '192.168.0.0/16',
    '100.64.0.0/10',
    '169.254.0.0/16',
    '::1/128',
    'fe80::/10',
    'fc00::/7',
]
explicit_sygnal_ip = os.environ.get('SYGNAL_WHITELIST_IP', '').strip()
if explicit_sygnal_ip:
    cidr = explicit_sygnal_ip if '/' in explicit_sygnal_ip else f'{explicit_sygnal_ip}/32'
    config['ip_range_whitelist'] = [cidr]
else:
    try:
        import socket
        sygnal_ip = socket.gethostbyname('sygnal')
        config['ip_range_whitelist'] = [f'{sygnal_ip}/32']
    except OSError:
        pass

defaults = {
    'refreshable_access_token_lifetime': '5m',
    'nonrefreshable_access_token_lifetime': '24h',
    'refresh_token_lifetime': '30d',
    'session_lifetime': '90d',
}
env_overrides = {
    'refreshable_access_token_lifetime': ('SYNAPSE_REFRESHABLE_ACCESS_TOKEN_LIFETIME', False),
    'nonrefreshable_access_token_lifetime': ('SYNAPSE_NONREFRESHABLE_ACCESS_TOKEN_LIFETIME', False),
    'refresh_token_lifetime': ('SYNAPSE_REFRESH_TOKEN_LIFETIME', False),
    'session_lifetime': ('SYNAPSE_SESSION_LIFETIME', True),
}

for key, default_value in defaults.items():
    env_name, allow_none = env_overrides[key]
    raw = os.environ.get(env_name, '').strip()
    if raw:
        parsed = parse_duration(env_name, default_value)
        if parsed is None and allow_none:
            config.pop(key, None)
        elif parsed is not None:
            config[key] = parsed
    elif key not in config:
        config[key] = default_value

rc_login = config.setdefault('rc_login', {})
if not isinstance(rc_login, dict):
    rc_login = {}
    config['rc_login'] = rc_login

login_burst_override = parse_int('SYNAPSE_RC_LOGIN_BURST')
for bucket, fallback in (
    ('address', {'per_second': 0.17, 'burst_count': 5}),
    ('account', {'per_second': 0.17, 'burst_count': 5}),
    ('failed_attempts', {'per_second': 0.1, 'burst_count': 5}),
):
    section = rc_login.setdefault(bucket, dict(fallback))
    section.setdefault('per_second', fallback['per_second'])
    section.setdefault('burst_count', fallback['burst_count'])
    if login_burst_override is not None:
        section['burst_count'] = login_burst_override

rc_message = config.setdefault('rc_message', {'per_second': 0.5, 'burst_count': 20})
rc_message.setdefault('per_second', 0.5)
rc_message.setdefault('burst_count', 20)
msg_rate_override = parse_float('SYNAPSE_RC_MESSAGE_PER_SECOND')
msg_burst_override = parse_int('SYNAPSE_RC_MESSAGE_BURST')
if msg_rate_override is not None:
    rc_message['per_second'] = msg_rate_override
if msg_burst_override is not None:
    rc_message['burst_count'] = msg_burst_override

# Production-only registration rate limits (do not alter legacy/staging Synapse behavior).
if config.get('server_name') == 'sachat.me':
    for reg_key in ('rc_registration', 'rc_registration_token_validity'):
        reg_section = config.get(reg_key)
        if not isinstance(reg_section, dict):
            reg_section = {}
            config[reg_key] = reg_section
        if reg_section.get('per_second') is None:
            reg_section['per_second'] = 0.1
        if reg_section.get('burst_count') is None:
            reg_section['burst_count'] = 5

with open(path, 'w', encoding='utf-8') as target:
    yaml.safe_dump(config, target, sort_keys=False)
PY
chown 991:991 /data/homeserver.yaml
chmod 640 /data/homeserver.yaml
chown 991:991 /data
exec /start.py "$@"
